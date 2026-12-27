import { randomBytes, randomUUID } from "node:crypto";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ThemeAssistantProps } from "@/components/theme-assistant";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D18, D40 (Phase 11, PR 7g-3): the assistant of «Tema» against the local
 * database, each time with the person's own session and the real can(). Its
 * page opens only for who can edit the theme, at AAL2: view only and no key
 * get notFound(), as any page without permission (that the page they see is
 * the same one, in theme-wizard.spec.ts). It reads no table of employees:
 * every table but a closed list is locked by another transaction while it
 * renders. Each action it is handed refuses another tenant, view only, no key,
 * AAL1 and no session, and writes nothing. Then its course: Clean published as
 * it is by a company that never published, «Empezar de nuevo», another
 * person's change (of the draft, and of the published version), a color that
 * does not pass, the palettes of the logo, which do (PR 7g-4), and a published
 * version that never changes. And «Tema»: the way to the assistant, and its invitation,
 * which goes away with the first publication and does not come back; and its
 * own «Publicar», refused after another person's publication (PR 7g-4).
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;
process.env.STORAGE_LINK_SECRET = randomBytes(32).toString("base64url");

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
const redirectTo = (url: string): never => {
  throw new Error(`REDIRECT ${url}`);
};
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({
  getClaims: (...args: unknown[]) => mockGetClaims(...args),
  requireAuth: async () => (await mockGetClaims()) ?? redirectTo("/login"),
  // Where the app sends a session without its second factor (mfa-step.spec.ts).
  requireAal2: async () => {
    const claims = (await mockGetClaims()) ?? redirectTo("/login");
    return claims.aal === "aal2" ? claims : redirectTo("/mfa/verify");
  },
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-theme-assistant" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-theme-assistant", "x-forwarded-for": "203.0.113.83" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => redirectTo(url),
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { default: AssistantPage } = await import("@/app/(protected)/admin-center/theme/assistant/page");
const { default: ThemePage } = await import("@/app/(protected)/admin-center/theme/page");
const { default: AdminCenterLayout } = await import("@/app/(protected)/admin-center/layout");
const actions = await import("@/app/(protected)/admin-center/theme/actions");
const { ThemeAssistant } = await import("@/components/theme-assistant");
const { ThemeManager } = await import("@/components/theme-manager");
const { messages } = await import("@/lib/i18n/es-MX");
const { brandProblems, NO_BRAND, suggestPrimary } = await import("@/lib/theme/brand");
const { withGlassVariant } = await import("@/lib/theme/glass-variant");
const { logoPalettes } = await import("@/lib/theme/logo-palettes");
const { PRESETS } = await import("@/lib/theme/presets");
const { PRESET_IDS } = await import("@/lib/theme/tokens");
const { prisma } = await import("@/lib/db/tenant-client");
const { PageLoadError, LoadError } = await import("@/components/ui/load-error");
const { rateLimitKey } = await import("@/lib/rate-limit");
const { FileLinkQuery, verifyFileLink } = await import("@/lib/storage/signed-link");

const t = messages.themeManager;
const withId = (text: string) => `${text} Código: req-theme-assistant`;
const CLEAN = { presetId: "clean", loginBrand: false, primary: null, secondary: null, font: null, glassVariant: "panel" } as const;

const db = new pg.Client({ connectionString: env.dbUrl });
const locker = new pg.Client({ connectionString: env.dbUrl });
await Promise.all([db.connect(), locker.connect()]);
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** Two people of tenant a and one of b, each with admin.manage_theme (edit) alone. */
let editorA: TestUser;
let colleague: TestUser;
let editorB: TestUser;
let viewer: TestUser;
let noKey: TestUser;

type Aal = "aal1" | "aal2";

function signIn(tenant: TestTenant, user: TestUser, aal: Aal = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

function signOut() {
  session.client = null;
  mockGetClaims.mockResolvedValue(null);
}

/** What stopped a page, or "rendered". */
async function outcome(render: () => Promise<unknown>): Promise<string> {
  return render().then(
    () => "rendered",
    (error: Error) => error.message,
  );
}

/** The props of a component in what a page returned, null when it is not there. */
function propsOf<P>(node: ReactNode, component: (props: P) => ReactNode): P | null {
  if (Array.isArray(node)) return node.map((child: ReactNode) => propsOf(child, component)).find((props) => props !== null) ?? null;
  if (!isValidElement<{ children?: ReactNode }>(node)) return null;
  return node.type === component ? (node as unknown as ReactElement<P>).props : propsOf(node.props.children, component);
}

/** What the page hands to the assistant. */
async function assistant(): Promise<ThemeAssistantProps> {
  const props = propsOf(await AssistantPage(), ThemeAssistant);
  if (!props) throw new Error("the page did not open the assistant");
  return props;
}

const themeRows = async () =>
  (await db.query("SELECT to_jsonb(v) AS row FROM public.theme_versions v WHERE tenant_id = ANY($1) ORDER BY tenant_id, version", [[a.id, b.id]])).rows.map(
    ({ row }) => row as { id: string; tenant_id: string; status: string; preset_id: string },
  );
const auditCount = async () =>
  (await db.query("SELECT count(*)::int AS n FROM public.audit_logs WHERE tenant_id = ANY($1) AND action = 'THEME_UPDATED'", [[a.id, b.id]])).rows[0].n as number;
const stampOf = ({ id, updatedAt }: { id: string; updatedAt: string }) => ({ id, updatedAt });

/** What «Siguiente» sends, on the draft of a stamp; the draft as the save leaves it. */
async function save(draft: { id: string; updatedAt: string } | null, form: Partial<Record<keyof typeof CLEAN, unknown>> = {}) {
  const result = await actions.saveThemeDraftAction({ draft: draft && stampOf(draft), ...CLEAN, ...form });
  if (!result.success) throw new Error(result.error);
  return result.data.draft;
}

/** Publishes as the assistant does: saying which version it saw published. */
async function publish(draft: { id: string; updatedAt: string }) {
  const publishedId = (await themeRows()).find((row) => row.tenant_id === a.id && row.status === "published")?.id ?? null;
  expect(await actions.publishThemeAction({ ...stampOf(draft), publishedId })).toMatchObject({ success: true });
}

/** A logo of tenant a, as an upload leaves its row (the bytes are not needed here), named by its draft. */
async function logoInDraft(draftId: string): Promise<string> {
  const id = randomUUID();
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: editorA.authId, tenant_id: a.id, role: "authenticated", aal: "aal2" })]);
    await db.query(
      `INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256)
       VALUES ($1, $2, 'logo', 'image/png', 100, 300, 80, $3)`,
      [id, a.id, randomBytes(32).toString("hex")],
    );
    await db.query("UPDATE public.theme_versions SET logo_light_file_id = $2 WHERE id = $1", [draftId, id]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  return id;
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
  const member = async (tenant: TestTenant, grants: [string, "view" | "edit"][]) => {
    const user = await world.addMember(tenant.id, "employee");
    await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, grants, "self"), user.userId);
    return user;
  };
  editorA = await member(a, [["admin.manage_theme", "edit"]]);
  colleague = await member(a, [["admin.manage_theme", "edit"]]);
  editorB = await member(b, [["admin.manage_theme", "edit"]]);
  viewer = await member(a, [["admin.manage_theme", "view"]]);
  noKey = await member(a, [["admin_center.access", "view"], ["admin.manage_notifications", "edit"]]);
}, 180_000);

beforeEach(async () => {
  // The superuser's cleanup between cases: the app never deletes a version (soft delete only).
  await db.query("DELETE FROM public.audit_logs WHERE tenant_id = ANY($1) AND action = 'THEME_UPDATED'", [[a.id, b.id]]);
  await db.query("DELETE FROM public.theme_versions WHERE tenant_id = ANY($1)", [[a.id, b.id]]);
  signIn(a, editorA);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), locker.end(), prisma.$disconnect()]);
  }
});

describe("who opens the assistant (D18, PR 7g-3)", () => {
  it("only who can edit the theme: view only and no key get the 404 of any page, no session the login, AAL1 the second factor", async () => {
    expect(await outcome(AssistantPage)).toBe("rendered");
    signIn(a, viewer);
    expect(await outcome(ThemePage), "«Tema» itself does open for view only").toBe("rendered");
    expect(await outcome(AssistantPage)).toBe("NOT_FOUND");
    signIn(a, noKey);
    expect(await outcome(AssistantPage)).toBe("NOT_FOUND");
    signOut();
    expect(await outcome(AssistantPage)).toBe("REDIRECT /login");
    signIn(a, editorA, "aal1");
    expect(await outcome(() => AdminCenterLayout({ children: null })), "the layout around it").toBe("REDIRECT /mfa/verify");
  });

  it("shows each company its own: nothing of the other's theme, name or files", async () => {
    const draft = await save(null, { presetId: "soft" });
    const logo = await logoInDraft(draft.id);
    signIn(b, editorB);
    const theirs = await assistant();
    expect(theirs).toMatchObject({ draft: null, published: null, everPublished: false });
    expect(Object.values(theirs.images)).toEqual([null, null, null, null, null]);
    const { rows } = await db.query<{ id: string; name: string }>("SELECT id, name FROM public.tenants WHERE id = ANY($1)", [[a.id, b.id]]);
    expect(theirs.company).toBe(rows.find((row) => row.id === b.id)!.name);
    signIn(a, editorA);
    const own = await assistant();
    expect(own).toMatchObject({ company: rows.find((row) => row.id === a.id)!.name, draft: { id: draft.id, version: draft.version, presetId: "soft" } });
    // And its logo's link is for this person of this company alone.
    expect(own.images).toMatchObject({ logo_light: { fileId: logo }, logo_dark: null });
    const query = FileLinkQuery.parse(Object.fromEntries(new URL(own.images.logo_light!.url, "http://localhost").searchParams));
    expect(verifyFileLink({ tenantId: a.id, authUid: editorA.authId, fileId: logo }, query)).toBe(true);
    expect(verifyFileLink({ tenantId: b.id, authUid: editorB.authId, fileId: logo }, query)).toBe(false);
    expect(verifyFileLink({ tenantId: a.id, authUid: colleague.authId, fileId: logo }, query)).toBe(false);
  });

  it("spends a read token, and says so instead of opening once there are none (D28)", async () => {
    const [{ rows: limits }] = await Promise.all([
      db.query<{ max_tokens: number }>("SELECT max_tokens FROM public.tenant_rate_limits WHERE tenant_id = $1 AND action = 'api'", [a.id]),
      db.query("UPDATE public.tenant_rate_limits SET max_tokens = 1 WHERE tenant_id = $1 AND action = 'api'", [a.id]),
    ]);
    const forget = () => db.query("DELETE FROM public.rate_limits WHERE action = 'api' AND key = $1", [rateLimitKey("api", [a.id, editorA.authId])]);
    await forget();
    try {
      await assistant();
      const refused = await AssistantPage();
      expect(propsOf(refused, ThemeAssistant)).toBeNull();
      expect(propsOf(refused, PageLoadError)?.message).toMatch(/^Demasiados intentos\. Intenta de nuevo en /);
    } finally {
      await db.query("UPDATE public.tenant_rate_limits SET max_tokens = $2 WHERE tenant_id = $1 AND action = 'api'", [a.id, limits[0]!.max_tokens]);
      await forget();
    }
  });

  it("does not open without the secret that signs its images' links: it says so, with the request id", async () => {
    await logoInDraft((await save(null, { presetId: "soft" })).id);
    vi.stubEnv("STORAGE_LINK_SECRET", "");
    try {
      const page = await AssistantPage();
      expect(propsOf(page, ThemeAssistant)).toBeNull();
      expect(propsOf(page, LoadError)?.message).toBe(withId(t.errors.loadError));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/**
 * All the page may read: the theme and its files, the company, the session's own row (users, and since PR 7h-1 their own
 * display preferences, which come in the same statement) and what decides its permission and its rate limit. A table
 * added to the app is not in it, so it is locked too.
 */
const MAY_READ = [
  "theme_versions",
  "stored_files",
  "tenants",
  "users",
  "user_display_preferences",
  "permission_groups",
  "permission_roles",
  "group_members",
  "role_grants",
  "role_permissions",
  "tenant_rate_limits",
  "rate_limits",
];

describe("no data of employees (the loop's point 10)", () => {
  /** `run` while another transaction holds every table of public but these, or "waited" if it needed one of them. */
  async function withTheRestLocked<T>(run: () => Promise<T>): Promise<T | "waited"> {
    const { rows } = await db.query<{ name: string }>(
      "SELECT format('public.%I', tablename) AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> ALL($1) ORDER BY tablename",
      [MAY_READ],
    );
    expect(rows.map(({ name }) => name)).toEqual(expect.arrayContaining(["public.ec_job_information", "public.ec_compensation", "public.ec_personal_information"]));
    await locker.query("BEGIN");
    // A table another suite holds makes this fail in words, not wait for the test's own limit.
    await locker.query("SET LOCAL lock_timeout = '5s'");
    let running: Promise<T> | undefined;
    try {
      await locker.query(`LOCK TABLE ${rows.map(({ name }) => name).join(", ")} IN ACCESS EXCLUSIVE MODE`);
      running = run();
      return await Promise.race([running, new Promise<"waited">((resolve) => setTimeout(() => resolve("waited"), 5_000))]);
    } finally {
      await locker.query("ROLLBACK");
      await running?.catch(() => undefined);
    }
  }

  it("renders its three steps' data with every other table locked, and hands over no person's", { timeout: 30_000 }, async () => {
    await save(null, { presetId: "glass" });
    const props = await withTheRestLocked(assistant);
    expect(props).toMatchObject({ draft: { presetId: "glass" } });
    // users is in the list for the session's own row: nothing of anyone's comes out of it.
    const { rows } = await db.query<{ id: string; email: string; first_name: string; last_name: string }>(
      "SELECT id, email, first_name, last_name FROM public.users WHERE tenant_id = $1",
      [a.id],
    );
    expect(rows.length).toBeGreaterThan(3);
    const handed = JSON.stringify(props);
    for (const person of rows) for (const value of [person.id, person.email, `${person.first_name} ${person.last_name}`]) expect(handed).not.toContain(value);
    // PR 7h-1: nor the person's own display preferences, which come with their row.
    expect(handed).not.toMatch(/"(preferences|motion|transparency|\w+_mode)"/);
  });

  it("would wait if it read one: the same lock holds back a read of ec_personal_information (control)", { timeout: 30_000 }, async () => {
    const read = async () => await a.admin.client.from("ec_personal_information").select("id").limit(1);
    expect(await withTheRestLocked(read)).toBe("waited");
    expect((await read()).error).toBeNull();
  });
});

describe("what its actions refuse (D18, PR 7g-3)", () => {
  it("another tenant, view only, no key, AAL1 and no session: each action it is handed, writing nothing", async () => {
    const draft = await save(null, { presetId: "soft" });
    const before = { rows: await themeRows(), audits: await auditCount() };
    const { actions: handed } = await assistant();
    expect(Object.keys(handed).sort()).toEqual(["discard", "publish", "removeImage", "save"]);
    const ref = stampOf(draft);
    const calls = {
      save: () => handed.save({ draft: ref, ...CLEAN }),
      publish: () => handed.publish(ref),
      discard: () => handed.discard(ref),
      removeImage: () => handed.removeImage({ draft: ref, space: "logo_light" }),
    };
    const people: [string, () => void, string][] = [
      ["another tenant", () => signIn(b, editorB), withId(t.errors.notDraft)],
      ["view only", () => signIn(a, viewer), t.errors.noPermission],
      ["no key", () => signIn(a, noKey), t.errors.noPermission],
      ["AAL1", () => signIn(a, editorA, "aal1"), t.errors.needsMfa],
      ["no session", signOut, t.errors.noSession],
    ];
    for (const [who, enter, error] of people) {
      enter();
      for (const [name, call] of Object.entries(calls)) expect(await call(), `${name}, ${who}`).toMatchObject({ success: false, error });
    }
    expect({ rows: await themeRows(), audits: await auditCount() }).toEqual(before);
  });
});

describe("the assistant's course (D18, PR 7g-3)", () => {
  it("publishes Clean as it is for a company that never published", async () => {
    expect(await assistant()).toMatchObject({ draft: null, published: null, everPublished: false });
    await publish(await save(null));
    expect((await themeRows()).map(({ status, preset_id }) => ({ status, preset_id }))).toEqual([{ status: "published", preset_id: "clean" }]);
    expect(await assistant()).toMatchObject({ draft: null, published: { ...CLEAN }, everPublished: true });
  });

  it("starts again with the draft as it was left, and the theme in use never changes meanwhile", async () => {
    await publish(await save(null, { presetId: "soft" }));
    const [published] = await themeRows();
    const first = await save(null, { presetId: "glass", glassVariant: "cards" });
    const second = await save(first, { presetId: "glass", glassVariant: "cards", loginBrand: true });
    expect(await assistant()).toMatchObject({
      draft: { ...second, presetId: "glass", glassVariant: "cards", loginBrand: true },
      published: { presetId: "soft", loginBrand: false },
    });
    // The published version sent as the draft: refused, as in «Tema».
    expect(await actions.saveThemeDraftAction({ draft: { id: published!.id, updatedAt: second.updatedAt }, ...CLEAN })).toEqual({
      success: false,
      error: withId(t.errors.notDraft),
      stale: true,
    });
    expect((await themeRows()).find((row) => row.id === published!.id)).toEqual(published);
  });

  it("«Empezar de nuevo» discards the draft and starts from the theme in use, or from Clean without one", async () => {
    const lone = await save(null, { presetId: "bento" });
    expect(await actions.discardThemeDraftAction(stampOf(lone))).toMatchObject({ success: true });
    expect(await assistant(), "a discarded draft is no publication").toMatchObject({ draft: null, published: null, everPublished: false });
    await publish(await save(null, { presetId: "soft" }));
    const again = await save(null, { presetId: "midnight" });
    expect(await actions.discardThemeDraftAction(stampOf(again))).toMatchObject({ success: true });
    expect(await assistant()).toMatchObject({ draft: null, published: { presetId: "soft" }, everPublished: true });
  });

  it("another person's change in the meantime: the next save and the publishing are refused, and theirs stays", async () => {
    const mine = await save(null, { presetId: "soft" });
    signIn(a, colleague);
    const theirs = await save(mine, { presetId: "editorial" });
    signIn(a, editorA);
    const refused = { success: false, error: withId(t.errors.draftChanged), stale: true };
    expect(await actions.saveThemeDraftAction({ draft: stampOf(mine), ...CLEAN })).toEqual(refused);
    expect(await actions.publishThemeAction(stampOf(mine))).toEqual(refused);
    expect(await actions.discardThemeDraftAction(stampOf(mine))).toEqual(refused);
    expect(await assistant()).toMatchObject({ draft: { ...theirs, presetId: "editorial" }, published: null });
    // And a draft another person starts while this one had none.
    expect(await actions.discardThemeDraftAction(stampOf(theirs))).toMatchObject({ success: true });
    signIn(a, colleague);
    await save(null, { presetId: "bento" });
    signIn(a, editorA);
    expect(await actions.saveThemeDraftAction({ draft: null, ...CLEAN })).toEqual({ success: false, error: withId(t.errors.draftExists), stale: true });
  });

  it("another person's publication in the meantime is not replaced: refused, with the draft kept, and published once it was seen", async () => {
    // This screen has no draft and saw nothing published; a colleague publishes meanwhile.
    expect(await assistant()).toMatchObject({ draft: null, published: null });
    signIn(a, colleague);
    await publish(await save(null, { presetId: "editorial" }));
    signIn(a, editorA);
    const mine = await save(null, { presetId: "soft" });
    const before = { rows: await themeRows(), audits: await auditCount() };
    const refused = { success: false, error: withId(t.errors.publishedChanged), stale: true };
    expect(await actions.publishThemeAction({ ...stampOf(mine), publishedId: null })).toEqual(refused);
    // Nor naming a version that is not the one published now.
    expect(await actions.publishThemeAction({ ...stampOf(mine), publishedId: randomUUID() })).toEqual(refused);
    expect({ rows: await themeRows(), audits: await auditCount() }).toEqual(before);
    // The page loaded again: the draft is there, and what is published now.
    const now = await assistant();
    expect(now).toMatchObject({ draft: { ...mine, presetId: "soft" }, published: { presetId: "editorial" } });
    expect(await actions.publishThemeAction({ ...stampOf(mine), publishedId: now.published!.id })).toMatchObject({ success: true });
    // The other way around: what this screen saw published went back to Scalia's theme.
    const last = await save(null, { presetId: "bento" });
    const seen = (await assistant()).published!.id;
    signIn(a, colleague);
    expect(await actions.resetThemeAction({ publishedId: seen })).toMatchObject({ success: true });
    signIn(a, editorA);
    expect(await actions.publishThemeAction({ ...stampOf(last), publishedId: seen })).toEqual(refused);
    // With the page loaded again, which shows none published; «Tema» neither, and it has versions to restore: its
    // question then says nothing of the one in use (ui/theme-assistant.test.ts).
    expect((await assistant()).published).toBeNull();
    const manager = propsOf(await ThemePage(), ThemeManager)!;
    expect([manager.published, manager.history.map(({ status }) => status)]).toEqual([null, ["retired", "retired"]]);
    expect(await actions.publishThemeAction({ ...stampOf(last), publishedId: null })).toMatchObject({ success: true });
  });

  it.each([
    ["publishes", async () => publish(await save(null, { presetId: "editorial" }))],
    ["restores an older version", async (seen: string, older: string) => expect(await actions.restoreThemeVersionAction({ versionId: older, publishedId: seen })).toMatchObject({ success: true })],
    ["goes back to Scalia's theme", async (seen: string) => expect(await actions.resetThemeAction({ publishedId: seen })).toMatchObject({ success: true })],
  ])("«Tema» itself, when another person %s meanwhile: its «Publicar» is refused and writes nothing (PR 7g-4)", async (_, meanwhile) => {
    const older = await save(null, { presetId: "soft" });
    await publish(older);
    await publish(await save(null, { presetId: "bento" }));
    // The screen of «Tema», opened now: what it sends is what its page hands over (its click, in ui/theme-assistant.test.ts).
    const screen = propsOf(await ThemePage(), ThemeManager)!;
    expect(screen.published).toMatchObject({ presetId: "bento" });
    signIn(a, colleague);
    await meanwhile(screen.published!.id, older.id);
    signIn(a, editorA);
    const mine = await save(null, { presetId: "midnight" });
    const before = { rows: await themeRows(), audits: await auditCount() };
    expect(await actions.publishThemeAction({ ...stampOf(mine), publishedId: screen.published!.id })).toEqual({ success: false, error: withId(t.errors.publishedChanged), stale: true });
    expect({ rows: await themeRows(), audits: await auditCount() }).toEqual(before);
    // «Cargar la versión vigente»: the draft is still there, and publishing over what is seen now works.
    const now = propsOf(await ThemePage(), ThemeManager)!;
    expect(now.draft).toMatchObject({ ...mine, presetId: "midnight" });
    expect(await actions.publishThemeAction({ ...stampOf(mine), publishedId: now.published?.id ?? null })).toMatchObject({ success: true });
  });

  it("a company's color that does not pass with the style chosen is not saved, by the server or by the database", async () => {
    // #dc2626 passes with «Panel» and not with «Intenso» (PR 7f-3).
    const draft = await save(null, { presetId: "glass", primary: "#dc2626" });
    const before = await themeRows();
    expect(await actions.saveThemeDraftAction({ draft: stampOf(draft), ...CLEAN, presetId: "glass", glassVariant: "intense", primary: "#dc2626" })).toEqual({
      success: false,
      error: withId(t.errors.primaryLow),
    });
    await expect(db.query("UPDATE public.theme_versions SET glass_variant = 'intense' WHERE id = $1", [draft.id])).rejects.toMatchObject({
      constraint: "theme_versions_primary_contrast",
    });
    expect(await themeRows()).toEqual(before);
  });

  it("the palettes of the logo (PR 7g-4) are saved, by the server and by the database, in every style; the logo's own color, when it had to be moved, by neither", async () => {
    const styles = PRESET_IDS.map((id) => PRESETS[id]);
    const steps = [0, 32, 64, 96, 128, 160, 192, 224, 255].map((n) => n.toString(16).padStart(2, "0"));
    const logos = steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => `#${r}${g}${b}`)));
    const palettesOf = (color: string) => logoPalettes(styles, { main: color, parts: [color], pale: null, colors: [color], gray: false, whiteGround: false }, null);
    // Every primary of the 729 colors and of the fixed ones, against the function of the table's CHECK.
    const primaries = [...new Set([...logos.flatMap(palettesOf), ...logoPalettes(styles, null, null)].map(({ primary }) => primary))];
    expect(primaries.length).toBeGreaterThan(700);
    const { rows } = await db.query(
      `SELECT preset, variant, color FROM unnest($1::text[]) preset, unnest(ARRAY['panel', 'cards']) variant, unnest($2::text[]) color
       WHERE (variant = 'panel' OR preset = 'glass') AND public.theme_primary_ok(preset, variant, color) IS DISTINCT FROM true`,
      [PRESET_IDS, primaries],
    );
    expect(rows).toEqual([]);
    // With «Intenso» the server and the function agree on which pass, and take what «Aplicar sugerencia» gives for the others.
    const intense = withGlassVariant(PRESETS.glass, "intense");
    const low = primaries.filter((primary) => brandProblems(intense, { ...NO_BRAND, primary }).length > 0);
    expect(low.length).toBeGreaterThan(0);
    const suggested = low.map((primary) => suggestPrimary(intense, primary)!);
    const okIn = async (colors: string[]) =>
      (await db.query("SELECT color FROM unnest($1::text[]) color WHERE public.theme_primary_ok('glass', 'intense', color)", [colors])).rows.map(({ color }) => color as string);
    expect(await okIn(low)).toEqual([]);
    expect((await okIn(primaries)).sort()).toEqual(primaries.filter((primary) => !low.includes(primary)).sort());
    expect((await okIn(suggested)).sort()).toEqual([...suggested].sort());
    // Yellow, orange, sky and navy, and the fixed ones, through the assistant's own action.
    let draft: Awaited<ReturnType<typeof save>> | null = null;
    const some = [...["#facc15", "#f97316", "#38bdf8", "#0b1f4b"].flatMap(palettesOf), ...logoPalettes(styles, null, null)];
    for (const [i, { primary, secondary }] of some.entries()) draft = await save(draft, { presetId: PRESET_IDS[i % PRESET_IDS.length]!, primary, secondary });
    const before = await themeRows();
    for (const presetId of PRESET_IDS) {
      expect(await actions.saveThemeDraftAction({ draft: stampOf(draft!), ...CLEAN, presetId, primary: "#facc15", secondary: "#1f2937" }), presetId).toEqual({
        success: false,
        error: withId(t.errors.primaryLow),
      });
    }
    await expect(db.query("UPDATE public.theme_versions SET primary_color = '#facc15' WHERE id = $1", [draft!.id])).rejects.toMatchObject({
      constraint: "theme_versions_primary_contrast",
    });
    expect(await themeRows()).toEqual(before);
  });

  it("zod refuses what the assistant never sends, before anything is read", async () => {
    const extra = { draft: null, ...CLEAN, palette: "azul" };
    const refused = { success: false, error: t.errors.invalidInput };
    expect(await actions.saveThemeDraftAction(extra)).toEqual(refused);
    const ref = { id: randomUUID(), updatedAt: "2026-12-26 00:00:00+00" };
    for (const input of [{ ...ref, updatedAt: "ayer" }, { ...ref, publishedId: "la de antes" }, { ...ref, publishedId: null, force: true }]) {
      expect(await actions.publishThemeAction(input), JSON.stringify(input)).toEqual(refused);
    }
    expect(await themeRows()).toEqual([]);
  });
});

describe("the way to it in «Tema» (the loop's scope)", () => {
  const shown = async () => {
    const html = renderToStaticMarkup(createElement("div", null, await ThemePage()));
    return { link: html.includes('href="/admin-center/theme/assistant"'), invitation: html.includes(t.assistant.invite.heading) };
  };

  it("is always there for who can edit, with the invitation until the company publishes, and never for view only", async () => {
    expect(await shown()).toEqual({ link: true, invitation: true });
    const draft = await save(null, { presetId: "soft" });
    expect(await shown(), "a draft is no publication").toEqual({ link: true, invitation: true });
    signIn(a, viewer);
    expect(await shown()).toEqual({ link: false, invitation: false });
    signIn(a, editorA);
    await publish(draft);
    expect(await shown()).toEqual({ link: true, invitation: false });
  });

  it("does not invite again a company that published and went back to Scalia's theme (the user's answer 5)", async () => {
    await publish(await save(null, { presetId: "soft" }));
    const { published } = await db
      .query<{ id: string }>("SELECT id FROM public.theme_versions WHERE tenant_id = $1 AND status = 'published'", [a.id])
      .then(({ rows }) => ({ published: rows[0]! }));
    expect(await actions.resetThemeAction({ publishedId: published.id })).toMatchObject({ success: true });
    expect(await shown()).toEqual({ link: true, invitation: false });
    expect(await assistant()).toMatchObject({ draft: null, published: null, everPublished: true });
  });
});
