import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { EC_EVENTS, EVENT_REASON_FORMS, EVENT_REASON_FORM_TABLE, type EventReasonForm } from "@/lib/event-reasons/forms";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5c): the object «Motivo del evento» against the local
 * database, with the role that would break each rule: prisma_app (a real
 * session with a person's claims), authenticated (the Data API) and postgres
 * (the platform: migrations and the seed). Two tenants: nothing crosses.
 *
 * - Writes by column, only prisma_app, with ec.manage_event_reasons (edit)
 *   and AAL2; nothing is deleted; the code never changes.
 * - Each EC table takes the reasons of its events (23514 ec.event_not_allowed),
 *   checked only when the code is new or changed; a code that is no active,
 *   valid reason is mdf.reference_not_valid.
 * - A reason a current EC record uses is not deactivated; its validity may end.
 * - The migration (event_reasons_migrate_tenant) moves the picklist's values
 *   and the stored codes without touching an EC row; the key's backfill gives
 *   ec.manage_event_reasons to every live holder of admin.manage_picklists.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;

const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");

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

type Failure = { code?: string; message: string; detail?: string; hint?: string } | null;

/** The error of one statement, inside a savepoint so the transaction goes on. */
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<Failure> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; message: string; detail?: string; hint?: string };
    return { code: e.code, message: e.message, detail: e.detail, hint: e.hint };
  }
}

let day = 0;
/** A start date no other test of this file uses. */
function nextStart(): string {
  day += 1;
  return new Date(Date.UTC(2031, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
}

function write(user: TestUser, table: string, subject: string, data: Record<string, unknown>, start = nextStart()) {
  return user.client.rpc("insert_effective_record", { p_table: table, p_user_id: subject, p_data: data, p_start: start });
}

const INSERT = "INSERT INTO public.event_reasons (tenant_id, code, name, event) VALUES ($1, $2, $3, $4)";

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  // A reason of each event the forms do not offer yet, as the platform writes it.
  for (const t of [a, b]) {
    await db.query(INSERT, [t.id, "IT_TERM", "Baja de prueba", "TERMINATION"]);
    await db.query(INSERT, [t.id, "IT_USE", "Motivo en uso", "JOB_CHANGE"]);
  }
  await db.query(INSERT, [a.id, "IT_NOT_USED", "Sin uso", "DATA_CHANGE"]);
}, 120_000);

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await db.end();
});

describe("the object's writes (D66, PR 5c, decision 8)", () => {
  it("prisma_app with ec.manage_event_reasons (edit) and AAL2 creates and edits a reason of its tenant", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, INSERT, [a.id, "IT_NEW", "Nuevo", "PAY_CHANGE"])).toBeNull();
      expect(await failure(app, "UPDATE public.event_reasons SET event = 'DATA_CHANGE' WHERE tenant_id = $1 AND code = 'IT_NEW'", [a.id])).toBeNull();
      expect(
        await failure(app, "INSERT INTO public.event_reason_labels (tenant_id, record_id, locale, label) SELECT $1, id, 'en-US', 'New' FROM public.event_reasons WHERE tenant_id = $1 AND code = 'IT_NEW'", [a.id]),
      ).toBeNull();
    });
  });

  it("refuses without AAL2, without the key (the employee), and for another tenant: 42501", async () => {
    await asApp(a.admin, async () => expect(await failure(app, INSERT, [a.id, "IT_AAL1", "Sin AAL2", "PAY_CHANGE"])).toMatchObject({ code: "42501" }), "aal1");
    await asApp(a.employee, async () => {
      expect(await failure(app, INSERT, [a.id, "IT_EMP", "Empleado", "PAY_CHANGE"])).toMatchObject({ code: "42501" });
      const { rowCount } = await app.query("UPDATE public.event_reasons SET effective_end = '2099-12-31' WHERE tenant_id = $1 AND code = 'PROMOTION'", [a.id]);
      expect(rowCount).toBe(0);
    });
    await asApp(a.admin, async () => {
      expect(await failure(app, INSERT, [b.id, "IT_CROSS", "Otro tenant", "PAY_CHANGE"])).toMatchObject({ code: "42501" });
      const { rowCount } = await app.query("UPDATE public.event_reasons SET effective_end = '2099-12-31' WHERE tenant_id = $1", [b.id]);
      expect(rowCount).toBe(0);
    });
    const { rows } = await db.query("SELECT effective_end FROM public.event_reasons WHERE tenant_id = $1 AND code = 'PROMOTION'", [b.id]);
    expect(rows[0].effective_end).toBeNull();
  });

  it("the code, the id and the tenant never change; an active reason needs an event, and the event is a value of ec_event", async () => {
    await asApp(a.admin, async () => {
      // No UPDATE grant on code: the column privilege refuses first.
      expect(await failure(app, "UPDATE public.event_reasons SET code = 'X' WHERE tenant_id = $1 AND code = 'IT_USE'", [a.id])).toMatchObject({ code: "42501" });
      expect(await failure(app, "UPDATE public.event_reasons SET event = NULL WHERE tenant_id = $1 AND code = 'IT_USE'", [a.id])).toMatchObject({
        code: "23514",
      });
      expect(await failure(app, "UPDATE public.event_reasons SET event = 'BONUS' WHERE tenant_id = $1 AND code = 'IT_USE'", [a.id])).toMatchObject({
        code: "23514",
        message: "picklist.code_not_offered",
        detail: "event",
        hint: "ec_event",
      });
    });
  });

  it("the Data API reads its tenant's reasons only and writes nothing; nobody deletes", async () => {
    const read = await a.employee.client.from("event_reasons").select("tenant_id, code");
    expect(read.error).toBeNull();
    expect(new Set(read.data!.map((r) => r.tenant_id))).toEqual(new Set([a.id]));
    expect(read.data!.map((r) => r.code)).toEqual(expect.arrayContaining(["HIRE", "PROMOTION", "ANNUAL_REVIEW", "IT_USE"]));
    const ins = await a.admin.client.from("event_reasons").insert({ tenant_id: a.id, code: "IT_API", name: "API", event: "PAY_CHANGE" });
    expect(ins.error?.code).toBe("42501");
    const upd = await a.admin.client.from("event_reasons").update({ status: "inactive" }).eq("code", "IT_USE");
    expect(upd.error?.code).toBe("42501");
    const del = await a.admin.client.from("event_reasons").delete().eq("code", "IT_USE");
    expect(del.error?.code).toBe("42501");
    await asApp(a.admin, async () => {
      expect(await failure(app, "DELETE FROM public.event_reasons WHERE tenant_id = $1 AND code = 'IT_USE'", [a.id])).toMatchObject({ code: "42501" });
    });
  });
});

describe("each EC table takes the reasons of its events (D66, PR 5c, decision 9)", () => {
  it("refuses with 23514 ec.event_not_allowed a reason of another event, naming the column and the event", async () => {
    const pay = await write(a.admin, "ec_compensation", a.employee.userId, { base_salary: 1000, currency: "MXN", event_reason: "TRANSFER" });
    expect(pay.error).toMatchObject({ code: "23514", message: "ec.event_not_allowed", details: "event_reason", hint: "TRANSFER" });
    const personal = await write(a.admin, "ec_personal_information", a.employee.userId, { first_name: "Ana", last_name: "Prueba", event_reason: "PROMOTION" });
    expect(personal.error).toMatchObject({ code: "23514", message: "ec.event_not_allowed", hint: "PROMOTION" });
    const termPay = await write(a.admin, "ec_compensation", a.employee.userId, { base_salary: 1000, currency: "MXN", event_reason: "IT_TERM" });
    expect(termPay.error).toMatchObject({ message: "ec.event_not_allowed", hint: "TERMINATION" });
  });

  it("accepts the table's events: TERMINATION and TRANSFER in the job, ANNUAL_REVIEW (PAY_CHANGE) in the pay, DATA_CHANGE in personal data", async () => {
    expect((await write(a.admin, "ec_job_information", a.employee.userId, { job_title: "Analista", event_reason: "IT_TERM" })).error).toBeNull();
    expect((await write(a.admin, "ec_job_information", a.employee.userId, { job_title: "Analista", event_reason: "TRANSFER" })).error).toBeNull();
    expect((await write(a.admin, "ec_compensation", a.employee.userId, { base_salary: 1000, currency: "MXN", event_reason: "ANNUAL_REVIEW" })).error).toBeNull();
    expect(
      (await write(a.admin, "ec_personal_information", a.employee.userId, { first_name: "Ana", last_name: "Prueba", event_reason: "DATA_CHANGE" })).error,
    ).toBeNull();
  });

  it("checks only a new or changed code: a person's next record keeping its stored reason is not refused", async () => {
    // Stored before the rule, as the platform did: a transfer reason on the pay.
    await db.query(
      "INSERT INTO public.ec_compensation (tenant_id, user_id, start_date, base_salary, currency, event_reason) VALUES ($1, $2, '2030-06-01', 1000, 'MXN', 'TRANSFER')",
      [a.id, a.manager.userId],
    );
    const keep = await write(a.admin, "ec_compensation", a.manager.userId, { base_salary: 1100, currency: "MXN", event_reason: "TRANSFER" });
    expect(keep.error).toBeNull();
    const fresh = await write(a.admin, "ec_compensation", a.admin.userId, { base_salary: 1100, currency: "MXN", event_reason: "TRANSFER" });
    expect(fresh.error).toMatchObject({ message: "ec.event_not_allowed" });
  });

  it("a code that is no reason, or another tenant's only, is mdf.reference_not_valid; the stored rows are not touched", async () => {
    await db.query(INSERT, [b.id, "IT_ONLY_B", "Solo en b", "JOB_CHANGE"]);
    for (const code of ["NOPE", "IT_ONLY_B"]) {
      const { error } = await write(a.admin, "ec_job_information", a.employee.userId, { job_title: "Analista", event_reason: code });
      expect(error, code).toMatchObject({ code: "23514", message: "mdf.reference_not_valid", details: "event_reason", hint: "event_reason" });
    }
  });
});

describe("the in-use rule (D66, PR 5c, decision 11)", () => {
  const today = async () => (await db.query<{ today: string }>("SELECT current_date::text AS today")).rows[0].today;
  const status = async (tenantId: string, code: string) =>
    (await app.query<{ status: string }>("SELECT status FROM public.event_reasons WHERE tenant_id = $1 AND code = $2", [tenantId, code])).rows[0]?.status;

  it("a reason a current record of any EC table uses is not deactivated; its validity may end; one not in use deactivates", async () => {
    const day = await today();
    await db.query(INSERT, [a.id, "IT_USE_PAY", "Sueldo en uso", "PAY_CHANGE"]);
    await db.query(INSERT, [a.id, "IT_USE_PER", "Datos en uso", "DATA_CHANGE"]);
    expect((await write(a.admin, "ec_job_information", a.manager.userId, { job_title: "Analista", event_reason: "IT_USE" }, day)).error).toBeNull();
    expect((await write(a.admin, "ec_compensation", a.admin.userId, { base_salary: 1000, currency: "MXN", event_reason: "IT_USE_PAY" }, day)).error).toBeNull();
    expect(
      (await write(a.admin, "ec_personal_information", a.admin.userId, { first_name: "Ana", last_name: "Prueba", event_reason: "IT_USE_PER" }, day)).error,
    ).toBeNull();
    await asApp(a.admin, async () => {
      for (const code of ["IT_USE", "IT_USE_PAY", "IT_USE_PER"]) {
        expect(await failure(app, "UPDATE public.event_reasons SET status = 'inactive' WHERE tenant_id = $1 AND code = $2", [a.id, code]), code).toMatchObject({
          code: "23514",
          message: "mdf.record_in_use",
        });
        expect(await failure(app, "UPDATE public.event_reasons SET effective_end = '2099-12-31' WHERE tenant_id = $1 AND code = $2", [a.id, code]), code).toBeNull();
      }
      const { rowCount } = await app.query("UPDATE public.event_reasons SET status = 'inactive' WHERE tenant_id = $1 AND code = 'IT_NOT_USED'", [a.id]);
      expect(rowCount).toBe(1);
      expect(await status(a.id, "IT_NOT_USED")).toBe("inactive");
    });
    // The same code in the other tenant is not in use there.
    await asApp(b.admin, async () => {
      const { rowCount } = await app.query("UPDATE public.event_reasons SET status = 'inactive' WHERE tenant_id = $1 AND code = 'IT_USE'", [b.id]);
      expect(rowCount).toBe(1);
      expect(await status(b.id, "IT_USE")).toBe("inactive");
    });
  });

  it("a superseded record does not hold a reason: it deactivates", async () => {
    await db.query(INSERT, [a.id, "IT_OLD_PAY", "Sueldo superado", "PAY_CHANGE"]);
    await db.query(
      "INSERT INTO public.ec_compensation (tenant_id, user_id, start_date, end_date, base_salary, currency, event_reason) VALUES ($1, $2, '2020-01-01', '2020-12-31', 900, 'MXN', 'IT_OLD_PAY')",
      [a.id, a.employee.userId],
    );
    await asApp(a.admin, async () => {
      const { rowCount } = await app.query("UPDATE public.event_reasons SET status = 'inactive' WHERE tenant_id = $1 AND code = 'IT_OLD_PAY'", [a.id]);
      expect(rowCount).toBe(1);
      expect(await status(a.id, "IT_OLD_PAY")).toBe("inactive");
    });
  });

  it("the event of a reason in use changes only to one its records' tables record (23514 ec.event_in_use)", async () => {
    await asApp(a.admin, async () => {
      // IT_USE is on a current job record: the job does not record PAY_CHANGE, it does record PROMOTION.
      expect(await failure(app, "UPDATE public.event_reasons SET event = 'PAY_CHANGE' WHERE tenant_id = $1 AND code = 'IT_USE'", [a.id])).toMatchObject({
        code: "23514",
        message: "ec.event_in_use",
        detail: "ec_job_information",
        hint: "PAY_CHANGE",
      });
      expect(await failure(app, "UPDATE public.event_reasons SET event = 'PROMOTION' WHERE tenant_id = $1 AND code = 'IT_USE'", [a.id])).toBeNull();
      // IT_USE_PAY is on a current pay record: DATA_CHANGE yes, TRANSFER no.
      expect(await failure(app, "UPDATE public.event_reasons SET event = 'TRANSFER' WHERE tenant_id = $1 AND code = 'IT_USE_PAY'", [a.id])).toMatchObject({
        message: "ec.event_in_use",
        detail: "ec_compensation",
        hint: "TRANSFER",
      });
      expect(await failure(app, "UPDATE public.event_reasons SET event = 'DATA_CHANGE' WHERE tenant_id = $1 AND code = 'IT_USE_PAY'", [a.id])).toBeNull();
      // A superseded record holds nothing; another tenant's records hold nothing here.
      expect(await failure(app, "UPDATE public.event_reasons SET event = 'TRANSFER' WHERE tenant_id = $1 AND code = 'IT_OLD_PAY'", [a.id])).toBeNull();
    });
    await asApp(b.admin, async () => {
      expect(await failure(app, "UPDATE public.event_reasons SET event = 'PAY_CHANGE' WHERE tenant_id = $1 AND code = 'IT_USE'", [b.id])).toBeNull();
    });
  });
});

describe("the app's event lists match the database (D66, PR 5c, decisions 8 and 10)", () => {
  it("EC_EVENTS are the closed values of ec_event", async () => {
    const { rows } = await db.query<{ code: string }>(
      `SELECT v.external_code AS code FROM public.picklist_values v JOIN public.picklists p ON p.tenant_id = v.tenant_id AND p.id = v.picklist_id
        WHERE p.tenant_id = $1 AND p.code = 'ec_event' AND p.values_closed ORDER BY v.external_code`,
      [a.id],
    );
    expect(rows.map((r) => r.code)).toEqual([...EC_EVENTS].sort());
  });

  it("each form offers only events its table records", async () => {
    const { rows } = await db.query<{ table_name: string; event: string }>("SELECT table_name, event FROM public.ec_event_reason_events()");
    for (const form of Object.keys(EVENT_REASON_FORMS) as EventReasonForm[]) {
      const recorded = rows.filter((r) => r.table_name === EVENT_REASON_FORM_TABLE[form]).map((r) => r.event);
      expect(recorded.length, form).toBeGreaterThan(0);
      for (const event of EVENT_REASON_FORMS[form]) expect(recorded, `${form} ${event}`).toContain(event);
    }
  });
});

describe("the migration (D66, PR 5c, decision 20)", () => {
  const EC = ["ec_job_information", "ec_compensation", "ec_personal_information"] as const;
  async function ecRows(tenantId: string): Promise<string[]> {
    const out: string[] = [];
    for (const table of EC) {
      const { rows } = await db.query<{ row: string }>(`SELECT to_jsonb(r)::text AS row FROM public."${table}" r WHERE r.tenant_id = $1 ORDER BY r.id`, [tenantId]);
      out.push(...rows.map((r) => `${table}:${r.row}`));
    }
    return out;
  }

  it("moves the picklist's values and the stored codes to the object without touching a row, and audits once", async () => {
    const t = await world.createTenant();
    // A tenant as it was before PR 5c: no reasons, the event_reason picklist with a system value, a retired one and its own.
    await db.query("DELETE FROM public.event_reasons WHERE tenant_id = $1", [t.id]);
    await db.query("BEGIN");
    const { rows: [list] } = await db.query<{ id: string }>(
      "INSERT INTO public.picklists (tenant_id, code, is_system) VALUES ($1, 'event_reason', true) RETURNING id",
      [t.id],
    );
    await db.query("INSERT INTO public.picklist_labels (tenant_id, picklist_id, locale, label) VALUES ($1, $2, 'es-MX', 'Motivo del evento')", [t.id, list.id]);
    for (const [code, status, es, en] of [
      ["PROMOTION", "active", "Ascenso", "Promotion"],
      ["ANNUAL_REVIEW", "inactive", "Revisión anual", null],
      ["CUSTOM_X", "active", "Personalizado", null],
    ] as const) {
      const { rows: [v] } = await db.query<{ id: string }>(
        "INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code, status) VALUES ($1, $2, $3, $4) RETURNING id",
        [t.id, list.id, code, status],
      );
      await db.query("INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label) VALUES ($1, $2, 'es-MX', $3)", [t.id, v.id, es]);
      if (en) await db.query("INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label) VALUES ($1, $2, 'en-US', $3)", [t.id, v.id, en]);
    }
    await db.query("COMMIT");
    await db.query(
      "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, event_reason) VALUES ($1, $2, '2015-01-01', 'Analista', 'CUSTOM_X')",
      [t.id, t.admin.userId],
    );
    await db.query(
      "INSERT INTO public.ec_compensation (tenant_id, user_id, start_date, base_salary, currency, event_reason) VALUES ($1, $2, '2015-01-01', 1000, 'MXN', 'Texto viejo')",
      [t.id, t.admin.userId],
    );
    await db.query(
      "INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, first_name, last_name, event_reason) VALUES ($1, $2, '2015-01-01', 'Ana', 'Legado', 'PROMOTION')",
      [t.id, t.admin.userId],
    );

    // On the admin: a fresh tenant gives the admin no EC row, so nothing overlaps.
    const before = await ecRows(t.id);
    // Another tenant's reasons and EC rows, which one tenant's migration never touches.
    const otherReasons = async () =>
      (await db.query("SELECT to_jsonb(r)::text AS row FROM public.event_reasons r WHERE r.tenant_id = $1 ORDER BY r.id", [a.id])).rows;
    const otherBefore = [await otherReasons(), await ecRows(a.id)];
    await db.query("SELECT public.event_reasons_migrate_tenant($1)", [t.id]);
    expect(await ecRows(t.id)).toEqual(before);

    const reasons = async () =>
      (
        await db.query(
          `SELECT r.code, r.name, r.event, r.status, r.effective_start::text AS start,
                  (SELECT l.label FROM public.event_reason_labels l WHERE l.record_id = r.id AND l.locale = 'en-US') AS en
             FROM public.event_reasons r WHERE r.tenant_id = $1 ORDER BY r.code`,
          [t.id],
        )
      ).rows;
    const migrated = await reasons();
    const by = new Map(migrated.map((r) => [r.code, r]));
    // A system value keeps its label, status and an event; the en-US label comes along.
    expect(by.get("PROMOTION")).toMatchObject({ name: "Ascenso", event: "PROMOTION", status: "active", en: "Promotion" });
    expect(by.get("ANNUAL_REVIEW")).toMatchObject({ event: "PAY_CHANGE", status: "inactive" });
    // The tenant's own value and a stored text: inactive and without an event.
    expect(by.get("CUSTOM_X")).toMatchObject({ name: "Personalizado", event: null, status: "inactive" });
    expect(by.get("Texto viejo")).toMatchObject({ name: "Texto viejo", event: null, status: "inactive", start: "1900-01-01" });
    // The system reasons the picklist lacked are added, active.
    for (const code of ["HIRE", "REHIRE", "TRANSFER", "PAY_CHANGE", "DATA_CHANGE"]) expect(by.get(code), code).toMatchObject({ status: "active" });
    expect(migrated).toHaveLength(9);

    const { rows: audit } = await db.query(
      "SELECT actor_kind, entity, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'EVENT_REASONS_MIGRATED'",
      [t.id],
    );
    expect(audit).toEqual([
      {
        actor_kind: "platform",
        entity: "event_reasons",
        diff: {
          from_picklist: 3,
          system_added: 5,
          absorbed_from_records: 1,
          active: 6,
          // What came over inactive from an active value, and the system values the tenant had turned off.
          deactivated: 1,
          deactivated_codes: ["CUSTOM_X"],
          system_inactive_codes: ["ANNUAL_REVIEW"],
        },
      },
    ]);

    // Again: nothing more, and no second entry.
    await db.query("SELECT public.event_reasons_migrate_tenant($1)", [t.id]);
    expect(await reasons()).toEqual(migrated);
    expect(await ecRows(t.id)).toEqual(before);
    const { rows: audits } = await db.query("SELECT count(*)::int AS n FROM public.audit_logs WHERE tenant_id = $1 AND action = 'EVENT_REASONS_MIGRATED'", [t.id]);
    expect(audits[0].n).toBe(1);
    expect([await otherReasons(), await ecRows(a.id)]).toEqual(otherBefore);
  });

  it("is the platform's only: no app role executes the migration's functions nor the event tables", async () => {
    // ec_event_reason_events() and the event guard too: only SECURITY DEFINER triggers read them.
    for (const fn of [
      "event_reasons_migrate_tenant(uuid)",
      "event_reasons_seed_system(uuid)",
      "event_reasons_absorb_legacy(uuid)",
      "ec_event_reason_events()",
      "event_reasons_event_guard()",
    ]) {
      for (const role of ["anon", "authenticated", "service_role", "prisma_app"]) {
        const { rows } = await db.query<{ ok: boolean }>("SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok", [role, `public.${fn}`]);
        expect(rows[0].ok, `${role} ${fn}`).toBe(false);
      }
    }
  });
});

describe("the key's backfill (D66, PR 5c, decision 8)", () => {
  /** The migration's own statement, between its markers. */
  const BACKFILL = (() => {
    const sql = readFileSync(path.join(MIGRATIONS, "20261216000100_d66_event_reasons_key.sql"), "utf-8");
    const match = /-- backfill:begin\n([\s\S]*?)-- backfill:end/.exec(sql);
    if (!match) throw new Error("the backfill markers are gone");
    return match[1];
  })();

  it("gives each live holder of admin.manage_picklists the reasons' key at the same action; nobody loses access; idempotent", async () => {
    const t = await world.createTenant();
    const role = async (name: string, keys: [string, string][], deleted = false) => {
      const { rows: [r] } = await db.query<{ id: string }>("INSERT INTO public.permission_roles (tenant_id, name) VALUES ($1, $2) RETURNING id", [t.id, name]);
      for (const [key, action] of [["admin_center.access", "view"], ...keys] as [string, string][]) {
        await db.query("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, $4)", [t.id, r.id, key, action]);
      }
      if (deleted) await db.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [r.id]);
      return r.id;
    };
    const viewer = await role("Lector de picklists", [["admin.manage_picklists", "view"]]);
    const editor = await role("Editor de picklists", [["admin.manage_picklists", "view"], ["admin.manage_picklists", "edit"]]);
    const none = await role("Sin picklists", [["admin.view_audit_logs", "view"]]);
    const gone = await role("Rol borrado", [["admin.manage_picklists", "edit"]], true);
    const before = (await db.query("SELECT role_id, permission_key, action FROM public.role_permissions WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY 1, 2, 3", [t.id])).rows;

    const keysOf = async (roleId: string) =>
      (
        await db.query<{ action: string }>(
          "SELECT action::text AS action FROM public.role_permissions WHERE role_id = $1 AND permission_key = 'ec.manage_event_reasons' AND deleted_at IS NULL ORDER BY 1",
          [roleId],
        )
      ).rows.map((r) => r.action);
    for (let run = 0; run < 2; run++) {
      await db.query("BEGIN");
      await db.query(BACKFILL);
      await db.query("COMMIT");
      expect(await keysOf(viewer)).toEqual(["view"]);
      expect(await keysOf(editor)).toEqual(["edit", "view"]);
      expect(await keysOf(none)).toEqual([]);
      expect(await keysOf(gone)).toEqual([]);
    }
    const after = (await db.query("SELECT role_id, permission_key, action FROM public.role_permissions WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY 1, 2, 3", [t.id])).rows;
    expect(after).toEqual(expect.arrayContaining(before));
  });
});
