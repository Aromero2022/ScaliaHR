import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D68 (Phase 11, PR 6a): the two migrations' own backfills and proofs, run
 * again against every tenant of the local database, inside a transaction that
 * is rolled back.
 *
 * - 20261222000100: every live Owner and HR Administrator role, and every live
 *   role with admin.manage_config (edit), gets admin.manage_company_settings
 *   (edit); a deleted role and a role without either get nothing; the proof
 *   fails when a role misses the key.
 * - 20261222000200: every tenant gets the platform rows it lacks, with the
 *   platform's defaults, and keeps the values it had; the proof fails when a
 *   tenant lacks a row, a stored value breaks the guard's rule, another write
 *   policy appears, or a role of the app holds a write it should not.
 */

const env = integrationEnv();
const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");

function sections(file: string, proofMarker: string): { backfill: string; proof: string } {
  const sql = readFileSync(path.join(MIGRATIONS, file), "utf-8");
  const match = /-- backfill:begin\n([\s\S]*?)-- backfill:end/.exec(sql);
  if (!match) throw new Error(`${file}: the backfill markers are gone`);
  const start = sql.indexOf(proofMarker);
  if (start < 0) throw new Error(`${file}: the proof section is gone`);
  return { backfill: match[1], proof: sql.slice(start) };
}

const KEY = sections("20261222000100_d68_company_settings_key.sql", "-- ─── The proof");
const CONTRACT = sections("20261222000200_d68_company_settings_contract.sql", "-- ─── 4. The proof");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
/** A custom role that manages the configuration (admin.manage_config, edit) and was made before the key. */
let legacyRoleId: string;
/** A custom role with the Admin Center and another admin key. */
let withoutRoleId: string;
/** A deleted role that held admin.manage_config (edit). */
let deletedRoleId: string;

/** A connection of its own per transaction: what it changes is rolled back with it. */
async function inRolledBack(fn: (tx: pg.Client) => Promise<void>): Promise<void> {
  const tx = new pg.Client({ connectionString: env.dbUrl });
  await tx.connect();
  await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  try {
    await fn(tx);
  } finally {
    await tx.query("ROLLBACK");
    await tx.end();
  }
}

async function failure(tx: pg.Client, sql: string): Promise<string | null> {
  await tx.query("SAVEPOINT s");
  try {
    await tx.query(sql);
    await tx.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await tx.query("ROLLBACK TO SAVEPOINT s");
    return (error as Error).message;
  }
}

beforeAll(async () => {
  a = await world.createTenant();
  const role = async (key: string, action: "view" | "edit") =>
    (await world.createCustomRole(a.id, [["admin_center.access", "view"], [key, action]], "all")).roleId;
  legacyRoleId = await role("admin.manage_config", "edit");
  withoutRoleId = await role("admin.manage_object_config", "edit");
  deletedRoleId = await role("admin.manage_config", "edit");
  await db.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [deletedRoleId]);
  // The tenant admin role of the test world, named as the platform names it.
  await db.query("UPDATE public.permission_roles SET name = 'HR Administrator' WHERE id = $1", [a.adminRoleId]);
}, 120_000);

afterAll(async () => {
  await world.cleanup();
  await db.end();
});

describe("20261222000100: the key and its backfill (D68, PR 6a)", () => {
  it("is in the catalog with view and edit, module platform, category admin, requires_admin_center and not sensitive", async () => {
    const { rows } = await db.query(
      `SELECT action::text AS action, module::text AS module, category, requires_admin_center, sensitive
         FROM public.rbp_permission_catalog WHERE key = 'admin.manage_company_settings' ORDER BY 1`,
    );
    const row = { module: "platform", category: "admin", requires_admin_center: true, sensitive: false };
    expect(rows).toEqual([
      { action: "edit", ...row },
      { action: "view", ...row },
    ]);
  });

  it("before → after: Owner, HR Administrator and every live role with admin.manage_config (edit) get edit, and nobody else gets anything", async () => {
    await inRolledBack(async (tx) => {
      // The state before the migration: no row of the key anywhere.
      await tx.query("DELETE FROM public.role_permissions WHERE permission_key = 'admin.manage_company_settings'");
      await tx.query(KEY.backfill);
      await tx.query(KEY.proof);

      const { rows } = await tx.query<{ role_id: string; name: string; deleted: boolean; config: boolean; levels: string[] | null }>(
        `SELECT pr.id AS role_id, pr.name, pr.deleted_at IS NOT NULL AS deleted,
                EXISTS (SELECT 1 FROM public.role_permissions c WHERE c.role_id = pr.id AND c.permission_key = 'admin.manage_config'
                          AND c.action = 'edit' AND c.deleted_at IS NULL) AS config,
                (SELECT array_agg(rp.action::text ORDER BY rp.action::text) FROM public.role_permissions rp
                  WHERE rp.role_id = pr.id AND rp.permission_key = 'admin.manage_company_settings' AND rp.deleted_at IS NULL) AS levels
           FROM public.permission_roles pr`,
      );
      // The seed's roles and this suite's, at least.
      expect(rows.filter((r) => r.name === "Owner" && !r.deleted).length).toBeGreaterThan(0);
      expect(rows.filter((r) => r.name === "HR Administrator" && !r.deleted).length).toBeGreaterThan(1);
      for (const role of rows) {
        const expected = !role.deleted && (role.config || ["Owner", "HR Administrator"].includes(role.name)) ? ["edit"] : null;
        expect(role.levels, `${role.name} ${role.role_id}`).toEqual(expected);
      }
      const of = (id: string) => rows.find((r) => r.role_id === id)?.levels ?? null;
      expect(of(legacyRoleId)).toEqual(["edit"]);
      expect(of(a.adminRoleId)).toEqual(["edit"]);
      expect(of(withoutRoleId)).toBeNull();
      expect(of(deletedRoleId)).toBeNull();
      expect(of(a.employeeRoleId)).toBeNull();

      // Run twice, it adds nothing.
      const { rowCount } = await tx.query(KEY.backfill);
      expect(rowCount).toBe(0);
    });
  });

  it("the proof fails when a role that manages the configuration misses the key", async () => {
    await inRolledBack(async (tx) => {
      await tx.query("DELETE FROM public.role_permissions WHERE role_id = $1 AND permission_key = 'admin.manage_company_settings'", [legacyRoleId]);
      expect(await failure(tx, KEY.proof)).toMatch(/^D68: roles without admin\.manage_company_settings \(edit\): /);
    });
  });
});

describe("20261222000200: the platform rows and the contract's proof (D68, PR 6a)", () => {
  it("adds the rows a tenant lacks with the platform's defaults, keeps the values it had, and the proof passes", async () => {
    await inRolledBack(async (tx) => {
      // a has its zone and no language; the test world's other tenants have neither.
      await tx.query(
        "INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES ($1, 'platform.timezone', '\"Asia/Tokyo\"')",
        [a.id],
      );
      const { rows: before } = await tx.query<{ n: string }>("SELECT count(*) AS n FROM public.tenants");
      await tx.query(CONTRACT.backfill);
      await tx.query(CONTRACT.proof);
      const { rows } = await tx.query(
        "SELECT key, value_json #>> '{}' AS value FROM public.system_configurations WHERE tenant_id = $1 AND key LIKE 'platform.%' ORDER BY key",
        [a.id],
      );
      expect(rows).toEqual([
        { key: "platform.locale", value: "es" },
        { key: "platform.timezone", value: "Asia/Tokyo" },
      ]);
      const { rows: complete } = await tx.query<{ n: string }>(
        `SELECT count(*) AS n FROM public.tenants t
          WHERE (SELECT count(*) FROM public.system_configurations c WHERE c.tenant_id = t.id AND c.key IN ('platform.timezone', 'platform.locale')) = 2`,
      );
      expect(complete[0].n).toBe(before[0].n);
      const { rowCount } = await tx.query(CONTRACT.backfill);
      expect(rowCount).toBe(0);
    });
  });

  it("the proof fails when a tenant lacks a row, or a stored value breaks the rule", async () => {
    await inRolledBack(async (tx) => {
      await tx.query(CONTRACT.backfill);
      await tx.query("DELETE FROM public.system_configurations WHERE tenant_id = $1 AND key = 'platform.locale'", [a.id]);
      expect(await failure(tx, CONTRACT.proof)).toBe(`D68: tenants without a platform setting: ${a.id} platform.locale`);
    });
    await inRolledBack(async (tx) => {
      await tx.query(CONTRACT.backfill);
      // A value written before the guard (the guard itself is off for this one statement).
      await tx.query("ALTER TABLE public.system_configurations DISABLE TRIGGER system_configurations_guard");
      await tx.query("UPDATE public.system_configurations SET value_json = '\"EST\"' WHERE tenant_id = $1 AND key = 'platform.timezone'", [a.id]);
      await tx.query("ALTER TABLE public.system_configurations ENABLE TRIGGER system_configurations_guard");
      expect(await failure(tx, CONTRACT.proof)).toBe(`D68: stored platform settings the guard refuses: ${a.id} platform.timezone="EST"`);
    });
  });

  it("the proof fails when another write policy appears, or a role of the app gets a write", async () => {
    await inRolledBack(async (tx) => {
      await tx.query(CONTRACT.backfill);
      await tx.query("CREATE POLICY test_insert ON public.system_configurations FOR INSERT TO prisma_app WITH CHECK (true)");
      expect(await failure(tx, CONTRACT.proof)).toBe("D68: other write policies on system_configurations: test_insert INSERT");
    });
    for (const [grant, said] of [
      ["GRANT INSERT ON public.system_configurations TO prisma_app", "prisma_app INSERT"],
      ["GRANT DELETE ON public.system_configurations TO authenticated", "authenticated DELETE"],
      ["GRANT UPDATE (key) ON public.system_configurations TO prisma_app", "prisma_app UPDATE (key)"],
      ["GRANT UPDATE (value_json) ON public.system_configurations TO service_role", "service_role UPDATE (value_json)"],
    ] as const) {
      await inRolledBack(async (tx) => {
        await tx.query(CONTRACT.backfill);
        await tx.query(grant);
        // prisma_app is a member of authenticated: a grant to authenticated is named for both.
        const message = await failure(tx, CONTRACT.proof);
        expect(message, grant).toMatch(/^D68: writes on system_configurations that only the platform may hold: /);
        expect(message, grant).toContain(said);
      });
    }
  });
});
