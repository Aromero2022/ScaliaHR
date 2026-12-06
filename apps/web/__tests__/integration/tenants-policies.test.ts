import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { integrationEnv } from "./helpers/env";
import { claimsOf, TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * tenants: members read their own tenant; only a holder of admin.manage_tenant
 * (edit) updates it (D63, PR 2c: RBP, not the app_role owner), and only
 * descriptive fields (name, domain); module flags are platform-controlled and
 * not writable by any authenticated role; nobody inserts or deletes.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let tenant: TestTenant;
let otherTenant: TestTenant;
let owner: TestUser;
let rbpAdmin: TestUser;
let ownerByRoleOnly: TestUser;
let tenantManager: TestUser;

async function tenantRow(id: string) {
  const { rows } = await db.query<{ name: string; slug: string; is_lms_active: boolean }>(
    "SELECT name, slug, is_lms_active FROM public.tenants WHERE id = $1",
    [id],
  );
  return rows[0];
}

beforeAll(async () => {
  tenant = await world.createTenant();
  otherTenant = await world.createTenant();
  owner = await world.addMember(tenant.id, "owner");
  // An RBP administrator (administrator keys over everyone) without admin.manage_tenant;
  // the world's admin role holds it since D63's safeguard 3 keeps one per tenant.
  rbpAdmin = await world.addMember(tenant.id, "employee");
  const adminWithoutTenant = await world.createCustomRole(
    tenant.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_roles", "edit"],
      ["admin.view_audit_logs", "view"],
    ],
    "all",
  );
  await world.grantRoleTo(tenant.id, adminWithoutTenant, rbpAdmin.userId);
  // D63 (PR 2c): the owner updates the tenant through admin.manage_tenant (edit),
  // as the seed's Owner role holds it; the app_role owner alone does not.
  const ownerRole = await world.createCustomRole(tenant.id, [["admin.manage_tenant", "edit"]], "all");
  await world.grantRoleTo(tenant.id, ownerRole, owner.userId);
  ownerByRoleOnly = await world.addMember(tenant.id, "owner");
  // An employee by app_role who holds the key: RBP decides, not the app_role.
  tenantManager = await world.addMember(tenant.id, "employee");
  await world.grantRoleTo(tenant.id, ownerRole, tenantManager.userId);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
  }
});

describe("tenants — read", () => {
  it("members, admins and the owner read their own tenant only", async () => {
    for (const user of [tenant.employee, tenant.admin, owner]) {
      const { data, error } = await user.client.from("tenants").select("id");
      expect(error).toBeNull();
      expect((data ?? []).map((r) => r.id)).toEqual([tenant.id]);
    }
  });

  it("anon reads no tenant", async () => {
    const { data, error } = await world.anon.from("tenants").select("id");
    expect(error !== null || (data ?? []).length === 0).toBe(true);
  });
});

describe("tenants — update", () => {
  it("the owner token carries app_role owner", () => {
    expect(claimsOf(owner.token).app_role).toBe("owner");
  });

  it("the owner updates the name of their tenant", async () => {
    const { error } = await owner.client
      .from("tenants")
      .update({ name: "Renamed by owner" })
      .eq("id", tenant.id);
    expect(error).toBeNull();
    const after = await tenantRow(tenant.id);
    expect(after.name).toBe("Renamed by owner");
  });

  it("the owner cannot change module flags (licensing is platform-controlled)", async () => {
    const before = await tenantRow(tenant.id);
    const { error } = await owner.client
      .from("tenants")
      .update({ is_lms_active: !before.is_lms_active })
      .eq("id", tenant.id);
    expect(error?.code).toBe("42501");
    const after = await tenantRow(tenant.id);
    expect(after.is_lms_active).toBe(before.is_lms_active);
  });

  it("an employee by app_role who holds admin.manage_tenant (edit) updates the name (D63)", async () => {
    const { error } = await tenantManager.client
      .from("tenants")
      .update({ name: "Renamed by key" })
      .eq("id", tenant.id);
    expect(error).toBeNull();
    expect((await tenantRow(tenant.id)).name).toBe("Renamed by key");
  });

  it("members, RBP admins without admin.manage_tenant and an owner by app_role alone cannot change the name", async () => {
    const before = await tenantRow(tenant.id);
    for (const user of [tenant.employee, tenant.manager, rbpAdmin, ownerByRoleOnly]) {
      const { error } = await user.client
        .from("tenants")
        .update({ name: "Hijacked" })
        .eq("id", tenant.id);
      if (error) expect(error.code).toBe("42501");
    }
    expect(await tenantRow(tenant.id)).toEqual(before);
  });

  it("the owner cannot change identifying columns", async () => {
    const before = await tenantRow(tenant.id);
    const { error } = await owner.client.from("tenants").update({ slug: "stolen-slug" }).eq("id", tenant.id);
    expect(error?.code).toBe("42501");
    expect(await tenantRow(tenant.id)).toEqual(before);
  });

  it("the owner cannot update another tenant", async () => {
    const before = await tenantRow(otherTenant.id);
    const { error } = await owner.client.from("tenants").update({ name: "Cross-tenant" }).eq("id", otherTenant.id);
    if (error) expect(error.code).toBe("42501");
    expect(await tenantRow(otherTenant.id)).toEqual(before);
  });
});

describe("tenants — insert and delete", () => {
  it("authenticated users cannot create tenants", async () => {
    const id = randomUUID();
    for (const user of [owner, tenant.admin]) {
      const { error } = await user.client.from("tenants").insert({ id, name: "Rogue", slug: `rogue-${id.slice(0, 8)}` });
      expect(error?.code).toBe("42501");
    }
    const { rows } = await db.query("SELECT 1 FROM public.tenants WHERE id = $1", [id]);
    expect(rows).toEqual([]);
  });

  it("authenticated users cannot delete their tenant", async () => {
    for (const user of [owner, tenant.admin]) {
      const { error } = await user.client.from("tenants").delete().eq("id", tenant.id);
      // D46: authenticated holds no DELETE privilege.
      expect(error?.code).toBe("42501");
    }
    expect(await tenantRow(tenant.id)).toBeDefined();
  });

  it("no FOR ALL policy remains on tenants", async () => {
    const { rows } = await db.query(
      "SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'tenants' AND cmd = 'ALL'",
    );
    expect(rows).toEqual([]);
  });
});
