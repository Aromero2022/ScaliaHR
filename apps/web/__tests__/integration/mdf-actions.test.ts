import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { setModules } from "./helpers/modules";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5b): «Gestionar datos»'s Server Actions against the local
 * database, each with the person's own session. A write runs as prisma_app
 * under the session's claims and AAL2; RLS asks the object's key
 * (ec.manage_org_structure, edit) and the EC module, and the record and its
 * MDF_* audit entry are written in one transaction. References travel by code.
 * Refused: another tenant, an employee without the key, a session without
 * AAL2, the module off, an object or field the registry does not list, a
 * stale version, a code change, and deactivating a record in use.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-mdf-actions" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-mdf-actions", "x-forwarded-for": "203.0.113.77" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const actions = await import("@/app/(protected)/admin-center/manage-data/actions");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.mdf.errors;
const withId = (text: string) => `${text} Código: req-mdf-actions`;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let editorA: TestUser;
let editorB: TestUser;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

const WINDOW = { effectiveStart: "2020-01-01", effectiveEnd: null };

function legalEntity(code: string, es: string, more: { en?: string; rfc?: string | null; country?: string } = {}) {
  return {
    object: "legal_entity",
    code,
    labels: { "es-MX": es, "en-US": more.en ?? "" },
    ...WINDOW,
    fields: { country: more.country ?? "MX", rfc: more.rfc ?? null },
  };
}

function department(code: string, es: string, fields: Partial<Record<"parent" | "legal_entity" | "business_unit" | "location" | "cost_center", string | null>> = {}) {
  return {
    object: "department",
    code,
    labels: { "es-MX": es, "en-US": "" },
    ...WINDOW,
    fields: { parent: null, legal_entity: null, business_unit: null, location: null, cost_center: null, ...fields },
  };
}

interface Stored {
  id: string;
  code: string;
  name: string;
  status: string;
  effective_end: string | null;
  updated_at: string;
}

async function stored(table: string, tenantId: string, code: string): Promise<Stored | undefined> {
  const { rows } = await db.query<Stored>(
    `SELECT id, code, name, status, effective_end::text AS effective_end, updated_at::text AS updated_at
       FROM public.${table} WHERE tenant_id = $1 AND code = $2`,
    [tenantId, code],
  );
  return rows[0];
}

async function labelsOf(table: string, recordId: string): Promise<Record<string, string>> {
  const { rows } = await db.query<{ locale: string; label: string }>(`SELECT locale, label FROM public.${table} WHERE record_id = $1`, [recordId]);
  return Object.fromEntries(rows.map((r) => [r.locale, r.label]));
}

interface AuditRow {
  action: string;
  entity: string;
  entity_id: string;
  user_id: string | null;
  diff: Record<string, unknown>;
}

async function audits(tenantId: string, entityId: string): Promise<AuditRow[]> {
  const { rows } = await db.query<AuditRow>(
    `SELECT action, entity, entity_id, user_id, diff FROM public.audit_logs
      WHERE tenant_id = $1 AND entity_id = $2 AND action LIKE 'MDF_%' ORDER BY created_at, id`,
    [tenantId, entityId],
  );
  return rows;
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
  }
  // The editors are managers given a role with the key: an HR task, not an administrator's. «Gestionar datos»
  // is a hub tool, so the role holds admin_center.access too (D63, safeguard 4).
  // PR 5c: and the reasons' key, for the event of a reason in use.
  const roleA = await world.createCustomRole(
    a.id,
    [["ec.manage_org_structure", "edit"], ["ec.manage_event_reasons", "edit"], ["admin_center.access", "view"]],
    "all",
  );
  await world.grantRoleTo(a.id, roleA, a.manager.userId);
  editorA = a.manager;
  const roleB = await world.createCustomRole(b.id, [["ec.manage_org_structure", "edit"], ["admin_center.access", "view"]], "all");
  await world.grantRoleTo(b.id, roleB, b.manager.userId);
  editorB = b.manager;
}, 180_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("create and edit (D66, PR 5b)", () => {
  it("creates a legal entity with its labels and one MDF_RECORD_CREATED entry, and returns it as saved", async () => {
    signIn(a, editorA);
    const result = await actions.createMdfRecordAction(legalEntity("MX-01", "Scalia México", { en: "Scalia Mexico", rfc: "SME010101AB1" }));
    expect(result).toMatchObject({ success: true, data: { changed: true } });
    const row = await stored("legal_entities", a.id, "MX-01");
    expect(row).toMatchObject({ name: "Scalia México", status: "active", effective_end: null });
    expect(await labelsOf("legal_entity_labels", row!.id)).toEqual({ "es-MX": "Scalia México", "en-US": "Scalia Mexico" });
    if (result.success) {
      expect(result.data.record).toMatchObject({
        id: row!.id,
        code: "MX-01",
        labels: { "es-MX": "Scalia México", "en-US": "Scalia Mexico" },
        fields: { country: "MX", rfc: "SME010101AB1" },
      });
    }
    const [entry] = await audits(a.id, row!.id);
    expect(entry).toMatchObject({ action: "MDF_RECORD_CREATED", entity: "legal_entity", entity_id: row!.id, user_id: editorA.userId });
    expect(entry.diff).toMatchObject({ code: "MX-01", values: { country: { old: null, new: "MX" }, "label.es-MX": { old: null, new: "Scalia México" } } });
  });

  it("stores a reference given by code as the record's id, and returns it by code", async () => {
    signIn(a, editorA);
    const result = await actions.createMdfRecordAction({
      object: "business_unit",
      code: "BU-RETAIL",
      labels: { "es-MX": "Retail", "en-US": "" },
      ...WINDOW,
      fields: { legal_entity: "MX-01" },
    });
    expect(result).toMatchObject({ success: true, data: { record: { fields: { legal_entity: "MX-01" } } } });
    const { rows } = await db.query<{ ok: boolean }>(
      `SELECT bu.legal_entity_id = le.id AS ok FROM public.business_units bu
         JOIN public.legal_entities le ON le.tenant_id = bu.tenant_id AND le.code = 'MX-01'
        WHERE bu.tenant_id = $1 AND bu.code = 'BU-RETAIL'`,
      [a.id],
    );
    expect(rows).toEqual([{ ok: true }]);
  });

  it("refuses a reference to a code the tenant does not have, on its field (another tenant's code included)", async () => {
    signIn(b, editorB);
    expect(await actions.createMdfRecordAction(legalEntity("B-01", "Otra empresa"))).toMatchObject({ success: true });
    signIn(a, editorA);
    const result = await actions.createMdfRecordAction(department("D-FOREIGN", "Ajeno", { legal_entity: "B-01" }));
    expect(result).toEqual({ success: false, error: withId(t.referenceUnknown), field: "fields.legal_entity" });
    expect(await stored("departments", a.id, "D-FOREIGN")).toBeUndefined();
  });

  it("refuses a duplicate code on the code field, and a code outside the new-code shape before the database", async () => {
    signIn(a, editorA);
    expect(await actions.createMdfRecordAction(legalEntity("MX-01", "Repetida"))).toEqual({ success: false, error: withId(t.duplicateCode), field: "code" });
    expect(await actions.createMdfRecordAction(legalEntity("mx 02", "Minúsculas"))).toEqual({ success: false, error: t.codeInvalid, field: "code" });
  });

  it("checks each field from the registry: required, lengths, a country value, an IANA time zone", async () => {
    signIn(a, editorA);
    expect(await actions.createMdfRecordAction(legalEntity("MX-02", "Sin país", { country: "" }))).toEqual({
      success: false,
      error: t.fieldRequired,
      field: "fields.country",
    });
    expect(await actions.createMdfRecordAction(legalEntity("MX-02", "RFC corto", { rfc: "ABC" }))).toEqual({
      success: false,
      error: t.textLength(12, 13),
      field: "fields.rfc",
    });
    // A country code that is not a value of the country picklist: the database's picklist_codes_check, on its field.
    expect(await actions.createMdfRecordAction(legalEntity("MX-02", "País raro", { country: "XX" }))).toEqual({
      success: false,
      error: withId(t["picklist.code_not_offered"]),
      field: "fields.country",
    });
    const location = (timezone: string) => ({
      object: "location",
      code: "LOC-TZ",
      labels: { "es-MX": "Sede", "en-US": "" },
      ...WINDOW,
      fields: { address: null, city: null, state: null, country: "MX", postal_code: null, timezone },
    });
    expect(await actions.createMdfRecordAction(location("Mars/Olympus"))).toEqual({ success: false, error: t.timezoneInvalid, field: "fields.timezone" });
    expect(await actions.createMdfRecordAction(location("America/Mexico_City"))).toMatchObject({ success: true });
  });

  it("refuses an object or a field the registry does not list, and a code in an edit (.strict())", async () => {
    signIn(a, editorA);
    expect(await actions.createMdfRecordAction({ ...legalEntity("MX-03", "X"), object: "users" })).toEqual({ success: false, error: t.invalidInput });
    expect(await actions.createMdfRecordAction({ ...legalEntity("MX-03", "X"), fields: { country: "MX", rfc: null, tenant_id: b.id } })).toEqual({
      success: false,
      error: t.invalidInput,
    });
    const row = await stored("legal_entities", a.id, "MX-01");
    const edit = { object: "legal_entity", recordId: row!.id, updatedAt: row!.updated_at, labels: { "es-MX": "Scalia México" }, ...WINDOW, fields: { country: "MX", rfc: "SME010101AB1" } };
    expect(await actions.updateMdfRecordAction({ ...edit, code: "MX-99" })).toEqual({ success: false, error: t.invalidInput });
    expect((await stored("legal_entities", a.id, "MX-01"))?.code).toBe("MX-01");
  });

  it("edits labels and fields: the name follows es-MX, one MDF_RECORD_UPDATED with old and new; nothing when unchanged", async () => {
    signIn(a, editorA);
    const row = await stored("legal_entities", a.id, "MX-01");
    const edit = {
      object: "legal_entity",
      recordId: row!.id,
      updatedAt: row!.updated_at,
      labels: { "es-MX": "Scalia México SA", "en-US": "Scalia Mexico" },
      ...WINDOW,
      fields: { country: "MX", rfc: "SME010101AB2" },
    };
    expect(await actions.updateMdfRecordAction(edit)).toMatchObject({ success: true, data: { changed: true } });
    const after = await stored("legal_entities", a.id, "MX-01");
    expect(after?.name).toBe("Scalia México SA");
    const entries = (await audits(a.id, row!.id)).filter((e) => e.action === "MDF_RECORD_UPDATED");
    expect(entries).toHaveLength(1);
    expect(entries[0].diff).toEqual({
      code: "MX-01",
      changes: { rfc: { old: "SME010101AB1", new: "SME010101AB2" }, "label.es-MX": { old: "Scalia México", new: "Scalia México SA" } },
    });

    // The same values again: nothing written, nothing audited.
    expect(await actions.updateMdfRecordAction({ ...edit, updatedAt: after!.updated_at })).toMatchObject({ success: true, data: { changed: false } });
    expect((await audits(a.id, row!.id)).filter((e) => e.action === "MDF_RECORD_UPDATED")).toHaveLength(1);
  });

  it("refuses an edit made on a version someone else changed since, and an English label emptied", async () => {
    signIn(a, editorA);
    const row = await stored("legal_entities", a.id, "MX-01");
    const edit = {
      object: "legal_entity",
      recordId: row!.id,
      updatedAt: "2001-01-01T00:00:00Z",
      labels: { "es-MX": "Otra", "en-US": "Scalia Mexico" },
      ...WINDOW,
      fields: { country: "MX", rfc: "SME010101AB2" },
    };
    expect(await actions.updateMdfRecordAction(edit)).toEqual({ success: false, error: withId(t.changed) });
    expect(await actions.updateMdfRecordAction({ ...edit, updatedAt: row!.updated_at, labels: { "es-MX": "Otra", "en-US": "" } })).toEqual({
      success: false,
      error: withId(t.labelCannotClear),
      field: "labels.en-US",
    });
    expect((await stored("legal_entities", a.id, "MX-01"))?.name).toBe("Scalia México SA");
  });

  it("an English label changed since moves the record's version: an edit made on the older one is refused, not lost", async () => {
    signIn(a, editorA);
    const seen = await stored("legal_entities", a.id, "MX-01");
    const edit = {
      object: "legal_entity",
      recordId: seen!.id,
      updatedAt: seen!.updated_at,
      labels: { "es-MX": "Scalia México SA", "en-US": "Scalia Mexico" },
      ...WINDOW,
      fields: { country: "MX", rfc: "SME010101AB2" },
    };
    // One editor changes only the English label: the record's version moves with it.
    expect(await actions.updateMdfRecordAction({ ...edit, labels: { ...edit.labels, "en-US": "Scalia Mexico Inc" } })).toMatchObject({
      success: true,
      data: { changed: true },
    });
    const after = await stored("legal_entities", a.id, "MX-01");
    expect(after?.updated_at).not.toBe(seen?.updated_at);
    // Another, still on the version before, saves another field with the old English label: refused.
    expect(await actions.updateMdfRecordAction({ ...edit, fields: { country: "MX", rfc: "SME010101AB3" } })).toEqual({ success: false, error: withId(t.changed) });
    const { rows } = await db.query<{ label: string }>("SELECT label FROM public.legal_entity_labels WHERE record_id = $1 AND locale = 'en-US'", [seen!.id]);
    expect(rows).toEqual([{ label: "Scalia Mexico Inc" }]);
    expect((await stored("legal_entities", a.id, "MX-01"))?.updated_at).toBe(after?.updated_at);
  });
});

describe("one transaction and the limit (D66, PR 5b)", () => {
  it("writes the record and its MDF_* entry together: when the entry cannot be written, neither is", async () => {
    signIn(a, editorA);
    const row = await stored("legal_entities", a.id, "MX-01");
    // A test trigger refuses this tenant's MDF entries; dropped in finally (the files run one at a time).
    await db.query(`CREATE FUNCTION public.test_refuse_mdf_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action LIKE 'MDF_%' AND NEW.tenant_id = '${a.id}'::uuid THEN RAISE EXCEPTION 'test: audit refused'; END IF; RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER test_refuse_mdf_audit BEFORE INSERT ON public.audit_logs
      FOR EACH ROW EXECUTE FUNCTION public.test_refuse_mdf_audit()`);
    try {
      expect(await actions.createMdfRecordAction(legalEntity("MX-NOAUDIT", "Sin bitácora"))).toEqual({ success: false, error: withId(t.saveError) });
      const edit = {
        object: "legal_entity",
        recordId: row!.id,
        updatedAt: row!.updated_at,
        labels: { "es-MX": "Scalia México SA", "en-US": "Scalia Mexico Inc" },
        ...WINDOW,
        fields: { country: "MX", rfc: "SME010101AB9" },
      };
      expect(await actions.updateMdfRecordAction(edit)).toEqual({ success: false, error: withId(t.saveError) });
    } finally {
      await db.query("DROP TRIGGER IF EXISTS test_refuse_mdf_audit ON public.audit_logs");
      await db.query("DROP FUNCTION IF EXISTS public.test_refuse_mdf_audit()");
    }
    expect(await stored("legal_entities", a.id, "MX-NOAUDIT")).toBeUndefined();
    expect(await stored("legal_entities", a.id, "MX-01")).toEqual(row);
  });

  it("the write bucket: the tenant's limit refuses the next write with the wait, and nothing is written", async () => {
    const limited = await world.createTenant();
    const role = await world.createCustomRole(limited.id, [["ec.manage_org_structure", "edit"], ["admin_center.access", "view"]], "all");
    await world.grantRoleTo(limited.id, role, limited.manager.userId);
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 1, 3600)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 1, window_seconds = 3600`,
      [limited.id],
    );
    signIn(limited, limited.manager);
    expect(await actions.createMdfRecordAction(legalEntity("LIM-01", "Primera"))).toMatchObject({ success: true });
    const first = await stored("legal_entities", limited.id, "LIM-01");
    const refusedCreate = await actions.createMdfRecordAction(legalEntity("LIM-02", "Segunda"));
    const refusedStatus = await actions.setMdfRecordStatusAction({ object: "legal_entity", recordId: first!.id, updatedAt: first!.updated_at, status: "inactive" });
    for (const result of [refusedCreate, refusedStatus]) {
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toMatch(/^Demasiados intentos\. Intenta de nuevo en \d+ (segundos|minutos)\.$/);
    }
    expect(await stored("legal_entities", limited.id, "LIM-02")).toBeUndefined();
    expect(await stored("legal_entities", limited.id, "LIM-01")).toEqual(first);
  });
});

describe("who may write (D66, PR 5b)", () => {
  it("refuses an employee without the key, a session without AAL2, and no tenant", async () => {
    signIn(a, a.employee);
    expect(await actions.createMdfRecordAction(legalEntity("MX-NOKEY", "Sin clave"))).toEqual({ success: false, error: t.noPermission });
    signIn(a, editorA, "aal1");
    expect(await actions.createMdfRecordAction(legalEntity("MX-NOMFA", "Sin MFA"))).toEqual({ success: false, error: t.needsMfa });
    mockGetClaims.mockResolvedValue({ userId: editorA.authId, email: editorA.email, tenantId: null, appRole: null, aal: "aal2" });
    expect(await actions.createMdfRecordAction(legalEntity("MX-NOTENANT", "Sin empresa"))).toEqual({ success: false, error: t.noSession });
    expect(await stored("legal_entities", a.id, "MX-NOKEY")).toBeUndefined();
    expect(await stored("legal_entities", a.id, "MX-NOMFA")).toBeUndefined();
  });

  it("the key decides, not the role: an administrator whose role loses it is refused", async () => {
    // The administrator's role is given the key, and writes…
    await db.query(
      "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'ec.manage_org_structure', 'edit')",
      [a.id, a.adminRoleId],
    );
    signIn(a, a.admin);
    expect(await actions.createMdfRecordAction(legalEntity("MX-ADMIN-KEY", "Admin con clave"))).toMatchObject({ success: true });
    // …then loses it: the same administrator is refused at the next request.
    await db.query(
      "DELETE FROM public.role_permissions WHERE tenant_id = $1 AND role_id = $2 AND permission_key = 'ec.manage_org_structure'",
      [a.id, a.adminRoleId],
    );
    expect(await actions.createMdfRecordAction(legalEntity("MX-ADMIN", "Admin"))).toEqual({ success: false, error: t.noPermission });
    expect(await stored("legal_entities", a.id, "MX-ADMIN")).toBeUndefined();
  });

  it("does not see or change another tenant's record: its id reads as gone", async () => {
    const foreign = await stored("legal_entities", b.id, "B-01");
    signIn(a, editorA);
    const result = await actions.setMdfRecordStatusAction({ object: "legal_entity", recordId: foreign!.id, updatedAt: foreign!.updated_at, status: "inactive" });
    expect(result).toEqual({ success: false, error: withId(t.notFound) });
    expect((await stored("legal_entities", b.id, "B-01"))?.status).toBe("active");
  });

  it("the module: the objects are EC's, which no tenant can switch off (D64), and the key's module is checked by RLS", async () => {
    const { rows: objects } = await db.query<{ module: string }>("SELECT DISTINCT module::text AS module FROM public.mdf_objects WHERE kind = 'foundation'");
    expect(objects).toEqual([{ module: "ec" }]);
    // EC is the base module: its license and switch cannot be taken away, so its records' writes are never frozen by it.
    await expect(setModules(db, a.id, { ec: false })).rejects.toThrow(/tenant_modules_ec_enabled/);
    const { rows: key } = await db.query<{ module: string }>(
      "SELECT module::text AS module FROM public.rbp_permission_catalog WHERE key = 'ec.manage_org_structure' AND action = 'edit'",
    );
    expect(key).toEqual([{ module: "ec" }]);
    signIn(a, editorA);
    expect(await actions.createMdfRecordAction(legalEntity("MX-MODULE", "Con EC"))).toMatchObject({ success: true });
  });
});

describe("status and validity: the rule of use (D66, as D65's decision 12)", () => {
  it("refuses to deactivate a department an active employee belongs to; its validity ends instead; once unused it deactivates", async () => {
    signIn(a, editorA);
    expect(await actions.createMdfRecordAction(department("D-OPS", "Operaciones"))).toMatchObject({ success: true });
    const dept = await stored("departments", a.id, "D-OPS");
    const person = await world.addMember(a.id, "employee");
    await db.query("UPDATE public.users SET department_id = $1 WHERE id = $2", [dept!.id, person.userId]);

    const deactivate = { object: "department", recordId: dept!.id, updatedAt: dept!.updated_at, status: "inactive" };
    expect(await actions.setMdfRecordStatusAction(deactivate)).toEqual({ success: false, error: withId(t["mdf.record_in_use"]) });
    expect((await stored("departments", a.id, "D-OPS"))?.status).toBe("active");

    expect(await actions.endMdfRecordValidityAction({ object: "department", recordId: dept!.id, updatedAt: dept!.updated_at, effectiveEnd: "2031-12-31" })).toMatchObject({
      success: true,
      data: { changed: true, record: { effectiveEnd: "2031-12-31" } },
    });
    const ended = await stored("departments", a.id, "D-OPS");
    expect(ended?.effective_end).toBe("2031-12-31");

    await db.query("UPDATE public.users SET department_id = NULL WHERE id = $1", [person.userId]);
    expect(await actions.setMdfRecordStatusAction({ ...deactivate, updatedAt: ended!.updated_at })).toMatchObject({ success: true, data: { changed: true } });
    const entries = (await audits(a.id, dept!.id)).map((e) => e.action);
    expect(entries).toEqual(["MDF_RECORD_CREATED", "MDF_RECORD_UPDATED", "MDF_RECORD_DEACTIVATED"]);
  });

  it("refuses a department as its own ancestor (the cycle guard), on the parent field", async () => {
    signIn(a, editorA);
    expect(await actions.createMdfRecordAction(department("D-TOP", "Dirección"))).toMatchObject({ success: true });
    expect(await actions.createMdfRecordAction(department("D-SUB", "Subdirección", { parent: "D-TOP" }))).toMatchObject({ success: true });
    const top = await stored("departments", a.id, "D-TOP");
    const result = await actions.updateMdfRecordAction({
      object: "department",
      recordId: top!.id,
      updatedAt: top!.updated_at,
      labels: { "es-MX": "Dirección" },
      ...WINDOW,
      fields: { parent: "D-SUB", legal_entity: null, business_unit: null, location: null, cost_center: null },
    });
    expect(result).toEqual({ success: false, error: withId(t["mdf.parent_cycle"]), field: "fields.parent" });
  });

  it("D66 (PR 5c): refuses changing the event of a reason in use to one its record's table does not record, on the event field", async () => {
    signIn(a, editorA);
    expect(
      await actions.createMdfRecordAction({ object: "event_reason", code: "R-USED", labels: { "es-MX": "Motivo usado" }, ...WINDOW, fields: { event: "JOB_CHANGE", workflow: null } }),
    ).toMatchObject({ success: true });
    const reason = await stored("event_reasons", a.id, "R-USED");
    const person = await world.addMember(a.id, "employee");
    // A current job record with the reason, as the platform writes it.
    await db.query("INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, event_reason) VALUES ($1, $2, '2024-01-01', 'Analista', 'R-USED')", [
      a.id,
      person.userId,
    ]);
    const edit = { object: "event_reason", recordId: reason!.id, updatedAt: reason!.updated_at, labels: { "es-MX": "Motivo usado" }, ...WINDOW };
    expect(await actions.updateMdfRecordAction({ ...edit, fields: { event: "PAY_CHANGE", workflow: null } })).toEqual({
      success: false,
      error: withId(t["ec.event_in_use"]),
      field: "fields.event",
    });
    expect((await db.query("SELECT event FROM public.event_reasons WHERE id = $1", [reason!.id])).rows[0].event).toBe("JOB_CHANGE");
    // An event the job records is fine.
    expect(await actions.updateMdfRecordAction({ ...edit, fields: { event: "PROMOTION", workflow: null } })).toMatchObject({ success: true, data: { changed: true } });
  });

  it("D66 (PR 5c): an active reason without an event is refused on the event field, when created and when a legacy one is activated", async () => {
    signIn(a, editorA);
    expect(
      await actions.createMdfRecordAction({ object: "event_reason", code: "R-NOEVENT", labels: { "es-MX": "Sin evento" }, ...WINDOW, fields: { event: null, workflow: null } }),
    ).toEqual({ success: false, error: withId(t["event_reason.event_required"]), field: "fields.event" });
    expect(await stored("event_reasons", a.id, "R-NOEVENT")).toBeUndefined();
    // A legacy reason, as the migration left it: inactive and without an event.
    await db.query("INSERT INTO public.event_reasons (tenant_id, code, name, status) VALUES ($1, 'R-LEGACY', 'Legado', 'inactive')", [a.id]);
    const legacy = await stored("event_reasons", a.id, "R-LEGACY");
    expect(
      await actions.setMdfRecordStatusAction({ object: "event_reason", recordId: legacy!.id, updatedAt: legacy!.updated_at, status: "active" }),
    ).toEqual({ success: false, error: withId(t["event_reason.event_required"]), field: "fields.event" });
    expect((await db.query("SELECT status FROM public.event_reasons WHERE id = $1", [legacy!.id])).rows[0].status).toBe("inactive");
  });

  it("refuses a reference to an inactive record, on its field (the reference trigger)", async () => {
    signIn(a, editorA);
    expect(await actions.createMdfRecordAction(legalEntity("MX-OLD", "Antigua"))).toMatchObject({ success: true });
    const old = await stored("legal_entities", a.id, "MX-OLD");
    expect(await actions.setMdfRecordStatusAction({ object: "legal_entity", recordId: old!.id, updatedAt: old!.updated_at, status: "inactive" })).toMatchObject({
      success: true,
    });
    const result = await actions.createMdfRecordAction(department("D-NEW", "Nuevo", { legal_entity: "MX-OLD" }));
    expect(result).toEqual({ success: false, error: withId(t["mdf.reference_not_valid"]), field: "fields.legal_entity" });
  });
});
