import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, claimsOf, type TestTenant } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6b-1, item 5 and decision 17) against the local database:
 * a password alone reads nothing of the tenant through the Data API when MFA is
 * required of the person. The hook writes no tenant_id in that AAL1 token, so
 * every table answers without the tenant's rows: an administrator under either
 * MFA value, and an employee under «everyone». After the TOTP step the same
 * person reads as today.
 *
 * Every table of public is swept, so a table added later is covered too. What
 * the token still sees is only the person's own membership, keyed by auth.uid()
 * (D21: the tenant switcher reads it), never a row of another person.
 *
 * PR 6b-2 (item 4): so does a token whose change of password is pending, by a
 * reason or by expiry; it updates no row either, and the SECURITY DEFINER
 * functions a session may call (they run past RLS) answer it nothing of the
 * tenant (20261224000300).
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;
let tables: { name: string; tenantScoped: boolean }[];

/**
 * Rows of this tenant the client reads, by table (a table it may not read at all
 * counts as none). Only the key column is asked for: users grants SELECT by
 * column (D47), so `*` would be refused whatever the token.
 */
async function sweep(client: SupabaseClient, tenantId: string): Promise<Record<string, number>> {
  const read: Record<string, number> = {};
  for (const { name, tenantScoped } of tables) {
    if (!tenantScoped && name !== "tenants") continue;
    const query = name === "tenants" ? client.from(name).select("id").eq("id", tenantId) : client.from(name).select("tenant_id").eq("tenant_id", tenantId);
    const { data, error } = await query.limit(1000);
    if (error) {
      // No grant on the table or its key column: nothing read either way.
      expect(error.code, `${name}: ${error.message}`).toBe("42501");
      continue;
    }
    if (data.length > 0) read[name] = data.length;
  }
  return read;
}

/**
 * Rows of this tenant the client updates, by table, over every table whose
 * tenant_id authenticated may update. The update sets tenant_id to the value it
 * has, so a row it reaches changes nothing; a table it may not update counts as
 * none.
 */
async function sweepUpdates(client: SupabaseClient, tenantId: string): Promise<Record<string, number>> {
  const updated: Record<string, number> = {};
  for (const name of updatable) {
    const { data, error } = await client.from(name).update({ tenant_id: tenantId }).eq("tenant_id", tenantId).select("tenant_id");
    if (error) {
      expect(error.code, `${name}: ${error.message}`).toBe("42501");
      continue;
    }
    if (data.length > 0) updated[name] = data.length;
  }
  return updated;
}

let updatable: string[];

beforeAll(async () => {
  tenant = await world.createTenant();
  const { rows: writable } = await db.query<{ name: string }>(
    `SELECT c.relname::text AS name FROM pg_class c
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND has_column_privilege('authenticated', c.oid, a.attnum, 'UPDATE')
      ORDER BY 1`,
  );
  updatable = writable.map((r) => r.name);
  const { rows } = await db.query<{ name: string; tenant_scoped: boolean }>(
    `SELECT c.relname::text AS name,
            EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped) AS tenant_scoped
       FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm') AND NOT c.relispartition
      ORDER BY 1`,
  );
  tables = rows.map((r) => ({ name: r.name, tenantScoped: r.tenant_scoped }));
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
  }
});

describe("a password alone reads nothing of the tenant (decision 17)", () => {
  it("sweeps every table of public", () => {
    expect(tables.length).toBeGreaterThan(60);
    expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(["users", "tenants", "audit_logs", "tenant_login_policies"]));
  });

  it("an administrator's AAL1 token under «admins» reads only their own membership", async () => {
    const aal1 = world.clientFor(await world.signInAal1(tenant.admin.email));
    expect(await sweep(aal1, tenant.id)).toEqual({ user_tenant_memberships: 1 });
  });

  it("the same administrator at AAL2 reads the tenant as today", async () => {
    const aal2 = world.clientFor(await world.signIn(tenant.admin.email));
    const read = await sweep(aal2, tenant.id);
    expect(read.tenants).toBe(1);
    expect(read.users).toBeGreaterThanOrEqual(3);
    expect(read.tenant_modules).toBeGreaterThanOrEqual(1);
  });

  it("under «everyone» an employee's AAL1 token reads only their own membership, and the TOTP step gives the tenant back", async () => {
    await db.query("UPDATE public.tenant_login_policies SET mfa_required_for = 'everyone' WHERE tenant_id = $1", [tenant.id]);
    try {
      const aal1 = world.clientFor(await world.signInAal1(tenant.employee.email));
      expect(await sweep(aal1, tenant.id)).toEqual({ user_tenant_memberships: 1 });

      const aal2 = world.clientFor(await world.signIn(tenant.employee.email));
      const read = await sweep(aal2, tenant.id);
      expect(read.tenants).toBe(1);
      expect(read.users).toBeGreaterThanOrEqual(1);
    } finally {
      await db.query("UPDATE public.tenant_login_policies SET mfa_required_for = 'admins' WHERE tenant_id = $1", [tenant.id]);
    }
  });

  it("under «admins» an employee's AAL1 token keeps reading as today", async () => {
    const aal1 = world.clientFor(await world.signInAal1(tenant.employee.email));
    const read = await sweep(aal1, tenant.id);
    expect(read.tenants).toBe(1);
    expect(read.users).toBeGreaterThanOrEqual(1);
  });
});

describe("a pending password change reads nothing of the tenant (6b-2, item 4)", () => {
  it.each(["policy", "requested"])(
    "the token of a person whose change is pending (reason %s) reads only their own membership, at AAL1 and at AAL2",
    async (reason) => {
      const { employee, admin } = tenant;
      await db.query(
        `INSERT INTO public.account_security_states (user_id, tenant_id, must_change_password, must_change_reason)
         VALUES ($1, $3, true, $4), ($2, $3, true, $4)`,
        [employee.userId, admin.userId, tenant.id, reason],
      );
      try {
        const employeeToken = await world.signInAal1(employee.email);
        expect(claimsOf(employeeToken)).toMatchObject({ tenant_id: "", password_change_required: true });
        expect(await sweep(world.clientFor(employeeToken), tenant.id)).toEqual({ user_tenant_memberships: 1 });
        expect(await sweepUpdates(world.clientFor(employeeToken), tenant.id)).toEqual({});
        // The MFA step does not open the tenant while the change is pending.
        const adminToken = await world.signIn(admin.email);
        expect(claimsOf(adminToken)).toMatchObject({ aal: "aal2", tenant_id: "", password_change_required: true });
        expect(await sweep(world.clientFor(adminToken), tenant.id)).toEqual({ user_tenant_memberships: 1 });
      } finally {
        await db.query("DELETE FROM public.account_security_states WHERE user_id IN ($1, $2)", [employee.userId, admin.userId]);
      }
      // Once the change is no longer pending, the next token reads as today.
      const read = await sweep(world.clientFor(await world.signInAal1(employee.email)), tenant.id);
      expect(read.tenants).toBe(1);
      expect(read.users).toBeGreaterThanOrEqual(1);
    },
  );

  it("an expired password (no state row, expiry counted from policy_started_at) reads and updates nothing of the tenant", async () => {
    const { employee } = tenant;
    // The trigger sets policy_started_at to now() when expiry is turned on: skipped for this one statement.
    await db.query("BEGIN");
    try {
      await db.query("SET LOCAL session_replication_role = replica");
      await db.query(
        `UPDATE public.tenant_login_policies SET password_max_age_days = 30, policy_started_at = now() - interval '31 days'
          WHERE tenant_id = $1`,
        [tenant.id],
      );
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
    try {
      const token = await world.signInAal1(employee.email);
      expect(claimsOf(token)).toMatchObject({ tenant_id: "", app_role: "employee", password_change_required: true });
      expect(await sweep(world.clientFor(token), tenant.id)).toEqual({ user_tenant_memberships: 1 });
      expect(await sweepUpdates(world.clientFor(token), tenant.id)).toEqual({});
    } finally {
      // Off again (the trigger clears policy_started_at).
      await db.query("UPDATE public.tenant_login_policies SET password_max_age_days = NULL WHERE tenant_id = $1", [tenant.id]);
    }
    expect(claimsOf(await world.signInAal1(employee.email))).toMatchObject({ tenant_id: tenant.id, password_change_required: false });
  });
});

describe("the SECURITY DEFINER functions a session may call (6b-2, item 4, 20261224000300)", () => {
  it("are these, and each that finds the caller by auth_uid takes the tenant from the token", async () => {
    const { rows } = await db.query<{ name: string; by_auth_uid: boolean; token_tenant: boolean }>(
      `SELECT p.proname::text AS name, p.prosrc ~ 'auth_uid' AS by_auth_uid, p.prosrc ~ 'requesting_tenant_id\\(\\)' AS token_tenant
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
        ORDER BY 1`,
    );
    // A function added to this list is reviewed here: it runs past RLS.
    expect(rows.map((r) => r.name)).toEqual([
      "anonymize_user",
      "directory_entries",
      "export_user_data",
      "get_direct_reports",
      "insert_effective_record",
      "is_tenant_admin",
      "mdf_records_in_use",
      "picklist_values_in_use",
      "rbp_has_permission",
      "rbp_module_write_active",
      "rbp_visible_user_ids",
      "set_manager_assessment",
      "talent_scores",
      "upsert_self_assessment",
      "workflow_my_request_ids",
      "workflow_published_codes",
      "workflow_stalled_requests",
      "write_audit_log",
    ]);
    expect(rows.filter((r) => r.by_auth_uid && !r.token_tenant).map((r) => r.name)).toEqual([]);
  });

  it("answer a token without a tenant nothing: a pending change and the MFA step (decision 17)", async () => {
    const { employee, manager, admin } = tenant;
    const today = new Date().toISOString().slice(0, 10);
    await db.query(
      `INSERT INTO public.account_security_states (user_id, tenant_id, must_change_password, must_change_reason)
       VALUES ($1, $3, true, 'requested'), ($2, $3, true, 'requested')`,
      [employee.userId, manager.userId, tenant.id],
    );
    try {
      const pending = world.clientFor(await world.signInAal1(employee.email));
      const step = world.clientFor(await world.signInAal1(admin.email));
      for (const [client, self] of [
        [pending, employee],
        [step, admin],
      ] as const) {
        expect((await client.rpc("export_user_data", { p_user_id: self.userId })).error?.message).toBe("Caller not found");
        expect((await client.rpc("effective_record_at", { p_table: "ec_compensation", p_user_id: employee.userId, p_date: today })).error?.code).toBe(
          "42501",
        );
      }
      const pendingManager = world.clientFor(await world.signInAal1(manager.email));
      expect(
        (await pendingManager.rpc("set_manager_assessment", { p_user_id: employee.userId, p_skill_id: randomUUID(), p_level: 3 })).error?.message,
      ).toBe("User not found");
      expect((await pendingManager.rpc("get_direct_reports")).data ?? []).toEqual([]);
    } finally {
      await db.query("DELETE FROM public.account_security_states WHERE user_id IN ($1, $2)", [employee.userId, manager.userId]);
    }

    // The same people's next tokens reach past the caller's lookup.
    const exported = await world.clientFor(await world.signInAal1(employee.email)).rpc("export_user_data", { p_user_id: employee.userId });
    expect(exported.error).toBeNull();
    expect((exported.data as { user: { id: string } }).user.id).toBe(employee.userId);
    const assessed = await world
      .clientFor(await world.signInAal1(manager.email))
      .rpc("set_manager_assessment", { p_user_id: employee.userId, p_skill_id: randomUUID(), p_level: 3 });
    expect(assessed.error?.message).not.toBe("User not found");
  });
});
