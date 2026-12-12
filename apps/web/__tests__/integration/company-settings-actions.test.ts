import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11, PR 6a): the Server Action of «Configuración de la empresa»
 * and its read, against the local database, with each person's own session
 * (claims, Supabase client and prisma_app with the claims).
 *
 * - A save writes the changed rows and COMPANY_SETTINGS_UPDATED (the old and
 *   the new value) in one transaction, and revalidates the tenant's cached
 *   zone after the commit only when the zone changed.
 * - AAL1, view, a person without the key and anything zod refuses write
 *   nothing; RLS refuses a view-only or AAL1 session that got past the app.
 * - A refused write leaves neither the change nor its audit entry.
 * - Nothing crosses tenants. D58's transport reads with the same zod and
 *   writes through the same guard.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
const mockRevalidateTag = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-company" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-company", "x-forwarded-for": "203.0.113.68" }) }));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: (...args: unknown[]) => mockRevalidateTag(...args),
  unstable_cache: (fn: (...a: unknown[]) => unknown) => fn,
}));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { updateCompanySettingsAction } = await import("@/app/(protected)/admin-center/company-settings/actions");
const { updateCompanySettings } = await import("@/lib/tenant/company-settings-admin");
const { loadCompanySettings } = await import("@/lib/tenant/company-settings-read");
const { PortableCompanySettings, companyTimeZones, toPortableCompanySettings } = await import("@/lib/tenant/company-settings");
const { canonicalTimeZone } = await import("@/lib/format/dates");
const { tenantTimeZoneTag } = await import("@/lib/tenant/get-tenant-time-zone");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.companySettings;
const e = t.errors;
/** A refusal that went through safeError: the text and the request id. */
const refused = (text: string) => ({ success: false, error: `${text} Código: req-company` });

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let editorA: TestUser;
let editorB: TestUser;
let viewer: TestUser;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

async function settingsOf(tenantId: string): Promise<{ timeZone: string; locale: string; zoneUpdatedAt: string; localeUpdatedAt: string }> {
  const { rows } = await db.query<{ key: string; value: string; updated_at: string }>(
    "SELECT key, value_json #>> '{}' AS value, updated_at::text AS updated_at FROM public.system_configurations WHERE tenant_id = $1 AND key LIKE 'platform.%'",
    [tenantId],
  );
  const row = (key: string) => rows.find((r) => r.key === key)!;
  return {
    timeZone: row("platform.timezone").value,
    locale: row("platform.locale").value,
    zoneUpdatedAt: row("platform.timezone").updated_at,
    localeUpdatedAt: row("platform.locale").updated_at,
  };
}

interface AuditRow {
  action: string;
  entity: string;
  entity_id: string;
  actor_kind: string;
  user_id: string | null;
  diff: Record<string, unknown>;
  ip: string | null;
  user_agent: string | null;
}

async function audits(tenantId: string): Promise<AuditRow[]> {
  const { rows } = await db.query<AuditRow>(
    `SELECT action, entity, entity_id, actor_kind, user_id, diff, host(ip) AS ip, user_agent FROM public.audit_logs
     WHERE tenant_id = $1 AND action = 'COMPANY_SETTINGS_UPDATED' ORDER BY created_at, id`,
    [tenantId],
  );
  return rows;
}

async function reset(tenantId: string): Promise<void> {
  await db.query(
    `UPDATE public.system_configurations SET value_json = CASE key WHEN 'platform.timezone' THEN '"America/Mexico_City"'::jsonb ELSE '"es"'::jsonb END
     WHERE tenant_id = $1 AND key IN ('platform.timezone', 'platform.locale')`,
    [tenantId],
  );
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  for (const tenant of [a, b]) {
    // As create-tenant.ts writes them for a new tenant.
    await db.query(
      `INSERT INTO public.system_configurations (tenant_id, key, value_json)
       VALUES ($1, 'platform.timezone', '"America/Mexico_City"'), ($1, 'platform.locale', '"es"')`,
      [tenant.id],
    );
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600`,
      [tenant.id],
    );
  }
  const role = async (tenantId: string, action: "view" | "edit") => {
    const member = await world.addMember(tenantId, "employee");
    await world.grantRoleTo(
      tenantId,
      await world.createCustomRole(tenantId, [["admin_center.access", "view"], ["admin.manage_company_settings", action]], "self"),
      member.userId,
    );
    return member;
  };
  editorA = await role(a.id, "edit");
  editorB = await role(b.id, "edit");
  viewer = await role(a.id, "view");
}, 120_000);

beforeEach(async () => {
  mockRevalidateTag.mockReset();
  await reset(a.id);
  await reset(b.id);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("«Configuración de la empresa»: saving (D68, PR 6a)", () => {
  it("saves the zone and the language with their audit entry in one transaction, then revalidates the tenant's cached zone", async () => {
    signIn(a, editorA);
    const bBefore = await settingsOf(b.id);
    const result = await updateCompanySettingsAction({ timeZone: "Asia/Tokyo", locale: "en" });
    expect(result).toEqual({ success: true, data: { changed: true, timeZoneChanged: true, message: t.saved } });
    expect(await settingsOf(a.id)).toMatchObject({ timeZone: "Asia/Tokyo", locale: "en" });
    expect(await audits(a.id)).toEqual([
      {
        action: "COMPANY_SETTINGS_UPDATED",
        entity: "company_settings",
        entity_id: a.id,
        actor_kind: "user",
        user_id: editorA.userId,
        diff: {
          "platform.timezone": { before: "America/Mexico_City", after: "Asia/Tokyo" },
          "platform.locale": { before: "es", after: "en" },
        },
        ip: "203.0.113.68",
        user_agent: "vitest-company",
      },
    ]);
    // One transaction: the entry carries the time the guard wrote in both rows (now()).
    const { rows } = await db.query<{ same: boolean }>(
      `SELECT (SELECT max(created_at) FROM public.audit_logs WHERE tenant_id = $1 AND action = 'COMPANY_SETTINGS_UPDATED')
            = ALL (SELECT updated_at FROM public.system_configurations WHERE tenant_id = $1 AND key LIKE 'platform.%') AS same`,
      [a.id],
    );
    expect(rows[0].same).toBe(true);
    expect(mockRevalidateTag.mock.calls).toEqual([[tenantTimeZoneTag(a.id)]]);
    // The other tenant: nothing moved, nothing audited.
    expect(await settingsOf(b.id)).toEqual(bBefore);
    expect(await audits(b.id)).toEqual([]);
    // The screen reads what was saved.
    expect(await loadCompanySettings()).toEqual({ settings: { timeZone: "Asia/Tokyo", locale: "en" }, error: null });
  });

  it("stores the zone's canonical name, and a language alone writes one row and revalidates nothing", async () => {
    signIn(a, editorA);
    expect(await updateCompanySettingsAction({ timeZone: "asia/tokyo", locale: "es" })).toMatchObject({ success: true, data: { timeZoneChanged: true } });
    expect((await settingsOf(a.id)).timeZone).toBe("Asia/Tokyo");
    mockRevalidateTag.mockReset();
    const before = await settingsOf(a.id);
    const entries = (await audits(a.id)).length;
    expect(await updateCompanySettingsAction({ timeZone: "Asia/Tokyo", locale: "en" })).toEqual({
      success: true,
      data: { changed: true, timeZoneChanged: false, message: t.saved },
    });
    const after = await settingsOf(a.id);
    expect(after).toMatchObject({ timeZone: "Asia/Tokyo", locale: "en", zoneUpdatedAt: before.zoneUpdatedAt });
    expect(after.localeUpdatedAt).not.toBe(before.localeUpdatedAt);
    expect((await audits(a.id)).slice(entries).map((row) => row.diff)).toEqual([{ "platform.locale": { before: "es", after: "en" } }]);
    expect(mockRevalidateTag).not.toHaveBeenCalled();
  });

  it("writes nothing, audits nothing and revalidates nothing when both already are as asked", async () => {
    signIn(a, editorA);
    const before = await settingsOf(a.id);
    const entries = (await audits(a.id)).length;
    expect(await updateCompanySettingsAction({ timeZone: "America/Mexico_City", locale: "es" })).toEqual({
      success: true,
      data: { changed: false, timeZoneChanged: false, message: t.unchanged },
    });
    expect(await settingsOf(a.id)).toEqual(before);
    expect(await audits(a.id)).toHaveLength(entries);
    expect(mockRevalidateTag).not.toHaveBeenCalled();
  });
});

describe("«Configuración de la empresa»: refusals (D68, PR 6a)", () => {
  it("refuses AAL1, view, a person without the key and the tenant's own admin role without it, before writing anything", async () => {
    const before = await settingsOf(a.id);
    const entries = (await audits(a.id)).length;
    const input = { timeZone: "Asia/Tokyo", locale: "en" };
    signIn(a, editorA, "aal1");
    expect(await updateCompanySettingsAction(input)).toEqual({ success: false, error: e.needsMfa });
    for (const user of [viewer, a.employee, a.admin]) {
      signIn(a, user);
      expect(await updateCompanySettingsAction(input), user.email).toEqual({ success: false, error: e.noPermission });
    }
    expect(await settingsOf(a.id)).toEqual(before);
    expect(await audits(a.id)).toHaveLength(entries);
    expect(mockRevalidateTag).not.toHaveBeenCalled();
  });

  it("refuses anything zod does not take: a zone off the list or an abbreviation, another language, an extra field", async () => {
    signIn(a, editorA);
    const cases: Array<[unknown, string]> = [
      [{ timeZone: "Mars/Olympus", locale: "es" }, e.invalidTimeZone],
      [{ timeZone: "UTC", locale: "es" }, e.invalidTimeZone],
      [{ timeZone: "posix/America/Cancun", locale: "es" }, e.invalidTimeZone],
      [{ timeZone: "x".repeat(65), locale: "es" }, e.invalidTimeZone],
      [{ timeZone: "America/Mexico_City", locale: "fr" }, e.invalidLocale],
      [{ timeZone: "America/Mexico_City", locale: "es-MX" }, e.invalidLocale],
      [{ timeZone: "America/Mexico_City", locale: "es", tenantId: b.id }, e.invalidInput],
      [{ timeZone: "America/Mexico_City" }, e.invalidLocale],
      [null, e.invalidInput],
    ];
    const entries = (await audits(a.id)).length;
    for (const [input, error] of cases) {
      expect(await updateCompanySettingsAction(input), JSON.stringify(input)).toEqual({ success: false, error });
    }
    expect(await settingsOf(a.id)).toMatchObject({ timeZone: "America/Mexico_City", locale: "es" });
    expect(await audits(a.id)).toHaveLength(entries);
  });

  it("stores another name of a listed zone by Intl's canonical name, never as sent: an abbreviation never reaches the row", async () => {
    signIn(a, editorA);
    for (const alias of ["EST", "US/Eastern"]) {
      const canonical = canonicalTimeZone(alias);
      expect(canonical && companyTimeZones().includes(canonical), alias).toBe(true);
      expect(await updateCompanySettingsAction({ timeZone: alias, locale: "es" }), alias).toMatchObject({ success: true });
      expect((await settingsOf(a.id)).timeZone, alias).toBe(canonical);
    }
  });

  it("does not rename a zone stored under another name of the same zone when only the language is saved", async () => {
    // Asia/Kolkata is valid for the guard; Intl names the same zone Asia/Calcutta (CLDR), and the screen sends that.
    await db.query("UPDATE public.system_configurations SET value_json = '\"Asia/Kolkata\"' WHERE tenant_id = $1 AND key = 'platform.timezone'", [a.id]);
    signIn(a, editorA);
    const entries = (await audits(a.id)).length;
    expect(await updateCompanySettingsAction({ timeZone: canonicalTimeZone("Asia/Kolkata"), locale: "en" })).toEqual({
      success: true,
      data: { changed: true, timeZoneChanged: false, message: t.saved },
    });
    expect(await settingsOf(a.id)).toMatchObject({ timeZone: "Asia/Kolkata", locale: "en" });
    expect((await audits(a.id)).slice(entries).map((row) => row.diff)).toEqual([{ "platform.locale": { before: "es", after: "en" } }]);
    expect(mockRevalidateTag).not.toHaveBeenCalled();
  });

  it("refuses the write itself to a view-only or AAL1 session that got past the app's check: the policy hides the rows", async () => {
    const entries = (await audits(a.id)).length;
    const input = { timeZone: "Asia/Tokyo", locale: "en" as const };
    expect(await updateCompanySettings({ userId: viewer.authId, tenantId: a.id, aal: "aal2" }, input)).toEqual(refused(e.noPermission));
    // No aal in the claims: requesting_aal2() is false.
    const aal1 = { userId: editorA.authId, tenantId: a.id } as unknown as Parameters<typeof updateCompanySettings>[0];
    expect(await updateCompanySettings(aal1, input)).toEqual(refused(e.noPermission));
    expect(await settingsOf(a.id)).toMatchObject({ timeZone: "America/Mexico_City", locale: "es" });
    expect(await audits(a.id)).toHaveLength(entries);
  });

  it("never crosses tenants: a's editor naming b's tenant changes nothing, and b's editor changes only b", async () => {
    const aEntries = (await audits(a.id)).length;
    const input = { timeZone: "Asia/Tokyo", locale: "en" as const };
    expect(await updateCompanySettings({ userId: editorA.authId, tenantId: b.id, aal: "aal2" }, input)).toEqual(refused(e.noPermission));
    expect(await settingsOf(b.id)).toMatchObject({ timeZone: "America/Mexico_City", locale: "es" });
    signIn(b, editorB);
    expect(await updateCompanySettingsAction({ timeZone: "Europe/Madrid", locale: "es" })).toMatchObject({ success: true });
    expect(await settingsOf(b.id)).toMatchObject({ timeZone: "Europe/Madrid" });
    expect(await settingsOf(a.id)).toMatchObject({ timeZone: "America/Mexico_City" });
    expect(mockRevalidateTag.mock.calls).toEqual([[tenantTimeZoneTag(b.id)]]);
    expect(await audits(a.id)).toHaveLength(aEntries);
  });
});

describe("«Configuración de la empresa»: a refused write leaves neither the change nor its audit entry (D68, PR 6a)", () => {
  it("rolls the zone back when the language that follows it is refused by the guard", async () => {
    const entries = (await audits(a.id)).length;
    // A forged language past zod: the zone's UPDATE runs first and succeeds, the language's is refused.
    const forged = { timeZone: "Asia/Tokyo", locale: "fr" } as unknown as Parameters<typeof updateCompanySettings>[1];
    expect(await updateCompanySettings({ userId: editorA.authId, tenantId: a.id, aal: "aal2" }, forged)).toEqual(refused(e.invalidLocale));
    expect(await settingsOf(a.id)).toMatchObject({ timeZone: "America/Mexico_City", locale: "es" });
    expect(await audits(a.id)).toHaveLength(entries);
    // A forged zone: refused by the guard with its own text.
    const zone = { timeZone: "EST", locale: "es" } as unknown as Parameters<typeof updateCompanySettings>[1];
    expect(await updateCompanySettings({ userId: editorA.authId, tenantId: a.id, aal: "aal2" }, zone)).toEqual(refused(e.invalidTimeZone));
    expect(await settingsOf(a.id)).toMatchObject({ timeZone: "America/Mexico_City" });
    expect(await audits(a.id)).toHaveLength(entries);
  });

  it("rolls the rows back when the audit entry cannot be written, and revalidates nothing", async () => {
    signIn(a, editorA);
    const entries = (await audits(a.id)).length;
    // A test trigger refuses the entry; dropped in finally (the files run one at a time).
    await db.query(`CREATE FUNCTION public.test_refuse_company_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action = 'COMPANY_SETTINGS_UPDATED' THEN RAISE EXCEPTION 'test: audit refused'; END IF; RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER test_refuse_company_audit BEFORE INSERT ON public.audit_logs
      FOR EACH ROW EXECUTE FUNCTION public.test_refuse_company_audit()`);
    try {
      expect(await updateCompanySettingsAction({ timeZone: "Asia/Tokyo", locale: "en" })).toEqual(refused(e.saveError));
    } finally {
      await db.query("DROP TRIGGER IF EXISTS test_refuse_company_audit ON public.audit_logs");
      await db.query("DROP FUNCTION IF EXISTS public.test_refuse_company_audit()");
    }
    expect(await settingsOf(a.id)).toMatchObject({ timeZone: "America/Mexico_City", locale: "es" });
    expect(await audits(a.id)).toHaveLength(entries);
    expect(mockRevalidateTag).not.toHaveBeenCalled();
  });
});

describe("«Configuración de la empresa»: the read and D58's transport (D68, PR 6a)", () => {
  it("reads the two settings with the key at view or edit, and says it cannot without it", async () => {
    for (const user of [editorA, viewer]) {
      signIn(a, user);
      expect(await loadCompanySettings()).toEqual({ settings: { timeZone: "America/Mexico_City", locale: "es" }, error: null });
    }
    signIn(a, a.employee);
    expect(await loadCompanySettings()).toEqual({ settings: null, error: `${e.loadError} Código: req-company` });
  });

  it("carries a's settings to b with the same zod and through the same guard", async () => {
    await db.query("UPDATE public.system_configurations SET value_json = '\"Asia/Kolkata\"' WHERE tenant_id = $1 AND key = 'platform.timezone'", [a.id]);
    signIn(a, editorA);
    const read = await loadCompanySettings();
    if (read.error !== null) throw new Error(read.error);
    const portable = toPortableCompanySettings(read.settings);
    expect(portable).toEqual({ "platform.timezone": "Asia/Kolkata", "platform.locale": "es" });
    // b receives the zone by the name its own list offers (Intl's canonical name), the same zone.
    // The other side: the same rules as the screen's, then the same write.
    const parsed = PortableCompanySettings.parse(JSON.parse(JSON.stringify(portable)));
    const written = await updateCompanySettings(
      { userId: editorB.authId, tenantId: b.id, aal: "aal2" },
      { timeZone: parsed["platform.timezone"], locale: parsed["platform.locale"] },
    );
    expect(written).toEqual({ success: true, data: { changed: true, timeZoneChanged: true } });
    expect(await settingsOf(b.id)).toMatchObject({ timeZone: canonicalTimeZone("Asia/Kolkata"), locale: "es" });
    // A package with a zone off the list, another language or an extra key does not get that far.
    for (const bad of [
      { "platform.timezone": "UTC", "platform.locale": "es" },
      { "platform.timezone": "Mars/Olympus", "platform.locale": "es" },
      { "platform.timezone": "Asia/Kolkata", "platform.locale": "fr" },
      { "platform.timezone": "Asia/Kolkata", "platform.locale": "es", "company.branding": {} },
    ]) {
      expect(PortableCompanySettings.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
