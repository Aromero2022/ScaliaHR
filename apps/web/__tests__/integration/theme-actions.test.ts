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

const t = messages.themeManager;
const e = t.errors;
const withId = (text: string) => `${text} Código: req-theme-actions`;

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

    const created = await actions.saveThemeDraftAction({ draft: null, presetId: "soft", loginBrand: true });
    const first = (await draftOf(a, editorA)).draft!;
    expect(created).toEqual({ success: true, data: { message: t.created(first.version) } });
    expect(first).toMatchObject({ presetId: "soft", loginBrand: true, status: "draft" });
    // A second draft is refused: another administrator started one first.
    expect(await actions.saveThemeDraftAction({ draft: null, presetId: "glass", loginBrand: false })).toEqual({
      success: false,
      error: withId(e.draftExists),
    });

    // The same values again write nothing and no entry.
    const ref1 = { id: first.id, updatedAt: first.updatedAt };
    expect(await actions.saveThemeDraftAction({ draft: ref1, presetId: "soft", loginBrand: true })).toEqual({
      success: true,
      data: { message: t.unchanged },
    });
    expect(await actions.saveThemeDraftAction({ draft: ref1, presetId: "midnight", loginBrand: true })).toEqual({
      success: true,
      data: { message: t.saved },
    });
    const second = (await draftOf(a, editorA)).draft!;
    expect(second.updatedAt).not.toBe(first.updatedAt);
    // What the screen showed before the save is stale now.
    expect(await actions.saveThemeDraftAction({ draft: ref1, presetId: "bento", loginBrand: false })).toEqual({
      success: false,
      error: withId(e.draftChanged),
    });
    expect(await actions.publishThemeAction(ref1)).toEqual({ success: false, error: withId(e.draftChanged) });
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
    expect(await actions.saveThemeDraftAction({ draft: { id: second.id, updatedAt: second.updatedAt }, presetId: "clean", loginBrand: false })).toEqual({
      success: false,
      error: withId(e.notDraft),
    });

    // The next draft starts from what is in force, and is published over it.
    await actions.saveThemeDraftAction({ draft: null, presetId: "editorial", loginBrand: false });
    const third = (await draftOf(a, editorA)).draft!;
    await actions.publishThemeAction({ id: third.id, updatedAt: third.updatedAt });
    expect(await inForce(a.id)).toBe("editorial");
    const retired = (await rows(a.id)).find((row) => row.id === second.id)!;
    expect(retired).toMatchObject({ status: "retired" });

    // Restore: only with the published version the screen showed; a copy of the retired one as a new version.
    vi.mocked(revalidateTag).mockClear();
    expect(await actions.restoreThemeVersionAction({ versionId: second.id, publishedId: second.id })).toEqual({
      success: false,
      error: withId(e.publishedChanged),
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
    await actions.saveThemeDraftAction({ draft: null, presetId: "glass", loginBrand: false });
    const kept = (await draftOf(a, editorA)).draft!;

    vi.mocked(revalidateTag).mockClear();
    expect(await actions.resetThemeAction({ publishedId: third.id })).toEqual({ success: false, error: withId(e.publishedChanged) });
    expect(await actions.resetThemeAction({ publishedId: copy.id })).toEqual({ success: true, data: { message: t.resetDone(copy.version) } });
    expect(revalidateTag).toHaveBeenCalledExactlyOnceWith(`tenant:${a.id}:theme`);
    expect(await inForce(a.id)).toBeNull();
    expect(await actions.resetThemeAction({ publishedId: copy.id })).toEqual({ success: false, error: withId(e.notPublished) });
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
    expect(await actions.saveThemeDraftAction({ draft: null, presetId: "bento", loginBrand: false })).toEqual({
      success: false,
      error: e.needsMfa,
    });
    signIn(a, viewer);
    expect(await actions.saveThemeDraftAction({ draft: null, presetId: "bento", loginBrand: false })).toEqual({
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
    expect(await actions.saveThemeDraftAction({ draft: { id: draft.id, updatedAt: draft.updated_at }, presetId: "bento", loginBrand: true })).toEqual({
      success: false,
      error: withId(e.notDraft),
    });
    expect(await actions.publishThemeAction({ id: draft.id, updatedAt: draft.updated_at })).toEqual({ success: false, error: withId(e.notDraft) });
    // Tenant b uses Clean: a's published version is never b's.
    expect(await actions.restoreThemeVersionAction({ versionId: retired.id, publishedId: null })).toEqual({
      success: false,
      error: withId(e.notRestorable),
    });
    expect(await actions.resetThemeAction({ publishedId: published.id })).toEqual({ success: false, error: withId(e.notPublished) });
    expect(await rows(a.id)).toEqual(before);
    expect(await rows(b.id)).toEqual([]);
    expect(await draftOf(b, editorB)).toEqual({ draft: null, published: null, history: [], error: null });
  });

  it("refuses what zod refuses before it asks who the session is", async () => {
    signIn(a, editorA);
    mockGetClaims.mockClear();
    const before = await rows(a.id);
    for (const input of [
      { draft: null, presetId: "neon", loginBrand: false },
      { draft: null, presetId: "clean", loginBrand: "yes" },
      { draft: null, presetId: "clean", loginBrand: false, tenantId: b.id },
      { draft: { id: "not-a-uuid", updatedAt: "2026-12-19 00:00:00+00" }, presetId: "clean", loginBrand: false },
    ]) {
      expect(await actions.saveThemeDraftAction(input), JSON.stringify(input)).toEqual({ success: false, error: e.invalidInput });
    }
    expect(await actions.publishThemeAction({ id: before[0].id, updatedAt: "yesterday" })).toEqual({ success: false, error: e.invalidInput });
    expect(await actions.restoreThemeVersionAction({ versionId: before[0].id })).toEqual({ success: false, error: e.invalidInput });
    expect(await actions.resetThemeAction({ publishedId: before[0].id, extra: true })).toEqual({ success: false, error: e.invalidInput });
    // limitWrite reads the claims once per call for its bucket; authorize would read them a second time.
    expect(mockGetClaims).toHaveBeenCalledTimes(7);
    expect(await rows(a.id)).toEqual(before);
  });
});
