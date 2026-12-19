import { beforeEach, describe, expect, it, vi } from "vitest";

/** D18 (PR 7c): the published preset of a tenant, read through public.tenant_theme(), cached per tenant under its tag. */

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

beforeEach(() => {
  queryRaw.mockReset();
  cacheCalls.length = 0;
  cachedEntry = null;
});

describe("the tenant's theme (D18)", () => {
  it("reads one tenant through public.tenant_theme(): its preset, or null with nothing published", async () => {
    queryRaw.mockResolvedValueOnce([{ preset_id: "soft" }]);
    expect(await readTenantTheme(TENANT)).toBe("soft");
    const [strings, tenantId] = queryRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(strings.join("?")).toMatch(/SELECT preset_id FROM public\.tenant_theme\(\?::uuid\)/);
    expect(tenantId).toBe(TENANT);
    queryRaw.mockResolvedValueOnce([]);
    expect(await readTenantTheme(TENANT)).toBeNull();
  });

  it("caches per tenant under tenantThemeTag(id), which «Tema» revalidates", async () => {
    queryRaw.mockResolvedValueOnce([{ preset_id: "bento" }]);
    expect(tenantThemeTag(TENANT)).toBe(`tenant:${TENANT}:theme`);
    expect(await getTenantTheme(TENANT)).toBe("bento");
    expect(cacheCalls).toEqual([{ keyParts: ["tenant-theme", TENANT], options: { tags: [`tenant:${TENANT}:theme`], revalidate: 50 } }]);
  });

  it("serves an entry read up to 60 s ago, and reads the theme itself for an older one or one without its time", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-19T12:00:00Z") });
    try {
      cachedEntry = { presetId: "glass", readAt: Date.now() - TENANT_THEME_BOUND_MS };
      expect(await getTenantTheme(TENANT)).toBe("glass");
      expect(queryRaw).not.toHaveBeenCalled();

      queryRaw.mockResolvedValueOnce([]);
      cachedEntry = { presetId: "glass", readAt: Date.now() - TENANT_THEME_BOUND_MS - 1 };
      expect(await getTenantTheme("22222222-2222-2222-2222-222222222222")).toBeNull();

      queryRaw.mockResolvedValueOnce([{ preset_id: "soft" }]);
      cachedEntry = { presetId: "glass" };
      expect(await getTenantTheme("33333333-3333-3333-3333-333333333333")).toBe("soft");
      expect(queryRaw).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
