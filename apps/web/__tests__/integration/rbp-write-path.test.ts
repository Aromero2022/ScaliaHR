import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D63, Phase 11 PR 2a: the write path of the RBP tables, against the local
 * database. is_admin_role and is_system are frozen for every guarded session
 * (even service_role, which keeps table-level privileges), and only the
 * platform's sessions write them; the write policies ask admin.manage_roles
 * (edit) for roles, permissions and grants and admin.manage_permission_groups
 * (edit) for groups and members, not is_tenant_admin(); a soft delete passes
 * them.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;
let rolesEditor: TestUser;
let groupsEditor: TestUser;
let rolesEditorGroupId: string;

beforeAll(async () => {
  tenant = await world.createTenant();
  rolesEditor = await world.addMember(tenant.id, "employee");
  groupsEditor = await world.addMember(tenant.id, "employee");
  const roles = await world.createCustomRole(
    tenant.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_roles", "edit"],
      // D63, safeguard 1: what they add to a role, they hold.
      ["ec.view_org_chart", "view"],
    ],
    "all",
  );
  await world.grantRoleTo(tenant.id, roles, rolesEditor.userId);
  rolesEditorGroupId = roles.groupId;
  const groups = await world.createCustomRole(
    tenant.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_permission_groups", "edit"],
    ],
    "all",
  );
  await world.grantRoleTo(tenant.id, groups, groupsEditor.userId);
});

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await db.end();
});

/** Runs `body` as prisma_app for `user`, and always rolls back. */
async function as(user: TestUser, body: () => Promise<void>): Promise<void> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: user.authId, tenant_id: tenant.id, role: "authenticated" }),
    ]);
    await body();
  } finally {
    await app.query("ROLLBACK");
  }
}

async function codeOf(client: pg.Client, sql: string, params: unknown[] = []): Promise<string | null> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    return (error as { code?: string }).code ?? "unknown";
  }
}

describe("frozen flags (D63, PR 2a)", () => {
  it("knows the platform's sessions by session_user, not by the role a definer runs as", async () => {
    const { rows: platform } = await db.query<{ v: boolean }>("SELECT public.rbp_writer_is_platform() AS v");
    expect(platform[0].v).toBe(true);
    const { rows: guarded } = await app.query<{ v: boolean }>("SELECT public.rbp_writer_is_platform() AS v");
    expect(guarded[0].v).toBe(false);
    // prisma_app cannot become postgres, and SET ROLE would not change session_user anyway.
    await expect(app.query("SET ROLE postgres")).rejects.toMatchObject({ code: "42501" });
  });

  it("refuses is_admin_role and is_system to service_role, which keeps table-level privileges", async () => {
    const svc = world.svc;
    const role = await svc.from("permission_roles").insert({ id: randomUUID(), tenant_id: tenant.id, name: "Admin colado", is_admin_role: true });
    expect(role.error?.code).toBe("42501");
    const promote = await svc.from("permission_roles").update({ is_admin_role: true }).eq("id", tenant.employeeRoleId);
    expect(promote.error?.code).toBe("42501");
    const demote = await svc.from("permission_roles").update({ is_admin_role: false }).eq("id", tenant.adminRoleId);
    expect(demote.error?.code).toBe("42501");
    const system = await svc.from("permission_groups").update({ is_system: true }).eq("id", tenant.adminGroupId);
    expect(system.error?.code).toBe("42501");
    // Everything else service_role may still write: the trigger looks at the flags only.
    const renamed = await svc.from("permission_roles").update({ description: "Sin cambio de bandera" }).eq("id", tenant.employeeRoleId).select("id");
    expect(renamed.error).toBeNull();
    expect(renamed.data).toHaveLength(1);
  });

  it("lets a platform session write them, and keeps one live system group per tenant", async () => {
    await db.query("BEGIN");
    try {
      const { rows } = await db.query<{ is_admin_role: boolean }>(
        "INSERT INTO public.permission_roles (tenant_id, name, is_admin_role) VALUES ($1, 'Admin de plataforma', true) RETURNING is_admin_role",
        [tenant.id],
      );
      expect(rows).toEqual([{ is_admin_role: true }]);
      await db.query("UPDATE public.permission_groups SET is_system = true WHERE id = $1", [tenant.employeeGroupId]);
      expect(await codeOf(db, "UPDATE public.permission_groups SET is_system = true WHERE id = $1", [tenant.managerGroupId])).toBe("23505");
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("marks the seed's «All Employees» as the system group of the demo tenant", async () => {
    const { rows } = await db.query<{ name: string }>(
      "SELECT name FROM public.permission_groups WHERE tenant_id = 'a0000000-0000-0000-0000-000000000001' AND is_system",
    );
    expect(rows).toEqual([{ name: "All Employees" }]);
  });
});

describe("write policies (D63, PR 2a)", () => {
  it("ask admin.manage_roles and admin.manage_permission_groups, never is_tenant_admin()", async () => {
    const { rows } = await db.query<{ tablename: string; policyname: string; roles: string; expr: string }>(
      `SELECT tablename, policyname, roles, coalesce(qual, '') || ' ' || coalesce(with_check, '') AS expr
         FROM pg_policies
        WHERE schemaname = 'public' AND cmd IN ('INSERT', 'UPDATE')
          AND tablename IN ('permission_roles', 'role_permissions', 'role_grants', 'permission_groups', 'group_members')
        ORDER BY 1, 2`,
    );
    expect(rows).toHaveLength(10);
    for (const row of rows) {
      expect(row.expr, row.policyname).not.toMatch(/is_tenant_admin/);
      expect(String(row.roles), row.policyname).toBe("{authenticated}");
      const key = ["permission_groups", "group_members"].includes(row.tablename) ? "admin.manage_permission_groups" : "admin.manage_roles";
      expect(row.expr, row.policyname).toContain(`rbp_has_permission('${key}'::text, 'edit'::rbp_action)`);
    }
  });

  it("lets the holder of admin.manage_roles write roles, permissions and grants, and soft-delete them, without being an administrator", async () => {
    await as(rolesEditor, async () => {
      const { rows: admin } = await app.query<{ v: boolean }>("SELECT public.is_tenant_admin() AS v");
      expect(admin[0].v).toBe(false);
      const roleId = randomUUID();
      await app.query("INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, 'Por clave')", [roleId, tenant.id]);
      const permissionId = randomUUID();
      await app.query(
        "INSERT INTO public.role_permissions (id, tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, 'ec.view_org_chart', 'view')",
        [permissionId, tenant.id, roleId],
      );
      const grantId = randomUUID();
      await app.query(
        "INSERT INTO public.role_grants (id, tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, $4, 'self')",
        [grantId, tenant.id, roleId, tenant.employeeGroupId],
      );
      for (const [table, id] of [
        ["role_grants", grantId],
        ["role_permissions", permissionId],
        ["permission_roles", roleId],
      ] as const) {
        const { rows } = await app.query(`UPDATE public.${table} SET deleted_at = now() WHERE id = $1 RETURNING id`, [id]);
        expect(rows, table).toEqual([{ id }]);
      }
      // Groups and members are not theirs: the policy refuses even a member of their own group, whose grants they hold
      // (safeguard 1 passes, so the refusal is the policy's).
      expect(await codeOf(app, "INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'Ajeno')", [randomUUID(), tenant.id])).toBe(
        "42501",
      );
      expect(
        await codeOf(app, "INSERT INTO public.group_members (id, tenant_id, group_id, user_id) VALUES ($1, $2, $3, $4)", [
          randomUUID(),
          tenant.id,
          rolesEditorGroupId,
          tenant.employee.userId,
        ]),
      ).toBe("42501");
    });
  });

  it("lets the holder of admin.manage_permission_groups write groups and members, and nothing of roles", async () => {
    await as(groupsEditor, async () => {
      const groupId = randomUUID();
      await app.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'Grupo por clave')", [groupId, tenant.id]);
      const memberId = randomUUID();
      await app.query("INSERT INTO public.group_members (id, tenant_id, group_id, user_id) VALUES ($1, $2, $3, $4)", [
        memberId,
        tenant.id,
        groupId,
        tenant.employee.userId,
      ]);
      const { rows } = await app.query("UPDATE public.permission_groups SET deleted_at = now() WHERE id = $1 RETURNING id", [groupId]);
      expect(rows).toEqual([{ id: groupId }]);
      // D63 PR 2b: the member reads open to admin.manage_permission_groups (edit) too, so «Gestionar grupos»
      // finds the member it removes (in PR 2a, without admin.manage_roles, the row was not found).
      const { rowCount: members } = await app.query("UPDATE public.group_members SET deleted_at = now() WHERE id = $1", [memberId]);
      expect(members).toBe(1);
      expect(await codeOf(app, "INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, 'Ajeno')", [randomUUID(), tenant.id])).toBe(
        "42501",
      );
      // An UPDATE outside its policy finds no row.
      const { rowCount } = await app.query("UPDATE public.permission_roles SET description = 'x' WHERE id = $1", [tenant.employeeRoleId]);
      expect(rowCount).toBe(0);
    });
  });

  it("refuses every write to someone with neither key", async () => {
    await as(tenant.employee, async () => {
      expect(await codeOf(app, "INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, 'Sin clave')", [randomUUID(), tenant.id])).toBe(
        "42501",
      );
      const { rowCount } = await app.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [tenant.employeeRoleId]);
      expect(rowCount).toBe(0);
    });
  });
});
