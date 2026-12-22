import { cache } from "react";
import { unstable_cache } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/db/tenant-client";
import { requireAuth } from "@/lib/supabase/claims";
import { canonicalTimeZone } from "@/lib/format/dates";
import { DEFAULT_TENANT_TIME_ZONE } from "./platform-defaults";

// D42: the tenant's time zone (system_configurations key platform.timezone),
// read through public.tenant_time_zone(), which only prisma_app can run: the
// SELECT policy of system_configurations is, since D68 (PR 6b-3), only for
// the holders of admin.manage_company_settings (the two platform rows; until
// PR 7e-2b also company.branding), and the cached entry is shared by everyone in the
// tenant, so the read cannot depend on the reader's session. Cached per tenant, as D35 kept
// the module flags until PR 3c; «Configuración de la empresa» revalidates
// tenantTimeZoneTag(id) in its own process when the zone is saved (D68). The
// tenant id always comes from the server: the verified token
// (getSessionTimeZone) or the subdomain, never from user input.

export const TENANT_TIME_ZONE_FALLBACK = DEFAULT_TENANT_TIME_ZONE;
/**
 * D68 decision 4 bounds how long another web process (D36) can show the old
 * zone: 60 s. This entry lives 50 s. The request that first finds it expired
 * still gets the old zone, and the next one gets the new zone; the 10 s left
 * under the bound are margin for that request on a slow machine.
 * two-processes.spec.ts measured 43 to 50 s locally (2026-12-12).
 */
export const TENANT_TIME_ZONE_REVALIDATE_SECONDS = 50;
/**
 * D68 decision 4's bound. unstable_cache serves an expired entry once and
 * refreshes it behind; after a quiet spell that entry can be minutes old, so
 * one older than this is not used: that request reads the zone itself.
 */
export const TENANT_TIME_ZONE_BOUND_MS = 60_000;

export function tenantTimeZoneTag(tenantId: string): string {
  return `tenant:${tenantId}:time-zone`;
}

export type TenantTimeZone = { timeZone: string; isFallback: boolean };

const TimeZoneName = z.string().transform((value, ctx) => {
  const zone = canonicalTimeZone(value);
  if (!zone) {
    ctx.addIssue({ code: "custom", message: "not an IANA time zone" });
    return z.NEVER;
  }
  return zone;
});

/** The stored value if it is a valid IANA zone (in its canonical name), otherwise the fallback. */
export function toTenantTimeZone(raw: unknown): TenantTimeZone {
  const parsed = TimeZoneName.safeParse(raw);
  return parsed.success ? { timeZone: parsed.data, isFallback: false } : { timeZone: TENANT_TIME_ZONE_FALLBACK, isFallback: true };
}

/** Uncached read, for the cache below and for the integration tests. */
export async function readTenantTimeZone(tenantId: string): Promise<TenantTimeZone> {
  const rows = await prisma.$queryRaw<{ time_zone: string | null }[]>`
    SELECT public.tenant_time_zone(${tenantId}::uuid) AS time_zone`;
  return toTenantTimeZone(rows[0]?.time_zone ?? null);
}

/**
 * One read per request, and one per tenant every TENANT_TIME_ZONE_REVALIDATE_SECONDS across requests; never an
 * entry read more than TENANT_TIME_ZONE_BOUND_MS ago (an entry without its time, from before D68, is read again).
 */
export const getTenantTimeZone = cache(async (tenantId: string): Promise<TenantTimeZone> => {
  const entry = await unstable_cache(
    async () => ({ ...(await readTenantTimeZone(tenantId)), readAt: Date.now() }),
    ["tenant-time-zone", tenantId],
    { tags: [tenantTimeZoneTag(tenantId)], revalidate: TENANT_TIME_ZONE_REVALIDATE_SECONDS },
  )();
  if (!(Date.now() - entry.readAt <= TENANT_TIME_ZONE_BOUND_MS)) return readTenantTimeZone(tenantId);
  return { timeZone: entry.timeZone, isFallback: entry.isFallback };
});

/** The time zone of the signed-in user's tenant, from the verified token. */
export async function getSessionTimeZone(): Promise<string> {
  const claims = await requireAuth();
  if (!claims.tenantId) return TENANT_TIME_ZONE_FALLBACK;
  return (await getTenantTimeZone(claims.tenantId)).timeZone;
}
