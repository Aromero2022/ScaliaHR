import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D63, Phase 11 PR 2a, Paso 3: the claim rbp_admin comes from the catalog
 * (category = 'admin'), and the hook, the seventh direct reader of the RBP
 * tables, ignores soft-deleted members, grants, permissions, roles and
 * groups. Against the local database, through the hook itself.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;
let holder: TestUser;

beforeAll(async () => {
  tenant = await world.createTenant();
  holder = await world.addMember(tenant.id, "employee");
});

afterAll(async () => {
  await world.cleanup();
  await db.end();
});

/** The rbp_admin claim the hook writes for `user`. */
async function claim(user: TestUser): Promise<boolean> {
  const { rows } = await db.query<{ v: boolean }>(
    `SELECT (public.custom_access_token_hook(
       jsonb_build_object('user_id', $1::text, 'claims', jsonb_build_object('sub', $1::text))
     ) -> 'claims' ->> 'rbp_admin')::boolean AS v`,
    [user.authId],
  );
  return rows[0].v;
}

/** Inside a rolled-back transaction: `holder` gets a role holding only `key`:`action`, granted to a group of theirs. */
async function holding<T>(key: string, action: string, body: (ids: { roleId: string; groupId: string }) => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    const { rows: role } = await db.query<{ id: string }>(
      "INSERT INTO public.permission_roles (tenant_id, name) VALUES ($1, 'Solo una clave') RETURNING id",
      [tenant.id],
    );
    const { rows: group } = await db.query<{ id: string }>(
      "INSERT INTO public.permission_groups (tenant_id, name) VALUES ($1, 'Solo una persona') RETURNING id",
      [tenant.id],
    );
    const ids = { roleId: role[0].id, groupId: group[0].id };
    await db.query("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, $4)", [
      tenant.id,
      ids.roleId,
      key,
      action,
    ]);
    await db.query("INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'self')", [
      tenant.id,
      ids.roleId,
      ids.groupId,
    ]);
    await db.query("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [tenant.id, ids.groupId, holder.userId]);
    return await body(ids);
  } finally {
    await db.query("ROLLBACK");
  }
}

describe("rbp_admin from the catalog (D63, PR 2a, Paso 3)", () => {
  it("is false for a person with no administrator key", async () => {
    expect(await claim(holder)).toBe(false);
    expect(await claim(tenant.employee)).toBe(false);
    expect(await claim(tenant.admin)).toBe(true);
  });

  it("is turned on by every administrator key of the catalog, and by no user key", async () => {
    const { rows } = await db.query<{ key: string; action: string; category: string }>(
      "SELECT key, action::text, category FROM public.rbp_permission_catalog ORDER BY key, action",
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const on = await holding(row.key, row.action, () => claim(holder));
      expect(on, `${row.key}:${row.action} (${row.category})`).toBe(row.category === "admin");
    }
  });

  it("is turned off when the member, grant, permission, role or group is soft-deleted", async () => {
    const deletions: Record<string, (ids: { roleId: string; groupId: string }) => [string, unknown[]]> = {
      member: (ids) => ["UPDATE public.group_members SET deleted_at = now() WHERE group_id = $1", [ids.groupId]],
      grant: (ids) => ["UPDATE public.role_grants SET deleted_at = now() WHERE role_id = $1", [ids.roleId]],
      permission: (ids) => ["UPDATE public.role_permissions SET deleted_at = now() WHERE role_id = $1", [ids.roleId]],
      role: (ids) => ["UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [ids.roleId]],
      group: (ids) => ["UPDATE public.permission_groups SET deleted_at = now() WHERE id = $1", [ids.groupId]],
    };
    for (const [what, statement] of Object.entries(deletions)) {
      const [before, after] = await holding("admin.manage_roles", "edit", async (ids) => {
        const b = await claim(holder);
        const [sql, params] = statement(ids);
        await db.query(sql, params);
        return [b, await claim(holder)];
      });
      expect(before, what).toBe(true);
      expect(after, what).toBe(false);
    }
  });

  it("keeps the hook's EXECUTE for supabase_auth_admin only, and the helper's for nobody but its owner", async () => {
    const { rows } = await db.query<{ rolname: string; hook: boolean; helper: boolean }>(
      `SELECT r.rolname,
              has_function_privilege(r.rolname, 'public.custom_access_token_hook(jsonb)', 'EXECUTE') AS hook,
              has_function_privilege(r.rolname, 'public.rbp_holds_admin_permission(uuid, uuid)', 'EXECUTE') AS helper
         FROM pg_roles r WHERE r.rolname IN ('anon', 'authenticated', 'service_role', 'prisma_app', 'supabase_auth_admin')
        ORDER BY 1`,
    );
    expect(rows).toEqual([
      { rolname: "anon", hook: false, helper: false },
      { rolname: "authenticated", hook: false, helper: false },
      { rolname: "prisma_app", hook: false, helper: false },
      { rolname: "service_role", hook: false, helper: false },
      { rolname: "supabase_auth_admin", hook: true, helper: false },
    ]);
  });
});
