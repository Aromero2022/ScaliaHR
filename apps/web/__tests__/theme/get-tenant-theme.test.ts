import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18 (PR 7c, 7d): the published preset of a tenant and its brand values, read through public.tenant_theme(), cached
 * per tenant under its tag.
 *
 * PR 7e-2a: the same read carries the tenant's name, the logos (id, hash and size) and the favicon; every value is
 * fixed here, and an entry of 7d's shape is never read (v3).
 *
 * PR 7f-2: and Glass's background (id and hash), as tenant_theme() gives it; an entry of 7e-2a's shape is never read (v4).
 *
 * PR 7f-3: and Glass's variant, null for another preset; an entry of 7f-2's shape is never read (v5).
 */

vi.mock("server-only", () => ({}));
const queryRaw = vi.fn();
vi.mock("@/lib/db/tenant-client", () => ({ prisma: { $queryRaw: (...args: unknown[]) => queryRaw(...args) } }));

const cacheCalls: { keyParts: string[]; options: { tags?: string[]; revalidate?: number } }[] = [];
/** What the cache holds for the next call, as unstable_cache would serve it (stale or not); null runs the function. */
let cachedEntry: unknown = null;
vi.mock("next/cache", () => ({
  unstable_cache: (fn: () => unknown, keyParts: string[], options: { tags?: string[]; revalidate?: number }) => {
    cacheCalls.push({ keyParts, options });
    return cachedEntry === null ? fn : async () => cachedEntry;
  },
}));

const { TENANT_THEME_BOUND_MS, getTenantTheme, readTenantTheme, tenantThemeTag } = await import("@/lib/theme/get-tenant-theme");

const TENANT = "11111111-1111-1111-1111-111111111111";
const NO_FILES = {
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
  glass_background_file_id: null,
  glass_background_sha256: null,
  glass_variant: null,
};
const row = (preset_id: string, brand: { primary_color?: string; secondary_color?: string; font_id?: string } = {}) => ({
  preset_id,
  primary_color: null,
  secondary_color: null,
  font_id: null,
  tenant_name: "Acme Corp",
  ...NO_FILES,
  ...brand,
});
const theme = (presetId: string) => ({
  presetId,
  primary: null,
  secondary: null,
  font: null,
  tenantName: "Acme Corp",
  logoLight: null,
  logoDark: null,
  favicon: null,
  glassBackground: null,
  glassVariant: null,
});
const LIGHT = "0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e";
const DARK = "1f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e";
const FAVICON = "2f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e";
const GLASS = "3f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e";

beforeEach(() => {
  queryRaw.mockReset();
  cacheCalls.length = 0;
  cachedEntry = null;
});

describe("the tenant's theme (D18)", () => {
  it("reads one tenant through public.tenant_theme(): its preset and brand values, or null with nothing published", async () => {
    queryRaw.mockResolvedValueOnce([row("soft", { primary_color: "#0f766e", secondary_color: "#1f2a44", font_id: "inter" })]);
    expect(await readTenantTheme(TENANT)).toEqual({ ...theme("soft"), primary: "#0f766e", secondary: "#1f2a44", font: "inter" });
    const [strings, tenantId] = queryRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(strings.join("?").replace(/\s+/g, " ").trim()).toBe(
      "SELECT preset_id, primary_color, secondary_color, font_id, tenant_name, " +
        "logo_light_file_id::text, logo_light_sha256, logo_light_width, logo_light_height, " +
        "logo_dark_file_id::text, logo_dark_sha256, logo_dark_width, logo_dark_height, " +
        "favicon_file_id::text, favicon_sha256, glass_background_file_id::text, glass_background_sha256, glass_variant " +
        "FROM public.tenant_theme(?::uuid)",
    );
    expect(tenantId).toBe(TENANT);
    queryRaw.mockResolvedValueOnce([row("clean")]);
    expect(await readTenantTheme(TENANT)).toEqual(theme("clean"));
    queryRaw.mockResolvedValueOnce([]);
    expect(await readTenantTheme(TENANT)).toBeNull();
  });

  it("reads the name, both logos with their sizes and the favicon, and a logo without a size as none (PR 7e-2a)", async () => {
    queryRaw.mockResolvedValueOnce([
      {
        ...row("midnight"),
        logo_light_file_id: LIGHT,
        logo_light_sha256: "a".repeat(64),
        logo_light_width: 480,
        logo_light_height: 120,
        logo_dark_file_id: DARK,
        logo_dark_sha256: "b".repeat(64),
        logo_dark_width: 300,
        logo_dark_height: 100,
        favicon_file_id: FAVICON,
        favicon_sha256: "c".repeat(64),
      },
    ]);
    expect(await readTenantTheme(TENANT)).toEqual({
      ...theme("midnight"),
      logoLight: { fileId: LIGHT, sha256: "a".repeat(64), width: 480, height: 120 },
      logoDark: { fileId: DARK, sha256: "b".repeat(64), width: 300, height: 100 },
      favicon: { fileId: FAVICON, sha256: "c".repeat(64) },
    });
    queryRaw.mockResolvedValueOnce([{ ...row("midnight"), logo_dark_file_id: DARK, logo_dark_sha256: "b".repeat(64), logo_dark_width: null, logo_dark_height: 100 }]);
    expect(await readTenantTheme(TENANT)).toEqual(theme("midnight"));
  });

  it.each(["panel", "cards", "intense"])("reads Glass's variant as tenant_theme() gives it: %s (PR 7f-3)", async (variant) => {
    queryRaw.mockResolvedValueOnce([{ ...row("glass"), glass_variant: variant }]);
    expect(await readTenantTheme(TENANT)).toEqual({ ...theme("glass"), glassVariant: variant });
  });

  it("reads Glass's background by id and hash as tenant_theme() gives it, and one without its hash as none (PR 7f-2)", async () => {
    queryRaw.mockResolvedValueOnce([{ ...row("glass"), glass_background_file_id: GLASS, glass_background_sha256: "d".repeat(64) }]);
    expect(await readTenantTheme(TENANT)).toEqual({ ...theme("glass"), glassBackground: { fileId: GLASS, sha256: "d".repeat(64) } });
    // A file that was soft deleted, or a published preset other than Glass: tenant_theme() gives both as null.
    queryRaw.mockResolvedValueOnce([row("glass")]);
    expect(await readTenantTheme(TENANT)).toEqual(theme("glass"));
    queryRaw.mockResolvedValueOnce([{ ...row("glass"), glass_background_file_id: GLASS, glass_background_sha256: null }]);
    expect(await readTenantTheme(TENANT)).toEqual(theme("glass"));
    queryRaw.mockResolvedValueOnce([{ ...row("glass"), glass_background_file_id: null, glass_background_sha256: "d".repeat(64) }]);
    expect(await readTenantTheme(TENANT)).toEqual(theme("glass"));
  });

  it("caches per tenant under tenantThemeTag(id), which «Tema» revalidates", async () => {
    queryRaw.mockResolvedValueOnce([row("bento")]);
    expect(tenantThemeTag(TENANT)).toBe(`tenant:${TENANT}:theme`);
    expect(await getTenantTheme(TENANT)).toEqual(theme("bento"));
    // v2 (PR 7d): an entry of 7c's shape (the preset id alone) is never read; v3 (PR 7e-2a): nor one of 7d's;
    // v4 (PR 7f-2): nor one of 7e-2a's, which has no Glass background.
    expect(cacheCalls).toEqual([{ keyParts: ["tenant-theme-v5", TENANT], options: { tags: [`tenant:${TENANT}:theme`], revalidate: 50 } }]);
  });

  it("serves an entry read up to 60 s ago, and reads the theme itself for an older one or one without its time", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-19T12:00:00Z") });
    try {
      cachedEntry = { theme: theme("glass"), readAt: Date.now() - TENANT_THEME_BOUND_MS };
      expect(await getTenantTheme(TENANT)).toEqual(theme("glass"));
      expect(queryRaw).not.toHaveBeenCalled();

      queryRaw.mockResolvedValueOnce([]);
      cachedEntry = { theme: theme("glass"), readAt: Date.now() - TENANT_THEME_BOUND_MS - 1 };
      expect(await getTenantTheme("22222222-2222-2222-2222-222222222222")).toBeNull();

      queryRaw.mockResolvedValueOnce([row("soft")]);
      cachedEntry = { theme: theme("glass") };
      expect(await getTenantTheme("33333333-3333-3333-3333-333333333333")).toEqual(theme("soft"));
      expect(queryRaw).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
