import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D65 (Phase 11, PR 4c): the Picklist Center's CSV import (Server Action) and
 * export (route handler) against the local database, each with the person's
 * own session. An import writes all of its rows or none, in one transaction,
 * with one PICKLIST_IMPORTED entry; any problem rejects the whole file with a
 * report per row (line, column, Spanish text). It only creates and updates:
 * a row's external code is its key, a locked value changes only its labels and
 * order, and a value a current record uses is not deactivated. The export
 * writes the same columns, guards every formula-like cell with ', and leaves a
 * PICKLIST_EXPORTED entry with the picklists and the row count, never values.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-picklists-csv" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-picklists-csv", "x-forwarded-for": "203.0.113.66" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const actions = await import("@/app/(protected)/admin-center/picklists/actions");
const { GET: exportRoute } = await import("@/app/api/picklists/export/route");
const { messages } = await import("@/lib/i18n/es-MX");
const { PICKLIST_CSV_COLUMNS, PICKLIST_CSV_MAX_BYTES, PICKLIST_CSV_MAX_ROWS } = await import("@/lib/picklists/csv");
const { prisma } = await import("@/lib/db/tenant-client");

const c = messages.picklistsPage.csv;
const t = messages.picklistsPage.errors;
const withId = (text: string) => `${text} Código: req-picklists-csv`;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let limits: TestTenant;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

// ─── Files ────────────────────────────────────────────────────────────────

type Row = string[];
/** One data row, in the D65 column order. */
function row(picklist: string, code: string, es: string, more: Partial<Record<"en" | "sort" | "status" | "start" | "end" | "parent", string>> = {}): Row {
  return [picklist, code, es, more.en ?? "", more.sort ?? "10", more.status ?? "active", more.start ?? "2020-01-01", more.end ?? "", more.parent ?? ""];
}
/** A CSV as a person's spreadsheet writes it: the header, RFC 4180 quoting where needed, CRLF; no formula guard. */
function csvText(rows: Row[], header: readonly string[] = PICKLIST_CSV_COLUMNS): string {
  const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return [header, ...rows].map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}
const BOM = "﻿";

async function upload(content: string | Uint8Array<ArrayBuffer>, name = "picklists.csv") {
  const form = new FormData();
  form.set("file", new File([content], name, { type: "text/csv" }));
  return actions.importPicklistsCsvAction(form);
}

// ─── Reads ────────────────────────────────────────────────────────────────

interface AuditRow {
  action: string;
  entity: string;
  entity_id: string;
  user_id: string | null;
  diff: Record<string, unknown>;
}

async function audits(tenantId: string, action: "PICKLIST_IMPORTED" | "PICKLIST_EXPORTED"): Promise<AuditRow[]> {
  const { rows } = await db.query<AuditRow>(
    `SELECT action, entity, entity_id, user_id, diff FROM public.audit_logs
     WHERE tenant_id = $1 AND action = $2 ORDER BY created_at, id`,
    [tenantId, action],
  );
  return rows;
}

interface ValueRow {
  code: string;
  sort: number;
  status: string;
  start: string;
  end: string | null;
  parent: string | null;
  es: string | null;
  en: string | null;
}

/** A picklist's values as stored, by code. */
async function valuesOf(tenantId: string, picklist: string): Promise<ValueRow[]> {
  const { rows } = await db.query<ValueRow>(
    `SELECT v.external_code AS code, v.sort_order AS sort, v.status, v.effective_start::text AS start, v.effective_end::text AS "end",
            pv.external_code AS parent,
            (SELECT label FROM public.picklist_value_labels l WHERE l.value_id = v.id AND l.locale = 'es-MX') AS es,
            (SELECT label FROM public.picklist_value_labels l WHERE l.value_id = v.id AND l.locale = 'en-US') AS en
       FROM public.picklist_values v
       JOIN public.picklists p ON p.id = v.picklist_id
       LEFT JOIN public.picklist_values pv ON pv.id = v.parent_value_id
      WHERE p.tenant_id = $1 AND p.code = $2
      ORDER BY v.external_code`,
    [tenantId, picklist],
  );
  return rows;
}

/** Every value row of a tenant, to show a rejected file wrote nothing. */
async function snapshot(tenantId: string): Promise<string> {
  const { rows } = await db.query<{ s: string }>(
    `SELECT coalesce(jsonb_agg(to_jsonb(v) - 'updated_at' ORDER BY v.id), '[]')::text ||
            coalesce((SELECT jsonb_agg(to_jsonb(l) ORDER BY l.value_id, l.locale) FROM public.picklist_value_labels l WHERE l.tenant_id = $1), '[]')::text AS s
       FROM public.picklist_values v WHERE v.tenant_id = $1`,
    [tenantId],
  );
  return rows[0].s;
}

async function createPicklists(tenant: TestTenant) {
  signIn(tenant, tenant.admin);
  const labels = (es: string) => ({ "es-MX": es, "en-US": "" });
  expect(await actions.createPicklistAction({ code: "colors", labels: labels("Colores"), parentPicklistId: null })).toMatchObject({ success: true });
  const { rows } = await db.query<{ id: string }>("SELECT id FROM public.picklists WHERE tenant_id = $1 AND code = 'colors'", [tenant.id]);
  expect(await actions.createPicklistAction({ code: "shades", labels: labels("Tonos"), parentPicklistId: rows[0].id })).toMatchObject({ success: true });
}

/** The export route as the browser calls it from the Picklist Center. */
function download(query = "", site: string | null = "same-origin") {
  const headers = new Headers();
  if (site !== null) headers.set("sec-fetch-site", site);
  return exportRoute(new Request(`http://localhost:3000/api/picklists/export${query}`, { headers }));
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  limits = await world.createTenant();
  // a's managers see the Picklist Center (view) and nothing more.
  await db.query(
    `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
     VALUES ($1, $2, 'admin_center.access', 'view'), ($1, $2, 'admin.manage_picklists', 'view')`,
    [a.id, a.managerRoleId],
  );
  for (const tenant of [a, b]) {
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds)
       VALUES ($1, 'write', 600, 60), ($1, 'api', 600, 60), ($1, 'import', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600, window_seconds = 60`,
      [tenant.id],
    );
    await createPicklists(tenant);
  }
}, 180_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

// The first file: several picklists, a child row before the parent row that creates its parent, a BOM.
const FIRST = [
  row("shades", "DARK-RED", "Rojo oscuro", { parent: "RED", en: "Dark red" }),
  row("colors", "RED", "Rojo", { en: "Red" }),
  row("colors", "BLUE", "Azul, claro", { sort: "20" }),
];

describe("CSV import: a valid file (D65, PR 4c)", () => {
  it("creates the values of several picklists, parents before children, with one audit entry (hash, rows, codes)", async () => {
    signIn(a, a.admin);
    const text = BOM + csvText(FIRST);
    expect(await upload(text)).toEqual({ success: true, data: { created: 3, updated: 0, unchanged: 0 } });

    expect(await valuesOf(a.id, "colors")).toEqual([
      { code: "BLUE", sort: 20, status: "active", start: "2020-01-01", end: null, parent: null, es: "Azul, claro", en: null },
      { code: "RED", sort: 10, status: "active", start: "2020-01-01", end: null, parent: null, es: "Rojo", en: "Red" },
    ]);
    expect(await valuesOf(a.id, "shades")).toEqual([
      { code: "DARK-RED", sort: 10, status: "active", start: "2020-01-01", end: null, parent: "RED", es: "Rojo oscuro", en: "Dark red" },
    ]);

    const entries = await audits(a.id, "PICKLIST_IMPORTED");
    expect(entries).toHaveLength(1);
    const sha256 = createHash("sha256").update(Buffer.from(text, "utf-8")).digest("hex");
    expect(entries[0]).toMatchObject({ entity: "picklist_csv", entity_id: sha256, user_id: a.admin.userId });
    expect(entries[0].diff).toMatchObject({ sha256, rows: 3, picklists: ["shades", "colors"], updated: [], unchanged: 0 });
    const created = entries[0].diff.created as { picklist: string; code: string; values: Record<string, unknown> }[];
    expect(created.map((v) => `${v.picklist}:${v.code}`)).toEqual(["colors:RED", "colors:BLUE", "shades:DARK-RED"]);
    expect(created[2].values).toEqual({
      sortOrder: { old: null, new: 10 },
      status: { old: null, new: "active" },
      effectiveStart: { old: null, new: "2020-01-01" },
      effectiveEnd: { old: null, new: null },
      parent: { old: null, new: "RED" },
      "es-MX": { old: null, new: "Rojo oscuro" },
      "en-US": { old: null, new: "Dark red" },
    });
  });

  it("the same file again (without the BOM) changes nothing and says so", async () => {
    signIn(a, a.admin);
    expect(await upload(csvText(FIRST))).toEqual({ success: true, data: { created: 0, updated: 0, unchanged: 3 } });
    const entries = await audits(a.id, "PICKLIST_IMPORTED");
    expect(entries).toHaveLength(2);
    expect(entries[1].diff).toMatchObject({ rows: 3, created: [], updated: [], unchanged: 3 });
  });

  it("updates labels, order and validity, recording each change with its old and new value", async () => {
    signIn(a, a.admin);
    const result = await upload(csvText([row("colors", "RED", "Rojo vivo", { en: "Red", sort: "30", end: "2031-12-31" })]));
    expect(result).toEqual({ success: true, data: { created: 0, updated: 1, unchanged: 0 } });
    expect((await valuesOf(a.id, "colors")).find((v) => v.code === "RED")).toMatchObject({ sort: 30, end: "2031-12-31", es: "Rojo vivo", en: "Red" });
    const last = (await audits(a.id, "PICKLIST_IMPORTED")).at(-1)!;
    expect(last.diff.updated).toEqual([
      {
        picklist: "colors",
        code: "RED",
        changes: {
          sortOrder: { old: 10, new: 30 },
          effectiveEnd: { old: null, new: "2031-12-31" },
          "es-MX": { old: "Rojo", new: "Rojo vivo" },
        },
      },
    ]);
  });

  it("never changes an external code: another code is another value, and the first one stays as it was", async () => {
    signIn(a, a.admin);
    const before = (await valuesOf(a.id, "colors")).find((v) => v.code === "BLUE");
    expect(await upload(csvText([row("colors", "BLUE-2", "Azul, claro", { sort: "20" })]))).toEqual({
      success: true,
      data: { created: 1, updated: 0, unchanged: 0 },
    });
    expect((await valuesOf(a.id, "colors")).find((v) => v.code === "BLUE")).toEqual(before);
    // The code is the key as written: not trimmed and not upper-cased, so " BLUE" and "blue" are new codes, and invalid.
    const snap = await snapshot(a.id);
    const result = await upload(csvText([row("colors", " BLUE", "Azul"), row("colors", "blue", "Azul")]));
    expect(result).toEqual({
      success: false,
      error: c.rejected(2),
      issues: [
        { line: 2, column: "external_code", message: t.invalidValueCode },
        { line: 3, column: "external_code", message: t.invalidValueCode },
      ],
    });
    expect(await snapshot(a.id)).toBe(snap);
  });

  it("a system picklist takes new values as in the UI, and is never created or renamed by a file", async () => {
    signIn(a, a.admin);
    expect(await upload(csvText([row("marital_status", "CIVIL-UNION", "Unión civil", { sort: "70" })]))).toMatchObject({ success: true });
    expect((await valuesOf(a.id, "marital_status")).find((v) => v.code === "CIVIL-UNION")).toMatchObject({ es: "Unión civil", status: "active" });
  });
});

describe("CSV import: a file with errors is rejected whole (D65, PR 4c)", () => {
  it("one report with every row's problems (line, column, Spanish text); nothing written, no audit entry", async () => {
    signIn(a, a.admin);
    const snap = await snapshot(a.id);
    const entries = (await audits(a.id, "PICKLIST_IMPORTED")).length;
    const result = await upload(
      csvText([
        row("colors", "GREEN", "Verde"), // valid on its own: not written either
        row("nope", "X", "Equis"),
        row("shades", "LIGHT", "Claro"),
        row("shades", "PALE", "Pálido", { parent: "PURPLE" }),
        row("colors", "YELLOW", "Amarillo", { parent: "RED" }),
        row("colors", "RED", "Rojo vivo", { sort: "30", end: "2031-12-31" }),
      ]),
    );
    expect(result).toEqual({
      success: false,
      error: c.rejected(5),
      issues: [
        { line: 3, column: "picklist_code", message: c.unknownPicklist("nope") },
        { line: 4, column: "parent_external_code", message: c.parentRequired("colors") },
        { line: 5, column: "parent_external_code", message: c.parentUnknown("PURPLE", "colors") },
        { line: 6, column: "parent_external_code", message: c.parentNotAllowed },
        { line: 7, column: "label_en-US", message: t.labelCannotClear },
      ],
    });
    expect(await snapshot(a.id)).toBe(snap);
    expect(await audits(a.id, "PICKLIST_IMPORTED")).toHaveLength(entries);
  });

  it("the parser's problems come back the same way: a bad header, a bad cell, an unclosed quote", async () => {
    signIn(a, a.admin);
    const snap = await snapshot(a.id);
    expect(await upload(csvText([row("colors", "GREEN", "Verde")], ["picklist", ...PICKLIST_CSV_COLUMNS.slice(1)]))).toEqual({
      success: false,
      error: c.rejected(1),
      issues: [{ line: 1, column: "", message: c.badHeader }],
    });
    const bad = await upload(csvText([row("colors", "GREEN", "Verde", { status: "maybe", sort: "x" })]));
    expect(bad).toMatchObject({ success: false, error: c.rejected(2) });
    if (!bad.success) expect(bad.issues?.map((i) => [i.line, i.column])).toEqual([[2, "sort_order"], [2, "status"]]);
    const unclosed = await upload(csvText([]) + 'colors,GREEN,"Verde,,10,active,2020-01-01,,\r\n');
    expect(unclosed).toEqual({ success: false, error: c.rejected(1), issues: [{ line: 2, column: "", message: c.unclosedQuote }] });
    expect(await snapshot(a.id)).toBe(snap);
  });

  it("the limits: over 1 MB is refused before it is read; over 5,000 rows is cut and refused; not UTF-8 or empty is refused", async () => {
    signIn(a, a.admin);
    const snap = await snapshot(a.id);
    const big = new Uint8Array(new ArrayBuffer(PICKLIST_CSV_MAX_BYTES + 1)).fill(0x41);
    expect(await upload(big)).toEqual({ success: false, error: c.tooLarge });
    const many = Array.from({ length: PICKLIST_CSV_MAX_ROWS + 1 }, (_, i) => row("colors", `C${i}`, `Color ${i}`));
    expect(await upload(csvText(many))).toEqual({ success: false, error: c.rejected(1), issues: [{ line: null, column: "", message: c.tooManyRows }] });
    expect(await upload(new Uint8Array([0x70, 0x69, 0xff, 0xfe, 0x0a]))).toEqual({
      success: false,
      error: c.rejected(1),
      issues: [{ line: null, column: "", message: c.notUtf8 }],
    });
    expect(await upload("")).toEqual({ success: false, error: c.empty });
    expect(await actions.importPicklistsCsvAction(new FormData())).toEqual({ success: false, error: c.noFile });
    expect(await snapshot(a.id)).toBe(snap);
  });

  it("5,000 rows exactly are imported in the one transaction", async () => {
    signIn(b, b.admin);
    const many = Array.from({ length: PICKLIST_CSV_MAX_ROWS }, (_, i) => row("colors", `BULK-${i}`, `Color ${i}`, { sort: String(i) }));
    expect(await upload(csvText(many))).toEqual({ success: true, data: { created: PICKLIST_CSV_MAX_ROWS, updated: 0, unchanged: 0 } });
    const { rows } = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.picklist_values v JOIN public.picklists p ON p.id = v.picklist_id WHERE p.tenant_id = $1 AND v.external_code LIKE 'BULK-%'",
      [b.id],
    );
    expect(rows[0].n).toBe(PICKLIST_CSV_MAX_ROWS);
  }, 120_000);
});

describe("CSV import: locked values and values in use (D65, PR 4c)", () => {
  it("a locked value (skill_category) changes its labels and order only; anything else is refused on its column", async () => {
    signIn(a, a.admin);
    const ok = await upload(csvText([row("skill_category", "soft", "Habilidades interpersonales", { en: "Soft skills", sort: "25", start: "1900-01-01" })]));
    expect(ok).toEqual({ success: true, data: { created: 0, updated: 1, unchanged: 0 } });
    expect((await valuesOf(a.id, "skill_category")).find((v) => v.code === "soft")).toMatchObject({
      sort: 25,
      status: "active",
      es: "Habilidades interpersonales",
      en: "Soft skills",
    });
    const snap = await snapshot(a.id);
    const refused = await upload(
      csvText([row("skill_category", "soft", "Interpersonal", { en: "Soft skills", status: "inactive", start: "2000-01-01", end: "2030-01-01" })]),
    );
    expect(refused).toEqual({
      success: false,
      error: c.rejected(3),
      issues: [
        { line: 2, column: "status", message: c.lockedField },
        { line: 2, column: "effective_start", message: c.lockedField },
        { line: 2, column: "effective_end", message: c.lockedField },
      ],
    });
    expect(await snapshot(a.id)).toBe(snap);
  });

  it("a value a current record uses is not deactivated from a file, only its validity ended; the other tenant's is free", async () => {
    signIn(a, a.admin);
    const used = await a.admin.client.rpc("insert_effective_record", {
      p_table: "ec_personal_information",
      p_user_id: a.employee.userId,
      p_data: { first_name: "Ana", last_name: "Csv", gender: "F" },
      p_start: "2024-01-01",
    });
    expect(used.error).toBeNull();
    const snap = await snapshot(a.id);
    const deactivate = row("gender", "F", "Femenino", { status: "inactive", start: "1900-01-01" });
    expect(await upload(csvText([deactivate]))).toEqual({
      success: false,
      error: c.rejected(1),
      issues: [{ line: 2, column: "status", message: c.inUse }],
    });
    expect(await snapshot(a.id)).toBe(snap);
    // Ending its validity is the way, as the message says.
    expect(await upload(csvText([row("gender", "F", "Femenino", { start: "1900-01-01", end: "2032-12-31" })]))).toEqual({
      success: true,
      data: { created: 0, updated: 1, unchanged: 0 },
    });
    // Tenant b: no record uses its F, so the same row deactivates it there.
    signIn(b, b.admin);
    expect(await upload(csvText([deactivate]))).toEqual({ success: true, data: { created: 0, updated: 1, unchanged: 0 } });
    expect((await valuesOf(b.id, "gender")).find((v) => v.code === "F")?.status).toBe("inactive");
    expect((await valuesOf(a.id, "gender")).find((v) => v.code === "F")?.status).toBe("active");
  });
});

describe("CSV import: who may import, and two tenants (D65, PR 4c)", () => {
  it("AAL1, a view-only manager and an employee are refused before anything is read or written", async () => {
    const snap = await snapshot(a.id);
    const entries = (await audits(a.id, "PICKLIST_IMPORTED")).length;
    const file = csvText([row("colors", "WHITE", "Blanco")]);
    signIn(a, a.admin, "aal1");
    expect(await upload(file)).toEqual({ success: false, error: t.needsMfa });
    signIn(a, a.manager);
    expect(await upload(file)).toEqual({ success: false, error: t.noPermission });
    signIn(a, a.employee);
    expect(await upload(file)).toEqual({ success: false, error: t.noPermission });
    expect(await snapshot(a.id)).toBe(snap);
    expect(await audits(a.id, "PICKLIST_IMPORTED")).toHaveLength(entries);
  });

  it("the same file writes each tenant's own values; a picklist only the other tenant has is unknown", async () => {
    signIn(b, b.admin);
    const aBefore = await snapshot(a.id);
    expect(await upload(BOM + csvText(FIRST))).toEqual({ success: true, data: { created: 3, updated: 0, unchanged: 0 } });
    expect((await valuesOf(b.id, "shades"))[0]).toMatchObject({ code: "DARK-RED", parent: "RED" });
    expect(await snapshot(a.id)).toBe(aBefore);

    signIn(a, a.admin);
    expect(await actions.createPicklistAction({ code: "a_only", labels: { "es-MX": "Solo A", "en-US": "" }, parentPicklistId: null })).toMatchObject({
      success: true,
    });
    signIn(b, b.admin);
    expect(await upload(csvText([row("a_only", "X", "Equis")]))).toEqual({
      success: false,
      error: c.rejected(1),
      issues: [{ line: 2, column: "picklist_code", message: c.unknownPicklist("a_only") }],
    });
  });

  it("the import's own limit: the tenant's override applies, and a refused import writes nothing", async () => {
    await db.query("INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'import', 1, 3600)", [limits.id]);
    signIn(limits, limits.admin);
    const file = csvText([row("gender", "N", "Neutro", { sort: "50" })]);
    expect(await upload(file)).toMatchObject({ success: true });
    const second = await upload(csvText([row("gender", "N2", "Neutro 2", { sort: "60" })]));
    expect(second.success).toBe(false);
    // A window of an hour: the wait is said in seconds or in minutes, and either is accepted.
    if (!second.success) expect(second.error).toMatch(/^Demasiados intentos\. Intenta de nuevo en \d+ (segundos|minutos)\.$/);
    expect((await valuesOf(limits.id, "gender")).map((v) => v.code)).not.toContain("N2");
  });
});

describe("CSV export: the route (D65, PR 4c)", () => {
  it("one picklist: the import's columns, a BOM, CRLF, formula cells guarded; an audit entry with codes and a count, never values", async () => {
    signIn(a, a.admin);
    // Labels a spreadsheet would run as formulas, imported as written (and one already guarded).
    expect(
      await upload(
        csvText([
          row("colors", "F-EQ", "=SUM(A1)", { en: "+1", sort: "40" }),
          row("colors", "F-AT", "@cmd", { en: "-2", sort: "41" }),
          row("colors", "F-Q", "'=already", { sort: "42" }),
        ]),
      ),
    ).toMatchObject({ success: true, data: { created: 3 } });
    expect((await valuesOf(a.id, "colors")).find((v) => v.code === "F-Q")?.es).toBe("=already");

    const response = await download("?picklist=colors");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="picklist-colors.csv"');
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const body = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer());
    expect(body.startsWith(BOM)).toBe(true);
    const lines = body.slice(1).split("\r\n");
    expect(lines[0]).toBe(PICKLIST_CSV_COLUMNS.join(","));
    expect(lines).toContain("colors,F-EQ,'=SUM(A1),'+1,40,active,2020-01-01,,");
    expect(lines).toContain("colors,F-AT,'@cmd,'-2,41,active,2020-01-01,,");
    expect(lines).toContain("colors,F-Q,'=already,,42,active,2020-01-01,,");
    expect(lines).toContain('colors,BLUE,"Azul, claro",,20,active,2020-01-01,,');
    expect(lines.at(-1)).toBe("");

    const entry = (await audits(a.id, "PICKLIST_EXPORTED")).at(-1)!;
    const values = await valuesOf(a.id, "colors");
    expect(entry).toMatchObject({ entity: "picklist_csv", entity_id: "colors", user_id: a.admin.userId });
    expect(entry.diff).toEqual({ picklists: ["colors"], rows: values.length });
    const diff = JSON.stringify(entry.diff);
    for (const v of values) expect(diff).not.toContain(v.es ?? "");

    // The exported file imports back unchanged: the guard comes off on the way in.
    expect(await upload(body)).toEqual({ success: true, data: { created: 0, updated: 0, unchanged: values.length } });
  });

  it("all picklists: one file with the tenant's picklists only, entity «all»", async () => {
    signIn(b, b.admin);
    const response = await download();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="picklists.csv"');
    const body = await response.text();
    expect(body).toContain("\r\nshades,DARK-RED,Rojo oscuro,Dark red,10,active,2020-01-01,,RED\r\n");
    expect(body).not.toContain("F-EQ");
    expect(body).not.toContain("a_only");
    const entry = (await audits(b.id, "PICKLIST_EXPORTED")).at(-1)!;
    expect(entry.entity_id).toBe("all");
    expect(entry.diff.picklists).toEqual(expect.arrayContaining(["colors", "gender", "shades"]));
    expect(entry.diff.picklists).not.toContain("a_only");
  });

  it("a view-only manager may export; AAL1, an employee, another site, a bad or foreign code get a 404 and no entry", async () => {
    signIn(a, a.manager);
    expect((await download("?picklist=colors")).status).toBe(200);
    const entries = (await audits(a.id, "PICKLIST_EXPORTED")).length;
    signIn(a, a.admin, "aal1");
    expect((await download("?picklist=colors")).status).toBe(404);
    signIn(a, a.employee);
    expect((await download("?picklist=colors")).status).toBe(404);
    signIn(a, a.admin);
    expect((await download("?picklist=colors", "cross-site")).status).toBe(404);
    expect((await download("?picklist=colors", "same-site")).status).toBe(404);
    expect((await download("?picklist=Bad!")).status).toBe(404);
    expect((await download("?picklist=no_such")).status).toBe(404);
    signIn(b, b.admin);
    expect((await download("?picklist=a_only")).status).toBe(404);
    expect(await audits(a.id, "PICKLIST_EXPORTED")).toHaveLength(entries);
    // A navigation typed in the address bar sends «none»: allowed.
    signIn(a, a.admin);
    expect((await download("?picklist=colors", "none")).status).toBe(200);
  });

  it("the api bucket limits the route: 429 with Retry-After, and no entry", async () => {
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'api', 1, 3600)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 1, window_seconds = 3600`,
      [limits.id],
    );
    signIn(limits, limits.admin);
    expect((await download("?picklist=gender")).status).toBe(200);
    const refused = await download("?picklist=gender");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await audits(limits.id, "PICKLIST_EXPORTED")).toHaveLength(1);
  });
});
