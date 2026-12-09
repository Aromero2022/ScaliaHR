import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D65, Phase 11 PR 4b: the first fields with picklists, against the local
 * database. The field trigger (picklist_codes_check) on the four consuming
 * tables: an invalid, inactive or out-of-validity code is refused, an
 * unchanged one is never checked again. The legacy texts become inactive
 * values without touching a row. A value a current record uses is not
 * deactivated (decision 12). Two tenants: nothing crosses.
 */

const env = integrationEnv();

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;

type Table = "ec_job_information" | "ec_compensation" | "ec_personal_information";

function claimsOf(user: TestUser): string {
  const claims = JSON.parse(Buffer.from(user.token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
  return JSON.stringify({ ...claims, aal: "aal2" });
}

/** Runs `fn` as prisma_app (the Server Actions' role) with the user's claims, rolled back. */
async function asApp<T>(user: TestUser, fn: () => Promise<T>): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user)]);
    return await fn();
  } finally {
    await app.query("ROLLBACK");
  }
}

type Failure = { code?: string; message: string } | null;
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<Failure> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; message: string };
    return { code: e.code, message: e.message };
  }
}

let day = 0;
/** A distinct start date per call (in 2028), so successive records never collide. */
function nextStart(): string {
  day += 1;
  return new Date(Date.UTC(2028, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
}

function write(user: TestUser, table: Table, subject: string, data: Record<string, unknown>, start = nextStart()) {
  return user.client.rpc("insert_effective_record", { p_table: table, p_user_id: subject, p_data: data, p_start: start });
}

async function valueId(tenantId: string, picklist: string, code: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT v.id FROM public.picklist_values v JOIN public.picklists p ON p.id = v.picklist_id
      WHERE p.tenant_id = $1 AND p.code = $2 AND v.external_code = $3`,
    [tenantId, picklist, code],
  );
  return rows[0].id;
}

const REFUSED = { code: "23514", message: "picklist.code_not_offered" };
/** D66 (PR 5c): event_reason is bound to the object «Motivo del evento»: a code that is no active, valid reason. */
const NOT_A_REASON = { code: "23514", message: "mdf.reference_not_valid", details: "event_reason", hint: "event_reason" };

/** D66 (PR 5c): one event reason's id in a tenant. */
async function reasonId(tenantId: string, code: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM public.event_reasons WHERE tenant_id = $1 AND code = $2", [tenantId, code]);
  return rows[0].id;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  // D66 (PR 5a): a direct write of the skill ontology asks tih.ontology (edit), as the
  // Skills Hub's Server Action does; createTenant and the seed give it to the administrators.
  await db.query(
    "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'tih.ontology', 'edit')",
    [a.id, a.adminRoleId],
  );
  // D66 (PR 5b): legal entities and locations are written with ec.manage_org_structure (edit).
  await db.query(
    "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'ec.manage_org_structure', 'edit')",
    [a.id, a.adminRoleId],
  );
});

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await db.end();
});

describe("picklist_codes_check: the field trigger (D65, PR 4b)", () => {
  it("is SECURITY DEFINER with an empty search_path, on the four tables and D66's two foundation tables; skill_ontology's CHECK is gone", async () => {
    const { rows: fn } = await db.query<{ secdef: boolean; config: string[] }>(
      "SELECT prosecdef AS secdef, proconfig AS config FROM pg_proc WHERE oid = 'public.picklist_codes_check()'::regprocedure",
    );
    expect(fn).toEqual([{ secdef: true, config: ['search_path=""'] }]);
    const { rows: triggers } = await db.query<{ table: string }>(
      `SELECT c.relname AS table FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
        WHERE t.tgname = 'picklist_codes_check' AND NOT t.tgisinternal ORDER BY 1`,
    );
    expect(triggers.map((t) => t.table)).toEqual([
      "ec_compensation",
      "ec_job_information",
      "ec_personal_information",
      // D66 (PR 5c): the event of an event reason (the closed picklist ec_event).
      "event_reasons",
      // D66 (PR 5b): the country of a legal entity and of a location.
      "legal_entities",
      "locations",
      "skill_ontology",
    ]);
    const { rows: checks } = await db.query("SELECT 1 FROM pg_constraint WHERE conname = 'skill_ontology_category_chk'");
    expect(checks).toEqual([]);
  });

  it("an active code is written; an unknown code is refused with the column and the picklist", async () => {
    expect((await write(a.admin, "ec_job_information", a.employee.userId, { job_title: "Analista", event_reason: "PROMOTION" })).error).toBeNull();
    const { error } = await write(a.admin, "ec_job_information", a.employee.userId, { job_title: "Analista", event_reason: "NOPE" });
    // D66 (PR 5c): the reason is a record of «Motivo del evento» now, refused as a reference (mdf_reference_valid's semantics).
    expect(error).toMatchObject(NOT_A_REASON);
    const pay = await write(a.admin, "ec_compensation", a.employee.userId, { base_salary: 1000, currency: "EUR", event_reason: "PAY_CHANGE" });
    expect(pay.error).toMatchObject({ ...REFUSED, details: "currency", hint: "currency" });
    const personal = await write(a.admin, "ec_personal_information", a.employee.userId, {
      first_name: "Ana",
      last_name: "Prueba",
      nationality: "Chilena",
    });
    expect(personal.error).toMatchObject({ ...REFUSED, details: "nationality", hint: "country" });
  });

  // D66 (PR 5c): event_reason moved to the object; the picklist case uses pay_group, the object case the reason.
  it("an inactive value is refused in its tenant only", async () => {
    await db.query("UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [await valueId(a.id, "pay_group", "WEEKLY")]);
    const pay = { base_salary: 1000, currency: "MXN", event_reason: "PAY_CHANGE", pay_group: "WEEKLY" };
    expect((await write(a.admin, "ec_compensation", a.employee.userId, pay)).error).toMatchObject({ ...REFUSED, details: "pay_group" });
    expect((await write(b.admin, "ec_compensation", b.employee.userId, pay)).error).toBeNull();
  });

  it("an inactive event reason is refused in its tenant only", async () => {
    await db.query("UPDATE public.event_reasons SET status = 'inactive' WHERE id = $1", [await reasonId(a.id, "TRANSFER")]);
    const data = { job_title: "Analista", event_reason: "TRANSFER" };
    expect((await write(a.admin, "ec_job_information", a.employee.userId, data)).error).toMatchObject(NOT_A_REASON);
    expect((await write(b.admin, "ec_job_information", b.employee.userId, data)).error).toBeNull();
  });

  it("a value is offered only within its validity, on the record's start date (end inclusive)", async () => {
    await db.query("UPDATE public.picklist_values SET effective_end = '2029-06-30' WHERE id = $1", [await valueId(a.id, "pay_group", "MONTHLY")]);
    const data = { base_salary: 1000, currency: "MXN", event_reason: "PAY_CHANGE", pay_group: "MONTHLY" };
    expect((await write(a.admin, "ec_compensation", a.manager.userId, data, "2029-06-30")).error).toBeNull();
    // The same person's next record keeps MONTHLY unchanged: not checked again, so it is written after the end.
    expect((await write(a.admin, "ec_compensation", a.manager.userId, data, "2029-07-01")).error).toBeNull();
    // Chosen anew past its end, for someone whose record did not hold it: refused.
    expect((await write(a.admin, "ec_compensation", a.admin.userId, data, "2029-07-01")).error).toMatchObject({ ...REFUSED, details: "pay_group" });
  });

  it("an event reason is offered only within its validity, on the record's start date (end inclusive)", async () => {
    await db.query("UPDATE public.event_reasons SET effective_end = '2029-06-30' WHERE id = $1", [await reasonId(a.id, "REHIRE")]);
    const data = { job_title: "Analista", event_reason: "REHIRE" };
    expect((await write(a.admin, "ec_job_information", a.manager.userId, data, "2029-06-30")).error).toBeNull();
    // The same person's next record keeps REHIRE unchanged: not checked again, so it is written after the end.
    expect((await write(a.admin, "ec_job_information", a.manager.userId, data, "2029-07-01")).error).toBeNull();
    // Chosen anew past its end, for someone whose record did not hold it: refused.
    expect((await write(a.admin, "ec_job_information", a.admin.userId, data, "2029-07-01")).error).toMatchObject(NOT_A_REASON);
  });

  it("an unchanged code is never checked again: a legacy text is kept, and choosing another is checked", async () => {
    // The platform stored «Mexicana» before PR 4b, as seed.sql did.
    await db.query(
      `INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, first_name, last_name, nationality)
       VALUES ($1, $2, '2025-01-01', 'Ana', 'Legado', 'Mexicana')`,
      [a.id, a.manager.userId],
    );
    const keep = await write(a.admin, "ec_personal_information", a.manager.userId, { first_name: "Ana", last_name: "Legado", nationality: "Mexicana" });
    expect(keep.error).toBeNull();
    const other = await write(a.admin, "ec_personal_information", a.manager.userId, { first_name: "Ana", last_name: "Legado", nationality: "Chilena" });
    expect(other.error).toMatchObject({ ...REFUSED, details: "nationality" });
    const code = await write(a.admin, "ec_personal_information", a.manager.userId, { first_name: "Ana", last_name: "Legado", nationality: "CL" });
    expect(code.error).toBeNull();
  });

  it("skill_ontology: an UPDATE that keeps a legacy category goes through; a new category is checked", async () => {
    const { rows } = await db.query<{ id: string }>(
      "INSERT INTO public.skill_ontology (tenant_id, code, name, category) VALUES ($1, 'IT_LEGACY', 'Legado', 'Blandas') RETURNING id",
      [a.id],
    );
    const id = rows[0].id;
    expect((await a.admin.client.from("skill_ontology").update({ name: "Legado 2" }).eq("id", id)).error).toBeNull();
    expect((await a.admin.client.from("skill_ontology").update({ category: "bogus" }).eq("id", id)).error).toMatchObject({
      ...REFUSED,
      details: "category",
      hint: "skill_category",
    });
    expect((await a.admin.client.from("skill_ontology").update({ category: "soft" }).eq("id", id)).error).toBeNull();
    const created = await a.admin.client.from("skill_ontology").insert({ tenant_id: a.id, code: "IT_NEW", name: "Nueva", category: "INVALID" });
    expect(created.error).toMatchObject(REFUSED);
  });

  it("every field bound to a picklist refuses an unknown code, naming its column and picklist", async () => {
    const { rows: bindings } = await db.query<{ table_name: string; column_name: string; target_kind: string; picklist_code: string | null; object_code: string | null }>(
      "SELECT table_name, column_name, target_kind, picklist_code, object_code FROM public.picklist_field_bindings() ORDER BY 1, 2",
    );
    // The fields each table needs besides the one under test, all valid.
    const base: Record<string, Record<string, unknown>> = {
      ec_job_information: { job_title: "Analista", event_reason: "PROMOTION" },
      ec_compensation: { base_salary: 1000, currency: "MXN", event_reason: "PAY_CHANGE" },
      ec_personal_information: { first_name: "Ana", last_name: "Campo" },
    };
    // D66 (PR 5c): 13, with event_reasons.event; the three event_reason columns name the object, not a picklist.
    expect(bindings.length).toBe(13);
    expect(bindings.filter((b) => b.target_kind === "object").map((b) => [b.table_name, b.column_name, b.object_code, b.picklist_code])).toEqual([
      ["ec_compensation", "event_reason", "event_reason", null],
      ["ec_job_information", "event_reason", "event_reason", null],
      ["ec_personal_information", "event_reason", "event_reason", null],
    ]);
    /** What a binding's refusal says: the picklist's code_not_offered, or the object's reference_not_valid. */
    const refusalOf = (b: (typeof bindings)[number]) =>
      b.target_kind === "object"
        ? { code: "23514", message: "mdf.reference_not_valid", details: b.column_name, hint: b.object_code }
        : { ...REFUSED, details: b.column_name, hint: b.picklist_code };
    // D66 (PR 5b): the foundation tables are written by prisma_app with ec.manage_org_structure and AAL2.
    const foundation: Record<string, string> = {
      legal_entities: "INSERT INTO public.legal_entities (tenant_id, code, name, country) VALUES ($1, 'IT-PL', 'Campo', $2)",
      locations: "INSERT INTO public.locations (tenant_id, code, name, country) VALUES ($1, 'IT-PL', 'Campo', $2)",
      // D66 (PR 5c): written by prisma_app with ec.manage_event_reasons and AAL2.
      event_reasons: "INSERT INTO public.event_reasons (tenant_id, code, name, event) VALUES ($1, 'IT-PL', 'Campo', $2)",
    };
    for (const b of bindings) {
      const label = `${b.table_name}.${b.column_name}`;
      if (b.table_name in foundation) {
        const refused = await asApp(a.admin, async () => {
          await app.query("SAVEPOINT f");
          try {
            await app.query(foundation[b.table_name], [a.id, "ZZ_NOPE"]);
            return null;
          } catch (error) {
            await app.query("ROLLBACK TO SAVEPOINT f");
            const e = error as { code?: string; message: string; detail?: string; hint?: string };
            return { code: e.code, message: e.message, details: e.detail, hint: e.hint };
          }
        });
        expect(refused, label).toMatchObject(refusalOf(b));
        continue;
      }
      if (b.table_name === "skill_ontology") {
        const created = await a.admin.client
          .from("skill_ontology")
          .insert({ tenant_id: a.id, code: `IT_${b.column_name}`, name: "Campo", [b.column_name]: "ZZ_NOPE" });
        expect(created.error, label).toMatchObject(refusalOf(b));
        continue;
      }
      const { error } = await write(a.admin, b.table_name as Table, a.employee.userId, { ...base[b.table_name], [b.column_name]: "ZZ_NOPE" });
      expect(error, label).toMatchObject(refusalOf(b));
    }
  });

  it("a write holds its code's value (FOR SHARE): a deactivation waits for it, so neither commits around the other", async () => {
    const usd = await valueId(a.id, "currency", "USD");
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(a.admin)]);
      await app.query("SELECT public.insert_effective_record('ec_compensation', $1, $2::jsonb, '2030-03-01')", [
        a.admin.userId,
        JSON.stringify({ base_salary: 1000, currency: "USD", event_reason: "PAY_CHANGE" }),
      ]);
      await db.query("BEGIN");
      try {
        await db.query("SET LOCAL lock_timeout = '300ms'");
        expect(await failure(db, "UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [usd])).toMatchObject({ code: "55P03" });
      } finally {
        await db.query("ROLLBACK");
      }
    } finally {
      await app.query("ROLLBACK");
    }
  });

  it("a row for another tenant is left to RLS: 42501, saying nothing of that tenant's picklists", async () => {
    for (const nationality of ["MX", "XX"]) {
      const direct = await b.admin.client
        .from("ec_personal_information")
        .insert({ tenant_id: a.id, user_id: a.employee.userId, start_date: nextStart(), first_name: "X", last_name: "Y", nationality });
      expect(direct.error?.code, nationality).toBe("42501");
    }
  });
});

describe("the legacy texts become inactive values without touching a row (D65, decision 7)", () => {
  const TABLES = ["ec_personal_information", "ec_job_information", "ec_compensation", "skill_ontology"] as const;

  /** Every row of the tenant in the four tables, as JSON, in a stable order. */
  async function rowsOf(tenantId: string): Promise<string[]> {
    const out: string[] = [];
    for (const table of TABLES) {
      const { rows } = await db.query<{ row: string }>(`SELECT to_jsonb(r)::text AS row FROM public."${table}" r WHERE r.tenant_id = $1 ORDER BY r.id`, [
        tenantId,
      ]);
      out.push(...rows.map((r) => `${table}:${r.row}`));
    }
    return out;
  }

  it("rows identical before and after; one inactive value per distinct text, code and label the text; again, nothing more", async () => {
    const t = await world.createTenant();
    await db.query(
      `INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, end_date, first_name, last_name, nationality, gender, marital_status, country)
       VALUES ($1, $2, '2010-01-01', '2010-12-31', 'Ana', 'Legado', 'Chilena', 'Mujer', 'Casada', 'MX'),
              ($1, $3, '2010-01-01', '2010-12-31', 'Luis', 'Legado', 'Chilena', 'F', '  ', 'México')`,
      [t.id, t.employee.userId, t.manager.userId],
    );
    await db.query(
      "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, end_date, job_title, event_reason) VALUES ($1, $2, '2010-01-01', '2010-12-31', 'Analista', 'Alta inicial')",
      [t.id, t.employee.userId],
    );
    await db.query(
      `INSERT INTO public.ec_compensation (tenant_id, user_id, start_date, end_date, base_salary, currency, pay_group)
       VALUES ($1, $2, '2010-01-01', '2010-12-31', 1000, 'Pesos', 'Quincenal')`,
      [t.id, t.employee.userId],
    );
    await db.query("INSERT INTO public.skill_ontology (tenant_id, code, name, category) VALUES ($1, 'IT_SOFT', 'Blanda', 'Blandas')", [t.id]);

    const before = await rowsOf(t.id);
    await db.query("SELECT public.picklists_absorb_legacy($1)", [t.id]);
    await db.query("SELECT public.picklists_seed_system($1)", [t.id]);
    // D66 (PR 5c): a reason's legacy text becomes an inactive reason without an event, not a picklist value.
    await db.query("SELECT public.event_reasons_absorb_legacy($1)", [t.id]);
    expect(await rowsOf(t.id)).toEqual(before);
    const legacyReasons = async () =>
      (
        await db.query(
          "SELECT code, name, event, status, effective_start::text AS start FROM public.event_reasons WHERE tenant_id = $1 AND event IS NULL ORDER BY code",
          [t.id],
        )
      ).rows;
    expect(await legacyReasons()).toEqual([{ code: "Alta inicial", name: "Alta inicial", event: null, status: "inactive", start: "1900-01-01" }]);

    const legacy = async () =>
      (
        await db.query<{ picklist: string; code: string; status: string; label: string }>(
          `SELECT p.code AS picklist, v.external_code AS code, v.status, l.label
             FROM public.picklist_values v
             JOIN public.picklists p ON p.id = v.picklist_id
             JOIN public.picklist_value_labels l ON l.value_id = v.id AND l.locale = 'es-MX'
            WHERE v.tenant_id = $1 AND v.sort_order = 100000
            ORDER BY 1, 2`,
          [t.id],
        )
      ).rows;
    const absorbed = await legacy();
    expect(absorbed).toEqual([
      { picklist: "country", code: "México", status: "inactive", label: "México" },
      { picklist: "currency", code: "Pesos", status: "inactive", label: "Pesos" },
      { picklist: "gender", code: "Mujer", status: "inactive", label: "Mujer" },
      { picklist: "marital_status", code: "Casada", status: "inactive", label: "Casada" },
      { picklist: "nationality_legacy", code: "Chilena", status: "inactive", label: "Chilena" },
      { picklist: "pay_group", code: "Quincenal", status: "inactive", label: "Quincenal" },
      { picklist: "skill_category", code: "Blandas", status: "inactive", label: "Blandas" },
    ]);

    await db.query("SELECT public.picklists_absorb_legacy($1)", [t.id]);
    await db.query("SELECT public.event_reasons_absorb_legacy($1)", [t.id]);
    expect(await legacy()).toEqual(absorbed);
    expect(await legacyReasons()).toHaveLength(1);
    expect(await rowsOf(t.id)).toEqual(before);
  });

  it("the demo tenant: «Mexicana» stays on its rows and lives in nationality_legacy, inactive", async () => {
    const demo = "a0000000-0000-0000-0000-000000000001";
    const { rows } = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.ec_personal_information WHERE tenant_id = $1 AND nationality = 'Mexicana'",
      [demo],
    );
    expect(rows[0].n).toBeGreaterThan(0);
    const { rows: value } = await db.query<{ status: string; label: string }>(
      `SELECT v.status, l.label FROM public.picklist_values v
         JOIN public.picklists p ON p.id = v.picklist_id
         JOIN public.picklist_value_labels l ON l.value_id = v.id AND l.locale = 'es-MX'
        WHERE p.tenant_id = $1 AND p.code = 'nationality_legacy' AND v.external_code = 'Mexicana'`,
      [demo],
    );
    expect(value).toEqual([{ status: "inactive", label: "Mexicana" }]);
  });
});

describe("a value a current record uses is not deactivated, only its validity ended (D65, decision 12)", () => {
  let genderF: string;
  let genderM: string;
  let genderX: string;

  beforeAll(async () => {
    // A current record with F (written through the app), and an ended one with M (stored by the platform).
    const current = await write(a.admin, "ec_personal_information", a.employee.userId, { first_name: "Ana", last_name: "Uso", gender: "F" });
    expect(current.error).toBeNull();
    await db.query(
      `INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, end_date, first_name, last_name, gender)
       VALUES ($1, $2, '2019-01-01', '2020-01-01', 'Ana', 'Terminado', 'M')`,
      [a.id, a.admin.userId],
    );
    [genderF, genderM, genderX] = await Promise.all(["F", "M", "X"].map((c) => valueId(a.id, "gender", c)));
  });

  it("the administrator: F (in use) is refused, its validity can be ended; M (only an ended record) and X deactivate", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, "UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [genderF])).toMatchObject({
        code: "23514",
        message: expect.stringContaining("picklist.value_in_use"),
      });
      expect(await failure(app, "UPDATE public.picklist_values SET effective_end = current_date WHERE id = $1", [genderF])).toBeNull();
      expect(await failure(app, "UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [genderM])).toBeNull();
      expect(await failure(app, "UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [genderX])).toBeNull();
    });
  });

  it("holds for the platform too", async () => {
    await db.query("BEGIN");
    try {
      expect(await failure(db, "UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [genderF])).toMatchObject({ code: "23514" });
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("per tenant: the other tenant's F, used by no record there, deactivates", async () => {
    const bF = await valueId(b.id, "gender", "F");
    await asApp(b.admin, async () => {
      expect(await failure(app, "UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [bF])).toBeNull();
    });
  });

  it("picklist_values_in_use(): the in-use ids for the administrator, nothing of another tenant, refused without the key", async () => {
    const { rows } = await db.query<{ id: string }>("SELECT id FROM public.picklists WHERE tenant_id = $1 AND code = 'gender'", [a.id]);
    const gender = rows[0].id;
    const inUse = "SELECT public.picklist_values_in_use($1) AS id";
    await asApp(a.admin, async () => {
      expect((await app.query<{ id: string }>(inUse, [gender])).rows).toEqual([{ id: genderF }]);
    });
    // Another tenant's administrator, with that id: nothing (the session's tenant is the one read).
    await asApp(b.admin, async () => {
      expect((await app.query(inUse, [gender])).rows).toEqual([]);
    });
    await asApp(a.employee, async () => {
      expect(await failure(app, inUse, [gender])).toMatchObject({ code: "42501", message: "picklist.in_use_forbidden" });
    });
    // Through the Data API, as the page reads it: the same ids; and the employee is refused there too.
    const page = await a.admin.client.rpc("picklist_values_in_use", { p_picklist_id: gender });
    expect(page).toMatchObject({ error: null, data: [genderF] });
    const refused = await a.employee.client.rpc("picklist_values_in_use", { p_picklist_id: gender });
    expect(refused.error).toMatchObject({ code: "42501", message: "picklist.in_use_forbidden" });
  });

  it("picklist_values_in_use(): a list bound to two fields (country: nationality and country) and currency", async () => {
    const listId = async (code: string) =>
      (await db.query<{ id: string }>("SELECT id FROM public.picklists WHERE tenant_id = $1 AND code = $2", [a.id, code])).rows[0].id;
    const inUse = async (code: string) => (await a.admin.client.rpc("picklist_values_in_use", { p_picklist_id: await listId(code) })).data as string[];
    // CL as a current nationality (written earlier in this file) and MX as every record's country.
    const country = await inUse("country");
    expect(country).toEqual(expect.arrayContaining([await valueId(a.id, "country", "CL"), await valueId(a.id, "country", "MX")]));
    expect(country).not.toContain(await valueId(a.id, "country", "US"));
    const pay = await write(a.admin, "ec_compensation", a.employee.userId, { base_salary: 1000, currency: "MXN", event_reason: "PAY_CHANGE" });
    expect(pay.error).toBeNull();
    const currency = await inUse("currency");
    expect(currency).toContain(await valueId(a.id, "currency", "MXN"));
    expect(currency).not.toContain(await valueId(a.id, "currency", "USD"));
    // The guard agrees with the list: MXN is refused, USD (no current record) is not, rolled back.
    await asApp(a.admin, async () => {
      expect(await failure(app, "UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [await valueId(a.id, "currency", "MXN")])).toMatchObject({
        code: "23514",
      });
      expect(await failure(app, "UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [await valueId(a.id, "currency", "USD")])).toBeNull();
    });
  });
});

describe("picklist_codes_check: a write with no tenant is refused (D65, PR 4c, point 4a)", () => {
  const NO_TENANT = { code: "42501", message: "picklist.no_tenant" };

  it("service_role through the Data API (it skips RLS): 42501 on the four tables, nothing written", async () => {
    const start = nextStart();
    const rows: Record<string, Record<string, unknown>> = {
      ec_job_information: { tenant_id: a.id, user_id: a.employee.userId, start_date: start, job_title: "Analista", event_reason: "PROMOTION" },
      ec_compensation: { tenant_id: a.id, user_id: a.employee.userId, start_date: start, base_salary: 1, currency: "MXN", event_reason: "PAY_CHANGE" },
      ec_personal_information: { tenant_id: a.id, user_id: a.employee.userId, start_date: start, first_name: "Sin", last_name: "Tenant", gender: "F" },
      skill_ontology: { tenant_id: a.id, code: "IT_NO_TENANT", name: "Sin tenant", category: "soft" },
    };
    for (const [table, data] of Object.entries(rows)) {
      const { error } = await world.svc.from(table).insert(data);
      expect(error, table).toMatchObject(NO_TENANT);
    }
    const { rows: written } = await db.query("SELECT 1 FROM public.skill_ontology WHERE tenant_id = $1 AND code = 'IT_NO_TENANT'", [a.id]);
    expect(written).toEqual([]);
  });

  it("service_role's UPDATE that changes no code is refused too: the tenant is checked before anything is skipped", async () => {
    const { error } = await world.svc.from("skill_ontology").update({ name: "Legado 3" }).eq("tenant_id", a.id).eq("code", "IT_LEGACY");
    expect(error).toMatchObject(NO_TENANT);
    const { rows } = await db.query<{ name: string }>("SELECT name FROM public.skill_ontology WHERE tenant_id = $1 AND code = 'IT_LEGACY'", [a.id]);
    expect(rows[0].name).not.toBe("Legado 3");
  });

  it("prisma_app without claims, and with claims that carry no tenant: 42501 on the four tables, even with every code null", async () => {
    // A connection of its own: request.jwt.claims never set, as a job that forgot its session would write.
    const fresh = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await fresh.connect();
    const writes: [string, string, unknown[]][] = [
      // No code at all: the tenant is checked before a null code is skipped.
      ["ec_job_information", "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title) VALUES ($1, $2, $3, 'Analista')", [a.id, a.employee.userId]],
      [
        "ec_compensation",
        "INSERT INTO public.ec_compensation (tenant_id, user_id, start_date, base_salary, currency, event_reason) VALUES ($1, $2, $3, 1, 'MXN', 'PAY_CHANGE')",
        [a.id, a.employee.userId],
      ],
      [
        "ec_personal_information",
        "INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, first_name, last_name, gender) VALUES ($1, $2, $3, 'Sin', 'Tenant', 'F')",
        [a.id, a.employee.userId],
      ],
      ["skill_ontology", "INSERT INTO public.skill_ontology (tenant_id, code, name, category) VALUES ($1, 'IT_NO_TENANT_APP', 'Sin tenant', 'soft')", [a.id]],
    ];
    try {
      for (const claims of [null, JSON.stringify({ sub: a.admin.authId, role: "authenticated", aal: "aal2" })]) {
        for (const [table, sql, params] of writes) {
          await fresh.query("BEGIN");
          try {
            if (claims) await fresh.query("SELECT set_config('request.jwt.claims', $1, true)", [claims]);
            const args = table === "skill_ontology" ? params : [...params, nextStart()];
            expect(await failure(fresh, sql, args), `${table}, ${claims ? "claims without a tenant" : "no claims"}`).toMatchObject(NO_TENANT);
          } finally {
            await fresh.query("ROLLBACK");
          }
        }
      }
    } finally {
      await fresh.end();
    }
  });

  it("the platform (postgres, as migrations and the seed) still writes without a tenant", async () => {
    await db.query("BEGIN");
    try {
      expect(
        await failure(
          db,
          `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, end_date, job_title, event_reason)
           VALUES ($1, $2, '1990-01-01', '1990-12-31', 'Analista', 'PROMOTION')`,
          [a.id, a.employee.userId],
        ),
      ).toBeNull();
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("a whole picklist in use is not deactivated (D65, PR 4c, point 4b)", () => {
  // The bound picklists of a seeded tenant are system ones (always active). A
  // customer's own «gender» (a tenant created before the system seed had it)
  // is what this rule protects: the fixture tenant has one, bound by code.
  let f: TestTenant;
  let other: TestTenant;
  let gender: string;
  let otherGender: string;

  async function customerGender(tenant: TestTenant): Promise<string> {
    // As the platform: the seeded system list goes, a customer list with the same code takes its place.
    await db.query("BEGIN");
    try {
      await db.query(
        `DELETE FROM public.picklist_value_labels WHERE value_id IN (
           SELECT v.id FROM public.picklist_values v JOIN public.picklists p ON p.id = v.picklist_id WHERE p.tenant_id = $1 AND p.code = 'gender')`,
        [tenant.id],
      );
      await db.query("DELETE FROM public.picklist_values WHERE picklist_id IN (SELECT id FROM public.picklists WHERE tenant_id = $1 AND code = 'gender')", [tenant.id]);
      await db.query("DELETE FROM public.picklist_labels WHERE picklist_id IN (SELECT id FROM public.picklists WHERE tenant_id = $1 AND code = 'gender')", [tenant.id]);
      await db.query("DELETE FROM public.picklists WHERE tenant_id = $1 AND code = 'gender'", [tenant.id]);
      const { rows } = await db.query<{ id: string }>(
        "INSERT INTO public.picklists (tenant_id, code, is_system) VALUES ($1, 'gender', false) RETURNING id",
        [tenant.id],
      );
      await db.query("INSERT INTO public.picklist_labels (tenant_id, picklist_id, locale, label) VALUES ($1, $2, 'es-MX', 'Género')", [tenant.id, rows[0].id]);
      for (const [code, label] of [["F", "Femenino"], ["M", "Masculino"]]) {
        const { rows: v } = await db.query<{ id: string }>(
          "INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code, effective_start) VALUES ($1, $2, $3, '1900-01-01') RETURNING id",
          [tenant.id, rows[0].id, code],
        );
        await db.query("INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label) VALUES ($1, $2, 'es-MX', $3)", [tenant.id, v[0].id, label]);
      }
      await db.query("COMMIT");
      return rows[0].id;
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  }

  const deactivate = "UPDATE public.picklists SET status = 'inactive' WHERE id = $1";

  beforeAll(async () => {
    f = await world.createTenant();
    other = await world.createTenant();
    gender = await customerGender(f);
    otherGender = await customerGender(other);
    // A current record of f with F; an ended one of other with F.
    expect((await write(f.admin, "ec_personal_information", f.employee.userId, { first_name: "Ana", last_name: "Lista", gender: "F" })).error).toBeNull();
    await db.query(
      `INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, end_date, first_name, last_name, gender)
       VALUES ($1, $2, '2019-01-01', '2020-01-01', 'Ana', 'Terminado', 'F')`,
      [other.id, other.employee.userId],
    );
  }, 120_000);

  it("the administrator: refused with the values' error while a current record uses one of its values", async () => {
    await asApp(f.admin, async () => {
      expect(await failure(app, deactivate, [gender])).toMatchObject({ code: "23514", message: "picklist.value_in_use" });
    });
  });

  it("holds for the platform too", async () => {
    await db.query("BEGIN");
    try {
      expect(await failure(db, deactivate, [gender])).toMatchObject({ code: "23514", message: "picklist.value_in_use" });
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("per tenant: the other tenant's list, used only by an ended record, deactivates", async () => {
    await asApp(other.admin, async () => {
      expect(await failure(app, deactivate, [otherGender])).toBeNull();
    });
  });

  it("an update that keeps the list active is not checked", async () => {
    await asApp(f.admin, async () => {
      expect(await failure(app, "UPDATE public.picklists SET status = 'active' WHERE id = $1", [gender])).toBeNull();
    });
  });

  it("a write holds its picklist (FOR SHARE OF p, v): the list's deactivation waits for it", async () => {
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(other.admin)]);
      await app.query("SELECT public.insert_effective_record('ec_personal_information', $1, $2::jsonb, $3::date)", [
        other.admin.userId,
        JSON.stringify({ first_name: "Ana", last_name: "Espera", gender: "M" }),
        nextStart(),
      ]);
      await db.query("BEGIN");
      try {
        await db.query("SET LOCAL lock_timeout = '300ms'");
        expect(await failure(db, deactivate, [otherGender])).toMatchObject({ code: "55P03" });
      } finally {
        await db.query("ROLLBACK");
      }
    } finally {
      await app.query("ROLLBACK");
    }
  });
});
