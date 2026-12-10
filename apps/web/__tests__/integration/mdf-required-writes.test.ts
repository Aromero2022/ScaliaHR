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
 * the database's trigger allows. Another tenant's configuration changes
 * nothing.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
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

/** Publishes a version of the locations' configuration with city required and labelled «Municipio». */
async function publishCityRequired(tenant: TestTenant): Promise<void> {
  signIn(tenant, tenant.admin);
  const created = await configActions.createConfigDraftAction({ object: "location" });
  if (!created.success || !created.data.editor.draft) throw new Error(created.success ? "no draft" : created.error);
  const draft = created.data.editor.draft;
  const fields = { ...draft.config.fields, city: { ...draft.config.fields.city, required: true, visible: true, labelEs: "Municipio" } };
  const saved = await configActions.saveConfigDraftAction({ object: "location", versionId: draft.id, updatedAt: draft.updatedAt, fields });
  if (!saved.success || !saved.data.editor.draft) throw new Error(saved.success ? "no draft" : saved.error);
  const after = saved.data.editor.draft;
  const published = await configActions.publishConfigDraftAction({ object: "location", versionId: after.id, updatedAt: after.updatedAt });
  if (!published.success) throw new Error(published.error);
}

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
