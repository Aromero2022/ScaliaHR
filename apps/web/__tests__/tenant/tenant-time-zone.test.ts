import { beforeEach, describe, expect, it, vi } from "vitest";

/** D42: the tenant's time zone, validated, cached per tenant under its own tag, with a fallback. */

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

const requireAuth = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ requireAuth: () => requireAuth() }));

const {
  TENANT_TIME_ZONE_BOUND_MS,
  TENANT_TIME_ZONE_FALLBACK,
  getSessionTimeZone,
  getTenantTimeZone,
  readTenantTimeZone,
  tenantTimeZoneTag,
  toTenantTimeZone,
} = await import("@/lib/tenant/get-tenant-time-zone");

const TENANT = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  queryRaw.mockReset();
  requireAuth.mockReset();
  cacheCalls.length = 0;
  cachedEntry = null;
});

describe("tenant time zone (D42)", () => {
  it("accepts an IANA zone, in its canonical name", () => {
    expect(toTenantTimeZone("America/Monterrey")).toEqual({ timeZone: "America/Monterrey", isFallback: false });
    expect(toTenantTimeZone("america/mexico_city")).toEqual({ timeZone: "America/Mexico_City", isFallback: false });
  });

  it.each([null, undefined, "", "Mars/Olympus", "+01:00", 42, { zone: "UTC" }])("falls back to America/Mexico_City for %j", (raw) => {
    expect(toTenantTimeZone(raw)).toEqual({ timeZone: "America/Mexico_City", isFallback: true });
  });

  it("reads one tenant through public.tenant_time_zone()", async () => {
    queryRaw.mockResolvedValueOnce([{ time_zone: "America/Cancun" }]);
    expect(await readTenantTimeZone(TENANT)).toEqual({ timeZone: "America/Cancun", isFallback: false });
    const [strings, tenantId] = queryRaw.mock.calls[0] as [TemplateStringsArray, string];
    expect(strings.join("?")).toMatch(/SELECT public\.tenant_time_zone\(\?::uuid\) AS time_zone/);
    expect(tenantId).toBe(TENANT);
  });

  it("caches per tenant under tenantTimeZoneTag(id), so Phase 11 can revalidate it", async () => {
    queryRaw.mockResolvedValueOnce([{ time_zone: null }]);
    expect(tenantTimeZoneTag(TENANT)).toBe(`tenant:${TENANT}:time-zone`);
    expect(await getTenantTimeZone(TENANT)).toEqual({ timeZone: TENANT_TIME_ZONE_FALLBACK, isFallback: true });
    expect(cacheCalls).toEqual([{ keyParts: ["tenant-time-zone", TENANT], options: { tags: [`tenant:${TENANT}:time-zone`], revalidate: 50 } }]);
  });

  it("serves an entry read up to 60 s ago, and reads the zone itself for an older one (D68 decision 4)", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-12T12:00:00Z") });
    try {
      cachedEntry = { timeZone: "America/Mexico_City", isFallback: false, readAt: Date.now() - TENANT_TIME_ZONE_BOUND_MS };
      expect(await getTenantTimeZone(TENANT)).toEqual({ timeZone: "America/Mexico_City", isFallback: false });
      expect(queryRaw).not.toHaveBeenCalled();

      // What unstable_cache serves once after a quiet spell: an entry minutes old. The zone changed since.
      queryRaw.mockResolvedValueOnce([{ time_zone: "Asia/Tokyo" }]);
      cachedEntry = { timeZone: "America/Mexico_City", isFallback: false, readAt: Date.now() - TENANT_TIME_ZONE_BOUND_MS - 1 };
      expect(await getTenantTimeZone("22222222-2222-2222-2222-222222222222")).toEqual({ timeZone: "Asia/Tokyo", isFallback: false });

      // An entry cached before D68, without its time, is read again too.
      queryRaw.mockResolvedValueOnce([{ time_zone: "Asia/Tokyo" }]);
      cachedEntry = { timeZone: "America/Mexico_City", isFallback: false };
      expect(await getTenantTimeZone("33333333-3333-3333-3333-333333333333")).toEqual({ timeZone: "Asia/Tokyo", isFallback: false });
      expect(queryRaw).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the tenant from the verified token, and falls back without one", async () => {
    queryRaw.mockResolvedValueOnce([{ time_zone: "Asia/Tokyo" }]);
    requireAuth.mockResolvedValueOnce({ tenantId: TENANT });
    expect(await getSessionTimeZone()).toBe("Asia/Tokyo");
    expect(queryRaw.mock.calls[0][1]).toBe(TENANT);

    requireAuth.mockResolvedValueOnce({ tenantId: null });
    expect(await getSessionTimeZone()).toBe("America/Mexico_City");
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });
});
