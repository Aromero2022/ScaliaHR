import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { setModules } from "./helpers/modules";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5d): the job structures (job family, job role, job
 * classification) on the foundation contract, against the local database,
 * with the role that would break each rule: prisma_app (a real session with a
 * person's claims), authenticated (the Data API, and TIH's writes of
 * job_role_skills) and postgres (the platform: migrations and the seed). Two
 * tenants: nothing crosses.
 *
 * - Writes by column, only prisma_app, with ec.manage_job_structure (edit)
 *   and AAL2; ec.manage_org_structure alone no longer writes them; nothing is
 *   deleted; the codes (family_code, role_code, job_code) never change; the
 *   name (title for a classification) mirrors the es-MX label.
 * - The rule of use: an active record used by an active role or
 *   classification, a current EC record or a requirement in job_role_skills
 *   is not deactivated; its validity may end. A new reference names an active
 *   record valid on its date, locked FOR SHARE.
 * - The key's migration gives ec.manage_job_structure to every live holder of
 *   ec.manage_org_structure at the same action, and is idempotent.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");

let a: TestTenant;
let b: TestTenant;
/** ec.manage_job_structure (edit) in tenant a. */
let editor: TestUser;
/** ec.manage_org_structure (edit) only, in tenant a: what wrote the three tables until PR 5d. */
let orgOnly: TestUser;
/** An administrator with tih.job_requirements (edit): writes job_role_skills through the Data API. */
let tih: TestUser;

function claimsOf(user: TestUser, aal: "aal1" | "aal2" = "aal2"): string {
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

type Failure = { code?: string; message: string; detail?: string } | null;

/** The error of one statement, inside a savepoint so the transaction goes on. */
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<Failure> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; message: string; detail?: string };
    return { code: e.code, message: e.message, detail: e.detail };
  }
}

const IN_USE = { code: "23514", message: "mdf.record_in_use" };
const NOT_VALID = { code: "23514", message: "mdf.reference_not_valid" };

/** The three objects of one tenant, written as the platform (as the seed), active and valid since 2020. */
async function structure(tenantId: string, prefix: string) {
  const family = (
    await db.query<{ id: string }>(
      "INSERT INTO public.job_families (tenant_id, family_code, name, effective_start) VALUES ($1, $2, $3, '2020-01-01') RETURNING id",
      [tenantId, `${prefix}-FAM`, `Familia ${prefix}`],
    )
  ).rows[0].id;
  const role = (
    await db.query<{ id: string }>(
      "INSERT INTO public.job_roles (tenant_id, role_code, name, job_family_id, effective_start) VALUES ($1, $2, $3, $4, '2020-01-01') RETURNING id",
      [tenantId, `${prefix}-ROLE`, `Rol ${prefix}`, family],
    )
  ).rows[0].id;
  const classification = (
    await db.query<{ id: string }>(
      `INSERT INTO public.job_classifications (tenant_id, job_code, title, pay_grade, job_role_id, effective_start)
       VALUES ($1, $2, $3, 'IC-1', $4, '2020-01-01') RETURNING id`,
      [tenantId, `${prefix}-JOB`, `Puesto ${prefix}`, role],
    )
  ).rows[0].id;
  return { family, role, classification };
}

/** A skill of the tenant's ontology, as the platform writes it. */
async function skill(tenantId: string, code: string): Promise<string> {
  return (
    await db.query<{ id: string }>("INSERT INTO public.skill_ontology (tenant_id, code, name) VALUES ($1, $2, $3) RETURNING id", [
      tenantId,
      code,
      `Habilidad ${code}`,
    ])
  ).rows[0].id;
}

let day = 0;
/** A start date no other test of this file uses. */
function nextStart(): string {
  day += 1;
  return new Date(Date.UTC(2032, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  const jobRole = await world.createCustomRole(a.id, [["ec.manage_job_structure", "edit"], ["admin_center.access", "view"]], "all");
  editor = a.manager;
  await world.grantRoleTo(a.id, jobRole, editor.userId);
  const orgRole = await world.createCustomRole(a.id, [["ec.manage_org_structure", "edit"], ["admin_center.access", "view"]], "all");
  orgOnly = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, orgRole, orgOnly.userId);
  const tihRole = await world.createCustomRole(a.id, [["tih.job_requirements", "edit"]], "all");
  tih = a.admin;
  await world.grantRoleTo(a.id, tihRole, tih.userId);
  // A reason of the job events, for the EC records below.
  await db.query("INSERT INTO public.event_reasons (tenant_id, code, name, event) VALUES ($1, 'IT_JOB', 'Cambio de prueba', 'JOB_CHANGE')", [a.id]);
}, 120_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

describe("the objects' writes (D66, PR 5d)", () => {
  it("prisma_app with ec.manage_job_structure (edit) and AAL2 creates a family, a role in it and a classification in that role", async () => {
    await asApp(editor, async () => {
      const family = await app.query<{ id: string; updated_by: string }>(
        "INSERT INTO public.job_families (tenant_id, family_code, name) VALUES ($1, 'IT-FAM', 'Finanzas') RETURNING id, updated_by",
        [a.id],
      );
      expect(family.rows[0].updated_by).toBe(editor.userId);
      const role = await app.query<{ id: string }>(
        "INSERT INTO public.job_roles (tenant_id, role_code, name, job_family_id) VALUES ($1, 'IT-ROLE', 'Analista financiero', $2) RETURNING id",
        [a.id, family.rows[0].id],
      );
      const job = await app.query<{ id: string }>(
        "INSERT INTO public.job_classifications (tenant_id, job_code, title, pay_grade, job_role_id) VALUES ($1, 'IT-JOB', 'Analista I', 'IC-1', $2) RETURNING id",
        [a.id, role.rows[0].id],
      );
      const labels = await app.query("SELECT locale, label FROM public.job_classification_labels WHERE record_id = $1", [job.rows[0].id]);
      expect(labels.rows).toEqual([{ locale: "es-MX", label: "Analista I" }]);
    });
  });

  it("refuses without AAL2, without the key (an employee), with ec.manage_org_structure alone and for another tenant: 42501", async () => {
    const insert = "INSERT INTO public.job_families (tenant_id, family_code, name) VALUES ($1, 'IT-NO', 'No')";
    await asApp(editor, async () => expect(await failure(app, insert, [a.id])).toMatchObject({ code: "42501" }), "aal1");
    await asApp(a.employee, async () => expect(await failure(app, insert, [a.id])).toMatchObject({ code: "42501" }));
    await asApp(orgOnly, async () => {
      expect(await failure(app, insert, [a.id])).toMatchObject({ code: "42501" });
      // The organization's own objects still take that key.
      expect(await failure(app, "INSERT INTO public.locations (tenant_id, code, name) VALUES ($1, 'IT-ORG', 'Sigue')", [a.id])).toBeNull();
    });
    await asApp(editor, async () => {
      expect(await failure(app, insert, [b.id])).toMatchObject({ code: "42501" });
      // And the job key does not write the organization's objects.
      expect(await failure(app, "INSERT INTO public.locations (tenant_id, code, name) VALUES ($1, 'IT-ORG', 'No')", [a.id])).toMatchObject({
        code: "42501",
      });
    });
  });

  it("the codes never change, not even for the platform; prisma_app writes neither the code nor the name", async () => {
    const s = await structure(a.id, "FRZ");
    await db.query("BEGIN");
    try {
      for (const [table, column, id] of [
        ["job_families", "family_code", s.family],
        ["job_roles", "role_code", s.role],
        ["job_classifications", "job_code", s.classification],
      ]) {
        expect(await failure(db, `UPDATE public.${table} SET ${column} = 'IT-OTHER' WHERE id = $1`, [id]), table).toMatchObject({
          code: "42501",
          message: "mdf.identity_frozen",
        });
      }
    } finally {
      await db.query("ROLLBACK");
    }
    await asApp(editor, async () => {
      expect(await failure(app, "UPDATE public.job_classifications SET job_code = 'IT-OTHER' WHERE id = $1", [s.classification])).toMatchObject({
        code: "42501",
      });
      expect(await failure(app, "UPDATE public.job_classifications SET title = 'Otro' WHERE id = $1", [s.classification])).toMatchObject({
        code: "42501",
      });
    });
  });

  it("the title of a classification and its es-MX label are one: either side changes the other", async () => {
    const s = await structure(a.id, "LBL");
    await asApp(editor, async () => {
      await app.query("INSERT INTO public.job_classification_labels (tenant_id, record_id, locale, label) VALUES ($1, $2, 'en-US', 'Job LBL')", [
        a.id,
        s.classification,
      ]);
      await app.query("UPDATE public.job_classification_labels SET label = 'Puesto renombrado' WHERE record_id = $1 AND locale = 'es-MX'", [
        s.classification,
      ]);
      expect((await app.query("SELECT title FROM public.job_classifications WHERE id = $1", [s.classification])).rows).toEqual([
        { title: "Puesto renombrado" },
      ]);
    });
    // The platform renames through the name column (a role's name): the label follows.
    await db.query("BEGIN");
    try {
      await db.query("UPDATE public.job_roles SET name = 'Rol de plataforma' WHERE id = $1", [s.role]);
      expect((await db.query("SELECT label FROM public.job_role_labels WHERE record_id = $1 AND locale = 'es-MX'", [s.role])).rows).toEqual([
        { label: "Rol de plataforma" },
      ]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("the pay grade is at most 64 characters", async () => {
    const s = await structure(a.id, "PAY");
    await asApp(editor, async () => {
      expect(await failure(app, "UPDATE public.job_classifications SET pay_grade = $2 WHERE id = $1", [s.classification, "G".repeat(65)])).toMatchObject({
        code: "23514",
      });
      expect(await failure(app, "UPDATE public.job_classifications SET pay_grade = $2 WHERE id = $1", [s.classification, "G".repeat(64)])).toBeNull();
    });
  });

  it("the Data API reads its tenant's records only and writes nothing; nobody deletes", async () => {
    await structure(b.id, "API-B");
    const own = await a.employee.client.from("job_families").select("family_code").eq("family_code", "API-B-FAM");
    expect(own.error).toBeNull();
    expect(own.data).toEqual([]);
    const theirs = await b.employee.client.from("job_family_labels").select("label");
    expect(theirs.data?.map((r) => r.label)).toContain("Familia API-B");
    const { error } = await a.admin.client.from("job_families").insert({ tenant_id: a.id, family_code: "IT-API", name: "API" });
    expect(error?.code).toBe("42501");
    const s = await structure(a.id, "DEL");
    await asApp(editor, async () => {
      for (const [table, id] of [
        ["job_classifications", s.classification],
        ["job_classification_labels", s.classification],
      ]) {
        const column = table.endsWith("_labels") ? "record_id" : "id";
        expect(await failure(app, `DELETE FROM public.${table} WHERE ${column} = $1`, [id]), table).toMatchObject({ code: "42501" });
      }
    });
  });

  it("a role names an active family valid on its date; a classification, an active role", async () => {
    const s = await structure(a.id, "REF");
    await db.query("UPDATE public.job_families SET effective_end = '2020-12-31' WHERE id = $1", [s.family]);
    await asApp(editor, async () => {
      expect(
        await failure(app, "INSERT INTO public.job_roles (tenant_id, role_code, name, job_family_id) VALUES ($1, 'IT-REF', 'Fuera', $2)", [a.id, s.family]),
      ).toMatchObject({ ...NOT_VALID, detail: "job_family" });
      // Valid on the record's own date: back-dated inside the family's window.
      expect(
        await failure(
          app,
          "INSERT INTO public.job_roles (tenant_id, role_code, name, job_family_id, effective_start) VALUES ($1, 'IT-REF', 'Dentro', $2, '2020-06-01')",
          [a.id, s.family],
        ),
      ).toBeNull();
    });
  });
});

describe("the rule of use (D66, PR 5d)", () => {
  it("a family with an active, valid role is not deactivated; its validity may end; once the role's validity ended, it deactivates", async () => {
    const s = await structure(a.id, "USE-F");
    await asApp(editor, async () => {
      expect(await failure(app, "UPDATE public.job_families SET status = 'inactive' WHERE id = $1", [s.family])).toMatchObject(IN_USE);
      expect(await failure(app, "UPDATE public.job_families SET effective_end = '2099-12-31' WHERE id = $1", [s.family])).toBeNull();
    });
    await db.query("UPDATE public.job_classifications SET effective_end = '2021-12-31' WHERE id = $1", [s.classification]);
    await db.query("UPDATE public.job_roles SET effective_end = '2021-12-31' WHERE id = $1", [s.role]);
    await asApp(editor, async () => {
      expect(await failure(app, "UPDATE public.job_families SET status = 'inactive' WHERE id = $1", [s.family])).toBeNull();
    });
  });

  it("a classification a current EC record uses is not deactivated; a superseded record does not hold it; the other tenant's is free", async () => {
    const s = await structure(a.id, "USE-EC");
    const old = await structure(a.id, "USE-OLD");
    const person = await world.addMember(a.id, "employee");
    const start = nextStart();
    const { error } = await a.admin.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: person.userId,
      p_data: { job_title: "Analista", job_classification_id: s.classification, event_reason: "IT_JOB" },
      p_start: start,
    });
    expect(error).toBeNull();
    await db.query(
      `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, end_date, job_title, job_classification_id)
       VALUES ($1, $2, '2019-01-01', '2019-12-31', 'Antes', $3)`,
      [a.id, (await world.addMember(a.id, "employee")).userId, old.classification],
    );
    const other = await structure(b.id, "USE-EC");
    await asApp(editor, async () => {
      expect(await failure(app, "UPDATE public.job_classifications SET status = 'inactive' WHERE id = $1", [s.classification])).toMatchObject(IN_USE);
      expect(await failure(app, "UPDATE public.job_classifications SET effective_end = '2099-12-31' WHERE id = $1", [s.classification])).toBeNull();
      expect(await failure(app, "UPDATE public.job_classifications SET status = 'inactive' WHERE id = $1", [old.classification])).toBeNull();
    });
    await asApp(b.manager, async () => {
      // b's manager holds no key: RLS hides the update; the platform shows the record is free there.
      expect((await app.query("UPDATE public.job_classifications SET status = 'inactive' WHERE id = $1", [other.classification])).rowCount).toBe(0);
    });
    await db.query("BEGIN");
    try {
      expect((await db.query("UPDATE public.job_classifications SET status = 'inactive' WHERE id = $1", [other.classification])).rowCount).toBe(1);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("an EC record names an active classification valid on its start date", async () => {
    const s = await structure(a.id, "EC-REF");
    await db.query("UPDATE public.job_classifications SET status = 'inactive' WHERE id = $1", [s.classification]);
    const person = await world.addMember(a.id, "employee");
    const { error } = await a.admin.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: person.userId,
      p_data: { job_title: "Analista", job_classification_id: s.classification, event_reason: "IT_JOB" },
      p_start: nextStart(),
    });
    expect(error).toMatchObject({ code: "23514", message: "mdf.reference_not_valid" });
  });

  it("a change that leaves the classification as it was keeps it, even once its validity ended (PR 127 carries it)", async () => {
    const s = await structure(a.id, "EC-KEEP");
    const person = await world.addMember(a.id, "employee");
    const first = nextStart();
    const second = nextStart();
    const { error: firstError } = await a.admin.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: person.userId,
      p_data: { job_title: "Analista", job_classification_id: s.classification, event_reason: "IT_JOB" },
      p_start: first,
    });
    expect(firstError).toBeNull();
    // The record holds the classification, so it is not deactivated; its validity ends the day of the first record.
    await db.query("UPDATE public.job_classifications SET effective_end = $2 WHERE id = $1", [s.classification, first]);
    // A title-only change sends no classification: the database carries the one in force, which is not valid on `second`.
    const { error } = await a.admin.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: person.userId,
      p_data: { job_title: "Analista Sr", event_reason: "IT_JOB" },
      p_start: second,
    });
    expect(error).toBeNull();
    const { rows } = await db.query<{ job_title: string; job_classification_id: string }>(
      "SELECT job_title, job_classification_id FROM public.ec_job_information WHERE user_id = $1 AND start_date = $2",
      [person.userId, second],
    );
    expect(rows).toEqual([{ job_title: "Analista Sr", job_classification_id: s.classification }]);
    // A change to another classification whose validity ended is refused.
    const ended = await structure(a.id, "EC-ENDED");
    await db.query("UPDATE public.job_classifications SET effective_end = $2 WHERE id = $1", [ended.classification, first]);
    const { error: otherError } = await a.admin.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: person.userId,
      p_data: { job_classification_id: ended.classification, event_reason: "IT_JOB" },
      p_start: nextStart(),
    });
    expect(otherError).toMatchObject({ code: "23514", message: "mdf.reference_not_valid" });
  });

  it("a role with requirements in job_role_skills (TIH/JPB) is not deactivated; its validity may end", async () => {
    const s = await structure(a.id, "USE-JRS");
    const free = await structure(a.id, "FREE-JRS");
    const python = await skill(a.id, "IT-PY");
    const { error } = await tih.client
      .from("job_role_skills")
      .insert({ tenant_id: a.id, job_role_id: s.role, skill_id: python, required_proficiency_level: 3 });
    expect(error).toBeNull();
    // A classification is in the role too; end its validity so only the requirement holds the role.
    await db.query("UPDATE public.job_classifications SET effective_end = '2021-12-31' WHERE id IN ($1, $2)", [s.classification, free.classification]);
    await asApp(editor, async () => {
      expect(await failure(app, "UPDATE public.job_roles SET status = 'inactive' WHERE id = $1", [s.role])).toMatchObject(IN_USE);
      expect(await failure(app, "UPDATE public.job_roles SET effective_end = '2099-12-31' WHERE id = $1", [s.role])).toBeNull();
      expect(await failure(app, "UPDATE public.job_roles SET status = 'inactive' WHERE id = $1", [free.role])).toBeNull();
    });
  });

  it("a requirement names an active role valid today: an inactive one is refused (mdf.reference_not_valid)", async () => {
    const s = await structure(a.id, "JRS-REF");
    await db.query("UPDATE public.job_classifications SET effective_end = '2021-12-31' WHERE id = $1", [s.classification]);
    await db.query("UPDATE public.job_roles SET status = 'inactive' WHERE id = $1", [s.role]);
    const go = await skill(a.id, "IT-GO");
    const { error } = await tih.client
      .from("job_role_skills")
      .insert({ tenant_id: a.id, job_role_id: s.role, skill_id: go, required_proficiency_level: 2 });
    expect(error).toMatchObject({ code: "23514", message: "mdf.reference_not_valid", details: "job_role_id" });
  });

  it("a requirement of a role whose validity ended keeps changing its level; a new one, or an upsert, is refused", async () => {
    const s = await structure(a.id, "JRS-END");
    const kotlin = await skill(a.id, "IT-KT");
    const swift = await skill(a.id, "IT-SW");
    const kept = await tih.client
      .from("job_role_skills")
      .insert({ tenant_id: a.id, job_role_id: s.role, skill_id: kotlin, required_proficiency_level: 2 });
    expect(kept.error).toBeNull();
    await db.query("UPDATE public.job_classifications SET effective_end = '2021-12-31' WHERE id = $1", [s.classification]);
    await db.query("UPDATE public.job_roles SET effective_end = '2021-12-31' WHERE id = $1", [s.role]);
    // The reference does not change: not checked again (as D65). updateJobRoleSkill writes this update.
    const level = await tih.client
      .from("job_role_skills")
      .update({ required_proficiency_level: 4 })
      .eq("tenant_id", a.id)
      .eq("job_role_id", s.role)
      .eq("skill_id", kotlin)
      .select("required_proficiency_level");
    expect(level.error).toBeNull();
    expect(level.data).toEqual([{ required_proficiency_level: 4 }]);
    const fresh = await tih.client
      .from("job_role_skills")
      .insert({ tenant_id: a.id, job_role_id: s.role, skill_id: swift, required_proficiency_level: 2 });
    expect(fresh.error).toMatchObject({ code: "23514", message: "mdf.reference_not_valid", details: "job_role_id" });
    // An upsert fires the INSERT check before it finds the conflict: why updateJobRoleSkill does not use one.
    const upsert = await tih.client
      .from("job_role_skills")
      .upsert(
        { tenant_id: a.id, job_role_id: s.role, skill_id: kotlin, required_proficiency_level: 5 },
        { onConflict: "tenant_id,job_role_id,skill_id" },
      );
    expect(upsert.error).toMatchObject({ code: "23514", message: "mdf.reference_not_valid" });
  });

  it("the module: the objects are EC's, which no tenant switches off (D64); with TIH off nobody writes a requirement, and the role stays in use", async () => {
    const { rows: objects } = await db.query<{ code: string; module: string }>(
      "SELECT code, module::text AS module FROM public.mdf_objects WHERE code IN ('job_family', 'job_role', 'job_classification') ORDER BY code",
    );
    expect(objects).toEqual([
      { code: "job_classification", module: "ec" },
      { code: "job_family", module: "ec" },
      { code: "job_role", module: "ec" },
    ]);
    await expect(setModules(db, a.id, { ec: false })).rejects.toThrow(/tenant_modules_ec_enabled/);

    const s = await structure(a.id, "MOD-TIH");
    await db.query("UPDATE public.job_classifications SET effective_end = '2021-12-31' WHERE id = $1", [s.classification]);
    const rust = await skill(a.id, "IT-RS");
    const java = await skill(a.id, "IT-JV");
    const kept = await tih.client
      .from("job_role_skills")
      .insert({ tenant_id: a.id, job_role_id: s.role, skill_id: rust, required_proficiency_level: 3 });
    expect(kept.error).toBeNull();
    await setModules(db, a.id, { tih: false });
    try {
      const refused = await tih.client
        .from("job_role_skills")
        .insert({ tenant_id: a.id, job_role_id: s.role, skill_id: java, required_proficiency_level: 2 });
      expect(refused.error?.code).toBe("42501");
      // The requirement written while TIH was on is still the role's: its deactivation stays refused.
      await asApp(editor, async () => {
        expect(await failure(app, "UPDATE public.job_roles SET status = 'inactive' WHERE id = $1", [s.role])).toMatchObject(IN_USE);
      });
    } finally {
      await setModules(db, a.id, { tih: true });
    }
  });

  it("no dynamic-group criterion names a job structure: permission_group_criteria has no column for one", async () => {
    // mdf-registry.test.ts fails when a foreign key into a foundation table is not a consumer of the rule,
    // so a criterion on a job structure cannot arrive without its line in mdf_external_references().
    const { rows } = await db.query<{ target: string }>(
      `SELECT confrelid::regclass::text AS target FROM pg_constraint
        WHERE conrelid = 'public.permission_group_criteria'::regclass AND contype = 'f'
          AND confrelid IN ('public.job_families'::regclass, 'public.job_roles'::regclass, 'public.job_classifications'::regclass)`,
    );
    expect(rows).toEqual([]);
  });
});

describe("FOR SHARE: a requirement and the role's deactivation never commit around each other (D66, PR 5d)", () => {
  /** TIH's writer: the Data API's role in a session that is not the platform's. */
  async function tihSession(client: pg.Client) {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE authenticated");
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(tih)]);
  }
  const deactivate = "UPDATE public.job_roles SET status = 'inactive' WHERE id = $1";
  const require = "INSERT INTO public.job_role_skills (tenant_id, job_role_id, skill_id, required_proficiency_level) VALUES ($1, $2, $3, 3)";

  it("the deactivation waits for the requirement, then sees it and is refused", async () => {
    const s = await structure(a.id, "RACE-1");
    await db.query("UPDATE public.job_classifications SET effective_end = '2021-12-31' WHERE id = $1", [s.classification]);
    const sk = await skill(a.id, "IT-RACE-1");
    const writer = new pg.Client({ connectionString: env.prismaAppDbUrl });
    const remover = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await writer.connect();
    await remover.connect();
    try {
      await tihSession(writer);
      await writer.query(require, [a.id, s.role, sk]);
      await remover.query("BEGIN");
      await remover.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(editor)]);
      const pending = remover.query(deactivate, [s.role]).then(
        () => null,
        (error: { code?: string; message: string }) => ({ code: error.code, message: error.message }),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const { rows: waiting } = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'UPDATE public.job_roles SET status%'",
      );
      expect(waiting[0].n).toBe(1);
      await writer.query("COMMIT");
      expect(await pending).toMatchObject(IN_USE);
      await remover.query("ROLLBACK");
    } finally {
      await writer.end();
      await remover.end();
    }
  });

  it("the requirement waits for the deactivation, then finds the role inactive and is refused", async () => {
    const s = await structure(a.id, "RACE-2");
    await db.query("UPDATE public.job_classifications SET effective_end = '2021-12-31' WHERE id = $1", [s.classification]);
    const sk = await skill(a.id, "IT-RACE-2");
    const remover = new pg.Client({ connectionString: env.prismaAppDbUrl });
    const writer = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await remover.connect();
    await writer.connect();
    try {
      await remover.query("BEGIN");
      await remover.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(editor)]);
      await remover.query(deactivate, [s.role]);
      await tihSession(writer);
      const pending = writer.query(require, [a.id, s.role, sk]).then(
        () => null,
        (error: { code?: string; message: string }) => ({ code: error.code, message: error.message }),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      const { rows: waiting } = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'INSERT INTO public.job_role_skills%'",
      );
      expect(waiting[0].n).toBe(1);
      await remover.query("COMMIT");
      expect(await pending).toMatchObject(NOT_VALID);
      await writer.query("ROLLBACK");
    } finally {
      await remover.end();
      await writer.end();
    }
  });
});

describe("the key's migration (D66, PR 5d)", () => {
  const SQL = readFileSync(path.join(MIGRATIONS, "20261217000100_d66_job_structure_key.sql"), "utf-8");
  /** The migration's own statement, between its markers. */
  const BACKFILL = (() => {
    const match = /-- backfill:begin\n([\s\S]*?)-- backfill:end/.exec(SQL);
    if (!match) throw new Error("the backfill markers are gone");
    return match[1];
  })();
  /** The migration's own check, the DO block after the backfill. */
  const CHECK = SQL.slice(SQL.indexOf("-- backfill:end") + "-- backfill:end".length);

  it("is in the catalog with view and edit, module ec, and counts in safeguard 4 (requires the Admin Center)", async () => {
    const { rows } = await db.query(
      `SELECT action::text AS action, module::text AS module, category, requires_admin_center, sensitive
         FROM public.rbp_permission_catalog WHERE key = 'ec.manage_job_structure' ORDER BY 1`,
    );
    expect(rows).toEqual([
      { action: "edit", module: "ec", category: "admin", requires_admin_center: true, sensitive: false },
      { action: "view", module: "ec", category: "admin", requires_admin_center: true, sensitive: false },
    ]);
  });

  it("gives each live holder of ec.manage_org_structure the job key at the same action; nobody loses access; idempotent", async () => {
    const t = await world.createTenant();
    const role = async (name: string, keys: [string, string][], deleted = false) => {
      const {
        rows: [r],
      } = await db.query<{ id: string }>("INSERT INTO public.permission_roles (tenant_id, name) VALUES ($1, $2) RETURNING id", [t.id, name]);
      for (const [key, action] of [["admin_center.access", "view"], ...keys] as [string, string][]) {
        await db.query("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, $4)", [t.id, r.id, key, action]);
      }
      if (deleted) await db.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [r.id]);
      return r.id;
    };
    const org = await role("Estructura organizacional", [["ec.manage_org_structure", "edit"]]);
    const none = await role("Sin estructura", [["admin.view_audit_logs", "view"]]);
    const gone = await role("Rol borrado", [["ec.manage_org_structure", "edit"]], true);
    const before = (
      await db.query("SELECT role_id, permission_key, action FROM public.role_permissions WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY 1, 2, 3", [
        t.id,
      ])
    ).rows;
    const keysOf = async (roleId: string) =>
      (
        await db.query<{ action: string }>(
          "SELECT action::text AS action FROM public.role_permissions WHERE role_id = $1 AND permission_key = 'ec.manage_job_structure' AND deleted_at IS NULL ORDER BY 1",
          [roleId],
        )
      ).rows.map((r) => r.action);
    for (let run = 0; run < 2; run++) {
      await db.query("BEGIN");
      const { rowCount } = await db.query(BACKFILL);
      await db.query("COMMIT");
      // The first run gives the key (here and to any other tenant's holder still without it); the second adds nothing.
      if (run === 0) expect(rowCount).toBeGreaterThan(0);
      else expect(rowCount).toBe(0);
      expect(await keysOf(org)).toEqual(["edit"]);
      expect(await keysOf(none)).toEqual([]);
      expect(await keysOf(gone)).toEqual([]);
    }
    const after = (
      await db.query("SELECT role_id, permission_key, action FROM public.role_permissions WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY 1, 2, 3", [
        t.id,
      ])
    ).rows;
    expect(after).toEqual(expect.arrayContaining(before));
    // The migration's check passes on every tenant now.
    await db.query(CHECK);
  });

  it("the migration's check fails when a holder of ec.manage_org_structure is left without the job key", async () => {
    const t = await world.createTenant();
    const {
      rows: [r],
    } = await db.query<{ id: string }>("INSERT INTO public.permission_roles (tenant_id, name) VALUES ($1, 'Sin la clave nueva') RETURNING id", [t.id]);
    await db.query("BEGIN");
    try {
      await db.query(
        `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES
           ($1, $2, 'admin_center.access', 'view'), ($1, $2, 'ec.manage_org_structure', 'edit')`,
        [t.id, r.id],
      );
      expect(await failure(db, CHECK)).toMatchObject({ message: expect.stringContaining("without ec.manage_job_structure") });
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("every seeded holder of ec.manage_org_structure holds the job key: the demo tenant's administrators", async () => {
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.role_permissions rp
         JOIN public.permission_roles pr ON pr.id = rp.role_id AND pr.deleted_at IS NULL
        WHERE rp.permission_key = 'ec.manage_org_structure' AND rp.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.role_permissions m WHERE m.role_id = rp.role_id
                            AND m.permission_key = 'ec.manage_job_structure' AND m.action = rp.action AND m.deleted_at IS NULL)`,
    );
    expect(rows).toEqual([{ n: 0 }]);
  });
});
