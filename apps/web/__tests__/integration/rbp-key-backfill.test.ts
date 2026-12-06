import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { integrationEnv } from "./helpers/env";

/**
 * D63, Phase 11 PR 2c: the keys migration seeds ec.manage_compensation,
 * admin.view_user_permissions and admin.manage_permission_groups (and Owner's
 * admin.manage_tenant) to the Owner and HR Administrator roles of tenants that
 * already exist. Tests build their tenants after the migration ran, so this
 * runs the migration's own block (between its backfill markers) against
 * tenants that lack the keys, inside a transaction that is rolled back.
 */

const env = integrationEnv();
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const MIGRATION = path.join(REPO, "supabase/migrations/20261206000500_d63_rbp_keys_and_aal2_claim.sql");
const sql = readFileSync(MIGRATION, "utf8");
const BACKFILL = sql.slice(sql.indexOf("-- backfill:begin"), sql.indexOf("-- backfill:end"));

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const warnings: string[] = [];
db.on("notice", (notice) => {
  if (notice.severity === "WARNING") warnings.push(notice.message ?? "");
});

afterAll(async () => {
  await db.end();
});

async function tenant(): Promise<string> {
  const id = randomUUID();
  await db.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Backfill', $2)", [id, `it-bf-${id.slice(0, 8)}`]);
  return id;
}

async function role(tenantId: string, name: string, isAdmin: boolean): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "INSERT INTO public.permission_roles (tenant_id, name, is_admin_role) VALUES ($1, $2, $3) RETURNING id",
    [tenantId, name, isAdmin],
  );
  return rows[0].id;
}

async function keys(roleId: string): Promise<string[]> {
  const { rows } = await db.query<{ k: string }>(
    "SELECT permission_key || ':' || action AS k FROM public.role_permissions WHERE role_id = $1",
    [roleId],
  );
  return rows.map((row) => row.k).sort();
}

describe("the keys migration's backfill (D63, PR 2c)", () => {
  it("adds the keys once to the admin roles named Owner and HR Administrator, nothing to a custom role of the same name, and warns of a tenant without them", async () => {
    expect(BACKFILL.length).toBeGreaterThan(0);
    await db.query("BEGIN");
    try {
      const existing = await tenant();
      const owner = await role(existing, "Owner", true);
      const hr = await role(existing, "HR Administrator", true);
      const manager = await role(existing, "Manager", false);
      await db.query(
        "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin_center.access', 'view')",
        [existing, owner],
      );

      const impostor = await tenant();
      const fakeOwner = await role(impostor, "Owner", false);

      await db.query(BACKFILL);
      await db.query(BACKFILL); // idempotent

      expect(await keys(owner)).toEqual([
        "admin.manage_permission_groups:edit",
        "admin.manage_tenant:edit",
        "admin.view_user_permissions:view",
        "admin_center.access:view",
        "ec.manage_compensation:edit",
      ]);
      expect(await keys(hr)).toEqual([
        "admin.manage_permission_groups:edit",
        "admin.view_user_permissions:view",
        "ec.manage_compensation:edit",
      ]);
      expect(await keys(manager)).toEqual([]);
      expect(await keys(fakeOwner)).toEqual([]);

      expect(warnings.length).toBe(2);
      for (const warning of warnings) {
        expect(warning).toContain(impostor);
        expect(warning).not.toContain(existing);
      }
    } finally {
      await db.query("ROLLBACK");
    }
  });
});
