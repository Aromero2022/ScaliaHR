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
 *   has a RESTRICTIVE policy that says who may write: it asks an RBP
 *   permission (rbp_has_permission, rbp_visible_user_ids), pins the person's
 *   own row (`= (SELECT auth.uid())`) or is `false`. D64's module gate alone, `true` or a
 *   tenant check do not count. A table may skip this only from JUSTIFIED below,
 *   with its reason;
 * - the RESTRICTIVE policies of the migration ask the key and action their
 *   Server Action asks (RBP_WRITES), and prisma_app writes only the tables
 *   pinned in PRISMA_APP_WRITES;
 * - the default privileges of postgres (the owner of our migrations) give
 *   INSERT and UPDATE on new tables to none of anon, authenticated and
 *   prisma_app.
 * Then an employee without permissions tries every closed write for real.
 */

/** What makes a RESTRICTIVE write policy say who writes (see the header). */
const SAYS_WHO = String.raw`rbp_has_permission\(|rbp_visible_user_ids\(|= \( SELECT auth\.uid\(\)`;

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
         AND (pp.with_check ~ $1 OR pp.qual ~ $1 OR 'false' IN (pp.with_check, pp.qual)))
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

/**
 * Section 7 of the migration: the RBP key and action of each RESTRICTIVE
 * policy, the ones its Server Action asks. `tenants` has no INSERT policy.
 */
const RBP_WRITES = [
  { table: "admin_tool_favorites", key: "admin_center.access", action: "view", insert: true },
  { table: "arco_requests", key: "arco.manage", action: "view", insert: true },
  { table: "continuous_feedbacks", key: "pmgm.give_feedback", action: "edit", insert: true },
  { table: "employee_skills", key: "tih.employee_skills", action: "edit", insert: true },
  { table: "job_role_skills", key: "tih.job_requirements", action: "edit", insert: true },
  { table: "performance_goals", key: "pmgm.view_own_goals", action: "edit", insert: true },
  { table: "skill_ontology", key: "tih.ontology", action: "edit", insert: true },
  { table: "tenant_rate_limits", key: "admin.manage_config", action: "edit", insert: true },
  { table: "tenants", key: "admin.manage_tenant", action: "edit", insert: false },
] as const;

/**
 * Every table prisma_app may INSERT into or UPDATE (table or column grant).
 * A new entry is a decision: name it here with the migration that grants it.
 * prisma_app is server-only and carries the user's claims, so RLS still
 * decides each write; PR 5a only closed its default privileges.
 */
const PRISMA_APP_WRITES = [
  "admin_tool_favorites", "arco_requests", "business_unit_labels", "business_units", "continuous_feedbacks",
  "department_labels", "departments",
  "ec_compensation", "ec_job_information", "ec_personal_information", "employee_skills",
  // D66 (PR 5c, 20261216000300_d66_event_reasons_object.sql): the event reasons, by column, with ec.manage_event_reasons.
  "event_reason_labels", "event_reasons",
  "group_members",
  // D66 (PR 5d, 20261217000300_d66_job_structures_contract.sql): the job structures' labels, by column, with ec.manage_job_structure.
  "job_classification_labels", "job_classifications", "job_families", "job_family_labels", "job_informations", "job_role_labels",
  "job_role_skills", "job_roles",
  "legal_entities", "legal_entity_labels", "location_labels", "locations",
  // D66 (PR 5e, 20261218000300_d66_mdf_config_versions.sql): a draft of a field configuration, by column, with
  // admin.manage_object_config (edit) and AAL2; publishing is mdf_config_publish's.
  "mdf_config_versions", "mdf_field_config",
  "notification_preferences",
  // D66 (PR 5g, 20261220000100_d66_notification_templates.sql): a draft of a notice text, by column, with
  // admin.manage_notifications (edit) and AAL2; publishing and going back are notification_template_publish's and
  // notification_template_reset's.
  "notification_templates",
  "performance_goals", "permission_group_criteria",
  "permission_groups", "permission_roles", "picklist_labels", "picklist_value_labels", "picklist_values",
  "picklists", "positions", "role_grants", "role_permissions", "skill_ontology",
  // D75 (PR 7a, 20270103000100_d75_stored_files.sql): a stored file's row by column, with AAL2, and deleted_at only
  // to delete it; its author and key are the guard's.
  "stored_files",
  "succession_nominees",
  // D68 (PR 6a, 20261222000200_d68_company_settings_contract.sql): value_json and updated_at only, of
  // platform.timezone and platform.locale only, with admin.manage_company_settings (edit) and AAL2.
  "system_configurations",
  "talent_pool_entries",
  // D68 (PR 6b-3, 20261225000200_d68_login_policy_contract.sql): five columns (the password rules, mfa_required_for
  // and updated_by), with admin.manage_login_policy (edit) and AAL2.
  "tenant_login_policies",
  "tenant_modules", "tenant_rate_limits", "tenants",
  // D18 (PR 7c, 20270104000100_d18_theme_versions.sql): the draft's columns only (the preset, the login opt-in and
  // the three files), with admin.manage_theme (edit) and AAL2; status, version and stamps by the guard and functions.
  // PR 7d (20270105000100_d18_theme_brand.sql) adds the primary and header colors and the font; discarding is
  // theme_discard_draft()'s only.
  "theme_versions",
  // D18 (PR 7h-1, 20270113000100_d18_user_display_preferences.sql): the person's own row, by column.
  "user_display_preferences",
  "user_settings",
  "workflow_definitions", "workflow_step_participants", "workflow_steps",
];

/**
 * The tables of the Known Risk, plus D66's decision 1. object_definitions and
 * business_rules were on it until PR 5b dropped them (asserted below).
 */
const CATALOGS = [
  "departments",
  "job_families",
  "job_roles",
  "job_classifications",
  "positions",
  "legal_entities",
  "business_units",
  "locations",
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

function rowIdOf(table: string): string {
  const rowId = rowIds.get(table);
  if (!rowId) throw new Error(`No fixture row for ${table}`);
  return rowId;
}

beforeAll(async () => {
  tenant = await world.createTenant();
  other = await world.createTenant();
  const t = tenant.id;
  const insert = async (table: string, sql: string, params: unknown[]) => {
    const rowId = randomUUID();
    await db.query(sql, [rowId, t, ...params]);
    rowIds.set(table, rowId);
  };
  await insert("legal_entities", "INSERT INTO public.legal_entities (id, tenant_id, code, name) VALUES ($1, $2, 'LE-5A', 'Entidad')", []);
  await insert("business_units", "INSERT INTO public.business_units (id, tenant_id, code, name, legal_entity_id) VALUES ($1, $2, 'BU-5A', 'Unidad', $3)", [rowIds.get("legal_entities")]);
  await insert("locations", "INSERT INTO public.locations (id, tenant_id, code, name) VALUES ($1, $2, 'LOC-5A', 'Ubicación')", []);
  await insert("departments", "INSERT INTO public.departments (id, tenant_id, code, name) VALUES ($1, $2, 'DEP-5A', 'Depto 5a')", []);
  await insert("job_families", "INSERT INTO public.job_families (id, tenant_id, family_code, name) VALUES ($1, $2, 'JF-5A', 'Familia')", []);
  await insert("job_roles", "INSERT INTO public.job_roles (id, tenant_id, role_code, name, job_family_id) VALUES ($1, $2, 'JR-5A', 'Rol', $3)", [rowIds.get("job_families")]);
  await insert("job_classifications", "INSERT INTO public.job_classifications (id, tenant_id, job_code, title, job_role_id) VALUES ($1, $2, 'JC-5A', 'Clasificación', $3)", [rowIds.get("job_roles")]);
  await insert("positions", "INSERT INTO public.positions (id, tenant_id, position_code, title) VALUES ($1, $2, 'POS-5A', 'Posición')", []);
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
function claimsOf(user: TestUser, aal: "aal1" | "aal2"): string {
  const claims = JSON.parse(Buffer.from(user.token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
  return JSON.stringify({ ...claims, aal });
}

/** Runs `fn` as prisma_app with the user's claims, in a transaction that is rolled back. */
async function asApp<T>(user: TestUser, fn: () => Promise<T>, aal: "aal1" | "aal2" = "aal2"): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user, aal)]);
    return await fn();
  } finally {
    await app.query("ROLLBACK");
  }
}

describe("writes in public are closed to whoever the RBP does not allow (D66, PR 5a)", () => {
  it("the catalog: no INSERT or UPDATE for anon, and none for authenticated without a RESTRICTIVE policy that says who", async () => {
    const { rows } = await db.query<Finding>(FINDINGS, [SAYS_WHO]);
    const unjustified = rows.filter(
      (row) => !(row.role === "authenticated" && JUSTIFIED.some((j) => j.relation === row.relation && j.command === row.command)),
    );
    expect(unjustified).toEqual([]);
  });

  it("every justified entry carries its reason and is still needed", async () => {
    const { rows } = await db.query<Finding>(FINDINGS, [SAYS_WHO]);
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
         FROM unnest(ARRAY['anon', 'authenticated', 'prisma_app', 'service_role']) r ORDER BY 1`,
      );
      // Since D77 the Data API roles start with nothing; prisma_app keeps the default SELECT of
      // 20261023030300_app_roles.sql. INSERT and UPDATE are named by each migration.
      expect(rows).toEqual([
        { role: "anon", insert: false, update: false, select: false },
        { role: "authenticated", insert: false, update: false, select: false },
        { role: "prisma_app", insert: false, update: false, select: true },
        { role: "service_role", insert: false, update: false, select: false },
      ]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("negative control: a grant, a module-only gate, a `true` or tenant-only policy and a missing default revoke are all reported", async () => {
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
        "CREATE POLICY d66_probe_true ON public.d66_probe AS RESTRICTIVE FOR UPDATE TO authenticated USING (true) WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id()))",
      );
      // A second table whose UPDATE does say who: not reported.
      await db.query("CREATE TABLE public.d66_probe_ok (id int)");
      await db.query("GRANT UPDATE ON public.d66_probe_ok TO authenticated");
      await db.query(
        "CREATE POLICY d66_probe_ok_who ON public.d66_probe_ok AS RESTRICTIVE FOR UPDATE TO authenticated USING ((SELECT public.rbp_has_permission('admin.manage_config', 'edit'))) WITH CHECK (true)",
      );
      // Mentioning auth.uid() is not pinning the own row.
      await db.query("CREATE TABLE public.d66_probe_uid (id int)");
      await db.query("GRANT INSERT ON public.d66_probe_uid TO authenticated");
      await db.query(
        "CREATE POLICY d66_probe_uid_any ON public.d66_probe_uid AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK ((SELECT auth.uid()) IS NOT NULL)",
      );
      await db.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT UPDATE ON TABLES TO prisma_app");
      const { rows } = await db.query<Finding>(FINDINGS, [SAYS_WHO]);
      expect(rows.filter((r) => r.relation.startsWith("d66_probe"))).toEqual([
        { relation: "d66_probe", role: "anon", command: "INSERT" },
        { relation: "d66_probe", role: "authenticated", command: "INSERT" },
        { relation: "d66_probe", role: "authenticated", command: "UPDATE" },
        { relation: "d66_probe_uid", role: "authenticated", command: "INSERT" },
      ]);
      expect((await db.query(DEFAULT_WRITES)).rows).toEqual([{ role: "prisma_app", privilege: "UPDATE" }]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("each RESTRICTIVE RBP policy asks the key and action of its Server Action", async () => {
    const { rows } = await db.query<{ table: string; cmd: string; check: string; using: string | null }>(
      `SELECT tablename AS table, cmd, with_check AS check, qual AS using FROM pg_policies
       WHERE schemaname = 'public' AND permissive = 'RESTRICTIVE' AND policyname LIKE '%\\_rbp\\_write\\_%'
       ORDER BY 1, 2`,
    );
    const expected = RBP_WRITES.flatMap(({ table, key, action, insert }) => {
      const asks = `( SELECT rbp_has_permission('${key}'::text, '${action}'::rbp_action) AS rbp_has_permission)`;
      return [
        ...(insert ? [{ table, cmd: "INSERT", check: asks, using: null }] : []),
        { table, cmd: "UPDATE", check: asks, using: asks },
      ];
    });
    expect(rows).toEqual(expected);
  });

  it("prisma_app writes only the tables pinned in PRISMA_APP_WRITES", async () => {
    const { rows } = await db.query<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.table_privileges
       WHERE table_schema = 'public' AND grantee = 'prisma_app' AND privilege_type IN ('INSERT', 'UPDATE')
       UNION
       SELECT table_name FROM information_schema.column_privileges
       WHERE table_schema = 'public' AND grantee = 'prisma_app' AND privilege_type IN ('INSERT', 'UPDATE')
       ORDER BY 1`,
    );
    expect(rows.map((r) => r.t)).toEqual([...PRISMA_APP_WRITES].sort());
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
    const rowId = rowIdOf(table);
    const before = (await db.query(`SELECT * FROM public.${table} WHERE id = $1`, [rowId])).rows[0];

    const inserted = await client.from(table).insert({ tenant_id: tenant.id });
    expect(inserted.error?.code).toBe(PERMISSION_DENIED);
    const updated = await client.from(table).update({ tenant_id: other.id }).eq("id", rowId);
    expect(updated.error?.code).toBe(PERMISSION_DENIED);

    expect((await db.query(`SELECT * FROM public.${table} WHERE id = $1`, [rowId])).rows[0]).toEqual(before);
    const count = await db.query(`SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1`, [tenant.id]);
    expect(count.rows[0].n).toBe(1);
  });

  it("writes only their own user_settings row", async () => {
    const client = tenant.employee.client;
    const settingsOf = async (authId: string) =>
      (await db.query("SELECT active_tenant_id FROM public.user_settings WHERE user_id = $1", [authId])).rows;
    const adminBefore = await settingsOf(tenant.admin.authId);

    const foreign = await client.from("user_settings").update({ active_tenant_id: other.id }).eq("user_id", tenant.admin.authId).select("user_id");
    expect(foreign.error).toBeNull();
    expect(foreign.data).toEqual([]);
    const planted = await client.from("user_settings").insert({ user_id: randomUUID(), active_tenant_id: tenant.id });
    expect(planted.error?.code).toBe(PERMISSION_DENIED);
    expect(await settingsOf(tenant.admin.authId)).toEqual(adminBefore);

    const own = await client.from("user_settings").update({ active_tenant_id: tenant.id }).eq("user_id", tenant.employee.authId).select("user_id");
    expect(own.error).toBeNull();
    expect(own.data).toEqual([{ user_id: tenant.employee.authId }]);
  });

  it("cannot write their own goal without pmgm.view_own_goals (edit), and can with it", async () => {
    const goal = {
      tenant_id: tenant.id,
      user_id: tenant.employee.userId,
      title: "Objetivo 5a",
      period_start: "2026-01-01",
      period_end: "2026-12-31",
    };
    const refused = await tenant.employee.client.from("performance_goals").insert(goal);
    expect(refused.error?.code).toBe(PERMISSION_DENIED);

    const role = await world.createCustomRole(tenant.id, [["pmgm.view_own_goals", "edit"]], "self");
    await world.grantRoleTo(tenant.id, role, tenant.employee.userId);
    try {
      const written = await tenant.employee.client.from("performance_goals").insert(goal).select("id").single();
      expect(written.error).toBeNull();
      await db.query("DELETE FROM public.performance_goals WHERE id = $1", [written.data?.id]);
    } finally {
      await db.query("DELETE FROM public.group_members WHERE group_id = $1", [role.groupId]);
    }
  });

  it("anon writes nothing either", async () => {
    for (const table of ["users", ...CATALOGS]) {
      const { error } = await world.anon.from(table).insert({ tenant_id: tenant.id });
      expect(error?.code).toBe(PERMISSION_DENIED);
    }
  });
});

describe("the catalogs through prisma_app ask the RBP key and AAL2 (D66, PR 5a)", () => {
  const ORG = "ec.manage_org_structure";
  /** D66 (PR 5d): the job structures leave ec.manage_org_structure for their own key. */
  const JOB = "ec.manage_job_structure";
  const cases = [
    // D66 (PR 5b): the four foundation tables are updated by column; the touch sets a column prisma_app may update.
    { table: "departments", key: ORG, values: "(tenant_id, code, name) VALUES ($1, 'DEP-NEW', 'Nuevo')", fk: null, column: "effective_end" },
    { table: "legal_entities", key: ORG, values: "(tenant_id, code, name) VALUES ($1, 'LE-NEW', 'Nueva')", fk: null, column: "effective_end" },
    {
      table: "business_units",
      key: ORG,
      values: "(tenant_id, code, name, legal_entity_id) VALUES ($1, 'BU-NEW', 'Nueva', $2)",
      fk: "legal_entities",
      column: "effective_end",
    },
    { table: "locations", key: ORG, values: "(tenant_id, code, name) VALUES ($1, 'L-NEW', 'Nueva')", fk: null, column: "effective_end" },
    // D66 (PR 5d): the job structures are updated by column too.
    { table: "job_families", key: JOB, values: "(tenant_id, family_code, name) VALUES ($1, 'JF-NEW', 'Nueva')", fk: null, column: "effective_end" },
    { table: "job_roles", key: JOB, values: "(tenant_id, role_code, name, job_family_id) VALUES ($1, 'JR-NEW', 'Nuevo', $2)", fk: "job_families", column: "effective_end" },
    { table: "job_classifications", key: JOB, values: "(tenant_id, job_code, title, job_role_id) VALUES ($1, 'JC-NEW', 'Nueva', $2)", fk: "job_roles", column: "effective_end" },
    { table: "positions", key: "ec.manage_positions", values: "(tenant_id, position_code, title) VALUES ($1, 'P-NEW', 'Nueva')", fk: null, column: "tenant_id" },
  ] as const;

  it.each(cases)("$table: refused without $key or without AAL2, written with both, never in another tenant", async ({ table, key, values, fk, column }) => {
    const insertSql = `INSERT INTO public.${table} ${values}`;
    const params = (tenantId: string) => (fk ? [tenantId, rowIdOf(fk)] : [tenantId]);
    const touch = `UPDATE public.${table} SET ${column} = ${column} WHERE id = $1`;

    // The employee holds no key: the UPDATE sees no row and the INSERT is refused.
    await asApp(tenant.employee, async () => {
      expect((await app.query(touch, [rowIdOf(table)])).rowCount).toBe(0);
      await expect(app.query(insertSql, params(tenant.id))).rejects.toMatchObject({ code: PERMISSION_DENIED });
    });

    const role = await world.createCustomRole(tenant.id, [[key, "edit"]], "all");
    await world.grantRoleTo(tenant.id, role, tenant.manager.userId);
    try {
      // The key without AAL2 is not enough, as for picklists (D65).
      await asApp(
        tenant.manager,
        async () => {
          expect((await app.query(touch, [rowIdOf(table)])).rowCount).toBe(0);
          await expect(app.query(insertSql, params(tenant.id))).rejects.toMatchObject({ code: PERMISSION_DENIED });
        },
        "aal1",
      );
      await asApp(tenant.manager, async () => {
        await expect(app.query(insertSql, params(tenant.id))).resolves.toMatchObject({ rowCount: 1 });
        expect((await app.query(touch, [rowIdOf(table)])).rowCount).toBe(1);
        // The key is the tenant's own: another tenant's id is refused.
        await expect(app.query(insertSql, params(other.id))).rejects.toMatchObject({ code: PERMISSION_DENIED });
      });
      // Moving the row to another tenant breaks WITH CHECK.
      await asApp(tenant.manager, async () => {
        await expect(
          app.query(`UPDATE public.${table} SET tenant_id = $2 WHERE id = $1`, [rowIdOf(table), other.id]),
        ).rejects.toMatchObject({ code: PERMISSION_DENIED });
      });
    } finally {
      await db.query("DELETE FROM public.group_members WHERE group_id = $1", [role.groupId]);
    }
  });

  // ec.manage_org_structure and ec.manage_positions exist only with edit in rbp_permission_catalog; role_permissions'
  // foreign key to the catalog refuses them with view, so no role can hold that.
  it("each key opens only its own tables", async () => {
    const insertPosition = "INSERT INTO public.positions (tenant_id, position_code, title) VALUES ($1, 'P-X', 'No')";
    const insertDepartment = "INSERT INTO public.departments (tenant_id, code, name) VALUES ($1, 'DEP-X', 'No')";
    const insertFamily = "INSERT INTO public.job_families (tenant_id, family_code, name) VALUES ($1, 'JF-X', 'No')";
    for (const [permissions, refused] of [
      [[[ORG, "edit"]], insertPosition],
      [[["ec.manage_positions", "edit"]], insertDepartment],
      // D66 (PR 5d): each structure key opens only its own objects.
      [[[ORG, "edit"]], insertFamily],
      [[[JOB, "edit"]], insertDepartment],
      [[[JOB, "edit"]], insertPosition],
    ] as const) {
      const role = await world.createCustomRole(tenant.id, permissions, "all");
      await world.grantRoleTo(tenant.id, role, tenant.manager.userId);
      try {
        await asApp(tenant.manager, async () => {
          await expect(app.query(refused, [tenant.id])).rejects.toMatchObject({ code: PERMISSION_DENIED });
        });
      } finally {
        await db.query("DELETE FROM public.group_members WHERE group_id = $1", [role.groupId]);
      }
    }
  });

  it("object_definitions and business_rules are gone (D66, PR 5b, question 3)", async () => {
    const { rows } = await db.query<{ od: string | null; br: string | null }>(
      "SELECT to_regclass('public.object_definitions')::text AS od, to_regclass('public.business_rules')::text AS br",
    );
    expect(rows).toEqual([{ od: null, br: null }]);
  });

  it("users, the LMS maps and the tables no app path writes have no writer among authenticated and prisma_app", async () => {
    // system_configurations left this list in D68's PR 6a: prisma_app updates two of its columns (PRISMA_APP_WRITES);
    // company-settings.test.ts holds the rest of its contract.
    const { rows } = await db.query<{ t: string }>(
      `SELECT t FROM unnest(ARRAY['users', 'lms_tenant_map', 'lms_user_map',
                                  'user_tenant_memberships', 'succession_plans', 'talent_pools']) t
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
