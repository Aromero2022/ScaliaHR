import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D63, Phase 11 PR 2a: the safeguards in the database, against the local
 * database, through real prisma_app sessions with the request's claims (the
 * app's path) and, where D63 names it, service_role and PostgREST.
 *
 *   1. Nobody grants what they do not hold, for more people than they hold it for.
 *   2. What «Todos los empleados» may receive.
 *   3. The tenant keeps an administrator: per table, two sessions each removing
 *      the other; READ COMMITTED; the lock skipped for rows that cannot matter;
 *      anonymize_user; the handover.
 *   4. A hub tool's permission needs admin_center.access.
 *   5. Tenant isolation, for reads and writes.
 *   7. A role or group in use is not deactivated.
 * (6, a revocation across both web processes, is in web-cluster.test.ts.)
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
const clients: pg.Client[] = [];

let tenant: TestTenant;
let other: TestTenant;

beforeAll(async () => {
  tenant = await world.createTenant();
  other = await world.createTenant();
}, 60_000);

afterAll(async () => {
  try {
    await Promise.all(clients.map((client) => client.end()));
    await world.cleanup();
  } finally {
    await db.end();
  }
});

type Key = readonly [string, "view" | "edit"];
const ADMIN_KEYS: Key[] = [
  ["admin_center.access", "view"],
  ["admin.manage_roles", "edit"],
  ["admin.manage_tenant", "edit"],
];

/** A prisma_app connection, as the app opens one. */
async function appClient(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: env.prismaAppDbUrl });
  await client.connect();
  clients.push(client);
  return client;
}

/** BEGIN with the person's claims, as lib/workflows/config.ts does. */
async function begin(client: pg.Client, user: TestUser, tenantId: string, isolation = "READ COMMITTED"): Promise<void> {
  await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
  await client.query("SELECT set_config('request.jwt.claims', $1, true)", [
    JSON.stringify({ sub: user.authId, tenant_id: tenantId, role: "authenticated" }),
  ]);
}

interface DbError {
  code?: string;
  message: string;
  detail?: string;
  hint?: string;
}

/** Runs `body` as `user` in a transaction that is always rolled back. */
async function as(user: TestUser, tenantId: string, body: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = await appClient();
  await begin(client, user, tenantId);
  try {
    await body(client);
  } finally {
    await client.query("ROLLBACK");
  }
}

/** The error of `sql`, inside a savepoint so the transaction goes on; null when it passes. */
async function errorOf(client: pg.Client, sql: string, params: unknown[] = []): Promise<DbError | null> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    return error as DbError;
  }
}

/** The error COMMIT raises (the deferred triggers run there); null when it commits. */
async function commitError(client: pg.Client): Promise<DbError | null> {
  try {
    await client.query("COMMIT");
    return null;
  } catch (error) {
    return error as DbError;
  }
}

/** A role (not an administrator role) with `keys`, granted with `population` to a group of its own, as the platform. */
async function role(tenantId: string, keys: Key[], population: string, members: TestUser[] = []) {
  const created = await world.createCustomRole(tenantId, keys, population as "all");
  for (const member of members) await world.grantRoleTo(tenantId, created, member.userId);
  return created;
}

async function adminCount(tenantId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT public.rbp_admin_holder_count($1) AS n", [tenantId]);
  return rows[0].n;
}

const insertRole = (client: pg.Client, tenantId: string, name = `Rol ${randomUUID().slice(0, 8)}`) => {
  const id = randomUUID();
  return client.query("INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, $3)", [id, tenantId, name]).then(() => id);
};
const insertPermissionSql =
  "INSERT INTO public.role_permissions (id, tenant_id, role_id, permission_key, action) VALUES (gen_random_uuid(), $1, $2, $3, $4)";
const insertGrantSql =
  "INSERT INTO public.role_grants (id, tenant_id, role_id, granted_group_id, target_population) VALUES (gen_random_uuid(), $1, $2, $3, $4)";
const insertMemberSql = "INSERT INTO public.group_members (id, tenant_id, group_id, user_id) VALUES (gen_random_uuid(), $1, $2, $3)";

describe("safeguard 1: nobody grants what they do not hold, for more people than they hold it for (D63, G2)", () => {
  let editor: TestUser;
  let target: { roleId: string; groupId: string };

  beforeAll(async () => {
    editor = await world.addMember(tenant.id, "employee");
    // Holds the org chart over all their reports, and the two editor keys over everyone.
    await role(tenant.id, [["admin_center.access", "view"], ["admin.manage_roles", "edit"], ["admin.manage_permission_groups", "edit"]], "all", [editor]);
    await role(tenant.id, [["ec.view_org_chart", "view"]], "all_reports", [editor]);
    target = await role(tenant.id, [], "self");
  });

  it("refuses a key the writer does not hold, and names it", async () => {
    await as(editor, tenant.id, async (client) => {
      const roleId = await insertRole(client, tenant.id);
      expect(await errorOf(client, insertPermissionSql, [tenant.id, roleId, "ec.view_org_chart", "view"])).toBeNull();
      expect(await errorOf(client, insertPermissionSql, [tenant.id, roleId, "ec.view_team_profiles", "view"])).toMatchObject({
        code: "P0001",
        message: "rbp.not_held",
        detail: "ec.view_team_profiles:view",
      });
      // Holding view is not holding edit.
      expect(await errorOf(client, insertPermissionSql, [tenant.id, roleId, "ec.manage_employees", "edit"])).toMatchObject({
        message: "rbp.not_held",
      });
    });
  });

  it("covers populations: all_reports covers itself and direct_reports, never all, self or same_department", async () => {
    await as(editor, tenant.id, async (client) => {
      const roleId = await insertRole(client, tenant.id);
      await client.query(insertPermissionSql, [tenant.id, roleId, "ec.view_org_chart", "view"]);
      for (const population of ["all_reports", "direct_reports"]) {
        expect(await errorOf(client, insertGrantSql, [tenant.id, roleId, target.groupId, population]), population).toBeNull();
      }
      for (const population of ["all", "self", "same_department"]) {
        expect(await errorOf(client, insertGrantSql, [tenant.id, roleId, target.groupId, population]), population).toMatchObject({
          message: "rbp.not_held",
          detail: "ec.view_org_chart:view",
        });
      }
    });
  });

  it("checks a key added to a role against each of the role's live grants", async () => {
    await as(editor, tenant.id, async (client) => {
      const narrow = await insertRole(client, tenant.id);
      await client.query(insertGrantSql, [tenant.id, narrow, target.groupId, "direct_reports"]);
      expect(await errorOf(client, insertPermissionSql, [tenant.id, narrow, "ec.view_org_chart", "view"])).toBeNull();

      const wide = await insertRole(client, tenant.id);
      await client.query(insertGrantSql, [tenant.id, wide, target.groupId, "all"]);
      expect(await errorOf(client, insertPermissionSql, [tenant.id, wide, "ec.view_org_chart", "view"])).toMatchObject({
        message: "rbp.not_held",
      });
      // A grant soft-deleted no longer counts.
      await client.query("UPDATE public.role_grants SET deleted_at = now() WHERE role_id = $1", [wide]);
      expect(await errorOf(client, insertPermissionSql, [tenant.id, wide, "ec.view_org_chart", "view"])).toBeNull();
    });
  });

  it("checks a member added to a group against every grant of the group: the writer cannot hand themself more", async () => {
    await as(editor, tenant.id, async (client) => {
      // The administrators' group hands out what the editor does not hold.
      expect(await errorOf(client, insertMemberSql, [tenant.id, tenant.adminGroupId, editor.userId])).toMatchObject({
        message: "rbp.not_held",
      });
      expect(await errorOf(client, insertMemberSql, [tenant.id, tenant.managerGroupId, tenant.employee.userId])).toMatchObject({
        message: "rbp.not_held",
      });
      // A group whose grants they cover takes the member.
      const covered = await role(tenant.id, [["ec.view_org_chart", "view"]], "direct_reports");
      expect(await errorOf(client, insertMemberSql, [tenant.id, covered.groupId, tenant.employee.userId])).toBeNull();
    });
  });

  it("asks is_tenant_admin() to hand out an is_admin_role role, even when every key is held", async () => {
    // An administrator role, made by the platform, with only what the editor holds.
    const { rows } = await db.query<{ id: string }>(
      "INSERT INTO public.permission_roles (tenant_id, name, is_admin_role) VALUES ($1, $2, true) RETURNING id",
      [tenant.id, `Admin estrecho ${randomUUID().slice(0, 8)}`],
    );
    const adminRoleId = rows[0].id;
    await db.query("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin_center.access', 'view')", [
      tenant.id,
      adminRoleId,
    ]);
    await as(editor, tenant.id, async (client) => {
      expect(await errorOf(client, insertGrantSql, [tenant.id, adminRoleId, target.groupId, "direct_reports"])).toMatchObject({
        code: "P0001",
        message: "rbp.admin_role_needs_admin",
      });
    });
    // The administrator may.
    await as(tenant.admin, tenant.id, async (client) => {
      expect(await errorOf(client, insertGrantSql, [tenant.id, adminRoleId, target.groupId, "direct_reports"])).toBeNull();
    });
  });

  it("refuses «Copiar rol» whole when one permission is not held", async () => {
    const client = await appClient();
    await begin(client, editor, tenant.id);
    const copyId = await insertRole(client, tenant.id, `Copia ${randomUUID().slice(0, 8)}`);
    await client.query(insertPermissionSql, [tenant.id, copyId, "ec.view_org_chart", "view"]);
    await expect(client.query(insertPermissionSql, [tenant.id, copyId, "ec.view_compensation", "view"])).rejects.toMatchObject({
      message: "rbp.not_held",
    });
    await client.query("ROLLBACK");
    const { rows } = await db.query("SELECT 1 FROM public.permission_roles WHERE id = $1", [copyId]);
    expect(rows).toEqual([]);
  });

  it("hands nothing out through a deactivated role or group", async () => {
    await as(tenant.admin, tenant.id, async (client) => {
      const roleId = await insertRole(client, tenant.id);
      await client.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [roleId]);
      expect(await errorOf(client, insertPermissionSql, [tenant.id, roleId, "ec.view_org_chart", "view"])).toMatchObject({
        message: "rbp.deactivated",
      });
      expect(await errorOf(client, insertGrantSql, [tenant.id, roleId, target.groupId, "self"])).toMatchObject({
        message: "rbp.deactivated",
      });
    });
  });

  it("refuses service_role, which keeps table-level privileges and bypasses RLS, for want of a person", async () => {
    const result = await world.svc
      .from("role_permissions")
      .insert({ tenant_id: tenant.id, role_id: target.roleId, permission_key: "ec.view_org_chart", action: "view" });
    expect(result.error).toMatchObject({ code: "P0001", message: "rbp.no_writer" });
    const member = await world.svc.from("group_members").insert({ tenant_id: tenant.id, group_id: tenant.adminGroupId, user_id: editor.userId });
    expect(member.error).toMatchObject({ code: "P0001", message: "rbp.no_writer" });
  });
});

describe("safeguard 2: what «Todos los empleados» may receive (D63)", () => {
  let systemTenant: TestTenant;

  beforeAll(async () => {
    systemTenant = await world.createTenant();
    // The world's «Employees» is this tenant's system group (the platform marks it, as the seed does).
    await db.query("UPDATE public.permission_groups SET is_system = true WHERE id = $1", [systemTenant.employeeGroupId]);
  });

  it("refuses an is_admin_role role, an administrator key with any population and a sensitive key with all or same_department", async () => {
    await as(systemTenant.admin, systemTenant.id, async (client) => {
      const group = systemTenant.employeeGroupId;
      expect(await errorOf(client, insertGrantSql, [systemTenant.id, systemTenant.adminRoleId, group, "self"])).toMatchObject({
        code: "P0001",
        message: "rbp.system_group",
        detail: "is_admin_role",
      });

      const adminKey = await insertRole(client, systemTenant.id);
      await client.query(insertPermissionSql, [systemTenant.id, adminKey, "ec.manage_employees", "view"]);
      expect(await errorOf(client, insertGrantSql, [systemTenant.id, adminKey, group, "self"])).toMatchObject({
        message: "rbp.system_group",
        detail: "ec.manage_employees:view",
      });

      const sensitive = await insertRole(client, systemTenant.id);
      await client.query(insertPermissionSql, [systemTenant.id, sensitive, "ec.view_compensation", "view"]);
      for (const population of ["all", "same_department"]) {
        expect(await errorOf(client, insertGrantSql, [systemTenant.id, sensitive, group, population]), population).toMatchObject({
          message: "rbp.system_group",
          detail: "ec.view_compensation:view",
        });
      }
      for (const population of ["self", "direct_reports", "all_reports"]) {
        expect(await errorOf(client, insertGrantSql, [systemTenant.id, sensitive, group, population]), population).toBeNull();
      }
      // Any other group may receive them (safeguard 1 still applies).
      expect(await errorOf(client, insertGrantSql, [systemTenant.id, sensitive, systemTenant.managerGroupId, "all"])).toBeNull();
    });
  });

  it("checks the other direction: a key added to a role already granted to the system group", async () => {
    await as(systemTenant.admin, systemTenant.id, async (client) => {
      const wide = await insertRole(client, systemTenant.id);
      await client.query(insertGrantSql, [systemTenant.id, wide, systemTenant.employeeGroupId, "all"]);
      expect(await errorOf(client, insertPermissionSql, [systemTenant.id, wide, "ec.view_own_profile", "view"])).toBeNull();
      expect(await errorOf(client, insertPermissionSql, [systemTenant.id, wide, "ec.view_compensation", "view"])).toMatchObject({
        message: "rbp.system_group",
        detail: "ec.view_compensation:view",
      });
      expect(await errorOf(client, insertPermissionSql, [systemTenant.id, wide, "admin_center.access", "view"])).toMatchObject({
        message: "rbp.system_group",
        detail: "admin_center.access:view",
      });
      // The world's self-service role, granted to it with «self», takes a sensitive key.
      expect(
        await errorOf(client, insertPermissionSql, [systemTenant.id, systemTenant.employeeRoleId, "ec.view_compensation", "view"]),
      ).toBeNull();
    });
  });

  it("lists which groups may receive each seeded role, including Employee (Self-Service)'s tih.employee_skills (edit) with self", async () => {
    const { rows } = await db.query<{ name: string; self: string | null; all: string | null }>(
      `SELECT pr.name,
              public.rbp_system_group_violation(pr.tenant_id, pr.id, 'self') AS self,
              public.rbp_system_group_violation(pr.tenant_id, pr.id, 'all') AS all
         FROM public.permission_roles pr
        WHERE pr.tenant_id = 'a0000000-0000-0000-0000-000000000001' AND pr.deleted_at IS NULL
        ORDER BY pr.name`,
    );
    const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
    // The self-service role is the one that reaches «All Employees», and only with self.
    expect(byName["Employee (Self-Service)"]).toEqual({ name: "Employee (Self-Service)", self: null, all: "tih.employee_skills:edit" });
    for (const row of rows) {
      if (row.name === "Employee (Self-Service)") continue;
      // Every other seeded role holds an administrator or sensitive key, or is an administrator role.
      expect(row.self ?? row.all, row.name).not.toBeNull();
    }
    // And the seed's grant to «All Employees» complies.
    const { rows: grants } = await db.query<{ name: string; target_population: string }>(
      `SELECT pr.name, rg.target_population::text AS target_population
         FROM public.role_grants rg
         JOIN public.permission_groups pg ON pg.id = rg.granted_group_id AND pg.is_system
         JOIN public.permission_roles pr ON pr.id = rg.role_id
        WHERE rg.tenant_id = 'a0000000-0000-0000-0000-000000000001' AND rg.deleted_at IS NULL`,
    );
    expect(grants).toEqual([{ name: "Employee (Self-Service)", target_population: "self" }]);
  });
});

describe("safeguard 3: the tenant keeps an administrator (D63)", () => {
  /** A tenant whose administrators are the world's admin (role «Tenant Admin») and `second`, in a group and role of their own. */
  async function twoAdmins() {
    const t = await world.createTenant();
    const second = await world.addMember(t.id, "employee");
    const secondRole = await role(t.id, [...ADMIN_KEYS, ["admin.manage_permission_groups", "edit"]], "all", [second]);
    expect(await adminCount(t.id)).toBe(2);
    return { t, second, secondRole };
  }

  it("refuses removing yourself when you are the last, and names the handover", async () => {
    const t = await world.createTenant();
    expect(await adminCount(t.id)).toBe(1);
    const client = await appClient();
    await begin(client, t.admin, t.id);
    const { rowCount } = await client.query("UPDATE public.group_members SET deleted_at = now() WHERE group_id = $1 AND user_id = $2", [
      t.adminGroupId,
      t.admin.userId,
    ]);
    expect(rowCount).toBe(1);
    expect(await commitError(client)).toMatchObject({ code: "P0001", message: "rbp.last_admin", hint: "rbp.last_admin.handover" });
    expect(await adminCount(t.id)).toBe(1);
  });

  it("lets the last administrator leave after handing over to a successor", async () => {
    const t = await world.createTenant();
    const successor = await world.addMember(t.id, "employee");
    const client = await appClient();
    // Safeguard 1 is met: the administrator holds all they hand out, and is one.
    await begin(client, t.admin, t.id);
    await client.query(insertMemberSql, [t.id, t.adminGroupId, successor.userId]);
    expect(await commitError(client)).toBeNull();
    expect(await adminCount(t.id)).toBe(2);
    await begin(client, t.admin, t.id);
    await client.query("UPDATE public.group_members SET deleted_at = now() WHERE group_id = $1 AND user_id = $2", [
      t.adminGroupId,
      t.admin.userId,
    ]);
    expect(await commitError(client)).toBeNull();
    expect(await adminCount(t.id)).toBe(1);
    // The successor is now the last one.
    await begin(client, successor, t.id);
    await client.query("UPDATE public.group_members SET deleted_at = now() WHERE group_id = $1 AND user_id = $2", [
      t.adminGroupId,
      successor.userId,
    ]);
    expect(await commitError(client)).toMatchObject({ message: "rbp.last_admin" });
  });

  // Two sessions, each removing the other, committing at once: exactly one wins.
  const REMOVALS: Record<
    string,
    (client: pg.Client, victim: { roleId: string; groupId: string; userId: string }) => Promise<void>
  > = {
    role_permissions: async (client, victim) => {
      const { rowCount } = await client.query(
        "UPDATE public.role_permissions SET deleted_at = now() WHERE role_id = $1 AND permission_key = 'admin.manage_tenant'",
        [victim.roleId],
      );
      expect(rowCount).toBe(1);
    },
    role_grants: async (client, victim) => {
      const { rowCount } = await client.query("UPDATE public.role_grants SET deleted_at = now() WHERE role_id = $1", [victim.roleId]);
      expect(rowCount).toBe(1);
    },
    group_members: async (client, victim) => {
      const { rowCount } = await client.query("UPDATE public.group_members SET deleted_at = now() WHERE group_id = $1 AND user_id = $2", [
        victim.groupId,
        victim.userId,
      ]);
      expect(rowCount).toBe(1);
    },
    // A role or group in use cannot be deactivated (safeguard 7): its grant goes first, in the same transaction.
    permission_roles: async (client, victim) => {
      await client.query("UPDATE public.role_grants SET deleted_at = now() WHERE role_id = $1", [victim.roleId]);
      const { rowCount } = await client.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [victim.roleId]);
      expect(rowCount).toBe(1);
    },
    permission_groups: async (client, victim) => {
      await client.query("UPDATE public.role_grants SET deleted_at = now() WHERE granted_group_id = $1", [victim.groupId]);
      const { rowCount } = await client.query("UPDATE public.permission_groups SET deleted_at = now() WHERE id = $1", [victim.groupId]);
      expect(rowCount).toBe(1);
    },
  };

  for (const [table, remove] of Object.entries(REMOVALS)) {
    it(`serializes two administrators removing each other through ${table}: the second is refused`, async () => {
      const { t, second, secondRole } = await twoAdmins();
      const first = { roleId: t.adminRoleId, groupId: t.adminGroupId, userId: t.admin.userId };
      const other = { ...secondRole, userId: second.userId };
      const [a, b] = [await appClient(), await appClient()];
      await begin(a, t.admin, t.id);
      await begin(b, second, t.id);
      await remove(a, other);
      await remove(b, first);
      const results = await Promise.all([commitError(a), commitError(b)]);
      expect(results.filter((error) => error === null), table).toHaveLength(1);
      expect(results.find((error) => error !== null), table).toMatchObject({ code: "P0001", message: "rbp.last_admin" });
      expect(await adminCount(t.id), table).toBe(1);
    }, 20_000);
  }

  it("D66 (PR 5a): no app session changes a user's status, an administrator's included; only the platform and SECURITY DEFINER functions write users", async () => {
    const { t, second } = await twoAdmins();
    const client = await appClient();
    await begin(client, t.admin, t.id);
    try {
      await expect(client.query("UPDATE public.users SET status = 'INACTIVE' WHERE id = $1", [second.userId])).rejects.toMatchObject({
        code: "42501",
      });
    } finally {
      await client.query("ROLLBACK");
    }
    expect(await adminCount(t.id)).toBe(2);
  });

  it("raises outside READ COMMITTED, where the count could miss another administrator's commit", async () => {
    const { t, second } = await twoAdmins();
    const client = await appClient();
    await begin(client, t.admin, t.id, "REPEATABLE READ");
    await client.query("UPDATE public.group_members SET deleted_at = now() WHERE user_id = $1", [second.userId]);
    expect(await commitError(client)).toMatchObject({ code: "P0001", message: "rbp.read_committed" });
    expect(await adminCount(t.id)).toBe(2);
  });

  it("skips the lock for a row that cannot change who administers, and waits for one that can", async () => {
    const { t, secondRole } = await twoAdmins();
    const client = await appClient();
    await db.query("SELECT pg_advisory_lock(6301, hashtext($1))", [t.id]);
    try {
      // A key other than the three.
      await begin(client, t.admin, t.id);
      await client.query("SET LOCAL lock_timeout = '500ms'");
      await client.query("UPDATE public.role_permissions SET deleted_at = now() WHERE role_id = $1", [t.employeeRoleId]);
      expect(await commitError(client)).toBeNull();
      // One of the three keys on an administrator's role waits for the lock. (Until D66's
      // PR 5a this used an administrator's status in users, which no app session writes now.)
      await begin(client, t.admin, t.id);
      await client.query("SET LOCAL lock_timeout = '500ms'");
      await client.query("UPDATE public.role_permissions SET deleted_at = now() WHERE role_id = $1 AND permission_key = 'admin.manage_roles'", [
        secondRole.roleId,
      ]);
      expect(await commitError(client)).toMatchObject({ code: "55P03" });
    } finally {
      await db.query("SELECT pg_advisory_unlock(6301, hashtext($1))", [t.id]);
    }
    expect(await adminCount(t.id)).toBe(2);
  });

  it("makes anonymize_user refuse the last administrator", async () => {
    const t = await world.createTenant();
    // An ARCO officer: a tenant administrator by is_admin_role (anonymize_user asks it), without the three keys.
    const officer = await world.addMember(t.id, "employee");
    const { rows } = await db.query<{ id: string }>(
      "INSERT INTO public.permission_roles (tenant_id, name, is_admin_role) VALUES ($1, 'ARCO', true) RETURNING id",
      [t.id],
    );
    const groupId = randomUUID();
    await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'ARCO')", [groupId, t.id]);
    await db.query(
      `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
       VALUES ($1, $2, 'admin_center.access', 'view'), ($1, $2, 'arco.manage', 'view')`,
      [t.id, rows[0].id],
    );
    await db.query(insertGrantSql, [t.id, rows[0].id, groupId, "all"]);
    await db.query(insertMemberSql, [t.id, groupId, officer.userId]);
    const { rows: request } = await db.query<{ id: string }>(
      `INSERT INTO public.arco_requests (tenant_id, requester_id, subject_id, request_type, description, due_date)
       VALUES ($1, $2, $2, 'cancelacion', 'Integration fixture', DATE '2026-12-31') RETURNING id`,
      [t.id, t.admin.userId],
    );
    expect(await adminCount(t.id)).toBe(1);
    const { error } = await officer.client.rpc("anonymize_user", { p_user_id: t.admin.userId, p_arco_request_id: request[0].id });
    expect(error).toMatchObject({ code: "P0001", message: "rbp.last_admin" });
    const { rows: after } = await db.query<{ is_anonymized: boolean }>("SELECT is_anonymized FROM public.users WHERE id = $1", [
      t.admin.userId,
    ]);
    expect(after).toEqual([{ is_anonymized: false }]);
  });

  it("refuses service_role's physical DELETE of the last administrator's membership", async () => {
    const t = await world.createTenant();
    const { error } = await world.svc.from("group_members").delete().eq("group_id", t.adminGroupId).eq("user_id", t.admin.userId);
    expect(error).toMatchObject({ code: "P0001", message: "rbp.last_admin" });
    expect(await adminCount(t.id)).toBe(1);
  });
});

describe("safeguard 4: a hub tool's permission needs admin_center.access (D63, D62)", () => {
  it("refuses at commit a role with a hub key and no admin_center.access, in either order within one transaction", async () => {
    const client = await appClient();
    await begin(client, tenant.admin, tenant.id);
    const lone = await insertRole(client, tenant.id);
    await client.query(insertPermissionSql, [tenant.id, lone, "arco.manage", "view"]);
    expect(await commitError(client)).toMatchObject({ code: "P0001", message: "rbp.hub_needs_access", detail: "arco.manage:view" });

    await begin(client, tenant.admin, tenant.id);
    const paired = await insertRole(client, tenant.id);
    await client.query(insertPermissionSql, [tenant.id, paired, "admin.view_audit_logs", "view"]);
    await client.query(insertPermissionSql, [tenant.id, paired, "admin_center.access", "view"]);
    expect(await commitError(client)).toBeNull();

    // Removing admin_center.access while the hub key stays is refused; removing both is not.
    await begin(client, tenant.admin, tenant.id);
    await client.query("UPDATE public.role_permissions SET deleted_at = now() WHERE role_id = $1 AND permission_key = 'admin_center.access'", [paired]);
    expect(await commitError(client)).toMatchObject({ message: "rbp.hub_needs_access", detail: "admin.view_audit_logs:view" });
    await begin(client, tenant.admin, tenant.id);
    await client.query("UPDATE public.role_permissions SET deleted_at = now() WHERE role_id = $1", [paired]);
    expect(await commitError(client)).toBeNull();
  });

  it("checks every hub key the catalog marks, and no other", async () => {
    const { rows } = await db.query<{ key: string; action: string; requires_admin_center: boolean }>(
      "SELECT key, action::text AS action, requires_admin_center FROM public.rbp_permission_catalog WHERE key <> 'admin_center.access' ORDER BY 1, 2",
    );
    // D63's six hub pairs, D64's two (admin.manage_modules view and edit), D65's two (admin.manage_picklists)
    // and D66's one (ec.manage_org_structure edit, Manage Data); PR 5c's two (ec.manage_event_reasons view and edit,
    // which open Manage Data too); PR 5d's two (ec.manage_job_structure view and edit, which open it as well); PR 5e's
    // two (admin.manage_object_config view and edit, «Configurar objetos»); PR 5f's four (admin.manage_workflows and
    // admin.manage_notifications, view and edit, split from admin.manage_config); D68's PR 6a two
    // (admin.manage_company_settings view and edit, «Configuración de la empresa»); PR 6b-3's two
    // (admin.manage_login_policy view and edit, «Contraseña e inicio de sesión»); PR 6d-1's two
    // (admin.manage_user_accounts view and edit, «Cuentas de usuario»); PR 6e-1's two (admin.reset_user_access view
    // and edit, which open «Cuentas de usuario» too).
    expect(rows.filter((row) => row.requires_admin_center)).toHaveLength(29);
    // A role with that one key, written by the platform (not guarded) so the rule is read alone.
    await db.query("BEGIN");
    try {
      for (const row of rows) {
        const roleId = randomUUID();
        await db.query("INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, $3)", [roleId, tenant.id, `Hub ${roleId}`]);
        await db.query(insertPermissionSql, [tenant.id, roleId, row.key, row.action]);
        const { rows: violation } = await db.query<{ v: string | null }>("SELECT public.rbp_hub_access_violation($1, $2) AS v", [
          tenant.id,
          roleId,
        ]);
        expect(violation[0].v, `${row.key}:${row.action}`).toBe(row.requires_admin_center ? `${row.key}:${row.action}` : null);
      }
      // D18 (PR 7c): admin.manage_theme opens «Tema» without the Admin Center; next to a hub key, the hub key still needs it.
      const themeAndAudit = randomUUID();
      await db.query("INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, $3)", [themeAndAudit, tenant.id, `Hub ${themeAndAudit}`]);
      await db.query(insertPermissionSql, [tenant.id, themeAndAudit, "admin.manage_theme", "edit"]);
      await db.query(insertPermissionSql, [tenant.id, themeAndAudit, "admin.view_audit_logs", "view"]);
      const { rows: both } = await db.query<{ v: string | null }>("SELECT public.rbp_hub_access_violation($1, $2) AS v", [tenant.id, themeAndAudit]);
      expect(both[0].v).toBe("admin.view_audit_logs:view");
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("safeguard 5: tenant isolation on the RBP tables (D63)", () => {
  it("reads nothing of another tenant, in any of the five tables", async () => {
    await as(tenant.admin, tenant.id, async (client) => {
      for (const table of ["permission_roles", "permission_groups", "role_permissions", "role_grants", "group_members"]) {
        const { rows } = await client.query(`SELECT 1 FROM public.${table} WHERE tenant_id = $1`, [other.id]);
        expect(rows, table).toEqual([]);
      }
    });
  });

  it("writes nothing into another tenant: inserts are refused, updates find no row", async () => {
    await as(tenant.admin, tenant.id, async (client) => {
      expect(await errorOf(client, "INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, 'Ajeno')", [randomUUID(), other.id])).toMatchObject({
        code: "42501",
      });
      expect(await errorOf(client, insertPermissionSql, [other.id, other.employeeRoleId, "ec.view_own_profile", "view"])).not.toBeNull();
      expect(await errorOf(client, insertGrantSql, [other.id, other.employeeRoleId, other.managerGroupId, "self"])).not.toBeNull();
      expect(await errorOf(client, insertMemberSql, [other.id, other.adminGroupId, tenant.admin.userId])).not.toBeNull();
      // Mixing tenants: this tenant's role granted to the other tenant's group.
      expect(await errorOf(client, insertGrantSql, [tenant.id, tenant.employeeRoleId, other.employeeGroupId, "self"])).not.toBeNull();
      for (const [table, id] of [
        ["permission_roles", other.employeeRoleId],
        ["permission_groups", other.employeeGroupId],
      ] as const) {
        const { rowCount } = await client.query(`UPDATE public.${table} SET deleted_at = now() WHERE id = $1`, [id]);
        expect(rowCount, table).toBe(0);
      }
      const { rowCount } = await client.query("UPDATE public.group_members SET deleted_at = now() WHERE tenant_id = $1", [other.id]);
      expect(rowCount).toBe(0);
    });
  });

  it("counts administrators per tenant: another tenant's do not keep this one's", async () => {
    const t = await world.createTenant();
    const client = await appClient();
    await begin(client, t.admin, t.id);
    await client.query("UPDATE public.group_members SET deleted_at = now() WHERE user_id = $1", [t.admin.userId]);
    expect(await commitError(client)).toMatchObject({ message: "rbp.last_admin" });
    expect(await adminCount(other.id)).toBe(1);
  });
});

describe("safeguard 7: a role or group in use is not deactivated (D63)", () => {
  let t: TestTenant;

  beforeAll(async () => {
    t = await world.createTenant();
  });

  /** A role and a group of their own, with no grant between them. */
  async function unused(client: pg.Client) {
    const roleId = await insertRole(client, t.id);
    const groupId = randomUUID();
    await client.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, $3)", [groupId, t.id, `G ${groupId.slice(0, 8)}`]);
    return { roleId, groupId };
  }

  const deactivate = (client: pg.Client, table: "permission_roles" | "permission_groups", id: string) =>
    errorOf(client, `UPDATE public.${table} SET deleted_at = now() WHERE id = $1`, [id]);

  it("refuses while a live grant names it, and lets it go once the grant is revoked", async () => {
    await as(t.admin, t.id, async (client) => {
      const { roleId, groupId } = await unused(client);
      await client.query(insertGrantSql, [t.id, roleId, groupId, "self"]);
      expect(await deactivate(client, "permission_roles", roleId)).toMatchObject({ code: "P0001", message: "rbp.in_use.grant" });
      expect(await deactivate(client, "permission_groups", groupId)).toMatchObject({ message: "rbp.in_use.grant" });
      await client.query("UPDATE public.role_grants SET deleted_at = now() WHERE role_id = $1", [roleId]);
      expect(await deactivate(client, "permission_roles", roleId)).toBeNull();
      expect(await deactivate(client, "permission_groups", groupId)).toBeNull();
    });
  });

  /** A definition with one step for `roleId` and a contributor for `groupId`, as the platform. */
  async function definition(roleId: string, groupId: string, status: "draft" | "published" | "retired") {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type)
       VALUES ($1, $2, 1, 'En uso', 'ec_personal_information') RETURNING id`,
      [t.id, `in-use-${randomUUID().slice(0, 8)}`],
    );
    const definitionId = rows[0].id;
    const { rows: step } = await db.query<{ id: string }>(
      `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id)
       VALUES ($1, $2, 1, 'rbp_role', $3) RETURNING id`,
      [t.id, definitionId, roleId],
    );
    await db.query(
      `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, group_id)
       VALUES ($1, $2, 'contributor', 'dynamic_group', $3)`,
      [t.id, step[0].id, groupId],
    );
    if (status !== "draft") {
      await db.query("UPDATE public.workflow_definitions SET status = 'published', published_at = now() WHERE id = $1", [definitionId]);
    }
    return definitionId;
  }

  async function committedUnused() {
    const client = await appClient();
    await begin(client, t.admin, t.id);
    const ids = await unused(client);
    expect(await commitError(client)).toBeNull();
    return ids;
  }

  it("refuses while a draft or published definition's step or participant names it", async () => {
    for (const status of ["draft", "published"] as const) {
      const { roleId, groupId } = await committedUnused();
      await definition(roleId, groupId, status);
      await as(t.admin, t.id, async (client) => {
        expect(await deactivate(client, "permission_roles", roleId), status).toMatchObject({ message: "rbp.in_use.workflow" });
        expect(await deactivate(client, "permission_groups", groupId), status).toMatchObject({ message: "rbp.in_use.workflow" });
      });
    }
  });

  it("refuses while a retired definition still has an open request, and not once it closes", async () => {
    const { roleId, groupId } = await committedUnused();
    const definitionId = await definition(roleId, groupId, "published");
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id)
       VALUES ($1, $2, 'ec_personal_information', $3, $4, $4) RETURNING id`,
      [t.id, definitionId, randomUUID(), t.employee.userId],
    );
    await db.query("UPDATE public.workflow_definitions SET status = 'retired', retired_at = now() WHERE id = $1", [definitionId]);
    for (const status of ["pending", "sent_back"]) {
      await db.query("UPDATE public.workflow_requests SET status = $2 WHERE id = $1", [rows[0].id, status]);
      await as(t.admin, t.id, async (client) => {
        expect(await deactivate(client, "permission_roles", roleId), status).toMatchObject({ message: "rbp.in_use.request" });
        expect(await deactivate(client, "permission_groups", groupId), status).toMatchObject({ message: "rbp.in_use.request" });
      });
    }
    await db.query("UPDATE public.workflow_requests SET status = 'cancelled', completed_at = now() WHERE id = $1", [rows[0].id]);
    await as(t.admin, t.id, async (client) => {
      expect(await deactivate(client, "permission_roles", roleId)).toBeNull();
      expect(await deactivate(client, "permission_groups", groupId)).toBeNull();
    });
  });

  it("never deactivates «Todos los empleados»", async () => {
    await db.query("UPDATE public.permission_groups SET is_system = true WHERE id = $1", [t.managerGroupId]);
    await as(t.admin, t.id, async (client) => {
      await client.query("UPDATE public.role_grants SET deleted_at = now() WHERE granted_group_id = $1", [t.managerGroupId]);
      expect(await deactivate(client, "permission_groups", t.managerGroupId)).toMatchObject({ message: "rbp.system_group_frozen" });
    });
  });
});
