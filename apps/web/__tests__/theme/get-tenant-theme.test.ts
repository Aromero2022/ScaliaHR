import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18 (PR 7c, 7d): the published preset of a tenant and its brand values, read through public.tenant_theme(), cached
 * per tenant under its tag.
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
const row = (preset_id: string, brand: { primary_color?: string; secondary_color?: string; font_id?: string } = {}) => ({
  preset_id,
  primary_color: null,
  secondary_color: null,
  font_id: null,
  ...brand,
});
const theme = (presetId: string) => ({ presetId, primary: null, secondary: null, font: null });

beforeEach(() => {
  queryRaw.mockReset();
  cacheCalls.length = 0;
  cachedEntry = null;
});

describe("the tenant's theme (D18)", () => {
  it("reads one tenant through public.tenant_theme(): its preset and brand values, or null with nothing published", async () => {
    queryRaw.mockResolvedValueOnce([row("soft", { primary_color: "#0f766e", secondary_color: "#1f2a44", font_id: "inter" })]);
    expect(await readTenantTheme(TENANT)).toEqual({ presetId: "soft", primary: "#0f766e", secondary: "#1f2a44", font: "inter" });
    const [strings, tenantId] = queryRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(strings.join("?")).toMatch(
      /SELECT preset_id, primary_color, secondary_color, font_id FROM public\.tenant_theme\(\?::uuid\)/,
    );
    expect(tenantId).toBe(TENANT);
    queryRaw.mockResolvedValueOnce([row("clean")]);
    expect(await readTenantTheme(TENANT)).toEqual(theme("clean"));
    queryRaw.mockResolvedValueOnce([]);
    expect(await readTenantTheme(TENANT)).toBeNull();
  });

  it("caches per tenant under tenantThemeTag(id), which «Tema» revalidates", async () => {
    queryRaw.mockResolvedValueOnce([row("bento")]);
    expect(tenantThemeTag(TENANT)).toBe(`tenant:${TENANT}:theme`);
    expect(await getTenantTheme(TENANT)).toEqual(theme("bento"));
    // v2 (PR 7d): an entry of 7c's shape (the preset id alone) is never read.
    expect(cacheCalls).toEqual([{ keyParts: ["tenant-theme-v2", TENANT], options: { tags: [`tenant:${TENANT}:theme`], revalidate: 50 } }]);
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
