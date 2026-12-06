import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D63, Phase 11 PR 2a: soft delete on the five RBP tables, against the local
 * database. The database writes deleted_at (now()) and deleted_by (the
 * session's person); a row goes from live to deleted once and never back;
 * the unique indexes count live rows only, so a deleted name, grant or
 * membership can be added again; and an ON CONFLICT that does not name the
 * partial index's predicate fails with 42P10.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;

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

interface Rows {
  roleId: string;
  groupId: string;
  permissionId: string;
  grantId: string;
  memberId: string;
}

/** One live row in each table, written as prisma_app. */
async function createRows(): Promise<Rows> {
  const rows: Rows = {
    roleId: randomUUID(),
    groupId: randomUUID(),
    permissionId: randomUUID(),
    grantId: randomUUID(),
    memberId: randomUUID(),
  };
  const name = `Baja ${rows.roleId.slice(0, 8)}`;
  await app.query("INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, $3)", [rows.roleId, tenant.id, name]);
  await app.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, $3)", [rows.groupId, tenant.id, name]);
  await app.query(
    "INSERT INTO public.role_permissions (id, tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, 'ec.view_own_profile', 'view')",
    [rows.permissionId, tenant.id, rows.roleId],
  );
  await app.query(
    "INSERT INTO public.role_grants (id, tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, $4, 'self')",
    [rows.grantId, tenant.id, rows.roleId, rows.groupId],
  );
  await app.query("INSERT INTO public.group_members (id, tenant_id, group_id, user_id) VALUES ($1, $2, $3, $4)", [
    rows.memberId,
    tenant.id,
    rows.groupId,
    tenant.employee.userId,
  ]);
  return rows;
}

/** Children first: a role or group in use by a live grant is not deactivated (D63, safeguard 7). */
const TABLE_ROW: Record<string, keyof Rows> = {
  group_members: "memberId",
  role_grants: "grantId",
  role_permissions: "permissionId",
  permission_roles: "roleId",
  permission_groups: "groupId",
};

describe("soft delete on the RBP tables (D63, PR 2a)", () => {
  it("lets prisma_app delete a row in each table, with RETURNING; the database writes the time and the person", async () => {
    await asAdmin(async () => {
      const rows = await createRows();
      for (const [table, key] of Object.entries(TABLE_ROW)) {
        const { rows: deleted } = await app.query<{ deleted_at: Date; deleted_by: string; stale: boolean }>(
          `UPDATE public.${table} SET deleted_at = '2000-01-01' WHERE id = $1
           RETURNING deleted_at, deleted_by, deleted_at < now() - interval '1 minute' AS stale`,
          [rows[key]],
        );
        expect(deleted, table).toHaveLength(1);
        expect(deleted[0].stale, `${table}: the database sets the time`).toBe(false);
        expect(deleted[0].deleted_by, `${table}: the session's person`).toBe(tenant.admin.userId);
      }
    });
  });

  it("never brings a row back, never moves its time and never takes deleted_by from the writer", async () => {
    await asAdmin(async () => {
      const rows = await createRows();
      await app.query("UPDATE public.role_grants SET deleted_at = now() WHERE id = $1", [rows.grantId]);
      await app.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [rows.roleId]);
      expect(await codeOf(app, "UPDATE public.permission_roles SET deleted_at = NULL WHERE id = $1", [rows.roleId])).toBe("42501");
      expect(
        await codeOf(app, "UPDATE public.permission_roles SET deleted_at = now() + interval '1 day' WHERE id = $1", [rows.roleId]),
      ).toBe("42501");
      // prisma_app has no column grant on deleted_by.
      expect(
        await codeOf(app, "UPDATE public.permission_groups SET deleted_by = $2 WHERE id = $1", [rows.groupId, tenant.admin.userId]),
      ).toBe("42501");
    });

    // Not even the superuser connection writes it, nor a row that arrives deleted.
    await db.query("BEGIN");
    try {
      const rows = { role: randomUUID() };
      await db.query("INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, $3)", [rows.role, tenant.id, `S ${rows.role}`]);
      expect(
        await codeOf(db, "UPDATE public.permission_roles SET deleted_by = $2 WHERE id = $1", [rows.role, tenant.admin.userId]),
      ).toBe("42501");
      expect(
        await codeOf(db, "INSERT INTO public.permission_roles (id, tenant_id, name, deleted_at) VALUES ($1, $2, 'Ya borrado', now())", [
          randomUUID(),
          tenant.id,
        ]),
      ).toBe("42501");
      const { rows: deleted } = await db.query<{ deleted_by: string | null }>(
        "UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1 RETURNING deleted_by",
        [rows.role],
      );
      expect(deleted, "no person in a migration's session").toEqual([{ deleted_by: null }]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("counts live rows only in the unique indexes: a deleted name, grant or membership can be added again", async () => {
    await asAdmin(async () => {
      const rows = await createRows();
      const { rows: named } = await app.query<{ name: string }>("SELECT name FROM public.permission_roles WHERE id = $1", [rows.roleId]);
      const name = named[0].name;
      expect(
        await codeOf(app, "INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, $3)", [randomUUID(), tenant.id, name]),
      ).toBe("23505");
      expect(
        await codeOf(app, "INSERT INTO public.group_members (id, tenant_id, group_id, user_id) VALUES ($1, $2, $3, $4)", [
          randomUUID(),
          tenant.id,
          rows.groupId,
          tenant.employee.userId,
        ]),
      ).toBe("23505");

      // A deleted membership, grant or permission can be added again to the live role and group.
      await app.query("UPDATE public.group_members SET deleted_at = now() WHERE id = $1", [rows.memberId]);
      await app.query("UPDATE public.role_grants SET deleted_at = now() WHERE id = $1", [rows.grantId]);
      await app.query("UPDATE public.role_permissions SET deleted_at = now() WHERE id = $1", [rows.permissionId]);
      await app.query("INSERT INTO public.group_members (id, tenant_id, group_id, user_id) VALUES ($1, $2, $3, $4)", [
        randomUUID(),
        tenant.id,
        rows.groupId,
        tenant.employee.userId,
      ]);
      const grantAgain = randomUUID();
      await app.query(
        "INSERT INTO public.role_grants (id, tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, $4, 'self')",
        [grantAgain, tenant.id, rows.roleId, rows.groupId],
      );
      await app.query(
        "INSERT INTO public.role_permissions (id, tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, 'ec.view_own_profile', 'view')",
        [randomUUID(), tenant.id, rows.roleId],
      );

      // A deleted role's name can be taken again (its grant goes first, safeguard 7).
      await app.query("UPDATE public.role_grants SET deleted_at = now() WHERE id = $1", [grantAgain]);
      await app.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [rows.roleId]);
      await app.query("INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, $3)", [randomUUID(), tenant.id, name]);
      // The deleted role itself takes nothing more (safeguard 1).
      expect(
        await codeOf(
          app,
          "INSERT INTO public.role_grants (id, tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, $4, 'self')",
          [randomUUID(), tenant.id, rows.roleId, rows.groupId],
        ),
      ).toBe("P0001");
    });
  });

  it("fails with 42P10 when an ON CONFLICT does not name the partial index's predicate, and works when it does", async () => {
    await db.query("BEGIN");
    try {
      const target = [tenant.id, tenant.employeeGroupId, tenant.employee.userId];
      const insert = "INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)";
      expect(await codeOf(db, `${insert} ON CONFLICT (group_id, user_id) DO NOTHING`, target)).toBe("42P10");
      expect(await codeOf(db, `${insert} ON CONFLICT (group_id, user_id) WHERE deleted_at IS NULL DO NOTHING`, target)).toBeNull();
    } finally {
      await db.query("ROLLBACK");
    }
  });
});
