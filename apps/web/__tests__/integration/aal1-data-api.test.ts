import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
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

beforeAll(async () => {
  tenant = await world.createTenant();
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
});
