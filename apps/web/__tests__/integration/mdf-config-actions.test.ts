import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5e): «Configurar objetos»'s Server Actions against the
 * local database, each with the person's own session. A write runs as
 * prisma_app under the session's claims and AAL2; RLS asks
 * admin.manage_object_config (edit), and the draft's rows and their audit
 * entry are written in one transaction; publishing is mdf_config_publish().
 * Refused: a session without AAL2, a person without the key or with view
 * only, another tenant's draft, a stale draft, and an input that loosens what
 * the platform requires.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-mdf-config" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-mdf-config", "x-forwarded-for": "203.0.113.78" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const actions = await import("@/app/(protected)/admin-center/configure-objects/actions");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.mdfConfig;
const withId = (text: string) => `${text} Código: req-mdf-config`;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** admin.manage_object_config (view) only, in tenant a. */
let viewer: TestUser;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

async function audits(tenantId: string, versionId: string): Promise<{ action: string; entity: string; user_id: string | null; diff: Record<string, unknown> }[]> {
  const { rows } = await db.query(
    `SELECT action, entity, user_id, diff FROM public.audit_logs
      WHERE tenant_id = $1 AND entity_id = $2 AND action LIKE 'MDF_CONFIG_%' ORDER BY created_at, id`,
    [tenantId, versionId],
  );
  return rows;
}

type Editor = Extract<Awaited<ReturnType<typeof actions.createConfigDraftAction>>, { success: true }>["data"]["editor"];

function draftOf(result: Awaited<ReturnType<typeof actions.createConfigDraftAction>>): NonNullable<Editor["draft"]> {
  if (!result.success) throw new Error(result.error);
  if (!result.data.editor.draft) throw new Error("no draft");
  return result.data.editor.draft;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  for (const tenant of [a, b]) {
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds)
       VALUES ($1, 'write', 600, 60), ($1, 'api', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600, window_seconds = 60`,
      [tenant.id],
    );
  }
  viewer = await world.addMember(a.id, "employee");
  await world.grantRoleTo(
    a.id,
    await world.createCustomRole(a.id, [["admin_center.access", "view"], ["admin.manage_object_config", "view"]], "self"),
    viewer.userId,
  );
}, 180_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("a draft from creation to publication (D66, PR 5e)", () => {
  it("creates, saves, publishes, and starts the next draft from the published version, each with its audit entry", async () => {
    signIn(a, a.admin);
    const created = await actions.createConfigDraftAction({ object: "location" });
    const draft = draftOf(created);
    expect(created).toMatchObject({ success: true, data: { message: t.editor.created(draft.version) } });
    // The registry's defaults: the platform requires country and timezone.
    expect(draft.config.fields.country).toMatchObject({ required: true, visible: true });
    expect(draft.config.fields.city).toMatchObject({ required: false, visible: true, labelEs: null });
    expect(await actions.createConfigDraftAction({ object: "location" })).toEqual({ success: false, error: withId(t.errors.draftExists) });

    const fields = { ...draft.config.fields, city: { ...draft.config.fields.city, required: true, labelEs: "Municipio" } };
    const saved = await actions.saveConfigDraftAction({ object: "location", versionId: draft.id, updatedAt: draft.updatedAt, fields });
    expect(saved).toMatchObject({ success: true, data: { message: t.editor.saved } });
    const after = saved.success ? saved.data.editor.draft! : draft;
    expect(after.config.fields.city).toMatchObject({ required: true, labelEs: "Municipio" });
    expect(after.updatedAt).not.toBe(draft.updatedAt);
    // The same save again changes nothing and writes no entry.
    const again = await actions.saveConfigDraftAction({ object: "location", versionId: after.id, updatedAt: after.updatedAt, fields });
    expect(again).toMatchObject({ success: true, data: { message: t.editor.unchanged } });
    // The version the screen showed before the save is stale now.
    expect(await actions.saveConfigDraftAction({ object: "location", versionId: draft.id, updatedAt: draft.updatedAt, fields })).toEqual({
      success: false,
      error: withId(t.errors.draftChanged),
    });
    expect(await actions.publishConfigDraftAction({ object: "location", versionId: draft.id, updatedAt: draft.updatedAt })).toEqual({
      success: false,
      error: withId(t.errors.draftChanged),
    });

    const published = await actions.publishConfigDraftAction({ object: "location", versionId: after.id, updatedAt: after.updatedAt });
    expect(published).toMatchObject({ success: true, data: { message: t.editor.published(after.version) } });
    if (published.success) {
      expect(published.data.editor.draft).toBeNull();
      expect(published.data.editor.published).toMatchObject({ id: after.id, version: after.version });
    }

    const next = draftOf(await actions.createConfigDraftAction({ object: "location" }));
    expect(next.version).toBe(after.version + 1);
    expect(next.config.fields.city).toMatchObject({ required: true, labelEs: "Municipio" });
    const discarded = await actions.discardConfigDraftAction({ object: "location", versionId: next.id, updatedAt: next.updatedAt });
    expect(discarded).toMatchObject({ success: true, data: { message: t.editor.discarded } });
    if (discarded.success) {
      expect(discarded.data.editor.draft).toBeNull();
      expect(discarded.data.editor.published?.version).toBe(after.version);
    }

    expect((await audits(a.id, draft.id)).map((r) => [r.action, r.entity, r.user_id])).toEqual([
      ["MDF_CONFIG_DRAFT_CREATED", "location", a.admin.userId],
      ["MDF_CONFIG_DRAFT_UPDATED", "location", a.admin.userId],
      ["MDF_CONFIG_PUBLISHED", "location", a.admin.userId],
    ]);
    const [, update] = await audits(a.id, draft.id);
    expect(update.diff).toEqual({
      object: "location",
      version: draft.version,
      changes: { city: { required: [false, true], labelEs: [null, "Municipio"] } },
    });
    expect((await audits(a.id, next.id)).map((r) => [r.action, r.diff])).toEqual([
      ["MDF_CONFIG_DRAFT_CREATED", { object: "location", version: next.version, from_version: after.version }],
      ["MDF_CONFIG_DRAFT_DELETED", { object: "location", version: next.version }],
    ]);
  });
});

describe("who may change a configuration (D66, PR 5e)", () => {
  it("refuses a session without AAL2, an employee, and the view level, before writing anything", async () => {
    signIn(a, a.admin, "aal1");
    expect(await actions.createConfigDraftAction({ object: "department" })).toEqual({ success: false, error: t.errors.needsMfa });
    for (const user of [a.employee, viewer]) {
      signIn(a, user);
      expect(await actions.createConfigDraftAction({ object: "department" })).toEqual({ success: false, error: t.errors.noPermission });
    }
    const { rows } = await db.query("SELECT 1 FROM public.mdf_config_versions WHERE tenant_id = $1 AND object_code = 'department'", [a.id]);
    expect(rows).toEqual([]);
  });

  it("saving, publishing and discarding refuse a session without AAL2, an employee and the view level, and change nothing", async () => {
    signIn(a, a.admin);
    const draft = draftOf(await actions.createConfigDraftAction({ object: "business_unit" }));
    const ref = { object: "business_unit", versionId: draft.id, updatedAt: draft.updatedAt };
    const [code] = Object.keys(draft.config.fields);
    const changed = { ...draft.config.fields, [code]: { ...draft.config.fields[code], labelEs: "Etiqueta de prueba" } };
    const calls = [
      () => actions.saveConfigDraftAction({ ...ref, fields: changed }),
      () => actions.publishConfigDraftAction(ref),
      () => actions.discardConfigDraftAction(ref),
    ];
    const state = async () =>
      (await db.query("SELECT status, deleted_at, updated_at::text AS updated_at FROM public.mdf_config_versions WHERE id = $1", [draft.id])).rows;
    const before = await state();
    signIn(a, a.admin, "aal1");
    for (const call of calls) expect(await call()).toEqual({ success: false, error: t.errors.needsMfa });
    for (const user of [a.employee, viewer]) {
      signIn(a, user);
      for (const call of calls) expect(await call()).toEqual({ success: false, error: t.errors.noPermission });
    }
    expect(await state()).toEqual(before);
    expect(before).toMatchObject([{ status: "draft", deleted_at: null }]);
  });

  it("refuses, as invalid input, a field the object does not have, a key the form does not send and a malformed stamp", async () => {
    signIn(a, a.admin);
    const draft = draftOf(await actions.createConfigDraftAction({ object: "job_role" }));
    const ref = { object: "job_role", versionId: draft.id, updatedAt: draft.updatedAt };
    const [someField] = Object.values(draft.config.fields);
    const invalid = { success: false, error: t.errors.invalidInput };
    expect(await actions.saveConfigDraftAction({ ...ref, fields: { ...draft.config.fields, not_a_field: someField } })).toEqual(invalid);
    expect(await actions.saveConfigDraftAction({ ...ref, fields: draft.config.fields, extra: true } as never)).toEqual(invalid);
    expect(await actions.publishConfigDraftAction({ ...ref, updatedAt: "ayer" })).toEqual(invalid);
    const { rows } = await db.query("SELECT status FROM public.mdf_config_versions WHERE id = $1", [draft.id]);
    expect(rows).toEqual([{ status: "draft" }]);
  });

  it("another tenant's draft answers like a gone one", async () => {
    signIn(a, a.admin);
    const draft = draftOf(await actions.createConfigDraftAction({ object: "job_family" }));
    signIn(b, b.admin);
    const ref = { object: "job_family", versionId: draft.id, updatedAt: draft.updatedAt };
    expect(await actions.publishConfigDraftAction(ref)).toEqual({ success: false, error: withId(t.errors.notDraft) });
    expect(await actions.discardConfigDraftAction(ref)).toEqual({ success: false, error: withId(t.errors.notDraft) });
    expect(await actions.saveConfigDraftAction({ ...ref, fields: draft.config.fields })).toEqual({ success: false, error: withId(t.errors.notDraft) });
    const { rows } = await db.query("SELECT status, deleted_at FROM public.mdf_config_versions WHERE id = $1", [draft.id]);
    expect(rows).toEqual([{ status: "draft", deleted_at: null }]);
  });

  it("refuses, on the field, an input that makes a field the platform requires optional", async () => {
    signIn(a, a.admin);
    const draft = draftOf(await actions.createConfigDraftAction({ object: "ec_compensation" }));
    const fields = { ...draft.config.fields, base_salary: { ...draft.config.fields.base_salary, required: false } };
    expect(await actions.saveConfigDraftAction({ object: "ec_compensation", versionId: draft.id, updatedAt: draft.updatedAt, fields })).toEqual({
      success: false,
      error: t.errors.baseRequired,
      field: "fields.base_salary.required",
    });
  });
});
