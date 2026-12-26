import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { revalidateTag } from "next/cache";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D18 (Phase 11, PR 7c): «Tema»'s Server Actions against the local database,
 * each with the person's own session. The draft's write runs as prisma_app
 * under the session's claims and AAL2; RLS asks admin.manage_theme (edit), and
 * the draft and its THEME_UPDATED entry are written in one transaction;
 * publishing, restoring and going back to Clean are the database's functions,
 * which write their own entry. Each change to the published theme revalidates
 * the tenant's cached theme; the draft's save does not. Refused: a session
 * without AAL2, a person with view only or without the key, another tenant's
 * versions, a stale draft or published version, a published version sent as
 * the draft (it never changes), and an input zod refuses (a preset outside
 * PRESET_IDS, an unknown key). The editor holds admin.manage_theme alone,
 * without admin_center.access (the user's answer 5).
 *
 * PR 7d: the brand values. Saved with their THEME_UPDATED change; a primary
 * color under 3:1 on the preset is refused by the server with the plain text
 * (no ratio) and nothing is written, also when only the preset changed under
 * it; a color or a font outside the formats is refused by zod. «Descartar
 * borrador» discards the draft as reviewed, with its entry, revalidates
 * nothing and leaves the published version as it was.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-theme-actions" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-theme", "x-forwarded-for": "203.0.113.81" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const actions = await import("@/app/(protected)/admin-center/theme/actions");
const { loadThemeManager } = await import("@/lib/theme/theme-read");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");
const { PRESETS } = await import("@/lib/theme/presets");
const { primaryPasses, primarySuggestions } = await import("@/lib/theme/brand");
const { PRESET_IDS } = await import("@/lib/theme/tokens");
const { rateLimitKey } = await import("@/lib/rate-limit");

const t = messages.themeManager;
const e = t.errors;
const withId = (text: string) => `${text} Código: req-theme-actions`;
const NO_BRAND = { primary: null, secondary: null, font: null };

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** admin.manage_theme (edit) alone, in tenant a and in tenant b. */
let editorA: TestUser;
let editorB: TestUser;
/** admin.manage_theme (view) only, in tenant a. */
let viewer: TestUser;
/** admin_center.access and admin.manage_notifications (edit), no admin.manage_theme, in tenant a. */
let noKey: TestUser;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

/** What a save answers of the draft (PR 7g-3). */
const stampOf = ({ id, version, updatedAt }: { id: string; version: number; updatedAt: string }) => ({ id, version, updatedAt });

const scopeOf = (tenant: TestTenant, user: TestUser) => ({ userId: user.authId, tenantId: tenant.id });

interface Row {
  id: string;
  version: number;
  status: string;
  preset_id: string;
  login_brand: boolean;
  restored_from_version: number | null;
  updated_at: string;
  published_at: string | null;
  retired_at: string | null;
}

async function rows(tenantId: string): Promise<Row[]> {
  return (
    await db.query<Row>(
      `SELECT id::text, version, status, preset_id, login_brand, restored_from_version, updated_at::text,
              published_at::text, retired_at::text
         FROM public.theme_versions WHERE tenant_id = $1 ORDER BY version`,
      [tenantId],
    )
  ).rows;
}

async function audits(tenantId: string): Promise<{ entity: string; entity_id: string; user_id: string | null; diff: Record<string, unknown> }[]> {
  return (
    await db.query(
      `SELECT entity, entity_id, user_id::text, diff FROM public.audit_logs
        WHERE tenant_id = $1 AND action = 'THEME_UPDATED' ORDER BY created_at, id`,
      [tenantId],
    )
  ).rows;
}

/** The brand values of a version, as stored. */
async function brandOf(id: string): Promise<{ primary_color: string | null; secondary_color: string | null; font_id: string | null; status: string }> {
  return (await db.query("SELECT primary_color, secondary_color, font_id, status FROM public.theme_versions WHERE id = $1", [id])).rows[0];
}

async function inForce(tenantId: string): Promise<string | null> {
  const { rows: found } = await db.query<{ preset_id: string }>("SELECT preset_id FROM public.tenant_theme($1::uuid)", [tenantId]);
  return found[0]?.preset_id ?? null;
}

async function draftOf(tenant: TestTenant, user: TestUser) {
  const read = await loadThemeManager(scopeOf(tenant, user));
  if (read.error !== null) throw new Error(read.error);
  return read;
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
  const role = async (tenant: TestTenant, grants: [string, "view" | "edit"][]) => world.createCustomRole(tenant.id, grants, "self");
  editorA = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await role(a, [["admin.manage_theme", "edit"]]), editorA.userId);
  editorB = await world.addMember(b.id, "employee");
  await world.grantRoleTo(b.id, await role(b, [["admin.manage_theme", "edit"]]), editorB.userId);
  viewer = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await role(a, [["admin.manage_theme", "view"]]), viewer.userId);
  noKey = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, await role(a, [["admin_center.access", "view"], ["admin.manage_notifications", "edit"]]), noKey.userId);
}, 180_000);

beforeEach(() => {
  vi.mocked(revalidateTag).mockClear();
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("the theme from draft to publication, restore and back to Clean (D18, PR 7c)", () => {
  it("saves, publishes, restores and goes back to Clean, each with its THEME_UPDATED entry and only the published changes revalidating", async () => {
    signIn(a, editorA);
    expect(await inForce(a.id)).toBeNull();

    const created = await actions.saveThemeDraftAction({ draft: null, presetId: "soft", loginBrand: true, glassVariant: "panel", ...NO_BRAND });
    const first = (await draftOf(a, editorA)).draft!;
    // PR 7g-3: with the draft as it is now, as the read gives it, so the assistant's next write sends it back.
    expect(created).toEqual({ success: true, data: { message: t.created(first.version), draft: stampOf(first) } });
    expect(first).toMatchObject({ presetId: "soft", loginBrand: true, status: "draft" });
    // A second draft is refused: another administrator started one first.
    expect(await actions.saveThemeDraftAction({ draft: null, presetId: "glass", loginBrand: false, glassVariant: "panel", ...NO_BRAND })).toEqual({
      success: false,
      error: withId(e.draftExists), stale: true,
    });

    // The same values again write nothing and no entry.
    const ref1 = { id: first.id, updatedAt: first.updatedAt };
    expect(await actions.saveThemeDraftAction({ draft: ref1, presetId: "soft", loginBrand: true, glassVariant: "panel", ...NO_BRAND })).toEqual({
      success: true,
      data: { message: t.unchanged, draft: stampOf(first) },
    });
    const changed = await actions.saveThemeDraftAction({ draft: ref1, presetId: "midnight", loginBrand: true, glassVariant: "panel", ...NO_BRAND });
    const second = (await draftOf(a, editorA)).draft!;
    expect(changed).toEqual({ success: true, data: { message: t.saved, draft: stampOf(second) } });
    expect(second.updatedAt).not.toBe(first.updatedAt);
    // What the screen showed before the save is stale now.
    expect(await actions.saveThemeDraftAction({ draft: ref1, presetId: "bento", loginBrand: false, glassVariant: "panel", ...NO_BRAND })).toEqual({
      success: false,
      error: withId(e.draftChanged), stale: true,
    });
    expect(await actions.publishThemeAction(ref1)).toEqual({ success: false, error: withId(e.draftChanged), stale: true });
    // Saving the draft changes no page but this one: nothing revalidated.
    expect(revalidateTag).not.toHaveBeenCalled();

    expect(await actions.publishThemeAction({ id: second.id, updatedAt: second.updatedAt })).toEqual({
      success: true,
      data: { message: t.published(second.version) },
    });
    expect(revalidateTag).toHaveBeenCalledExactlyOnceWith(`tenant:${a.id}:theme`);
    expect(await inForce(a.id)).toBe("midnight");
    const afterPublish = await draftOf(a, editorA);
    expect(afterPublish.draft).toBeNull();
    expect(afterPublish.published).toMatchObject({ id: second.id, presetId: "midnight", loginBrand: true });

    // A published version is never the draft again.
    expect(await actions.saveThemeDraftAction({ draft: { id: second.id, updatedAt: second.updatedAt }, presetId: "clean", loginBrand: false, glassVariant: "panel", ...NO_BRAND })).toEqual({
      success: false,
      error: withId(e.notDraft), stale: true,
    });

    // The next draft starts from what is in force, and is published over it.
    await actions.saveThemeDraftAction({ draft: null, presetId: "editorial", loginBrand: false, glassVariant: "panel", ...NO_BRAND });
    const third = (await draftOf(a, editorA)).draft!;
    await actions.publishThemeAction({ id: third.id, updatedAt: third.updatedAt });
    expect(await inForce(a.id)).toBe("editorial");
    const retired = (await rows(a.id)).find((row) => row.id === second.id)!;
    expect(retired).toMatchObject({ status: "retired" });

    // Restore: only with the published version the screen showed; a copy of the retired one as a new version.
    vi.mocked(revalidateTag).mockClear();
    expect(await actions.restoreThemeVersionAction({ versionId: second.id, publishedId: second.id })).toEqual({
      success: false,
      error: withId(e.publishedChanged), stale: true,
    });
    expect(await actions.restoreThemeVersionAction({ versionId: third.id, publishedId: third.id })).toEqual({
      success: false,
      error: withId(e.notRestorable),
    });
    const restored = await actions.restoreThemeVersionAction({ versionId: second.id, publishedId: third.id });
    const afterRestore = await rows(a.id);
    const copy = afterRestore.at(-1)!;
    expect(restored).toEqual({ success: true, data: { message: t.restored(copy.version) } });
    expect(copy).toMatchObject({ status: "published", preset_id: "midnight", login_brand: true, restored_from_version: second.version });
    // The version restored is exactly as it was.
    expect(afterRestore.find((row) => row.id === second.id)).toEqual(retired);
    expect(revalidateTag).toHaveBeenCalledExactlyOnceWith(`tenant:${a.id}:theme`);
    expect(await inForce(a.id)).toBe("midnight");

    // A draft is kept through a restore and through going back to Clean.
    await actions.saveThemeDraftAction({ draft: null, presetId: "glass", loginBrand: false, glassVariant: "panel", ...NO_BRAND });
    const kept = (await draftOf(a, editorA)).draft!;

    vi.mocked(revalidateTag).mockClear();
    expect(await actions.resetThemeAction({ publishedId: third.id })).toEqual({ success: false, error: withId(e.publishedChanged), stale: true });
    expect(await actions.resetThemeAction({ publishedId: copy.id })).toEqual({ success: true, data: { message: t.resetDone(copy.version) } });
    expect(revalidateTag).toHaveBeenCalledExactlyOnceWith(`tenant:${a.id}:theme`);
    expect(await inForce(a.id)).toBeNull();
    expect(await actions.resetThemeAction({ publishedId: copy.id })).toEqual({ success: false, error: withId(e.notPublished), stale: true });
    expect((await draftOf(a, editorA)).draft).toMatchObject({ id: kept.id, presetId: "glass" });
    // Restoring when Clean is in force: the screen sends no published version.
    expect(await actions.restoreThemeVersionAction({ versionId: third.id, publishedId: null })).toMatchObject({ success: true });
    expect(await inForce(a.id)).toBe("editorial");

    const entries = await audits(a.id);
    expect(entries.map((entry) => entry.diff.action)).toEqual([
      "save_draft",
      "save_draft",
      "publish",
      "save_draft",
      "publish",
      "restore",
      "save_draft",
      "reset",
      "restore",
    ]);
    // Every entry names the editor and a version of this tenant; the draft's carry the old and new values.
    expect(new Set(entries.map((entry) => entry.user_id))).toEqual(new Set([editorA.userId]));
    expect(entries.every((entry) => entry.entity === "theme_version")).toBe(true);
    expect(entries[0].diff).toMatchObject({ version: first.version, preset: ["clean", "soft"], login_brand: [false, true] });
    expect(entries[1].diff).toMatchObject({ version: first.version, preset: ["soft", "midnight"], login_brand: [true, true] });
    expect(entries[3].diff).toMatchObject({ version: third.version, preset: ["midnight", "editorial"], login_brand: [true, false] });
    expect(entries[5].diff).toMatchObject({ restored_from: second.version, retired_version: third.version });
  });
});

describe("who may change the theme (D18, PR 7c)", () => {
  it("refuses a session without AAL2, view only and no key, and writes nothing", async () => {
    const before = await rows(a.id);
    const entries = (await audits(a.id)).length;
    signIn(a, editorA, "aal1");
    expect(await actions.saveThemeDraftAction({ draft: null, presetId: "bento", loginBrand: false, glassVariant: "panel", ...NO_BRAND })).toEqual({
      success: false,
      error: e.needsMfa,
    });
    signIn(a, viewer);
    expect(await actions.saveThemeDraftAction({ draft: null, presetId: "bento", loginBrand: false, glassVariant: "panel", ...NO_BRAND })).toEqual({
      success: false,
      error: e.noPermission,
    });
    const published = before.find((row) => row.status === "published")!;
    expect(await actions.resetThemeAction({ publishedId: published.id })).toEqual({ success: false, error: e.noPermission });
    signIn(a, noKey);
    expect(await actions.resetThemeAction({ publishedId: published.id })).toEqual({ success: false, error: e.noPermission });
    expect(await rows(a.id)).toEqual(before);
    expect((await audits(a.id)).length).toBe(entries);

    // View reads every version; without the key RLS shows none (the page asks can() first).
    const read = await draftOf(a, viewer);
    expect(read.history.map((row) => row.id)).toEqual(before.filter((row) => row.status !== "draft").map((row) => row.id).reverse());
    expect(read.draft?.id).toBe(before.find((row) => row.status === "draft")?.id);
    expect(await draftOf(a, noKey)).toEqual({ draft: null, published: null, history: [], error: null });
  });

  it("another tenant's versions are as missing ones, and nothing of tenant a changes", async () => {
    const before = await rows(a.id);
    const draft = before.find((row) => row.status === "draft")!;
    const published = before.find((row) => row.status === "published")!;
    const retired = before.find((row) => row.status === "retired")!;
    signIn(b, editorB);
    expect(await actions.saveThemeDraftAction({ draft: { id: draft.id, updatedAt: draft.updated_at }, presetId: "bento", loginBrand: true, glassVariant: "panel", ...NO_BRAND })).toEqual({
      success: false,
      error: withId(e.notDraft), stale: true,
    });
    expect(await actions.publishThemeAction({ id: draft.id, updatedAt: draft.updated_at })).toEqual({ success: false, error: withId(e.notDraft), stale: true });
    // Tenant b uses Clean: a's published version is never b's.
    expect(await actions.restoreThemeVersionAction({ versionId: retired.id, publishedId: null })).toEqual({
      success: false,
      error: withId(e.notRestorable),
    });
    expect(await actions.resetThemeAction({ publishedId: published.id })).toEqual({ success: false, error: withId(e.notPublished), stale: true });
    expect(await rows(a.id)).toEqual(before);
    expect(await rows(b.id)).toEqual([]);
    expect(await draftOf(b, editorB)).toEqual({ draft: null, published: null, history: [], error: null });
  });

  it("refuses what zod refuses before it asks who the session is", async () => {
    signIn(a, editorA);
    mockGetClaims.mockClear();
    const before = await rows(a.id);
    for (const input of [
      { draft: null, presetId: "neon", loginBrand: false, glassVariant: "panel", ...NO_BRAND },
      { draft: null, presetId: "clean", loginBrand: "yes", glassVariant: "panel", ...NO_BRAND },
      { draft: null, presetId: "clean", loginBrand: false, glassVariant: "panel", ...NO_BRAND, tenantId: b.id },
      { draft: { id: "not-a-uuid", updatedAt: "2026-12-19 00:00:00+00" }, presetId: "clean", loginBrand: false, glassVariant: "panel", ...NO_BRAND },
      // PR 7d: the brand values, in the database's formats only, and each one sent.
      { draft: null, presetId: "clean", loginBrand: false, glassVariant: "panel" },
      { draft: null, presetId: "clean", loginBrand: false, glassVariant: "panel", ...NO_BRAND, primary: "#1D4ED8" },
      { draft: null, presetId: "clean", loginBrand: false, glassVariant: "panel", ...NO_BRAND, primary: "#14d" },
      { draft: null, presetId: "clean", loginBrand: false, glassVariant: "panel", ...NO_BRAND, secondary: "navy" },
      { draft: null, presetId: "clean", loginBrand: false, glassVariant: "panel", ...NO_BRAND, secondary: "#1f2a44; color: red" },
      { draft: null, presetId: "clean", loginBrand: false, glassVariant: "panel", ...NO_BRAND, font: "source-serif-4" },
      { draft: null, presetId: "clean", loginBrand: false, glassVariant: "panel", ...NO_BRAND, font: "comic-sans" },
      // PR 7f-3: a variant outside the list, or none.
      { draft: null, presetId: "glass", loginBrand: false, glassVariant: "neon", ...NO_BRAND },
      { draft: null, presetId: "glass", loginBrand: false, ...NO_BRAND },
    ]) {
      expect(await actions.saveThemeDraftAction(input), JSON.stringify(input)).toEqual({ success: false, error: e.invalidInput });
    }
    expect(await actions.publishThemeAction({ id: before[0].id, updatedAt: "yesterday" })).toEqual({ success: false, error: e.invalidInput });
    expect(await actions.restoreThemeVersionAction({ versionId: before[0].id })).toEqual({ success: false, error: e.invalidInput });
    expect(await actions.resetThemeAction({ publishedId: before[0].id, extra: true })).toEqual({ success: false, error: e.invalidInput });
    expect(await actions.discardThemeDraftAction({ id: before[0].id })).toEqual({ success: false, error: e.invalidInput });
    // limitWrite reads the claims once per call for its bucket; authorize would read them a second time.
    expect(mockGetClaims).toHaveBeenCalledTimes(17);
    expect(await rows(a.id)).toEqual(before);
  });
});

describe("the brand and «Descartar borrador» (D18, PR 7d)", () => {
  it("discards the draft as reviewed, with its entry, revalidating nothing; the published version stays", async () => {
    signIn(a, editorA);
    const before = await draftOf(a, editorA);
    const draft = before.draft!;
    const ref = { id: draft.id, updatedAt: draft.updatedAt };
    const entries = (await audits(a.id)).length;
    vi.mocked(revalidateTag).mockClear();

    expect(await actions.discardThemeDraftAction({ ...ref, updatedAt: "2026-12-19 00:00:00+00" })).toEqual({
      success: false,
      error: withId(e.draftChanged), stale: true,
    });
    expect(await actions.discardThemeDraftAction({ id: before.published!.id, updatedAt: draft.updatedAt })).toEqual({
      success: false,
      error: withId(e.notDraft), stale: true,
    });
    signIn(a, viewer);
    expect(await actions.discardThemeDraftAction(ref)).toEqual({ success: false, error: e.noPermission });
    signIn(a, editorA, "aal1");
    expect(await actions.discardThemeDraftAction(ref)).toEqual({ success: false, error: e.needsMfa });
    // Another tenant's draft is as a missing one.
    signIn(b, editorB);
    expect(await actions.discardThemeDraftAction(ref)).toEqual({ success: false, error: withId(e.notDraft), stale: true });
    expect((await brandOf(draft.id)).status).toBe("draft");
    expect((await audits(a.id)).length).toBe(entries);

    signIn(a, editorA);
    expect(await actions.discardThemeDraftAction(ref)).toEqual({ success: true, data: { message: t.discarded(draft.version) } });
    expect(revalidateTag).not.toHaveBeenCalled();
    expect((await brandOf(draft.id)).status).toBe("discarded");
    const after = await draftOf(a, editorA);
    expect(after.draft).toBeNull();
    expect(after.published).toEqual(before.published);
    expect(after.history.map((row) => row.id)).toEqual(before.history.map((row) => row.id));
    expect(await inForce(a.id)).toBe(before.published!.presetId);
    const entry = (await audits(a.id)).at(-1)!;
    expect(entry).toMatchObject({ entity: "theme_version", entity_id: draft.id, user_id: editorA.userId });
    // From the draft back to what stays in force.
    expect(entry.diff).toMatchObject({ action: "discard_draft", version: draft.version, preset: [draft.presetId, before.published!.presetId] });
    // Discarded once: it never changes again.
    expect(await actions.discardThemeDraftAction(ref)).toEqual({ success: false, error: withId(e.notDraft), stale: true });
  });

  it("saves the colors and the font with their entry, and refuses a primary color under 3:1 with the plain text, writing nothing", async () => {
    signIn(a, editorA);
    const primary = primarySuggestions(PRESETS.soft)[0]!.hex;
    // The header color takes any color: its text is derived (white header included).
    const brand = { primary, secondary: "#ffffff", font: "atkinson-hyperlegible" as const };
    expect(await actions.saveThemeDraftAction({ draft: null, presetId: "soft", loginBrand: false, glassVariant: "panel", ...brand })).toMatchObject({ success: true });
    const draft = (await draftOf(a, editorA)).draft!;
    expect(draft).toMatchObject({ presetId: "soft", ...brand });
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({
      action: "save_draft",
      primary: [null, primary],
      secondary: [null, "#ffffff"],
      font: [null, "atkinson-hyperlegible"],
    });
    const ref = { id: draft.id, updatedAt: draft.updatedAt };
    expect(await actions.saveThemeDraftAction({ draft: ref, presetId: "soft", loginBrand: false, glassVariant: "panel", ...brand })).toEqual({
      success: true,
      data: { message: t.unchanged, draft: stampOf(draft) },
    });

    const rowsBefore = await rows(a.id);
    const entries = (await audits(a.id)).length;
    // White on white: refused by the server before anything is written, with no ratio in the text.
    expect(await actions.saveThemeDraftAction({ draft: ref, presetId: "soft", loginBrand: false, glassVariant: "panel", ...brand, primary: "#ffffff" })).toEqual({
      success: false,
      error: withId(e.primaryLow),
    });
    expect(e.primaryLow).not.toMatch(/\d/);
    // A color that passes on one preset and not on another: changing only the preset is refused too (answer 4).
    let pair: { color: string; from: (typeof PRESET_IDS)[number]; to: (typeof PRESET_IDS)[number] } | null = null;
    for (let v = 0; v < 256 && pair === null; v++) {
      const color = `#${v.toString(16).padStart(2, "0").repeat(3)}`;
      const from = PRESET_IDS.find((id) => primaryPasses(PRESETS[id], color));
      const to = PRESET_IDS.find((id) => !primaryPasses(PRESETS[id], color));
      if (from && to) pair = { color, from, to };
    }
    expect(pair).not.toBeNull();
    const saved = await actions.saveThemeDraftAction({ draft: ref, presetId: pair!.from, loginBrand: false, glassVariant: "panel", ...brand, primary: pair!.color });
    const moved = (await draftOf(a, editorA)).draft!;
    expect(saved).toEqual({ success: true, data: { message: t.saved, draft: stampOf(moved) } });
    const movedRef = { id: moved.id, updatedAt: moved.updatedAt };
    const rowsMoved = await rows(a.id);
    expect(await actions.saveThemeDraftAction({ draft: movedRef, presetId: pair!.to, loginBrand: false, glassVariant: "panel", ...brand, primary: pair!.color })).toEqual({
      success: false,
      error: withId(e.primaryLow),
    });
    expect(await rows(a.id)).toEqual(rowsMoved);
    expect(rowsBefore.length).toBe(rowsMoved.length);
    expect((await audits(a.id)).length).toBe(entries + 1);
    expect(await brandOf(moved.id)).toMatchObject({ primary_color: pair!.color, secondary_color: "#ffffff", font_id: "atkinson-hyperlegible" });

    // Back to the preset's own values: null again, and published as such.
    expect(await actions.saveThemeDraftAction({ draft: movedRef, presetId: "soft", loginBrand: false, glassVariant: "panel", ...NO_BRAND })).toMatchObject({ success: true });
    const plain = (await draftOf(a, editorA)).draft!;
    expect(plain).toMatchObject(NO_BRAND);
    expect(await actions.publishThemeAction({ id: plain.id, updatedAt: plain.updatedAt })).toMatchObject({ success: true });
    const { rows: published } = await db.query("SELECT * FROM public.tenant_theme($1::uuid)", [a.id]);
    // PR 7e-2a: tenant_theme() v3 also returns the company's name and its logos and favicon; this version names none.
    const { rows: named } = await db.query<{ name: string }>("SELECT name FROM public.tenants WHERE id = $1", [a.id]);
    expect(published).toEqual([
      {
        preset_id: "soft",
        primary_color: null,
        secondary_color: null,
        font_id: null,
        tenant_name: named[0]!.name,
        logo_light_file_id: null,
        logo_light_sha256: null,
        logo_light_width: null,
        logo_light_height: null,
        logo_dark_file_id: null,
        logo_dark_sha256: null,
        logo_dark_width: null,
        logo_dark_height: null,
        favicon_file_id: null,
        favicon_sha256: null,
        // PR 7f-2: and Glass's background.
        glass_background_file_id: null,
        glass_background_sha256: null,
        // PR 7f-3: and its variant, null for another preset.
        glass_variant: null,
      },
    ]);
  });

  it("spends a write token before anything else in every action of «Tema»: refused, it reads no input and writes, audits and revalidates nothing", async () => {
    signIn(a, editorA);
    const start = await draftOf(a, editorA);
    expect(await actions.saveThemeDraftAction({ draft: null, presetId: "glass", loginBrand: false, glassVariant: "panel", ...NO_BRAND })).toMatchObject({ success: true });
    const { draft, published } = await draftOf(a, editorA);
    expect(start.draft).toBeNull();
    const ref = { id: draft!.id, updatedAt: draft!.updatedAt };
    const retired = (await rows(a.id)).find((row) => row.status === "retired")!;
    const bucket = rateLimitKey("write", [a.id, editorA.authId]);
    await db.query("UPDATE public.tenant_rate_limits SET max_tokens = 1 WHERE tenant_id = $1 AND action = 'write'", [a.id]);
    await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [bucket]);
    try {
      // The one token goes on an input zod refuses: the limiter has already answered by then.
      expect(await actions.discardThemeDraftAction(null)).toEqual({ success: false, error: e.invalidInput });
      vi.mocked(revalidateTag).mockClear();
      const before = await rows(a.id);
      const entries = (await audits(a.id)).length;
      const tooMany = { success: false, error: expect.stringMatching(/^Demasiados intentos\. Intenta de nuevo en /) };
      for (const [name, send] of [
        ["save", () => actions.saveThemeDraftAction({ draft: ref, presetId: "bento", loginBrand: true, glassVariant: "panel", ...NO_BRAND })],
        ["publish", () => actions.publishThemeAction(ref)],
        ["discard", () => actions.discardThemeDraftAction(ref)],
        ["restore", () => actions.restoreThemeVersionAction({ versionId: retired.id, publishedId: published!.id })],
        ["reset", () => actions.resetThemeAction({ publishedId: published!.id })],
        ["an input zod refuses", () => actions.saveThemeDraftAction(null)],
      ] as const) {
        expect(await send(), name).toEqual(tooMany);
      }
      expect(await rows(a.id)).toEqual(before);
      expect(await audits(a.id)).toHaveLength(entries);
      expect(revalidateTag).not.toHaveBeenCalled();
    } finally {
      await db.query("UPDATE public.tenant_rate_limits SET max_tokens = 600 WHERE tenant_id = $1 AND action = 'write'", [a.id]);
      await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [bucket]);
    }
    expect(await actions.discardThemeDraftAction(ref)).toMatchObject({ success: true });
  });
});
