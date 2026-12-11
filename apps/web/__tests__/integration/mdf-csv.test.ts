import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5b, decision 16): a foundation object's CSV on D65's
 * engine, against the local database with the person's own session. An
 * import writes all of its rows or none, in one transaction, with one
 * MDF_IMPORTED entry; any problem rejects the whole file with a report per
 * row. A row's code is its key, references go by code (a department after
 * the parent the same file creates), nothing is deleted, and a record in use
 * is not deactivated. The export writes the same columns through the portable
 * form (references by code), guards formula-like cells, and leaves an
 * MDF_EXPORTED entry with the row count.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-mdf-csv" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-mdf-csv", "x-forwarded-for": "203.0.113.78" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const actions = await import("@/app/(protected)/admin-center/manage-data/actions");
const { GET: exportRoute } = await import("@/app/api/mdf/export/route");
const { messages } = await import("@/lib/i18n/es-MX");
const { mdfCsvColumns } = await import("@/lib/mdf/csv");
const { prisma } = await import("@/lib/db/tenant-client");
const { loadMdfList, loadMdfForm, loadMdfRecord, loadMdfInUse } = await import("@/lib/mdf/admin-view");

const c = messages.mdf.csv;
const t = messages.mdf.errors;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let editorA: TestUser;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

const DEPT_COLUMNS = ["code", "label_es-MX", "label_en-US", "status", "effective_start", "effective_end", "parent", "legal_entity", "business_unit", "location", "cost_center"];

/** A department row, in the CSV's column order. */
function dept(code: string, es: string, more: Partial<Record<"en" | "status" | "start" | "end" | "parent" | "le" | "bu" | "loc" | "cc", string>> = {}): string[] {
  return [code, es, more.en ?? "", more.status ?? "active", more.start ?? "2020-01-01", more.end ?? "", more.parent ?? "", more.le ?? "", more.bu ?? "", more.loc ?? "", more.cc ?? ""];
}

/** A CSV as a person's spreadsheet writes it: the header, RFC 4180 quoting where needed, CRLF; no formula guard. */
function csvText(rows: string[][], header: readonly string[] = DEPT_COLUMNS): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

async function upload(object: string, content: string) {
  const form = new FormData();
  form.set("object", object);
  form.set("file", new File([content], `${object}.csv`, { type: "text/csv" }));
  return actions.importMdfCsvAction(form);
}

interface DeptRow {
  code: string;
  name: string;
  en: string | null;
  status: string;
  end: string | null;
  parent: string | null;
  le: string | null;
  cc: string | null;
}

async function departments(tenantId: string): Promise<DeptRow[]> {
  const { rows } = await db.query<DeptRow>(
    `SELECT d.code, d.name, (SELECT label FROM public.department_labels l WHERE l.record_id = d.id AND l.locale = 'en-US') AS en,
            d.status, d.effective_end::text AS "end", p.code AS parent, le.code AS le, d.cost_center AS cc
       FROM public.departments d
       LEFT JOIN public.departments p ON p.id = d.parent_id
       LEFT JOIN public.legal_entities le ON le.id = d.legal_entity_id
      WHERE d.tenant_id = $1 AND d.code LIKE 'CSV-%' ORDER BY d.code`,
    [tenantId],
  );
  return rows;
}

async function snapshot(tenantId: string): Promise<string> {
  const { rows } = await db.query<{ s: string }>(
    `SELECT coalesce(jsonb_agg(to_jsonb(d) - 'updated_at' ORDER BY d.id), '[]')::text ||
            coalesce((SELECT jsonb_agg(to_jsonb(l) - 'updated_at' ORDER BY l.record_id, l.locale) FROM public.department_labels l WHERE l.tenant_id = $1), '[]')::text AS s
       FROM public.departments d WHERE d.tenant_id = $1`,
    [tenantId],
  );
  return rows[0].s;
}

async function audits(tenantId: string, action: "MDF_IMPORTED" | "MDF_EXPORTED") {
  const { rows } = await db.query<{ entity: string; entity_id: string; user_id: string; diff: Record<string, unknown> }>(
    `SELECT entity, entity_id, user_id, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = $2 ORDER BY created_at, id`,
    [tenantId, action],
  );
  return rows;
}

function download(query: string, site: string | null = "same-origin") {
  const headers = new Headers();
  if (site !== null) headers.set("sec-fetch-site", site);
  return exportRoute(new Request(`http://localhost:3000/api/mdf/export${query}`, { headers }));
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
  const role = await world.createCustomRole(a.id, [["ec.manage_org_structure", "edit"], ["admin_center.access", "view"]], "all");
  await world.grantRoleTo(a.id, role, a.manager.userId);
  editorA = a.manager;
  signIn(a, editorA);
  expect(
    await actions.createMdfRecordAction({
      object: "legal_entity",
      code: "CSV-LE",
      labels: { "es-MX": "Entidad CSV" },
      effectiveStart: "2020-01-01",
      effectiveEnd: null,
      fields: { country: "MX", rfc: null },
    }),
  ).toMatchObject({ success: true });
}, 180_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("CSV import: a valid file (D66, PR 5b)", () => {
  it("the columns come from the registry, in the order of an import and an export", () => {
    expect(mdfCsvColumns("department")).toEqual(DEPT_COLUMNS);
  });

  it("creates departments, a child before the parent it names, references by code, with one MDF_IMPORTED entry", async () => {
    signIn(a, editorA);
    const text = "﻿" + csvText([dept("CSV-SUB", "Subárea", { parent: "CSV-TOP", cc: "CC-9" }), dept("CSV-TOP", "Área, central", { en: "Central", le: "CSV-LE" })]);
    expect(await upload("department", text)).toEqual({ success: true, data: { created: 2, updated: 0, unchanged: 0 } });
    expect(await departments(a.id)).toEqual([
      { code: "CSV-SUB", name: "Subárea", en: null, status: "active", end: null, parent: "CSV-TOP", le: null, cc: "CC-9" },
      { code: "CSV-TOP", name: "Área, central", en: "Central", status: "active", end: null, parent: null, le: "CSV-LE", cc: null },
    ]);
    const [entry] = await audits(a.id, "MDF_IMPORTED");
    const sha256 = createHash("sha256").update(Buffer.from(text, "utf-8")).digest("hex");
    expect(entry).toMatchObject({ entity: "department", entity_id: sha256, user_id: editorA.userId });
    expect(entry.diff).toEqual({ sha256, rows: 2, created: ["CSV-TOP", "CSV-SUB"], updated: [], unchanged: 0 });
  });

  it("updates by code and counts the unchanged; the code never changes", async () => {
    signIn(a, editorA);
    const text = csvText([dept("CSV-SUB", "Subárea", { parent: "CSV-TOP", cc: "CC-10" }), dept("CSV-TOP", "Área, central", { en: "Central", le: "CSV-LE" })]);
    expect(await upload("department", text)).toEqual({ success: true, data: { created: 0, updated: 1, unchanged: 1 } });
    const entries = await audits(a.id, "MDF_IMPORTED");
    expect(entries.at(-1)?.diff).toMatchObject({ updated: [{ code: "CSV-SUB", changes: { cost_center: { old: "CC-9", new: "CC-10" } } }], unchanged: 1 });
  });
});

describe("CSV import: a file with errors writes nothing (D66, PR 5b)", () => {
  it("reports every row's problem in the file at once, by line and column, in Spanish (the file's own checks)", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    const text = csvText([
      dept("CSV-X1", "Bien"),
      dept("CSV-X2", ""),
      dept("CSV-X1", "Repetido"),
      dept("CSV-X3", "Fechas", { start: "2024-05-01", end: "2024-01-01" }),
      dept("CSV-X4", "Estado", { status: "borrado" }),
    ]);
    expect(await upload("department", text)).toEqual({
      success: false,
      error: c.rejected(4),
      issues: [
        { line: 3, column: "label_es-MX", message: t.labelRequired },
        { line: 4, column: "code", message: c.duplicateInFile(2) },
        { line: 5, column: "effective_end", message: t.invalidWindow },
        { line: 6, column: "status", message: c.invalidStatus },
      ],
    });
    expect(await snapshot(a.id)).toBe(before);
  });

  it("then every row against the tenant's records: a new code's shape and a reference that is not there", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    const text = csvText([dept("csv bad", "Código raro"), dept("CSV-X1", "Padre desconocido", { parent: "NO-EXISTE", le: "B-ONLY" })]);
    expect(await upload("department", text)).toEqual({
      success: false,
      error: c.rejected(3),
      issues: [
        { line: 2, column: "code", message: t.codeInvalid },
        { line: 3, column: "parent", message: c.referenceUnknown("NO-EXISTE", "Departamento") },
        { line: 3, column: "legal_entity", message: c.referenceUnknown("B-ONLY", "Entidad legal") },
      ],
    });
    expect(await snapshot(a.id)).toBe(before);
  });

  it("refuses a header that is not the object's, and a row with another number of cells", async () => {
    signIn(a, editorA);
    const header = DEPT_COLUMNS.filter((col) => col !== "cost_center");
    expect(await upload("department", csvText([dept("CSV-H", "X").slice(0, 10)], header))).toEqual({
      success: false,
      error: c.rejected(1),
      issues: [{ line: 1, column: "", message: c.badHeader(DEPT_COLUMNS.join(", ")) }],
    });
    expect(await upload("department", csvText([dept("CSV-H", "X").slice(0, 9)]))).toEqual({
      success: false,
      error: c.rejected(1),
      issues: [{ line: 2, column: "", message: c.columnCount(9, DEPT_COLUMNS.length) }],
    });
  });

  it("refuses to deactivate a department in use; the validity may end instead", async () => {
    signIn(a, editorA);
    const person = await world.addMember(a.id, "employee");
    await db.query("UPDATE public.users SET department_id = (SELECT id FROM public.departments WHERE tenant_id = $1 AND code = 'CSV-TOP') WHERE id = $2", [a.id, person.userId]);
    const before = await snapshot(a.id);
    const off = csvText([dept("CSV-TOP", "Área, central", { en: "Central", le: "CSV-LE", status: "inactive" })]);
    expect(await upload("department", off)).toEqual({ success: false, error: c.rejected(1), issues: [{ line: 2, column: "status", message: c.inUse }] });
    expect(await snapshot(a.id)).toBe(before);
    const ended = csvText([dept("CSV-TOP", "Área, central", { en: "Central", le: "CSV-LE", end: "2032-06-30" })]);
    expect(await upload("department", ended)).toEqual({ success: true, data: { created: 0, updated: 1, unchanged: 0 } });
  });

  it("a refusal the database makes after the checks rolls back the whole file, reported on its row (the cycle guard)", async () => {
    signIn(a, editorA);
    const before = await snapshot(a.id);
    const text = csvText([dept("CSV-NEW", "Nuevo"), dept("CSV-TOP", "Área, central", { en: "Central", le: "CSV-LE", end: "2032-06-30", parent: "CSV-SUB" })]);
    const result = await upload("department", text);
    expect(result).toMatchObject({ success: false, error: c.rejected(1), issues: [{ line: 3, column: "parent" }] });
    expect(await snapshot(a.id)).toBe(before);
  });

  it("refuses an object the registry does not list, and a session without the key or AAL2", async () => {
    signIn(a, editorA);
    expect(await upload("users", csvText([dept("CSV-Z", "Z")]))).toEqual({ success: false, error: t.invalidInput });
    signIn(a, a.employee);
    expect(await upload("department", csvText([dept("CSV-Z", "Z")]))).toEqual({ success: false, error: t.noPermission });
    signIn(a, editorA, "aal1");
    expect(await upload("department", csvText([dept("CSV-Z", "Z")]))).toEqual({ success: false, error: t.needsMfa });
  });
});

describe("CSV export (D66, PR 5b)", () => {
  it("writes the import's columns with references by code, guards formulas, and audits the row count", async () => {
    signIn(a, editorA);
    expect(await upload("department", csvText([dept("CSV-FX", "=HYPERLINK(\"x\")", { cc: "+1" })]))).toMatchObject({ success: true });
    const response = await download("?object=department");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const text = await response.text();
    const lines = text.replace(/^﻿/, "").split("\r\n");
    expect(lines[0]).toBe(DEPT_COLUMNS.join(","));
    expect(lines).toContain("CSV-SUB,Subárea,,active,2020-01-01,,CSV-TOP,,,,CC-10");
    expect(lines).toContain(`CSV-FX,"'=HYPERLINK(""x"")",,active,2020-01-01,,,,,,'+1`);
    const exported = await audits(a.id, "MDF_EXPORTED");
    expect(exported.at(-1)).toMatchObject({ entity: "department", entity_id: "all", user_id: editorA.userId });
    expect(exported.at(-1)?.diff).toEqual({ rows: lines.filter((l) => l !== "").length - 1 });

    // The export read back by an import changes nothing.
    expect(await upload("department", text)).toMatchObject({ success: true, data: { created: 0, updated: 0 } });
  });

  it("answers 404 to another site, an unknown object, no key, no AAL2; and exports only the tenant's records", async () => {
    signIn(a, editorA);
    expect((await download("?object=department", "cross-site")).status).toBe(404);
    expect((await download("?object=users")).status).toBe(404);
    signIn(a, a.employee);
    expect((await download("?object=department")).status).toBe(404);
    signIn(a, editorA, "aal1");
    expect((await download("?object=department")).status).toBe(404);

    const roleB = await world.createCustomRole(b.id, [["ec.manage_org_structure", "edit"], ["admin_center.access", "view"]], "all");
    await world.grantRoleTo(b.id, roleB, b.manager.userId);
    signIn(b, b.manager);
    const response = await download("?object=department");
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("CSV-");
  });
});

describe("CSV across tenants and the limits (D66, PR 5b)", () => {
  it("a code that only another tenant has is not a reference here, and importing it creates this tenant's own record", async () => {
    await db.query("INSERT INTO public.departments (tenant_id, code, name, effective_start) VALUES ($1, 'CSV-B-ONLY', 'Solo de B', DATE '2020-01-01')", [b.id]);
    signIn(a, editorA);
    const before = await snapshot(a.id);
    expect(await upload("department", csvText([dept("CSV-AB", "Hija", { parent: "CSV-B-ONLY" })]))).toEqual({
      success: false,
      error: c.rejected(1),
      issues: [{ line: 2, column: "parent", message: c.referenceUnknown("CSV-B-ONLY", "Departamento") }],
    });
    expect(await snapshot(a.id)).toBe(before);

    const bBefore = await snapshot(b.id);
    expect(await upload("department", csvText([dept("CSV-B-ONLY", "De A")]))).toEqual({ success: true, data: { created: 1, updated: 0, unchanged: 0 } });
    expect((await departments(a.id)).find((d) => d.code === "CSV-B-ONLY")?.name).toBe("De A");
    expect(await snapshot(b.id)).toBe(bBefore);
  });

  it("the import bucket and the api bucket: the tenant's limit refuses the next one, which writes and exports nothing", async () => {
    const limited = await world.createTenant();
    const role = await world.createCustomRole(limited.id, [["ec.manage_org_structure", "edit"], ["admin_center.access", "view"]], "all");
    await world.grantRoleTo(limited.id, role, limited.manager.userId);
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds)
       VALUES ($1, 'write', 600, 60), ($1, 'import', 1, 3600), ($1, 'api', 1, 3600)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = EXCLUDED.max_tokens, window_seconds = EXCLUDED.window_seconds`,
      [limited.id],
    );
    signIn(limited, limited.manager);
    expect(await upload("department", csvText([dept("CSV-L1", "Primera")]))).toMatchObject({ success: true });
    const second = await upload("department", csvText([dept("CSV-L2", "Segunda")]));
    expect(second.success).toBe(false);
    // A window of an hour: the wait is said in seconds or in minutes, and either is accepted.
    if (!second.success) expect(second.error).toMatch(/^Demasiados intentos\. Intenta de nuevo en \d+ (segundos|minutos)\.$/);
    expect((await departments(limited.id)).map((d) => d.code)).toEqual(["CSV-L1"]);
    expect(await audits(limited.id, "MDF_IMPORTED")).toHaveLength(1);

    expect((await download("?object=department")).status).toBe(200);
    const refused = await download("?object=department");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await audits(limited.id, "MDF_EXPORTED")).toHaveLength(1);
  });
});

describe("CSV of the event reasons (D66, PR 5c)", () => {
  const REASON_COLUMNS = ["code", "label_es-MX", "label_en-US", "status", "effective_start", "effective_end", "event", "workflow"];
  const reason = (code: string, es: string, event: string, status = "active", workflow = "") => [code, es, "", status, "2020-01-01", "", event, workflow];

  it("exports the system reasons with their event, imports a reason by its event's code, and refuses an event that is no value of ec_event", async () => {
    expect(mdfCsvColumns("event_reason")).toEqual(REASON_COLUMNS);
    // The tenant's admin role holds ec.manage_event_reasons (edit); the org editor does not.
    signIn(a, editorA);
    expect((await download("?object=event_reason")).status).toBe(404);
    expect(await upload("event_reason", csvText([reason("CSV-R1", "Motivo CSV", "PAY_CHANGE")], REASON_COLUMNS))).toEqual({
      success: false,
      error: t.noPermission,
    });

    signIn(a, a.admin);
    const response = await download("?object=event_reason");
    expect(response.status).toBe(200);
    const lines = (await response.text()).replace(/^﻿/, "").split("\r\n");
    expect(lines[0]).toBe(REASON_COLUMNS.join(","));
    expect(lines.find((l) => l.startsWith("ANNUAL_REVIEW,"))).toMatch(/,PAY_CHANGE,$/);

    expect(await upload("event_reason", csvText([reason("CSV-R1", "Motivo CSV", "PAY_CHANGE")], REASON_COLUMNS))).toEqual({
      success: true,
      data: { created: 1, updated: 0, unchanged: 0 },
    });
    const { rows } = await db.query("SELECT code, name, event, status FROM public.event_reasons WHERE tenant_id = $1 AND code LIKE 'CSV-%'", [a.id]);
    expect(rows).toEqual([{ code: "CSV-R1", name: "Motivo CSV", event: "PAY_CHANGE", status: "active" }]);

    const bad = await upload("event_reason", csvText([reason("CSV-R2", "Evento raro", "BONUS")], REASON_COLUMNS));
    expect(bad).toMatchObject({ success: false, issues: [{ line: 2, column: "event" }] });
    const { rows: after } = await db.query("SELECT code FROM public.event_reasons WHERE tenant_id = $1 AND code LIKE 'CSV-%'", [a.id]);
    expect(after).toEqual([{ code: "CSV-R1" }]);
    // Tenant b's export knows nothing of tenant a's reason.
    const roleB = await world.createCustomRole(b.id, [["ec.manage_event_reasons", "edit"], ["admin_center.access", "view"]], "all");
    await world.grantRoleTo(b.id, roleB, b.employee.userId);
    signIn(b, b.employee);
    const exportB = await download("?object=event_reason");
    expect(exportB.status).toBe(200);
    expect(await exportB.text()).not.toContain("CSV-R1");
  });
});

describe("CSV of the job structures (D66, PR 5d)", () => {
  const BASE = ["code", "label_es-MX", "label_en-US", "status", "effective_start", "effective_end"];
  const row = (code: string, es: string, ...fields: string[]) => [code, es, "", "active", "2020-01-01", "", ...fields];
  let jobEditor: TestUser;

  beforeAll(async () => {
    const role = await world.createCustomRole(a.id, [["ec.manage_job_structure", "edit"], ["admin_center.access", "view"]], "all");
    jobEditor = await world.addMember(a.id, "employee");
    await world.grantRoleTo(a.id, role, jobEditor.userId);
  });

  async function jobs(tenantId: string) {
    const { rows } = await db.query(
      `SELECT c.job_code, c.title, c.pay_grade, r.role_code, f.family_code
         FROM public.job_classifications c
         JOIN public.job_roles r ON r.id = c.job_role_id
         JOIN public.job_families f ON f.id = r.job_family_id
        WHERE c.tenant_id = $1 AND c.job_code LIKE 'CSV-%' ORDER BY 1`,
      [tenantId],
    );
    return rows;
  }

  it("the columns come from the registry: a role names its family, a classification its role, then the pay grade", () => {
    expect(mdfCsvColumns("job_family")).toEqual(BASE);
    expect(mdfCsvColumns("job_role")).toEqual([...BASE, "job_family"]);
    expect(mdfCsvColumns("job_classification")).toEqual([...BASE, "job_role", "pay_grade"]);
  });

  it("imports a family, a role and a classification by code, each with one MDF_IMPORTED entry, and exports them by code", async () => {
    // ec.manage_org_structure alone neither imports nor exports them.
    signIn(a, editorA);
    expect(await upload("job_family", csvText([row("CSV-FAM", "Familia CSV")], BASE))).toEqual({ success: false, error: t.noPermission });
    expect((await download("?object=job_family")).status).toBe(404);

    signIn(a, jobEditor);
    const before = (await audits(a.id, "MDF_IMPORTED")).length;
    expect(await upload("job_family", csvText([row("CSV-FAM", "Familia CSV")], BASE))).toEqual({ success: true, data: { created: 1, updated: 0, unchanged: 0 } });
    expect(await upload("job_role", csvText([row("CSV-ROLE", "Rol CSV", "CSV-FAM")], [...BASE, "job_family"]))).toEqual({
      success: true,
      data: { created: 1, updated: 0, unchanged: 0 },
    });
    const classification = csvText([row("CSV-JOB", "Puesto CSV", "CSV-ROLE", "IC-2")], [...BASE, "job_role", "pay_grade"]);
    expect(await upload("job_classification", classification)).toEqual({ success: true, data: { created: 1, updated: 0, unchanged: 0 } });
    expect(await jobs(a.id)).toEqual([{ job_code: "CSV-JOB", title: "Puesto CSV", pay_grade: "IC-2", role_code: "CSV-ROLE", family_code: "CSV-FAM" }]);
    const entries = (await audits(a.id, "MDF_IMPORTED")).slice(before);
    expect(entries.map((e) => [e.entity, e.user_id])).toEqual([
      ["job_family", jobEditor.userId],
      ["job_role", jobEditor.userId],
      ["job_classification", jobEditor.userId],
    ]);

    const response = await download("?object=job_classification");
    expect(response.status).toBe(200);
    const lines = (await response.text()).replace(/^﻿/, "").split("\r\n");
    expect(lines[0]).toBe([...BASE, "job_role", "pay_grade"].join(","));
    expect(lines).toContain("CSV-JOB,Puesto CSV,,active,2020-01-01,,CSV-ROLE,IC-2");
  });

  it("the same file again changes nothing; a new pay grade or en-US label updates the record; view only, or without AAL2, imports nothing", async () => {
    const header = [...BASE, "job_role", "pay_grade"];
    const same = csvText([row("CSV-JOB", "Puesto CSV", "CSV-ROLE", "IC-2")], header);
    signIn(a, jobEditor);
    expect(await upload("job_classification", same)).toEqual({ success: true, data: { created: 0, updated: 0, unchanged: 1 } });
    const changed = csvText([["CSV-JOB", "Puesto CSV", "CSV Job", "active", "2020-01-01", "", "CSV-ROLE", "IC-3"]], header);
    expect(await upload("job_classification", changed)).toEqual({ success: true, data: { created: 0, updated: 1, unchanged: 0 } });
    expect(await jobs(a.id)).toEqual([{ job_code: "CSV-JOB", title: "Puesto CSV", pay_grade: "IC-3", role_code: "CSV-ROLE", family_code: "CSV-FAM" }]);
    const { rows: labels } = await db.query(
      `SELECT l.locale, l.label FROM public.job_classification_labels l
         JOIN public.job_classifications c ON c.id = l.record_id
        WHERE c.tenant_id = $1 AND c.job_code = 'CSV-JOB' ORDER BY 1`,
      [a.id],
    );
    expect(labels).toEqual([
      { locale: "en-US", label: "CSV Job" },
      { locale: "es-MX", label: "Puesto CSV" },
    ]);

    const viewRole = await world.createCustomRole(a.id, [["ec.manage_job_structure", "view"], ["admin_center.access", "view"]], "all");
    const viewer = await world.addMember(a.id, "employee");
    await world.grantRoleTo(a.id, viewRole, viewer.userId);
    const pay4 = csvText([row("CSV-JOB", "Puesto CSV", "CSV-ROLE", "IC-4")], header);
    signIn(a, viewer);
    expect(await upload("job_classification", pay4)).toEqual({ success: false, error: t.noPermission });
    signIn(a, jobEditor, "aal1");
    expect(await upload("job_classification", pay4)).toEqual({ success: false, error: t.needsMfa });
    expect((await jobs(a.id))[0].pay_grade).toBe("IC-3");
  });

  it("the screens read them through the Data API by the registry's code and name columns: list, form, record and in use", async () => {
    signIn(a, jobEditor);
    for (const object of ["job_family", "job_role", "job_classification"] as const) {
      const list = await loadMdfList(object);
      expect(list.error, object).toBeNull();
      const codes = list.records.map((r) => r.code);
      expect(codes, object).toEqual(expect.arrayContaining([{ job_family: "CSV-FAM", job_role: "CSV-ROLE", job_classification: "CSV-JOB" }[object]]));
      const inUse = await loadMdfInUse(object);
      expect(inUse.error, object).toBeNull();
    }
    const form = await loadMdfForm("job_classification");
    expect(form.error).toBeNull();
    expect(form.references.job_role).toEqual(expect.arrayContaining([{ code: "CSV-ROLE", name: "Rol CSV", current: true }]));
    const job = (await loadMdfList("job_classification")).records.find((r) => r.code === "CSV-JOB");
    const record = await loadMdfRecord("job_classification", job!.id);
    expect(record.error).toBeNull();
    expect(record.record).toMatchObject({ code: "CSV-JOB", labels: { "es-MX": "Puesto CSV", "en-US": "CSV Job" }, fields: { job_role: "CSV-ROLE", pay_grade: "IC-3" } });
    // The family is in use: its role is active and valid.
    const family = (await loadMdfList("job_family")).records.find((r) => r.code === "CSV-FAM");
    expect((await loadMdfInUse("job_family")).ids).toContain(family!.id);
  });

  it("a file with errors writes nothing: an unknown role, a pay grade over 64, a repeated code, and deactivating a role in use", async () => {
    signIn(a, jobEditor);
    const header = [...BASE, "job_role", "pay_grade"];
    const before = await jobs(a.id);
    const bad = await upload(
      "job_classification",
      csvText([row("CSV-J1", "Bien", "CSV-ROLE", "IC-1"), row("CSV-J2", "Rol raro", "NO-EXISTE", ""), row("CSV-J1", "Repetido", "CSV-ROLE", ""), row("CSV-J3", "Grado largo", "CSV-ROLE", "G".repeat(65))], header),
    );
    expect(bad).toMatchObject({ success: false });
    const issues = (bad as { issues: { line: number; column: string }[] }).issues.map((i) => [i.line, i.column]);
    expect(issues).toEqual(expect.arrayContaining([[4, "code"], [5, "pay_grade"]]));
    expect(await jobs(a.id)).toEqual(before);

    const unknown = await upload("job_classification", csvText([row("CSV-J2", "Rol raro", "NO-EXISTE", "")], header));
    expect(unknown).toEqual({
      success: false,
      error: c.rejected(1),
      issues: [{ line: 2, column: "job_role", message: c.referenceUnknown("NO-EXISTE", "Rol de puesto") }],
    });

    // The role holds an active classification: the file may end its validity, not deactivate it.
    const inUse = await upload("job_role", csvText([[...row("CSV-ROLE", "Rol CSV", "CSV-FAM").slice(0, 3), "inactive", "2020-01-01", "", "CSV-FAM"]], [...BASE, "job_family"]));
    expect(inUse).toMatchObject({ success: false, issues: [{ line: 2 }] });
    const { rows } = await db.query("SELECT status FROM public.job_roles WHERE tenant_id = $1 AND role_code = 'CSV-ROLE'", [a.id]);
    expect(rows).toEqual([{ status: "active" }]);
  });

  it("tenant b's export knows nothing of tenant a's job structures", async () => {
    const roleB = await world.createCustomRole(b.id, [["ec.manage_job_structure", "view"], ["admin_center.access", "view"]], "all");
    await world.grantRoleTo(b.id, roleB, b.manager.userId);
    signIn(b, b.manager);
    const response = await download("?object=job_family");
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain("CSV-FAM");
  });
});
