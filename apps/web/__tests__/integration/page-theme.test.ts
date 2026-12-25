import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D18 (PR 7c): the server's path from the session to the root layout's theme, against the local database:
 * getPageTheme() reads the session tenant's published preset through public.tenant_theme() as prisma_app
 * (lib/db/tenant-client), whoever the person is; another tenant's version never shows, and back to Clean shows Clean.
 * The cross-request cache (unstable_cache) runs its function each time here; get-tenant-theme.test.ts covers it.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const claims: { tenantId: string | null } = { tenantId: null };
// Without a session the layout reads the brand of the request's subdomain (D18, PR 7c).
const request = { host: "localhost:3000" };
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: request.host }) }));
const mockReportError = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: async () => (claims.tenantId === null ? null : { tenantId: claims.tenantId }) }));
vi.mock("next/cache", () => ({ unstable_cache: (fn: () => unknown) => fn }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-theme" }) }));
vi.mock("@/lib/log/report", () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { getPageTheme } = await import("@/lib/theme/page-theme");
const { DEFAULT_THEME_CSS } = await import("@/lib/theme");
const { themeCss } = await import("@/lib/theme/css");
const { PRESETS } = await import("@/lib/theme/presets");
const { withGlassVariant } = await import("@/lib/theme/glass-variant");
const { appHost } = await import("@/lib/tenant/host");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;

function claimsOf(token: string): string {
  return JSON.stringify({ ...(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as object), aal: "aal2" });
}

/** Runs `sql` as prisma_app with the tenant admin's claims and commits. */
async function asAdmin(tenant: TestTenant, sql: string, params: unknown[] = []): Promise<pg.QueryResult> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(tenant.admin.token)]);
    const result = await app.query(sql, params);
    await app.query("COMMIT");
    return result;
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

async function publishPreset(tenant: TestTenant, presetId: string): Promise<string> {
  const { rows } = await asAdmin(
    tenant,
    "INSERT INTO public.theme_versions (tenant_id, preset_id) VALUES ($1, $2) RETURNING id, updated_at::text AS updated_at",
    [tenant.id, presetId],
  );
  await asAdmin(tenant, "SELECT public.theme_publish($1, $2::timestamptz)", [rows[0].id, rows[0].updated_at]);
  return rows[0].id as string;
}

async function pageThemeOf(tenantId: string | null, host = "localhost:3000") {
  claims.tenantId = tenantId;
  request.host = host;
  return getPageTheme();
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  for (const tenant of [a, b]) {
    await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, [["admin.manage_theme", "edit"]], "self"), tenant.admin.userId);
  }
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

// PR 7e-2a: the page's theme carries the favicon's link; none of these versions names a favicon, so it is null.
describe("the root layout's theme, from the session to the database (D18)", () => {
  it("is Clean before anything is published, and without a session", async () => {
    expect(await pageThemeOf(a.id)).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    expect(await pageThemeOf(null)).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
  });

  it("is the session tenant's published preset, and only its own", async () => {
    await publishPreset(a, "soft");
    expect(await pageThemeOf(a.id)).toEqual({ presetId: "soft", css: themeCss(PRESETS.soft), favicon: null, glassVariant: null });
    expect(await pageThemeOf(b.id)).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    await publishPreset(b, "editorial");
    expect((await pageThemeOf(b.id)).presetId).toBe("editorial");
    expect((await pageThemeOf(a.id)).presetId).toBe("soft");
  });

  it("without a session, is the published preset of a subdomain that opted in, and Clean on any other", async () => {
    const subdomain = (tenant: TestTenant) => `${tenant.slug}.${appHost()}:3000`;
    // b published Editorial without the opt-in: its subdomain stays Clean.
    expect(await pageThemeOf(null, subdomain(b))).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    await asAdmin(a, "INSERT INTO public.theme_versions (tenant_id, preset_id, login_brand) VALUES ($1, 'glass', true)", [a.id]);
    const { rows } = await db.query<{ id: string; updated_at: string }>(
      "SELECT id, updated_at::text AS updated_at FROM public.theme_versions WHERE tenant_id = $1 AND status = 'draft'",
      [a.id],
    );
    // The draft is not shown before it is published.
    expect(await pageThemeOf(null, subdomain(a))).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    await asAdmin(a, "SELECT public.theme_publish($1, $2::timestamptz)", [rows[0]!.id, rows[0]!.updated_at]);
    expect(await pageThemeOf(null, subdomain(a))).toEqual({ presetId: "glass", css: themeCss(PRESETS.glass), favicon: null, glassVariant: null });
    expect(await pageThemeOf(null)).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    expect(await pageThemeOf(null, subdomain(b))).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    // A session tenant wins over the subdomain.
    expect((await pageThemeOf(b.id, subdomain(a))).presetId).toBe("editorial");
  });

  it("carries the published variant of Glass to its session's pages, with «Intenso»'s colors, and never to the login (PR 7f-3)", async () => {
    await asAdmin(a, "INSERT INTO public.theme_versions (tenant_id, preset_id, login_brand, glass_variant) VALUES ($1, 'glass', true, 'intense')", [a.id]);
    const { rows } = await db.query<{ id: string; updated_at: string }>(
      "SELECT id, updated_at::text AS updated_at FROM public.theme_versions WHERE tenant_id = $1 AND status = 'draft'",
      [a.id],
    );
    // Before it is published, the pages have the variant in force: «Panel», the default.
    expect(await pageThemeOf(a.id)).toEqual({ presetId: "glass", css: themeCss(PRESETS.glass), favicon: null, glassVariant: "panel" });
    await asAdmin(a, "SELECT public.theme_publish($1, $2::timestamptz)", [rows[0]!.id, rows[0]!.updated_at]);
    const intense = themeCss(withGlassVariant(PRESETS.glass, "intense"));
    expect(intense).not.toBe(themeCss(PRESETS.glass));
    expect(await pageThemeOf(a.id)).toEqual({ presetId: "glass", css: intense, favicon: null, glassVariant: "intense" });
    expect(await pageThemeOf(null, `${a.slug}.${appHost()}:3000`)).toEqual({ presetId: "glass", css: themeCss(PRESETS.glass), favicon: null, glassVariant: null });
  });

  it("is Clean again once the tenant goes back to the default theme", async () => {
    const { rows } = await db.query<{ id: string }>("SELECT id FROM public.theme_versions WHERE tenant_id = $1 AND status = 'published'", [a.id]);
    await asAdmin(a, "SELECT public.theme_reset($1)", [rows[0]!.id]);
    expect(await pageThemeOf(a.id)).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    expect((await pageThemeOf(b.id)).presetId).toBe("editorial");
    expect(mockReportError).not.toHaveBeenCalled();
  });

  it("is Clean, reported with the request id, when the read fails", async () => {
    // Not a uuid: the database refuses the cast, as it would refuse a connection that fails.
    expect(await pageThemeOf("not-a-tenant")).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    expect(mockReportError).toHaveBeenCalledWith("theme.read", expect.anything(), { requestId: "req-theme" });
  });
});
