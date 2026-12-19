import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18 (PR 7c): the theme the root layout renders. The session tenant's published preset, validated (its id and the
 * preset's fonts by zod, the values by themeCss); without a tenant, with nothing published, with a value outside the
 * lists or a read that fails: Clean, and the error reported with the request id (safeError). Without a tenant in the
 * session, the published brand of the request's host (getLoginBrand: a subdomain with the opt-in), or Clean.
 */

vi.mock("server-only", () => ({}));
const getClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: () => getClaims() }));
const getTenantTheme = vi.fn();
vi.mock("@/lib/theme/get-tenant-theme", () => ({ getTenantTheme: (id: string) => getTenantTheme(id) }));
const getLoginBrand = vi.fn();
vi.mock("@/lib/theme/login-brand", () => ({ getLoginBrand: (host: string | null) => getLoginBrand(host) }));
const host = { value: "localhost:3000" as string | null };
vi.mock("next/headers", () => ({ headers: async () => new Headers(host.value ? { host: host.value } : {}) }));
const safeError = vi.fn(async () => "msg");
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...args: unknown[]) => safeError(...(args as [])) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});
/** A preset id whose CSS themeCss refuses, as a tenant value of 7d could be. */
const BROKEN = "midnight";
vi.mock("@/lib/theme/css", async () => {
  const actual = await vi.importActual<typeof import("@/lib/theme/css")>("@/lib/theme/css");
  return {
    ...actual,
    themeCss: (preset: { id: string }) => {
      if (preset.id === BROKEN) throw new actual.ThemeValueError("invalid theme value for accent");
      return actual.themeCss(preset as Parameters<typeof actual.themeCss>[0]);
    },
  };
});

const { CLEAN_PAGE_THEME, getPageTheme, pageThemeOf, tenantPageTheme } = await import("@/lib/theme/page-theme");
const { DEFAULT_THEME_CSS } = await import("@/lib/theme");
const { ThemeValueError, themeCss } = await import("@/lib/theme/css");
const { PRESETS } = await import("@/lib/theme/presets");
const { ZodError } = await import("zod");

const TENANT = "11111111-1111-1111-1111-111111111111";

beforeEach(() => {
  getClaims.mockReset();
  getTenantTheme.mockReset();
  getLoginBrand.mockReset().mockResolvedValue(null);
  host.value = "localhost:3000";
  safeError.mockClear();
});

describe("the page theme (D18)", () => {
  it("is Clean without a session or without a tenant when the host has no brand, and reads no tenant's theme", async () => {
    for (const claims of [null, { tenantId: null }, { tenantId: "" }]) {
      getClaims.mockResolvedValueOnce(claims);
      expect(await getPageTheme()).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS });
    }
    expect(getTenantTheme).not.toHaveBeenCalled();
    expect(getLoginBrand.mock.calls).toEqual([["localhost:3000"], ["localhost:3000"], ["localhost:3000"]]);
    expect(CLEAN_PAGE_THEME.css).toBe(DEFAULT_THEME_CSS);
  });

  it("is the subdomain's published brand without a session (the user's answer 6), and the session tenant's with one", async () => {
    host.value = "acme-corp.localhost:3000";
    getLoginBrand.mockResolvedValue({ tenantName: "Acme", presetId: "soft", logoLight: null, logoDark: null, background: null });
    getClaims.mockResolvedValueOnce(null);
    expect(await getPageTheme()).toEqual({ presetId: "soft", css: themeCss(PRESETS.soft) });
    expect(getLoginBrand).toHaveBeenCalledWith("acme-corp.localhost:3000");
    // With a session, the session's tenant decides, never the host's brand.
    getLoginBrand.mockClear();
    getClaims.mockResolvedValueOnce({ tenantId: TENANT });
    getTenantTheme.mockResolvedValueOnce(null);
    expect(await getPageTheme()).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS });
    expect(getLoginBrand).not.toHaveBeenCalled();
    expect(safeError).not.toHaveBeenCalled();
  });

  it("is Clean, reported, when the brand's preset fails themeCss", async () => {
    host.value = "acme-corp.localhost:3000";
    getLoginBrand.mockResolvedValue({ tenantName: "Acme", presetId: BROKEN, logoLight: null, logoDark: null, background: null });
    getClaims.mockResolvedValueOnce(null);
    expect(await getPageTheme()).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS });
    expect(safeError).toHaveBeenCalledWith("theme.invalid", expect.any(ThemeValueError));
  });

  it.each(["soft", "glass", "editorial", "bento"] as const)("is the session tenant's published preset: %s", async (id) => {
    getClaims.mockResolvedValueOnce({ tenantId: TENANT });
    getTenantTheme.mockResolvedValueOnce(id);
    expect(await getPageTheme()).toEqual({ presetId: id, css: themeCss(PRESETS[id]) });
    expect(getTenantTheme).toHaveBeenCalledWith(TENANT);
    expect(safeError).not.toHaveBeenCalled();
  });

  it("is Clean when nothing is published, with nothing to report", async () => {
    getTenantTheme.mockResolvedValueOnce(null);
    expect(await tenantPageTheme(TENANT)).toBe(CLEAN_PAGE_THEME);
    expect(safeError).not.toHaveBeenCalled();
  });

  it.each([["neon"], [""], ["Clean"], ["toString"], [42], [{ id: "soft" }]])("is Clean for a stored id outside the list (%j), reported", async (raw) => {
    getTenantTheme.mockResolvedValueOnce(raw);
    expect(await tenantPageTheme(TENANT)).toBe(CLEAN_PAGE_THEME);
    expect(safeError).toHaveBeenCalledTimes(1);
    expect(safeError).toHaveBeenCalledWith("theme.invalid", expect.any(ZodError));
  });

  it("is Clean when themeCss refuses a value (ThemeValueError), reported", async () => {
    getTenantTheme.mockResolvedValueOnce(BROKEN);
    expect(await tenantPageTheme(TENANT)).toBe(CLEAN_PAGE_THEME);
    expect(safeError).toHaveBeenCalledWith("theme.invalid", expect.any(ThemeValueError));
  });

  it("is Clean when the read fails, reported", async () => {
    const failure = new Error("connection refused");
    getTenantTheme.mockRejectedValueOnce(failure);
    expect(await tenantPageTheme(TENANT)).toBe(CLEAN_PAGE_THEME);
    expect(safeError).toHaveBeenCalledWith("theme.read", failure);
  });

  it("checks the preset's fonts against the closed list before themeCss (ZodError, not ThemeValueError)", () => {
    // pageThemeOf builds each preset's CSS once and only after it passes; this file has not built Clean's yet.
    const clean = PRESETS.clean as { font: string; headingFont?: string };
    const font = clean.font;
    try {
      clean.font = "comic-sans";
      expect(() => pageThemeOf("clean")).toThrow(ZodError);
      clean.font = font;
      clean.headingFont = "papyrus";
      expect(() => pageThemeOf("clean")).toThrow(ZodError);
    } finally {
      clean.font = font;
      delete clean.headingFont;
    }
    expect(pageThemeOf("clean")).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS });
  });
});
