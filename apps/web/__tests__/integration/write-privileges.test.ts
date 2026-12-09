import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5a) — no member of a tenant writes what their RBP
 * permissions do not allow, even straight through the Data API. Read from the
 * catalog, so a later migration that opens a write fails here:
 * - anon holds no INSERT or UPDATE on any table of public;
 * - where authenticated holds INSERT or UPDATE (table or column), that command
 *   has a RESTRICTIVE policy that says who may write, not only D64's module
 *   gate, unless the table is on JUSTIFIED below with its reason;
 * - the default privileges of postgres (the owner of our migrations) give
 *   INSERT and UPDATE on new tables to none of anon, authenticated and
 *   prisma_app.
 * Then an employee without permissions tries every closed write for real.
 */

const MODULE_GATE_ONLY = String.raw`^\( SELECT rbp_module_write_active\('[a-z]+'::tenant_module\) AS rbp_module_write_active\)$`;

const FINDINGS = `
  WITH grants AS (
    SELECT table_name AS t, grantee AS r, privilege_type AS p
    FROM information_schema.table_privileges
    WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated', 'PUBLIC')
      AND privilege_type IN ('INSERT', 'UPDATE')
    UNION
    SELECT table_name, grantee, privilege_type
    FROM information_schema.column_privileges
    WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated', 'PUBLIC')
      AND privilege_type IN ('INSERT', 'UPDATE')
  )
  SELECT DISTINCT g.t AS relation, g.r AS role, g.p AS command
  FROM grants g
  WHERE g.r <> 'authenticated'
     OR NOT EXISTS (
       SELECT 1 FROM pg_policies pp
       WHERE pp.schemaname = 'public' AND pp.tablename = g.t
         AND pp.permissive = 'RESTRICTIVE'
         AND pp.cmd IN (g.p, 'ALL')
         AND pp.roles && ARRAY['public', 'authenticated']::name[]
         AND coalesce(pp.with_check, pp.qual) !~ $1)
  ORDER BY 1, 2, 3`;

const DEFAULT_WRITES = `
  SELECT a.grantee::regrole::text AS role, a.privilege_type AS privilege
  FROM pg_default_acl d
  LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
  CROSS JOIN LATERAL aclexplode(d.defaclacl) a
  WHERE pg_get_userbyid(d.defaclrole) = 'postgres'
    AND (n.nspname = 'public' OR d.defaclnamespace = 0)
    AND d.defaclobjtype = 'r'
    AND a.privilege_type IN ('INSERT', 'UPDATE')
    AND a.grantee IN ('anon'::regrole, 'authenticated'::regrole, 'prisma_app'::regrole)
  ORDER BY 1, 2`;

type Finding = { relation: string; role: string; command: string };

/**
 * Tables that may give authenticated INSERT or UPDATE without a RESTRICTIVE
 * policy of their own. Each entry needs its reason; empty since PR 5a.
 */
const JUSTIFIED: ReadonlyArray<{ relation: string; command: "INSERT" | "UPDATE"; reason: string }> = [];

/** The tables of the Known Risk, plus D66's decision 1. */
const CATALOGS = [
  "departments",
  "job_families",
  "job_roles",
  "job_classifications",
  "positions",
  "legal_entities",
  "business_units",
  "locations",
  "object_definitions",
  "business_rules",
  "lms_tenant_map",
  "lms_user_map",
] as const;

const PERMISSION_DENIED = "42501";

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;
let other: TestTenant;

/** One row per catalog in `tenant`, written as the platform, so an UPDATE has a target. */
const rowIds = new Map<string, string>();

beforeAll(async () => {
  tenant = await world.createTenant();
  other = await world.createTenant();
  const t = tenant.id;
  const id = () => randomUUID();
  const insert = async (table: string, sql: string, params: unknown[]) => {
    const rowId = id();
    await db.query(sql, [rowId, t, ...params]);
    rowIds.set(table, rowId);
  };
  await insert("legal_entities", "INSERT INTO public.legal_entities (id, tenant_id, code, name) VALUES ($1, $2, 'LE-5A', 'Entidad')", []);
  await insert("business_units", "INSERT INTO public.business_units (id, tenant_id, code, name, legal_entity_id) VALUES ($1, $2, 'BU-5A', 'Unidad', $3)", [rowIds.get("legal_entities")]);
  await insert("locations", "INSERT INTO public.locations (id, tenant_id, code, name) VALUES ($1, $2, 'LOC-5A', 'Ubicación')", []);
  await insert("departments", "INSERT INTO public.departments (id, tenant_id, name) VALUES ($1, $2, 'Depto 5a')", []);
  await insert("job_families", "INSERT INTO public.job_families (id, tenant_id, family_code, name) VALUES ($1, $2, 'JF-5A', 'Familia')", []);
  await insert("job_roles", "INSERT INTO public.job_roles (id, tenant_id, role_code, name, job_family_id) VALUES ($1, $2, 'JR-5A', 'Rol', $3)", [rowIds.get("job_families")]);
  await insert("job_classifications", "INSERT INTO public.job_classifications (id, tenant_id, job_code, title, job_role_id) VALUES ($1, $2, 'JC-5A', 'Clasificación', $3)", [rowIds.get("job_roles")]);
  await insert("positions", "INSERT INTO public.positions (id, tenant_id, position_code, title) VALUES ($1, $2, 'POS-5A', 'Posición')", []);
  await insert("object_definitions", "INSERT INTO public.object_definitions (id, tenant_id, code, label) VALUES ($1, $2, 'OD-5A', 'Objeto')", []);
  await insert("business_rules", "INSERT INTO public.business_rules (id, tenant_id, rule_id, base_object, trigger_event) VALUES ($1, $2, 'BR-5A', 'x', 'onSave')", []);
  await insert("lms_tenant_map", "INSERT INTO public.lms_tenant_map (id, tenant_id, moodle_category_id, moodle_cohort_id) VALUES ($1, $2, 1, 1)", []);
  await insert("lms_user_map", "INSERT INTO public.lms_user_map (id, tenant_id, user_id, moodle_user_id) VALUES ($1, $2, $3, 1)", [tenant.employee.userId]);
});

afterAll(async () => {
  try {
    for (const table of [...CATALOGS].reverse()) {
      const rowId = rowIds.get(table);
      if (rowId) await db.query(`DELETE FROM public.${table} WHERE id = $1`, [rowId]);
    }
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

/** The user's token claims, as the Server Actions set them for prisma_app. */
function claimsOf(user: TestUser): string {
  const claims = JSON.parse(Buffer.from(user.token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
  return JSON.stringify({ ...claims, aal: "aal2" });
}

/** Runs `fn` as prisma_app with the user's claims, in a transaction that is rolled back. */
async function asApp<T>(user: TestUser, fn: () => Promise<T>): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user)]);
    return await fn();
  } finally {
    await app.query("ROLLBACK");
  }
}

describe("writes in public are closed to whoever the RBP does not allow (D66, PR 5a)", () => {
  it("the catalog: no INSERT or UPDATE for anon, and none for authenticated without a RESTRICTIVE policy", async () => {
    const { rows } = await db.query<Finding>(FINDINGS, [MODULE_GATE_ONLY]);
    const unjustified = rows.filter(
      (row) => !(row.role === "authenticated" && JUSTIFIED.some((j) => j.relation === row.relation && j.command === row.command)),
    );
    expect(unjustified).toEqual([]);
  });

  it("every justified entry carries its reason and is still needed", async () => {
    const { rows } = await db.query<Finding>(FINDINGS, [MODULE_GATE_ONLY]);
    for (const entry of JUSTIFIED) {
      expect(entry.reason.trim().length).toBeGreaterThan(20);
      expect(rows).toContainEqual({ relation: entry.relation, role: "authenticated", command: entry.command });
    }
  });

  it("the default privileges of postgres give no INSERT or UPDATE on new tables", async () => {
    const { rows } = await db.query(DEFAULT_WRITES);
    expect(rows).toEqual([]);
  });

  it("a table created by a later migration starts with no writer but its owner", async () => {
    await db.query("BEGIN");
    try {
      await db.query("CREATE TABLE public.d66_new (id int)");
      const { rows } = await db.query<{ role: string; insert: boolean; update: boolean; select: boolean }>(
        `SELECT r AS role,
                has_table_privilege(r, 'public.d66_new', 'INSERT') AS insert,
                has_table_privilege(r, 'public.d66_new', 'UPDATE') AS update,
                has_table_privilege(r, 'public.d66_new', 'SELECT') AS select
         FROM unnest(ARRAY['anon', 'authenticated', 'prisma_app']) r ORDER BY 1`,
      );
      // SELECT stays (RLS guards the rows); INSERT and UPDATE are named by each migration.
      expect(rows).toEqual([
        { role: "anon", insert: false, update: false, select: true },
        { role: "authenticated", insert: false, update: false, select: true },
        { role: "prisma_app", insert: false, update: false, select: true },
      ]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("negative control: a grant, a module-only gate and a missing default revoke are all reported", async () => {
    await db.query("BEGIN");
    try {
      await db.query("CREATE TABLE public.d66_probe (id int, tenant_id uuid)");
      await db.query("ALTER TABLE public.d66_probe ENABLE ROW LEVEL SECURITY");
      await db.query("GRANT INSERT ON public.d66_probe TO anon");
      await db.query("GRANT INSERT, UPDATE ON public.d66_probe TO authenticated");
      await db.query(
        "CREATE POLICY d66_probe_gate ON public.d66_probe AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK ((SELECT public.rbp_module_write_active('lms'::public.tenant_module)))",
      );
      await db.query(
        "CREATE POLICY d66_probe_who ON public.d66_probe AS RESTRICTIVE FOR UPDATE TO authenticated USING ((SELECT public.rbp_has_permission('admin.manage_config', 'edit'))) WITH CHECK (true)",
      );
      await db.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT UPDATE ON TABLES TO prisma_app");
      const { rows } = await db.query<Finding>(FINDINGS, [MODULE_GATE_ONLY]);
      // The module gate alone does not say who writes; the RBP policy does.
      expect(rows.filter((r) => r.relation === "d66_probe")).toEqual([
        { relation: "d66_probe", role: "anon", command: "INSERT" },
        { relation: "d66_probe", role: "authenticated", command: "INSERT" },
      ]);
      expect((await db.query(DEFAULT_WRITES)).rows).toEqual([{ role: "prisma_app", privilege: "UPDATE" }]);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("an employee without permissions, with their own session (D66, PR 5a)", () => {
  const snapshot = async (userId: string) =>
    (
      await db.query<{ email: string; auth_uid: string | null; status: string; first_name: string }>(
        "SELECT email, auth_uid::text, status::text, first_name FROM public.users WHERE id = $1",
        [userId],
      )
    ).rows[0];

  it("cannot change the email, the auth_uid or the status of a coworker or of themselves", async () => {
    const client = tenant.employee.client;
    for (const target of [tenant.admin.userId, tenant.employee.userId]) {
      const before = await snapshot(target);
      for (const change of [
        { email: "takeover@example.com" },
        { auth_uid: randomUUID() },
        { status: "TERMINATED" },
        { first_name: "Cambiado" },
      ]) {
        const { error } = await client.from("users").update(change).eq("id", target);
        expect(error?.code).toBe(PERMISSION_DENIED);
      }
      expect(await snapshot(target)).toEqual(before);
    }
  });

  it("cannot create a user", async () => {
    const { error } = await tenant.employee.client
      .from("users")
      .insert({ tenant_id: tenant.id, email: `nuevo-${randomUUID()}@example.com`, first_name: "N", last_name: "N" });
    expect(error?.code).toBe(PERMISSION_DENIED);
  });

  it("an administrator cannot write users through the Data API either", async () => {
    const before = await snapshot(tenant.employee.userId);
    const { error } = await tenant.admin.client.from("users").update({ email: "admin-edit@example.com" }).eq("id", tenant.employee.userId);
    expect(error?.code).toBe(PERMISSION_DENIED);
    expect(await snapshot(tenant.employee.userId)).toEqual(before);
  });

  it.each(CATALOGS)("cannot insert into or update %s", async (table) => {
    const client = tenant.employee.client;
    const rowId = rowIds.get(table)!;
    const before = (await db.query(`SELECT * FROM public.${table} WHERE id = $1`, [rowId])).rows[0];

    const inserted = await client.from(table).insert({ tenant_id: tenant.id });
    expect(inserted.error?.code).toBe(PERMISSION_DENIED);
    const updated = await client.from(table).update({ tenant_id: other.id }).eq("id", rowId);
    expect(updated.error?.code).toBe(PERMISSION_DENIED);

    expect((await db.query(`SELECT * FROM public.${table} WHERE id = $1`, [rowId])).rows[0]).toEqual(before);
    const count = await db.query(`SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1`, [tenant.id]);
    expect(count.rows[0].n).toBe(1);
  });

  it("anon writes nothing either", async () => {
    for (const table of ["users", ...CATALOGS]) {
      const { error } = await world.anon.from(table).insert({ tenant_id: tenant.id });
      expect(error?.code).toBe(PERMISSION_DENIED);
    }
  });
});

describe("the catalogs through prisma_app ask the RBP key (D66, PR 5a)", () => {
  const cases = [
    { table: "departments", key: "ec.manage_org_structure", values: "(tenant_id, name) VALUES ($1, 'Nuevo')" },
    { table: "locations", key: "ec.manage_org_structure", values: "(tenant_id, code, name) VALUES ($1, 'L-NEW', 'Nueva')" },
    { table: "job_families", key: "ec.manage_org_structure", values: "(tenant_id, family_code, name) VALUES ($1, 'JF-NEW', 'Nueva')" },
    { table: "positions", key: "ec.manage_positions", values: "(tenant_id, position_code, title) VALUES ($1, 'P-NEW', 'Nueva')" },
  ] as const;

  it.each(cases)("$table: refused without $key, written with it, never in another tenant", async ({ table, key, values }) => {
    const insertSql = `INSERT INTO public.${table} ${values}`;

    // The employee holds no key: RLS refuses.
    await asApp(tenant.employee, async () => {
      await expect(app.query(insertSql, [tenant.id])).rejects.toMatchObject({ code: PERMISSION_DENIED });
    });

    const role = await world.createCustomRole(tenant.id, [[key, "edit"]], "all");
    await world.grantRoleTo(tenant.id, role, tenant.manager.userId);
    try {
      await asApp(tenant.manager, async () => {
        await expect(app.query(insertSql, [tenant.id])).resolves.toMatchObject({ rowCount: 1 });
        const upd = await app.query(`UPDATE public.${table} SET tenant_id = tenant_id WHERE id = $1`, [rowIds.get(table)]);
        expect(upd.rowCount).toBe(1);
        // The key is the tenant's own: another tenant's id is refused.
        await expect(app.query(insertSql, [other.id])).rejects.toMatchObject({ code: PERMISSION_DENIED });
      });
    } finally {
      await db.query("DELETE FROM public.group_members WHERE group_id = $1", [role.groupId]);
    }
  });

  it("users, object_definitions, business_rules and the LMS maps are not writable by prisma_app at all", async () => {
    const { rows } = await db.query<{ t: string; insert: boolean; update: boolean }>(
      `SELECT t, has_table_privilege('prisma_app', 'public.' || t, 'INSERT') AS insert,
              has_table_privilege('prisma_app', 'public.' || t, 'UPDATE') AS update
       FROM unnest(ARRAY['users', 'object_definitions', 'business_rules', 'lms_tenant_map', 'lms_user_map']) t
       WHERE has_table_privilege('prisma_app', 'public.' || t, 'INSERT')
          OR has_table_privilege('prisma_app', 'public.' || t, 'UPDATE')
          OR EXISTS (SELECT 1 FROM information_schema.column_privileges cp
                     WHERE cp.table_schema = 'public' AND cp.table_name = t
                       AND cp.grantee IN ('prisma_app', 'authenticated')
                       AND cp.privilege_type IN ('INSERT', 'UPDATE'))`,
    );
    expect(rows).toEqual([]);
  });
});
