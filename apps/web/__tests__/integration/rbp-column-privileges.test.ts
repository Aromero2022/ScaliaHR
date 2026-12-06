import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D63, Phase 11 PR 2a: INSERT and UPDATE on the five RBP tables are granted
 * by column, to prisma_app only. anon and authenticated keep their reads and
 * write nothing; prisma_app writes the columns D63 allows and nothing else
 * (is_admin_role, tenant_id, the ids, role_id and group_id on the link
 * tables). The writes go through a real prisma_app session with the
 * request's claims, as the app does, an UPDATE … RETURNING included.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;

const TABLES = [
  "group_members",
  "permission_group_criteria",
  "permission_groups",
  "permission_roles",
  "role_grants",
  "role_permissions",
] as const;

/** What prisma_app may write, by table and privilege (columns sorted). */
const EXPECTED: Record<(typeof TABLES)[number], { INSERT: string[]; UPDATE: string[] }> = {
  // D63 PR 2b: source is written only by the database (the refresh), so it has no grant.
  group_members: { INSERT: ["group_id", "id", "tenant_id", "user_id"], UPDATE: ["deleted_at"] },
  permission_group_criteria: {
    INSERT: ["department_id", "group_id", "has_direct_reports", "id", "legal_entity_id", "location_id", "position_id", "tenant_id"],
    UPDATE: ["deleted_at"],
  },
  // D63 PR 2b: kind, which a trigger fixes once the group has a grant, a member or a criterion.
  permission_groups: {
    INSERT: ["description", "id", "kind", "name", "tenant_id", "updated_at"],
    UPDATE: ["deleted_at", "description", "kind", "name", "updated_at"],
  },
  permission_roles: {
    INSERT: ["description", "id", "name", "tenant_id", "updated_at"],
    UPDATE: ["deleted_at", "description", "name", "updated_at"],
  },
  role_grants: {
    INSERT: ["granted_group_id", "id", "role_id", "target_group_id", "target_population", "tenant_id", "updated_at"],
    UPDATE: ["deleted_at"],
  },
  role_permissions: { INSERT: ["action", "field_key", "id", "permission_key", "role_id", "tenant_id"], UPDATE: ["deleted_at"] },
};

beforeAll(async () => {
  tenant = await world.createTenant();
});

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await db.end();
});

/** Runs `body` as prisma_app for the tenant's administrator, and always rolls back. */
async function asAdmin(body: () => Promise<void>): Promise<void> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: tenant.admin.authId, tenant_id: tenant.id, role: "authenticated" }),
    ]);
    await body();
  } finally {
    await app.query("ROLLBACK");
  }
}

/**
 * The SQLSTATE of `sql`, run inside a savepoint so the transaction goes on.
 * A refusal for want of the privilege reads "42501"; a row the policies
 * refuse is 42501 too, so its message tells them apart ("42501 rls").
 */
async function codeOf(sql: string, params: unknown[] = []): Promise<string | null> {
  await app.query("SAVEPOINT s");
  try {
    await app.query(sql, params);
    await app.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await app.query("ROLLBACK TO SAVEPOINT s");
    const { code, message } = error as { code?: string; message?: string };
    if (code === "42501" && !String(message).startsWith("permission denied for table")) return "42501 rls";
    return code ?? "unknown";
  }
}

describe("privileges by column on the RBP tables (D63, PR 2a)", () => {
  it("lists exactly the INSERT and UPDATE columns D63 allows, for prisma_app only", async () => {
    const { rows } = await db.query<{ table_name: string; grantee: string; privilege_type: string; column_name: string }>(
      `SELECT table_name, grantee, privilege_type, column_name
         FROM information_schema.column_privileges
        WHERE table_schema = 'public' AND table_name = ANY($1)
          AND grantee IN ('anon', 'authenticated', 'prisma_app')
          AND privilege_type IN ('INSERT', 'UPDATE')
        ORDER BY 1, 2, 3, 4`,
      [[...TABLES]],
    );
    expect(rows.filter((row) => row.grantee !== "prisma_app")).toEqual([]);
    for (const table of TABLES) {
      for (const privilege of ["INSERT", "UPDATE"] as const) {
        const columns = rows
          .filter((row) => row.table_name === table && row.privilege_type === privilege)
          .map((row) => row.column_name)
          .sort();
        expect(columns, `${table} ${privilege}`).toEqual(EXPECTED[table][privilege]);
      }
    }
    const { rows: tableLevel } = await db.query(
      `SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name = ANY($1)
          AND grantee IN ('anon', 'authenticated', 'prisma_app') AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE')`,
      [[...TABLES]],
    );
    expect(tableLevel).toEqual([]);
  });

  it("lets prisma_app write the allowed columns, an UPDATE … RETURNING included, and refuses the rest", async () => {
    await asAdmin(async () => {
      const roleId = randomUUID();
      const { rows: created } = await app.query<{ name: string }>(
        "INSERT INTO public.permission_roles (id, tenant_id, name, description) VALUES ($1, $2, 'Por columna', 'd') RETURNING name",
        [roleId, tenant.id],
      );
      expect(created).toEqual([{ name: "Por columna" }]);
      const { rows: renamed } = await app.query<{ name: string }>(
        "UPDATE public.permission_roles SET name = 'Renombrado', updated_at = now() WHERE id = $1 RETURNING name",
        [roleId],
      );
      expect(renamed).toEqual([{ name: "Renombrado" }]);

      expect(
        await codeOf(
          "INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, 'Admin', true)",
          [randomUUID(), tenant.id],
        ),
      ).toBe("42501");
      expect(await codeOf("UPDATE public.permission_roles SET is_admin_role = true WHERE id = $1", [roleId])).toBe("42501");
      // Each refused column with a value that differs from the row's: no privilege, whatever the policies would say.
      expect(await codeOf("UPDATE public.permission_roles SET tenant_id = $2 WHERE id = $1", [roleId, randomUUID()])).toBe("42501");
      expect(await codeOf("UPDATE public.permission_roles SET id = $2 WHERE id = $1", [roleId, randomUUID()])).toBe("42501");

      const permissionId = randomUUID();
      await app.query(
        "INSERT INTO public.role_permissions (id, tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, 'ec.view_own_profile', 'view')",
        [permissionId, tenant.id, roleId],
      );
      expect(
        await codeOf("UPDATE public.role_permissions SET permission_key = 'admin.manage_roles' WHERE id = $1", [permissionId]),
      ).toBe("42501");
      expect(await codeOf("UPDATE public.role_permissions SET role_id = $2 WHERE id = $1", [permissionId, tenant.adminRoleId])).toBe("42501");
      expect(await codeOf("UPDATE public.role_permissions SET action = 'edit' WHERE id = $1", [permissionId])).toBe("42501");
      expect(await codeOf("UPDATE public.role_permissions SET field_key = 'base_salary' WHERE id = $1", [permissionId])).toBe("42501");
      expect(await codeOf("UPDATE public.role_permissions SET tenant_id = $2 WHERE id = $1", [permissionId, randomUUID()])).toBe("42501");

      const grantId = randomUUID();
      await app.query(
        "INSERT INTO public.role_grants (id, tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, $4, 'self')",
        [grantId, tenant.id, roleId, tenant.employeeGroupId],
      );
      expect(await codeOf("UPDATE public.role_grants SET target_population = 'all' WHERE id = $1", [grantId])).toBe("42501");
      expect(await codeOf("UPDATE public.role_grants SET granted_group_id = $2 WHERE id = $1", [grantId, tenant.adminGroupId])).toBe(
        "42501",
      );
      expect(await codeOf("UPDATE public.role_grants SET role_id = $2 WHERE id = $1", [grantId, tenant.adminRoleId])).toBe("42501");
      expect(await codeOf("UPDATE public.role_grants SET tenant_id = $2 WHERE id = $1", [grantId, randomUUID()])).toBe("42501");

      const memberId = randomUUID();
      await app.query("INSERT INTO public.group_members (id, tenant_id, group_id, user_id) VALUES ($1, $2, $3, $4)", [
        memberId,
        tenant.id,
        tenant.adminGroupId,
        tenant.employee.userId,
      ]);
      expect(
        await codeOf("UPDATE public.group_members SET user_id = $2 WHERE id = $1", [memberId, tenant.manager.userId]),
      ).toBe("42501");
      expect(
        await codeOf("UPDATE public.group_members SET group_id = $2 WHERE id = $1", [memberId, tenant.employeeGroupId]),
      ).toBe("42501");
      expect(await codeOf("UPDATE public.group_members SET tenant_id = $2 WHERE id = $1", [memberId, randomUUID()])).toBe("42501");

      const groupId = randomUUID();
      await app.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'Por columna')", [groupId, tenant.id]);
      expect(
        await codeOf("INSERT INTO public.permission_groups (id, tenant_id, name, is_system) VALUES ($1, $2, 'Sistema', true)", [
          randomUUID(),
          tenant.id,
        ]),
      ).toBe("42501");
      expect(await codeOf("UPDATE public.permission_groups SET is_system = true WHERE id = $1", [groupId])).toBe("42501");
      expect(await codeOf("UPDATE public.permission_groups SET tenant_id = $2 WHERE id = $1", [groupId, randomUUID()])).toBe("42501");
      // No DELETE on any of the five: rows only go by soft delete.
      for (const [table, id] of [
        ["group_members", memberId],
        ["role_grants", grantId],
        ["role_permissions", permissionId],
        ["permission_roles", roleId],
        ["permission_groups", groupId],
      ] as const) {
        expect(await codeOf(`DELETE FROM public.${table} WHERE id = $1`, [id]), `${table} DELETE`).toBe("42501");
      }

      // The soft delete of each, through UPDATE … RETURNING: deleted_by is set by the database.
      for (const [table, id] of [
        ["group_members", memberId],
        ["role_grants", grantId],
        ["role_permissions", permissionId],
        ["permission_roles", roleId],
        ["permission_groups", groupId],
      ] as const) {
        const { rows } = await app.query<{ by: string | null }>(
          `UPDATE public.${table} SET deleted_at = now() WHERE id = $1 RETURNING deleted_by AS by`,
          [id],
        );
        expect(rows, `${table} soft delete`).toEqual([{ by: tenant.admin.userId }]);
      }
    });
  });

  it("refuses every write through the Data API, even to the tenant's administrator", async () => {
    const client = tenant.admin.client;
    const inserted = await client
      .from("permission_roles")
      .insert({ id: randomUUID(), tenant_id: tenant.id, name: "Por la API" });
    expect(inserted.error?.code).toBe("42501");
    const updated = await client.from("permission_roles").update({ name: "Por la API" }).eq("id", tenant.employeeRoleId);
    expect(updated.error?.code).toBe("42501");
    const member = await client
      .from("group_members")
      .insert({ tenant_id: tenant.id, group_id: tenant.adminGroupId, user_id: tenant.employee.userId });
    expect(member.error?.code).toBe("42501");
    const grant = await client
      .from("role_grants")
      .insert({ tenant_id: tenant.id, role_id: tenant.adminRoleId, granted_group_id: tenant.employeeGroupId, target_population: "all" });
    expect(grant.error?.code).toBe("42501");
  });
});
