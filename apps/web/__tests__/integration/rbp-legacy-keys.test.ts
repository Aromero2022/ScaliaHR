import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { integrationEnv } from "./helpers/env";

/**
 * D63, Phase 11 PR 2a: the legacy-keys migration rewrites tih.ontology.view
 * and its kind to the catalog's (tih.ontology, view), in place when the role
 * has no live row for the pair and soft-deleted first when it has one. Tests
 * build their tenants after the migration ran, so this runs the migration's
 * own block (between its legacy markers) against rows written the v1 way,
 * inside a transaction that is rolled back. The catalog's FK refuses legacy
 * keys, so the transaction drops it first when it exists.
 */

const env = integrationEnv();
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const MIGRATION = path.join(REPO, "supabase/migrations/20261207000400_d63_rbp_legacy_keys.sql");
const sql = readFileSync(MIGRATION, "utf8");
const LEGACY = sql.slice(sql.indexOf("-- legacy:begin"), sql.indexOf("-- legacy:end"));

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();

afterAll(async () => {
  await db.end();
});

interface Row {
  key: string;
  live: boolean;
}

async function rows(roleId: string): Promise<Row[]> {
  const { rows: found } = await db.query<Row>(
    `SELECT permission_key || ':' || action AS key, deleted_at IS NULL AS live
     FROM public.role_permissions WHERE role_id = $1 ORDER BY 1, 2`,
    [roleId],
  );
  return found;
}

describe("the legacy-keys migration (D63, PR 2a)", () => {
  it("rewrites each legacy key to its catalog pair, retires a duplicate and leaves other keys alone", async () => {
    expect(LEGACY.length).toBeGreaterThan(0);
    await db.query("BEGIN");
    try {
      await db.query("ALTER TABLE public.role_permissions DROP CONSTRAINT IF EXISTS role_permissions_catalog_fkey");
      const tenantId = randomUUID();
      await db.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Legacy', $2)", [tenantId, `it-lk-${tenantId.slice(0, 8)}`]);
      const { rows: roles } = await db.query<{ id: string }>(
        "INSERT INTO public.permission_roles (tenant_id, name) VALUES ($1, 'HR v1'), ($1, 'Manager v1') RETURNING id",
        [tenantId],
      );
      const [hr, manager] = roles.map((role) => role.id);
      // As 20261023040000 left them: the action guessed from the name, so .edit reads as view.
      await db.query(
        `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES
           ($1, $2, 'tih.ontology.view', 'view'),
           ($1, $2, 'tih.ontology.edit', 'view'),
           ($1, $2, 'tih.employee_skills.view', 'view'),
           ($1, $2, 'tih.employee_skills', 'view'),
           ($1, $3, 'tih.job_requirements.view', 'view'),
           ($1, $3, 'ec.view_org_chart', 'view')`,
        [tenantId, hr, manager],
      );

      await db.query(LEGACY);
      await db.query(LEGACY); // idempotent

      expect(await rows(hr)).toEqual([
        { key: "tih.employee_skills:view", live: false },
        { key: "tih.employee_skills:view", live: true },
        { key: "tih.ontology:edit", live: true },
        { key: "tih.ontology:view", live: true },
      ]);
      expect(await rows(manager)).toEqual([
        { key: "ec.view_org_chart:view", live: true },
        { key: "tih.job_requirements:view", live: true },
      ]);
      const { rows: left } = await db.query("SELECT 1 FROM public.role_permissions WHERE permission_key ~ '^tih\\.[a-z_]+\\.(view|edit)$'");
      expect(left).toEqual([]);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});
