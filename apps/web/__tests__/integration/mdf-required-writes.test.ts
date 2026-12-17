import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5e, decision 5): a field the tenant's published
 * configuration makes required is required by «Gestionar datos»'s writes, on
 * every save of a form and on every row of an import, whatever the record's
 * dates, against the version published when the write runs; the message names
 * the field with the tenant's label. What no form sends (ending a validity, a
 * status) still works on a record saved before the field became required, as
 * the database's trigger allows. The EC actions check the record the change
 * writes (the record in force with the change on top), and their dialogs get
 * the configuration with their options. Another tenant's configuration
 * changes nothing.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-mdf-required" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-mdf-required", "x-forwarded-for": "203.0.113.79" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const records = await import("@/app/(protected)/admin-center/manage-data/actions");
const configActions = await import("@/app/(protected)/admin-center/configure-objects/actions");
const { messages } = await import("@/lib/i18n/es-MX");
const { mdfCsvColumns } = await import("@/lib/mdf/csv");
const ec = await import("@/app/(protected)/employees/[id]/actions");
const { loadMdfForm, loadMdfList, loadMdfRecord } = await import("@/lib/mdf/admin-view");
const { loadPublishedConfig } = await import("@/lib/mdf/config-read");
const { toPortableConfig } = await import("@/lib/mdf/config");
const { prisma } = await import("@/lib/db/tenant-client");

const required = messages.mdfConfig.fieldRequired("Municipio");
const withId = (text: string) => `${text} Código: req-mdf-required`;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;

/** The tenant's manager, given the key of the organization's records (an HR task); the administrator configures. */
const editors = new Map<string, TestUser>();

function signIn(tenant: TestTenant, user: TestUser = editors.get(tenant.id)!) {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal: "aal2" });
}

function location(code: string, city: string | null, effectiveStart = "2020-01-01") {
  return {
    object: "location",
    code,
    labels: { "es-MX": `Sede ${code}`, "en-US": "" },
    effectiveStart,
    effectiveEnd: null,
    fields: { address: null, city, state: null, country: "MX", postal_code: null, timezone: "America/Mexico_City" },
  };
}

async function stored(tenantId: string, code: string): Promise<{ id: string; city: string | null; effective_end: string | null; updated_at: string } | undefined> {
  const { rows } = await db.query(
    `SELECT id, city, effective_end::text AS effective_end, updated_at::text AS updated_at FROM public.locations WHERE tenant_id = $1 AND code = $2`,
    [tenantId, code],
  );
  return rows[0];
}

type Setting = { required: boolean; visible: boolean; sortOrder: number; labelEs: string | null; labelEn: string | null };

/** Publishes, through «Configurar objetos» as the tenant's administrator, a version of an object with these settings changed. */
async function publishConfig(tenant: TestTenant, object: string, changes: Record<string, Partial<Setting>>): Promise<void> {
  signIn(tenant, tenant.admin);
  const created = await configActions.createConfigDraftAction({ object });
  if (!created.success || !created.data.editor.draft) throw new Error(created.success ? "no draft" : created.error);
  const draft = created.data.editor.draft;
  const fields: Record<string, Setting> = { ...draft.config.fields };
  for (const [code, change] of Object.entries(changes)) fields[code] = { ...fields[code], ...change };
  const saved = await configActions.saveConfigDraftAction({ object, versionId: draft.id, updatedAt: draft.updatedAt, fields });
  if (!saved.success || !saved.data.editor.draft) throw new Error(saved.success ? "no draft" : saved.error);
  const after = saved.data.editor.draft;
  const published = await configActions.publishConfigDraftAction({ object, versionId: after.id, updatedAt: after.updatedAt });
  if (!published.success) throw new Error(published.error);
}

const publishCityRequired = (tenant: TestTenant) => publishConfig(tenant, "location", { city: { required: true, visible: true, labelEs: "Municipio" } });

function csv(rows: Record<string, string>[]): FormData {
  const header = mdfCsvColumns("location");
  const lines = [header.join(","), ...rows.map((r) => header.map((c) => r[c] ?? "").join(","))];
  const form = new FormData();
  form.set("object", "location");
  form.set("file", new File([lines.join("\r\n") + "\r\n"], "location.csv", { type: "text/csv" }));
  return form;
}

function csvRow(code: string, city: string): Record<string, string> {
  return {
    code,
    "label_es-MX": `Sede ${code}`,
    status: "active",
    effective_start: "2019-06-01",
    country: "MX",
    timezone: "America/Mexico_City",
    city,
  };
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  for (const tenant of [a, b]) {
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds)
       VALUES ($1, 'write', 600, 60), ($1, 'api', 600, 60), ($1, 'import', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600, window_seconds = 60`,
      [tenant.id],
    );
    const role = await world.createCustomRole(tenant.id, [["ec.manage_org_structure", "edit"], ["admin_center.access", "view"]], "all");
    await world.grantRoleTo(tenant.id, role, tenant.manager.userId);
    editors.set(tenant.id, tenant.manager);
  }
  // Saved before the field becomes required.
  signIn(a);
  const old = await records.createMdfRecordAction(location("OLD", null));
  if (!old.success) throw new Error(old.error);
  await publishCityRequired(a);
}, 180_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("«Gestionar datos» with a field the published configuration requires (D66, PR 5e)", () => {
  it("refuses a new record without the field, also a back-dated one, on its field with the tenant's label, and writes nothing", async () => {
    signIn(a);
    expect(await records.createMdfRecordAction(location("NEW", null))).toEqual({ success: false, error: withId(required), field: "fields.city" });
    expect(await records.createMdfRecordAction(location("PAST", null, "2001-01-01"))).toEqual({
      success: false,
      error: withId(required),
      field: "fields.city",
    });
    expect(await stored(a.id, "NEW")).toBeUndefined();
    expect(await stored(a.id, "PAST")).toBeUndefined();

    expect(await records.createMdfRecordAction(location("NEW", "Monterrey"))).toMatchObject({ success: true, data: { changed: true } });
    expect(await stored(a.id, "NEW")).toMatchObject({ city: "Monterrey" });
  });

  it("asks for the field on every save of a record saved before, and ending its validity still works", async () => {
    signIn(a);
    const old = (await stored(a.id, "OLD"))!;
    const { code: _code, ...base } = location("OLD", null);
    const edit = { ...base, recordId: old.id, updatedAt: old.updated_at, labels: { "es-MX": "Sede renombrada", "en-US": "" } };
    expect(await records.updateMdfRecordAction(edit)).toEqual({ success: false, error: withId(required), field: "fields.city" });

    // No form sends the fields here: the database checks only what an UPDATE changes.
    const ended = await records.endMdfRecordValidityAction({ object: "location", recordId: old.id, updatedAt: old.updated_at, effectiveEnd: "2030-12-31" });
    expect(ended).toMatchObject({ success: true, data: { changed: true } });
    const after = (await stored(a.id, "OLD"))!;
    expect(after).toMatchObject({ city: null, effective_end: "2030-12-31" });

    const filled = await records.updateMdfRecordAction({ ...edit, updatedAt: after.updated_at, effectiveEnd: "2030-12-31", fields: { ...edit.fields, city: "Puebla" } });
    expect(filled).toMatchObject({ success: true, data: { changed: true } });
  });

  it("reports every row of an import without the field, on its line and column, and imports nothing", async () => {
    signIn(a);
    const result = await records.importMdfCsvAction(csv([csvRow("CSV-1", ""), csvRow("CSV-2", "Mérida"), csvRow("CSV-3", "")]));
    expect(result).toEqual({
      success: false,
      error: messages.mdf.csv.rejected(2),
      issues: [
        { line: 2, column: "city", message: required },
        { line: 4, column: "city", message: required },
      ],
    });
    expect(await stored(a.id, "CSV-2")).toBeUndefined();

    expect(await records.importMdfCsvAction(csv([csvRow("CSV-1", "Toluca"), csvRow("CSV-2", "Mérida")]))).toMatchObject({
      success: true,
      data: { created: 2 },
    });
  });

  it("leaves another tenant's records alone: without its own configuration, the field stays optional", async () => {
    signIn(b);
    expect(await records.createMdfRecordAction(location("NEW", null))).toMatchObject({ success: true });
  });
});

describe("the EC changes with fields the published configuration requires (D66, PR 5e)", () => {
  const bonus = messages.mdfConfig.fieldRequired("Bono anual (%)");
  let employee: TestUser;

  beforeAll(async () => {
    await publishConfig(a, "ec_compensation", { bonus_target: { required: true, visible: true, labelEs: "Bono anual (%)" } });
    await publishConfig(a, "ec_personal_information", { tax_id: { required: true, visible: true } });
    await publishConfig(a, "ec_job_information", { location: { required: true, visible: true, labelEs: "Sede" } });
    employee = await world.addMember(a.id, "employee");
  }, 120_000);

  async function payRows(userId: string): Promise<{ bonus_target: string | null; start_date: string }[]> {
    const { rows } = await db.query(`SELECT bonus_target::text, start_date::text FROM public.ec_compensation WHERE user_id = $1 ORDER BY start_date`, [userId]);
    return rows;
  }

  it("the dialog's options carry the configuration: the tenant's label, required, and a field the platform hides made visible", async () => {
    signIn(a, a.admin);
    const options = await ec.loadActionOptions({ employeeId: employee.userId, on: "2027-03-01" });
    if (!options.success) throw new Error(options.error);
    expect(options.data.configs.compensation.fields.bonus_target).toMatchObject({ required: true, visible: true, labelEs: "Bono anual (%)" });
    expect(options.data.configs.personal.fields.tax_id).toMatchObject({ required: true, visible: true });
    expect(options.data.configs.personal.fields.date_of_birth).toMatchObject({ required: false, visible: false });
    expect(options.data.configs.job.fields.location).toMatchObject({ required: true, visible: true, labelEs: "Sede" });
  });

  it("a pay change without the field is refused with its label, also a back-dated one, and nothing is written", async () => {
    signIn(a, a.admin);
    const pay = { userId: employee.userId, baseSalary: 30000, currency: "MXN", eventReason: "PAY_CHANGE" };
    expect(await ec.createCompensationChange({ ...pay, startDate: "2027-03-01" })).toEqual({ success: false, error: bonus });
    expect(await ec.createCompensationChange({ ...pay, startDate: "2019-03-01" })).toEqual({ success: false, error: bonus });
    expect(await payRows(employee.userId)).toEqual([]);

    expect(await ec.createCompensationChange({ ...pay, startDate: "2027-03-01", bonusTargetPct: 10 })).toMatchObject({ success: true });
    // The next change leaves it out: the record in force carries it, so the record it writes has it.
    expect(await ec.createCompensationChange({ ...pay, startDate: "2027-06-01", baseSalary: 32000 })).toMatchObject({ success: true });
    expect(await payRows(employee.userId)).toEqual([
      { bonus_target: "10.00", start_date: "2027-03-01" },
      { bonus_target: "10.00", start_date: "2027-06-01" },
    ]);
    // Clearing it is the same as leaving it empty.
    expect(await ec.createCompensationChange({ ...pay, startDate: "2027-09-01", bonusTargetPct: null })).toEqual({ success: false, error: bonus });
  });

  it("a job change without the field is refused with its label, also a back-dated one, and nothing is written", async () => {
    signIn(a, a.admin);
    const job = { userId: employee.userId, jobTitle: "Analista", eventReason: "PROMOTION" };
    const sede = messages.mdfConfig.fieldRequired("Sede");
    expect(await ec.createJobChange({ ...job, startDate: "2027-03-01" })).toEqual({ success: false, error: sede });
    expect(await ec.createJobChange({ ...job, startDate: "2019-03-01" })).toEqual({ success: false, error: sede });
    const { rows } = await db.query("SELECT count(*)::int AS n FROM public.ec_job_information WHERE user_id = $1", [employee.userId]);
    expect(rows).toEqual([{ n: 0 }]);
  });

  it("a personal data change without the field is refused on that field, for the form to show it on its step", async () => {
    signIn(a, a.admin);
    const personal = { userId: employee.userId, startDate: "2027-03-01", firstName: "Ana", lastName: "López", country: "MX", eventReason: "DATA_CHANGE" };
    expect(await ec.createPersonalInfoChange(personal)).toEqual({
      success: false,
      error: messages.personalInfoForm.fixFields,
      fieldErrors: { taxId: messages.mdfConfig.fieldRequired(messages.mdf.fields.ec_personal_information.tax_id) },
    });
    expect(await ec.createPersonalInfoChange({ ...personal, taxId: "LOAA800101AB1" })).toMatchObject({ success: true });
  });

  // The dialog does not show a hidden field and sends nothing for it, so its value is not sent to the browser.
  it("the dialog's current values leave out what the configuration hides, and carry what it shows", async () => {
    await db.query(
      "UPDATE public.ec_personal_information SET date_of_birth = DATE '1980-01-01', national_id = 'PEPL800101HDFRRS09' WHERE user_id = $1 AND end_date IS NULL",
      [employee.userId],
    );
    signIn(a, a.admin);
    const options = await ec.loadActionOptions({ employeeId: employee.userId, on: "2027-03-01" });
    if (!options.success) throw new Error(options.error);
    expect(options.data.currentPersonal).toMatchObject({ firstName: "Ana", lastName: "López", taxId: "LOAA800101AB1", country: "MX" });
    expect(options.data.currentPersonal?.dateOfBirth).toBeUndefined();
    expect(options.data.currentPersonal?.nationalId).toBeUndefined();
  });

  it("another tenant's pay changes are not affected", async () => {
    const other = await world.addMember(b.id, "employee");
    signIn(b, b.admin);
    expect(
      await ec.createCompensationChange({ userId: other.userId, startDate: "2027-03-01", baseSalary: 30000, currency: "MXN", eventReason: "PAY_CHANGE" }),
    ).toMatchObject({ success: true });
  });
});

describe("what «Gestionar datos» reads (D66, PR 5e)", () => {
  it("the form gets the published configuration of its object; another tenant gets the platform's", async () => {
    signIn(a);
    const form = await loadMdfForm("location");
    expect(form.error).toBeNull();
    expect(form.config.version).not.toBeNull();
    expect(form.config.fields.city).toMatchObject({ required: true, visible: true, labelEs: "Municipio" });
    signIn(b);
    const other = await loadMdfForm("location");
    expect(other.config.version).toBeNull();
    expect(other.config.fields.city).toMatchObject({ required: false, visible: true, labelEs: null });
  });

  it("marks an inactive reason without its event («Sin evento»), not an inactive one with its event, nor an active one", async () => {
    for (const [code, event, status] of [
      ["LEGACY-NO-EVENT", null, "inactive"],
      ["OLD-WITH-EVENT", "PAY_CHANGE", "inactive"],
    ] as const) {
      await db.query(`INSERT INTO public.event_reasons (tenant_id, code, name, event, status, effective_start) VALUES ($1, $2, $3, $4, $5, DATE '2020-01-01')`, [
        a.id,
        code,
        `Motivo ${code}`,
        event,
        status,
      ]);
    }
    signIn(a, a.admin);
    const list = await loadMdfList("event_reason");
    expect(list.error).toBeNull();
    const marked = list.records.filter((r) => r.noEvent).map((r) => r.code);
    expect(marked).toEqual(["LEGACY-NO-EVENT"]);
    expect(list.records.find((r) => r.code === "ANNUAL_REVIEW")).toMatchObject({ status: "active", noEvent: false });
    const legacy = list.records.find((r) => r.code === "LEGACY-NO-EVENT")!;
    expect((await loadMdfRecord("event_reason", legacy.id)).record).toMatchObject({ noEvent: true, fields: { event: null } });
    // Only the reasons have the mark.
    expect((await loadMdfList("location")).records.every((r) => r.noEvent === false)).toBe(true);
  });
});

describe("the configuration's portable form (D58, PR 5e)", () => {
  it("travels by (object, field) from the published version only: a draft does not, and no id or version number does", async () => {
    signIn(a, a.admin);
    // A draft that relabels the field, not published.
    const created = await configActions.createConfigDraftAction({ object: "location" });
    if (!created.success || !created.data.editor.draft) throw new Error(created.success ? "no draft" : created.error);
    const draft = created.data.editor.draft;
    const fields = { ...draft.config.fields, city: { ...draft.config.fields.city, labelEs: "Borrador" } };
    expect(await configActions.saveConfigDraftAction({ object: "location", versionId: draft.id, updatedAt: draft.updatedAt, fields })).toMatchObject({
      success: true,
    });

    const { config, error } = await loadPublishedConfig("location");
    expect(error).toBeNull();
    const portable = toPortableConfig(config);
    expect(portable.map((p) => p.field)).toEqual(["address", "city", "state", "country", "postal_code", "timezone"]);
    expect(portable.find((p) => p.field === "city")).toEqual({ object: "location", field: "city", required: true, visible: true, order: 20, labels: { "es-MX": "Municipio" } });
    const text = JSON.stringify(portable);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(text).not.toContain("version");
    expect(text).not.toContain("Borrador");

    // Another tenant with nothing published has nothing to send.
    signIn(b, b.admin);
    expect(toPortableConfig((await loadPublishedConfig("location")).config)).toEqual([]);
  });
});
