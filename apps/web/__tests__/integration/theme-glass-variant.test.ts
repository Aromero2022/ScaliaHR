import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D18, D40 (Phase 11, PR 7f-3): the variant of Glass, against the local database (migration 20270112000100; the
 * user's answers 7, 9 and 10 of 2026-12-25).
 * - The list and the default of the column are GLASS_VARIANTS and DEFAULT_GLASS_VARIANT, and theme_primary_ok()
 *   gives the same verdict as primaryPasses() for every preset and variant.
 * - It is written only by the tenant's editor (admin.manage_theme, edit) at AAL2: another tenant, view only, no key,
 *   AAL1 and no session are refused by the action and by the table itself, as prisma_app; anon, authenticated and
 *   service_role hold no way to write it.
 * - A value outside the list is refused by zod and by the CHECK, for the platform's own role too.
 * - It travels with the draft, the versions and restore, whatever the preset, with its audit entry; a published,
 *   retired or discarded version never changes; the pages read it only while the published preset is Glass.
 * - The primary color's stricter rule with Glass and «Intenso»: refused by the server with the plain text and by the
 *   database when the server's check is skipped, writing nothing; taken with the other variants and presets.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-glass-variant" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-glass-variant", "x-forwarded-for": "203.0.113.92" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});
// Only to prove the database's own refusal: the server's check said yes to everything.
const skipServerCheck = { on: false };
vi.mock("@/lib/theme/brand", async () => {
  const actual = await vi.importActual<typeof import("@/lib/theme/brand")>("@/lib/theme/brand");
  return { ...actual, brandProblems: (...args: Parameters<typeof actual.brandProblems>) => (skipServerCheck.on ? [] : actual.brandProblems(...args)) };
});

const actions = await import("@/app/(protected)/admin-center/theme/actions");
const { loadThemeManager } = await import("@/lib/theme/theme-read");
const { readTenantTheme } = await import("@/lib/theme/get-tenant-theme");
const { NO_BRAND, primaryPasses } = await import("@/lib/theme/brand");
const { DEFAULT_GLASS_VARIANT, GLASS_VARIANTS, paneEnds, withGlassVariant } = await import("@/lib/theme/glass-variant");
const { PRESETS } = await import("@/lib/theme/presets");
const { PRESET_IDS } = await import("@/lib/theme/tokens");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");
type Variant = (typeof GLASS_VARIANTS)[number];
type Preset = (typeof PRESET_IDS)[number];

const t = messages.themeManager;
const e = t.errors;
const withId = (text: string) => `${text} Código: req-glass-variant`;
/** The user's example of answer 10: 3:1 on every surface of Glass but the dark end of an «Intenso» pane. */
const RED = "#dc2626";

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
/** prisma_app on a connection that never had a session's claims. */
const bare = new pg.Client({ connectionString: env.prismaAppDbUrl });
await bare.connect();
const world = new TestWorld(env, db);
const withKey = (key: string) => createClient(env.supabaseUrl, key, { auth: { persistSession: false, autoRefreshToken: false } });

let a: TestTenant;
let b: TestTenant;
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

interface Row {
  id: string;
  version: number;
  status: string;
  preset_id: string;
  glass_variant: string;
  primary_color: string | null;
  updated_at: string;
}

async function rows(tenantId: string): Promise<Row[]> {
  return (
    await db.query<Row>(
      `SELECT id::text, version, status, preset_id, glass_variant, primary_color, updated_at::text
         FROM public.theme_versions WHERE tenant_id = $1 ORDER BY version`,
      [tenantId],
    )
  ).rows;
}

const draftOf = async (tenantId: string) => (await rows(tenantId)).find((v) => v.status === "draft") ?? null;
const publishedOf = async (tenantId: string) => (await rows(tenantId)).find((v) => v.status === "published") ?? null;
/** What a save answers of the draft (PR 7g-3). */
const stampOf = (row: Row) => ({ id: row.id, version: row.version, updatedAt: row.updated_at });
const refOf = (row: Row | null) => (row === null ? null : { id: row.id, updatedAt: row.updated_at });

async function audits(tenantId: string): Promise<{ entity_id: string; user_id: string | null; diff: Record<string, unknown> }[]> {
  return (
    await db.query(
      `SELECT entity_id, user_id::text, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'THEME_UPDATED' ORDER BY created_at, id`,
      [tenantId],
    )
  ).rows;
}

const snapshot = async () => ({ a: await rows(a.id), b: await rows(b.id), audits: [(await audits(a.id)).length, (await audits(b.id)).length] });

/** What the editor sends, on the draft as it is now. */
const send = async (presetId: Preset, glassVariant: Variant, primary: string | null = null) =>
  actions.saveThemeDraftAction({ draft: refOf(await draftOf(a.id)), presetId, loginBrand: false, glassVariant, ...NO_BRAND, primary });

async function save(presetId: Preset, glassVariant: Variant, primary: string | null = null): Promise<Row> {
  expect(await send(presetId, glassVariant, primary)).toMatchObject({ success: true });
  return (await draftOf(a.id))!;
}

async function publish(): Promise<Row> {
  const draft = (await draftOf(a.id))!;
  expect(await actions.publishThemeAction({ id: draft.id, updatedAt: draft.updated_at })).toMatchObject({ success: true });
  return (await publishedOf(a.id))!;
}

function claimsOf(user: TestUser, aal: "aal1" | "aal2"): string {
  const claims = JSON.parse(Buffer.from(user.token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
  return JSON.stringify({ ...claims, aal });
}

/** One statement with the user's claims (null: no session), rolled back: the rows it reached, or why it was refused. */
async function attempt(client: pg.Client, user: TestUser | null, aal: "aal1" | "aal2", sql: string, params: unknown[]): Promise<string> {
  await client.query("BEGIN");
  try {
    if (user) await client.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user, aal)]);
    return `changed ${(await client.query(sql, params)).rowCount}`;
  } catch (error) {
    const { code, constraint, message } = error as { code?: string; constraint?: string; message: string };
    return constraint ? `${code} ${constraint}` : code === "P0001" ? message : String(code);
  } finally {
    await client.query("ROLLBACK");
  }
}

const UPDATE = "UPDATE public.theme_versions SET glass_variant = $2 WHERE id = $1";
const INSERT = "INSERT INTO public.theme_versions (tenant_id, preset_id, glass_variant) VALUES ($1, 'glass', $2)";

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

beforeEach(async () => {
  skipServerCheck.on = false;
  for (const tenant of [a, b]) {
    // The superuser's cleanup between cases: the app never deletes a version (soft delete only).
    await db.query("DELETE FROM public.audit_logs WHERE tenant_id = $1 AND action = 'THEME_UPDATED'", [tenant.id]);
    await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [tenant.id]);
  }
  signIn(a, editorA);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end(), bare.end(), prisma.$disconnect()]);
  }
});

describe("the variant in the code and in the database (D18, PR 7f-3)", () => {
  it("has the same closed list and the same default in both, and is never null", async () => {
    const { rows: check } = await db.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.theme_versions'::regclass AND conname = 'theme_versions_glass_variant_check' AND convalidated",
    );
    expect(check).toHaveLength(1);
    expect([...check[0]!.def.matchAll(/'(\w+)'::text/g)].map((m) => m[1])).toEqual([...GLASS_VARIANTS]);
    const { rows: column } = await db.query(
      "SELECT is_nullable, column_default, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'theme_versions' AND column_name = 'glass_variant'",
    );
    expect(column).toEqual([{ is_nullable: "NO", column_default: `'${DEFAULT_GLASS_VARIANT}'::text`, data_type: "text" }]);
    // A web process of the release before names no variant: its draft is «Panel».
    await db.query("INSERT INTO public.theme_versions (tenant_id, preset_id) VALUES ($1, 'glass')", [a.id]);
    expect(await draftOf(a.id)).toMatchObject({ glass_variant: DEFAULT_GLASS_VARIANT });
  });

  it("asks the same of a primary color: theme_primary_ok() and primaryPasses() agree for every preset and variant", { timeout: 60_000 }, async () => {
    const levels = [..."0123456789abcdef"].map((d) => d + d);
    const fine = levels.flatMap((r) => levels.flatMap((g) => levels.map((bl) => `#${r}${g}${bl}`)));
    const coarse = fine.filter((_, i) => i % 19 === 0);
    let onlyIntense = 0;
    for (const preset of PRESET_IDS) {
      // Every one of the 4 096 with Glass, where the variant counts; a sample with the others.
      const colors = [...(preset === "glass" ? fine : coarse), RED];
      const { rows: verdicts } = await db.query<{ v: Variant; c: string; ok: boolean }>(
        "SELECT v, c, public.theme_primary_ok($1, v, c) AS ok FROM unnest($2::text[]) v CROSS JOIN unnest($3::text[]) c",
        [preset, [...GLASS_VARIANTS], colors],
      );
      expect(verdicts).toHaveLength(colors.length * GLASS_VARIANTS.length);
      const wrong = verdicts.filter(({ v, c, ok }) => ok !== primaryPasses(withGlassVariant(PRESETS[preset], v), c));
      expect(wrong, preset).toEqual([]);
      if (preset === "glass") {
        const taken = (variant: Variant) => new Set(verdicts.filter((r) => r.v === variant && r.ok).map((r) => r.c));
        expect(taken("cards")).toEqual(taken("panel"));
        onlyIntense = [...taken("panel")].filter((c) => !taken("intense").has(c)).length;
        expect(taken("panel").has(RED)).toBe(true);
        expect(taken("intense").has(RED)).toBe(false);
      }
    }
    expect(onlyIntense).toBeGreaterThan(50);
    // The surface the function names is the dark end of a light «Intenso» pane, from the preset's own colors.
    const { rows: body } = await db.query<{ prosrc: string }>("SELECT prosrc FROM pg_proc WHERE oid = 'public.theme_primary_ok(text, text, text)'::regprocedure");
    expect(body[0]!.prosrc).toContain(`theme_contrast(p_color, '${paneEnds(PRESETS.glass.light.colors, "intense")[0]}')`);
  });
});

describe("who may write the variant (D18, PR 7f-3)", () => {
  it("the action: only the tenant's editor at AAL2; any other changes nothing", async () => {
    const draft = await save("glass", "cards");
    const before = await snapshot();
    const input = { draft: refOf(draft), presetId: "glass", loginBrand: false, glassVariant: "intense", ...NO_BRAND };
    for (const [who, enter, error] of [
      ["AAL1", () => signIn(a, editorA, "aal1"), e.needsMfa],
      ["view only", () => signIn(a, viewer), e.noPermission],
      ["no key", () => signIn(a, noKey), e.noPermission],
      ["no session", () => mockGetClaims.mockResolvedValue(null), e.noSession],
      ["a session without a company", () => mockGetClaims.mockResolvedValue({ userId: editorA.authId, email: editorA.email, tenantId: null, appRole: null, aal: "aal2" }), e.noSession],
    ] as const) {
      enter();
      expect(await actions.saveThemeDraftAction(input), who).toEqual({ success: false, error });
      expect(await snapshot(), who).toEqual(before);
    }
    // Another tenant's draft is as a missing one.
    signIn(b, editorB);
    expect(await actions.saveThemeDraftAction(input)).toEqual({ success: false, error: withId(e.notDraft), stale: true });
    expect(await snapshot()).toEqual(before);
    // And the editor does change it.
    signIn(a, editorA);
    const saved = await actions.saveThemeDraftAction(input);
    const now = (await draftOf(a.id))!;
    expect(saved).toEqual({ success: true, data: { message: t.saved, draft: stampOf(now) } });
    expect(now).toMatchObject({ id: draft.id, glass_variant: "intense" });
  });

  it("the table itself, as prisma_app: the same people, whatever the code asks before", async () => {
    const draft = await save("glass", "cards");
    const before = await snapshot();
    const cases: [string, TestUser | null, "aal1" | "aal2"][] = [
      ["another tenant's editor", editorB, "aal2"],
      ["view only", viewer, "aal2"],
      ["no key", noKey, "aal2"],
      ["AAL1", editorA, "aal1"],
      ["no session", null, "aal2"],
    ];
    for (const [who, user, aal] of cases) {
      // RLS shows no row to change, and takes no new one (42501: the row violates the policy).
      const client = user === null ? bare : app;
      expect(await attempt(client, user, aal, UPDATE, [draft.id, "intense"]), `${who}: UPDATE`).toBe("changed 0");
      expect(await attempt(client, user, aal, INSERT, [a.id, "intense"]), `${who}: INSERT`).toBe("42501");
    }
    expect(await attempt(app, editorA, "aal2", UPDATE, [draft.id, "intense"])).toBe("changed 1");
    // The policy lets the editor insert; the one draft per company is what stops a second (its index).
    expect(await attempt(app, editorA, "aal2", INSERT, [a.id, "intense"])).toMatch(/^23505 /);
    expect(await attempt(app, editorB, "aal2", INSERT, [b.id, "intense"])).toBe("changed 1");
    expect(await snapshot()).toEqual(before);
  });

  it("by the Data API nobody writes it: anon, authenticated and service_role", async () => {
    const draft = await save("glass", "cards");
    const before = await snapshot();
    for (const [who, client] of [
      ["authenticated, the editor", editorA.client],
      ["anon", withKey(env.anonKey)],
      ["service_role", withKey(env.serviceKey)],
    ] as const) {
      const { error } = await client.from("theme_versions").update({ glass_variant: "intense" }).eq("id", draft.id);
      expect(error?.code, who).toBe("42501");
    }
    expect(await snapshot()).toEqual(before);
  });

  it("a value outside the list is refused by zod and, without it, by the database, for the platform's role too", async () => {
    const draft = await save("glass", "cards");
    const before = await snapshot();
    const input = { draft: refOf(draft), presetId: "glass", loginBrand: false, ...NO_BRAND };
    for (const glassVariant of ["neon", "", "Panel", "intense ", "toString", null, 1, ["cards"], undefined]) {
      expect(await actions.saveThemeDraftAction({ ...input, glassVariant }), JSON.stringify(glassVariant)).toEqual({ success: false, error: e.invalidInput });
    }
    expect(await actions.saveThemeDraftAction({ ...input, glassVariant: "cards", glassVeil: 10 })).toEqual({ success: false, error: e.invalidInput });
    for (const value of ["neon", "", "Panel", "intense "]) {
      for (const [who, client, user] of [["prisma_app", app, editorA], ["postgres", db, null]] as const) {
        expect(await attempt(client, user, "aal2", UPDATE, [draft.id, value]), `${who}: ${value}`).toBe("23514 theme_versions_glass_variant_check");
      }
    }
    expect(await attempt(app, editorA, "aal2", UPDATE, [draft.id, null])).toBe("23502");
    expect(await attempt(db, null, "aal2", INSERT, [b.id, "neon"])).toBe("23514 theme_versions_glass_variant_check");
    expect(await snapshot()).toEqual(before);
  });

  it("D77: the column's and the functions' privileges are prisma_app's alone, and postgres owns them", async () => {
    const { rows: columns } = await db.query(
      `SELECT x.grantee::regrole::text AS role, x.privilege_type AS privilege
         FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) x
        WHERE a.attrelid = 'public.theme_versions'::regclass AND a.attname = 'glass_variant' ORDER BY 1, 2`,
    );
    expect(columns).toEqual([{ role: "prisma_app", privilege: "INSERT" }, { role: "prisma_app", privilege: "UPDATE" }]);
    const { rows: functions } = await db.query(
      `SELECT p.oid::regprocedure::text AS fn, p.proowner::regrole::text AS owner,
              array_agg(CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE x.grantee::regrole::text END ORDER BY x.grantee::regrole::text) AS may
         FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('theme_primary_ok', 'tenant_theme', 'theme_restore', 'theme_version_guard', 'theme_audit_change')
        GROUP BY p.oid, 2 ORDER BY p.oid::regprocedure::text COLLATE "C"`,
    );
    expect(functions).toEqual([
      { fn: "tenant_theme(uuid)", owner: "postgres", may: ["postgres", "prisma_app"] },
      { fn: "theme_audit_change(theme_versions,theme_versions)", owner: "postgres", may: ["postgres"] },
      { fn: "theme_primary_ok(text,text)", owner: "postgres", may: ["postgres", "prisma_app"] },
      { fn: "theme_primary_ok(text,text,text)", owner: "postgres", may: ["postgres", "prisma_app"] },
      { fn: "theme_restore(uuid,uuid)", owner: "postgres", may: ["postgres", "prisma_app"] },
      { fn: "theme_version_guard()", owner: "postgres", may: ["postgres"] },
    ]);
  });
});

describe("the variant in the draft and the versions (D18, PR 7f-3)", () => {
  it("travels with every save, publish, restore and reset, whatever the preset, with its audit entry", async () => {
    // The draft keeps it with another preset, and no page learns of it.
    const soft = await save("soft", "cards");
    expect(soft).toMatchObject({ preset_id: "soft", glass_variant: "cards" });
    expect((await audits(a.id)).at(-1)).toMatchObject({ entity_id: soft.id, user_id: editorA.userId, diff: { action: "save_draft", preset: ["clean", "soft"], glass_variant: ["panel", "cards"] } });
    expect((await loadThemeManager({ userId: editorA.authId, tenantId: a.id })).draft).toMatchObject({ presetId: "soft", glassVariant: "cards" });
    // The same values again write nothing; the variant alone is a change.
    expect(await send("soft", "cards")).toEqual({ success: true, data: { message: t.unchanged, draft: stampOf((await draftOf(a.id))!) } });
    const saved = await send("soft", "panel");
    expect(saved).toEqual({ success: true, data: { message: t.saved, draft: stampOf((await draftOf(a.id))!) } });
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({ preset: ["soft", "soft"], glass_variant: ["cards", "panel"] });
    await save("soft", "cards");
    const v1 = await publish();
    expect(v1).toMatchObject({ preset_id: "soft", glass_variant: "cards" });
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({ action: "publish", glass_variant: ["panel", "cards"] });
    expect(await readTenantTheme(a.id)).toMatchObject({ presetId: "soft", glassVariant: null });

    // Back to Glass: the editor shows the last one saved, and the pages read it once it is published.
    expect((await loadThemeManager({ userId: editorA.authId, tenantId: a.id })).published).toMatchObject({ presetId: "soft", glassVariant: "cards" });
    await save("glass", "cards");
    expect(await readTenantTheme(a.id)).toMatchObject({ presetId: "soft", glassVariant: null });
    const v2 = await publish();
    expect(await readTenantTheme(a.id)).toMatchObject({ presetId: "glass", glassVariant: "cards" });
    // Another tenant reads nothing of it.
    expect(await readTenantTheme(b.id)).toBeNull();

    await save("glass", "intense");
    expect(await readTenantTheme(a.id)).toMatchObject({ glassVariant: "cards" });
    const v3 = await publish();
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({ action: "publish", glass_variant: ["cards", "intense"] });
    expect(await readTenantTheme(a.id)).toMatchObject({ presetId: "glass", glassVariant: "intense" });

    // Restoring brings that version's variant, not the one in force.
    expect(await actions.restoreThemeVersionAction({ versionId: v2.id, publishedId: v3.id })).toMatchObject({ success: true });
    const v4 = (await publishedOf(a.id))!;
    expect(v4).toMatchObject({ preset_id: "glass", glass_variant: "cards" });
    expect(v4.id).not.toBe(v2.id);
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({ action: "restore", preset: ["glass", "glass"], glass_variant: ["intense", "cards"] });
    expect(await readTenantTheme(a.id)).toMatchObject({ glassVariant: "cards" });
    // Every version says its own in «Tema».
    const read = await loadThemeManager({ userId: editorA.authId, tenantId: a.id });
    expect(read.history.map((v) => [v.version, v.presetId, v.glassVariant])).toEqual([
      [v4.version, "glass", "cards"],
      [v3.version, "glass", "intense"],
      [v2.version, "glass", "cards"],
      [v1.version, "soft", "cards"],
    ]);

    // Back to the default theme: nothing published, so the next draft starts from nothing («Panel»).
    expect(await actions.resetThemeAction({ publishedId: v4.id })).toMatchObject({ success: true });
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({ action: "reset", glass_variant: ["cards", "panel"] });
    expect(await readTenantTheme(a.id)).toBeNull();
    expect((await loadThemeManager({ userId: editorA.authId, tenantId: a.id }))).toMatchObject({ published: null, draft: null });
  });

  it("discarding the draft leaves the published variant, with its entry", async () => {
    await save("glass", "intense");
    const published = await publish();
    const draft = await save("glass", "cards");
    expect(await actions.discardThemeDraftAction(refOf(draft))).toMatchObject({ success: true });
    expect((await audits(a.id)).at(-1)!.diff).toMatchObject({ action: "discard_draft", glass_variant: ["cards", "intense"] });
    expect(await publishedOf(a.id)).toEqual(published);
    expect((await rows(a.id)).find((v) => v.id === draft.id)).toMatchObject({ status: "discarded", glass_variant: "cards" });
  });

  it("a published, a retired and a discarded version never change, for the editor and for the platform's role", async () => {
    await save("glass", "cards");
    const retired = await publish();
    await save("glass", "intense");
    const published = await publish();
    const discarded = await save("glass", "panel");
    expect(await actions.discardThemeDraftAction(refOf(discarded))).toMatchObject({ success: true });
    const draft = await save("glass", "panel");
    const before = await snapshot();
    for (const [name, id] of [["published", published.id], ["retired", retired.id], ["discarded", discarded.id]] as const) {
      expect(await attempt(app, editorA, "aal2", UPDATE, [id, "panel"]), `${name}: the editor`).toBe("changed 0");
      expect(await attempt(db, null, "aal2", UPDATE, [id, "panel"]), `${name}: postgres`).toBe("theme.not_draft");
      // By the action, a version that is not the draft is refused as one that is not there.
      const row = before.a.find((v) => v.id === id)!;
      expect(await actions.saveThemeDraftAction({ draft: refOf(row), presetId: "glass", loginBrand: false, glassVariant: "panel", ...NO_BRAND }), name).toEqual({
        success: false,
        error: withId(e.notDraft),
        stale: true,
      });
    }
    // Neither while it is retired or discarded: the transition takes the version as it was.
    expect(await attempt(db, null, "aal2", "UPDATE public.theme_versions SET status = 'retired', glass_variant = $2 WHERE id = $1", [published.id, "panel"])).toBe("theme.not_draft");
    expect(await attempt(db, null, "aal2", "UPDATE public.theme_versions SET status = 'discarded', glass_variant = $2 WHERE id = $1", [draft.id, "cards"])).toBe("theme.not_draft");
    expect(await snapshot()).toEqual(before);
  });

  it("is never the login's nor the emails': what they read names no variant", async () => {
    await save("glass", "intense");
    const draft = (await draftOf(a.id))!;
    expect(await actions.saveThemeDraftAction({ draft: refOf(draft), presetId: "glass", loginBrand: true, glassVariant: "intense", ...NO_BRAND })).toMatchObject({ success: true });
    await publish();
    const { rows: slugs } = await db.query<{ slug: string }>("SELECT slug FROM public.tenants WHERE id = $1", [a.id]);
    const login = await db.query("SELECT * FROM public.login_brand($1)", [slugs[0]!.slug]);
    const emails = await db.query("SELECT * FROM public.email_branding($1)", [a.id]);
    for (const [who, result] of [["the login", login], ["the emails", emails]] as const) {
      expect(result.rowCount, who).toBe(1);
      expect(JSON.stringify(result.rows[0]), who).not.toMatch(/variant|intense/);
    }
  });
});

describe("the primary color with «Intenso» (the user's answer 10)", () => {
  it("the server refuses #dc2626 with Glass and «Intenso» with the plain text, writing nothing; the other variants and presets take it", async () => {
    for (const [preset, variant] of [["glass", "panel"], ["glass", "cards"], ["clean", "intense"], ["soft", "intense"]] as const) {
      expect(await save(preset, variant, RED), `${preset} ${variant}`).toMatchObject({ preset_id: preset, glass_variant: variant, primary_color: RED });
    }
    const refused = { success: false, error: withId(e.primaryLow) };
    // Only the preset changes under it, then only the variant, then the color.
    let before = await snapshot();
    expect(await send("glass", "intense", RED)).toEqual(refused);
    expect(await snapshot()).toEqual(before);
    await save("glass", "cards", RED);
    before = await snapshot();
    expect(await send("glass", "intense", RED)).toEqual(refused);
    expect(await snapshot()).toEqual(before);
    await save("glass", "intense", null);
    before = await snapshot();
    expect(await send("glass", "intense", RED)).toEqual(refused);
    expect(await snapshot()).toEqual(before);
    expect(e.primaryLow).not.toMatch(/\d/);
    // A new draft is refused too, and none starts.
    await db.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [a.id]);
    expect(await send("glass", "intense", RED)).toEqual(refused);
    expect(await draftOf(a.id)).toBeNull();
  });

  it("the database refuses it on its own, with the server's check skipped, and the person reads the same text", async () => {
    skipServerCheck.on = true;
    expect(await send("glass", "intense", RED)).toEqual({ success: false, error: withId(e.primaryLow) });
    expect(await draftOf(a.id)).toBeNull();
    const draft = await save("glass", "cards", RED);
    const before = await snapshot();
    expect(await send("glass", "intense", RED)).toEqual({ success: false, error: withId(e.primaryLow) });
    expect(await snapshot()).toEqual(before);
    for (const [who, client, user] of [["prisma_app", app, editorA], ["postgres", db, null]] as const) {
      expect(await attempt(client, user, "aal2", UPDATE, [draft.id, "intense"]), who).toBe("23514 theme_versions_primary_contrast");
      expect(await attempt(client, user, "aal2", UPDATE, [draft.id, "panel"]), who).toBe("changed 1");
      expect(await attempt(client, user, "aal2", "UPDATE public.theme_versions SET preset_id = 'soft', glass_variant = $2 WHERE id = $1", [draft.id, "intense"]), who).toBe("changed 1");
    }
  });
});
