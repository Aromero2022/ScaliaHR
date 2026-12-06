import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { integrationEnv } from "./helpers/env";

/**
 * D64, Phase 11 PR 3a: the two backfills of existing tenants. Tests build
 * their tenants after the migrations ran, so each test rebuilds the state
 * before them inside a transaction that is rolled back, and runs the
 * migration's own block (between its backfill markers).
 */

const env = integrationEnv();
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const block = (file: string): string => {
  const sql = readFileSync(path.join(REPO, "supabase/migrations", file), "utf8");
  return sql.slice(sql.indexOf("-- backfill:begin"), sql.indexOf("-- backfill:end"));
};
const MODULES_BACKFILL = block("20261209000200_d64_tenant_modules.sql");
const KEY_BACKFILL = block("20261209000400_d64_manage_modules_key.sql");

const FLAGS = [
  "is_ec_active", "is_pmgm_active", "is_sdm_active", "is_rcm_active", "is_lms_active", "is_onb_active",
  "is_comp_active", "is_wfa_active", "is_wfp_active", "is_tme_active", "is_tih_active", "is_pos_mgmt_active",
] as const;
type Flag = (typeof FLAGS)[number];
type Flags = Record<Flag, boolean>;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();

afterAll(async () => {
  await db.end();
});

/**
 * A tenant as it was before 20261209000200: flags written directly, no
 * tenant_modules row. Only inside the test's transaction, with the guard and
 * the EC row's trigger off, as before the migration.
 */
async function legacyTenant(on: readonly Flag[]): Promise<string> {
  const id = randomUUID();
  await db.query("ALTER TABLE public.tenants DISABLE TRIGGER tenants_module_flags_guard, DISABLE TRIGGER tenants_add_base_module");
  const placeholders = FLAGS.map((_, i) => `$${i + 3}`).join(", ");
  await db.query(`INSERT INTO public.tenants (id, name, slug, ${FLAGS.join(", ")}) VALUES ($1, 'Backfill', $2, ${placeholders})`, [
    id,
    `it-d64-${id.slice(0, 8)}`,
    ...FLAGS.map((f) => on.includes(f)),
  ]);
  await db.query("ALTER TABLE public.tenants ENABLE TRIGGER tenants_module_flags_guard, ENABLE TRIGGER tenants_add_base_module");
  return id;
}

async function flags(id: string): Promise<Flags> {
  const { rows } = await db.query<Flags>(`SELECT ${FLAGS.join(", ")} FROM public.tenants WHERE id = $1`, [id]);
  return rows[0];
}

async function modules(id: string): Promise<string[]> {
  const { rows } = await db.query<{ m: string }>(
    "SELECT module::text || ':' || licensed || ':' || enabled AS m FROM public.tenant_modules WHERE tenant_id = $1 ORDER BY module::text",
    [id],
  );
  return rows.map((r) => r.m);
}

describe("the tenant_modules backfill (D64)", () => {
  it("licenses and switches on every module a tenant had on, EC always, and changes no effective value", async () => {
    expect(MODULES_BACKFILL).toContain("INSERT INTO public.tenant_modules");
    await db.query("BEGIN");
    try {
      const seeded = await legacyTenant(["is_ec_active", "is_pmgm_active", "is_sdm_active", "is_tih_active", "is_pos_mgmt_active"]);
      const all = await legacyTenant(FLAGS);
      const base = await legacyTenant(["is_ec_active"]);
      const before = { seeded: await flags(seeded), all: await flags(all), base: await flags(base) };
      expect(await modules(seeded)).toEqual([]);

      await db.query(MODULES_BACKFILL);
      await db.query(MODULES_BACKFILL); // idempotent

      expect({ seeded: await flags(seeded), all: await flags(all), base: await flags(base) }).toEqual(before);
      expect(await modules(seeded)).toEqual(["ec:true:true", "pmgm:true:true", "pos_mgmt:true:true", "sdm:true:true", "tih:true:true"]);
      expect(await modules(all)).toHaveLength(12);
      expect(await modules(base)).toEqual(["ec:true:true"]);
      for (const id of [seeded, all, base]) {
        const { rows } = await db.query<{ e: string[] }>("SELECT public.tenant_modules_effective($1)::text[] AS e", [id]);
        const f = await flags(id);
        expect(rows[0].e.map((m) => `is_${m}_active`).sort()).toEqual(FLAGS.filter((k) => f[k]).sort());
      }
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("stops the migration when a tenant has EC off, instead of turning it on", async () => {
    await db.query("BEGIN");
    try {
      const off = await legacyTenant(["is_pmgm_active"]);
      await expect(db.query(MODULES_BACKFILL)).rejects.toThrow(new RegExp(`EC is the base module.*${off}`));
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("the admin.manage_modules backfill (D64)", () => {
  it("gives edit once to the live admin roles named Owner and HR Administrator, and to no other", async () => {
    expect(KEY_BACKFILL).toContain("admin.manage_modules");
    await db.query("BEGIN");
    try {
      const id = randomUUID();
      await db.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Backfill', $2)", [id, `it-d64k-${id.slice(0, 8)}`]);
      const role = async (name: string, isAdmin: boolean, deleted = false): Promise<string> => {
        const { rows } = await db.query<{ id: string }>(
          "INSERT INTO public.permission_roles (tenant_id, name, is_admin_role) VALUES ($1, $2, $3) RETURNING id",
          [id, name, isAdmin],
        );
        if (deleted) await db.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [rows[0].id]);
        return rows[0].id;
      };
      const deletedHr = await role("HR Administrator", true, true);
      const owner = await role("Owner", true);
      const hr = await role("HR Administrator", true);
      const others = [await role("Owner (copy)", true), await role("Manager", false), deletedHr];

      await db.query(KEY_BACKFILL);
      await db.query(KEY_BACKFILL); // idempotent

      const { rows } = await db.query<{ role_id: string; action: string }>(
        `SELECT role_id::text, action::text FROM public.role_permissions
         WHERE tenant_id = $1 AND permission_key = 'admin.manage_modules' AND deleted_at IS NULL ORDER BY role_id`,
        [id],
      );
      expect(rows).toEqual([owner, hr].sort().map((role_id) => ({ role_id, action: "edit" })));
      for (const other of others) expect(rows.some((r) => r.role_id === other)).toBe(false);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});
