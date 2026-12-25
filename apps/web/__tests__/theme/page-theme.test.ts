import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18 (PR 7c): the theme the root layout renders. The session tenant's published preset, validated (its id and the
 * preset's fonts by zod, the values by themeCss); without a tenant, with nothing published, with a value outside the
 * lists or a read that fails: Clean, and the error reported with the request id (safeError). Without a tenant in the
 * session, the published brand of the request's host (getLoginBrand: a subdomain with the opt-in), or Clean.
 * PR 7d: the published brand values too (colors and font); one that cannot be used is left out and reported, and the
 * rest of the theme stays.
 * PR 7f-3: with Glass, the published variant too, and «Intenso»'s corrected colors; never on the login.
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
const { brandedPreset } = await import("@/lib/theme/brand");
const { withGlassVariant } = await import("@/lib/theme/glass-variant");
const { ZodError } = await import("zod");

const TENANT = "11111111-1111-1111-1111-111111111111";
const NO_THEME = { primary: null, secondary: null, font: null };
const stored = (presetId: unknown, brand: Partial<typeof NO_THEME> | Record<string, unknown> = {}) => ({ presetId, ...NO_THEME, ...brand });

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
      expect(await getPageTheme()).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    }
    expect(getTenantTheme).not.toHaveBeenCalled();
    expect(getLoginBrand.mock.calls).toEqual([["localhost:3000"], ["localhost:3000"], ["localhost:3000"]]);
    expect(CLEAN_PAGE_THEME.css).toBe(DEFAULT_THEME_CSS);
  });

  it("is the subdomain's published brand without a session (the user's answer 6), and the session tenant's with one", async () => {
    host.value = "acme-corp.localhost:3000";
    getLoginBrand.mockResolvedValue({ tenantName: "Acme", presetId: "soft", logoLight: null, logoDark: null, background: null, favicon: null, theme: NO_THEME });
    getClaims.mockResolvedValueOnce(null);
    expect(await getPageTheme()).toEqual({ presetId: "soft", css: themeCss(PRESETS.soft), favicon: null, glassVariant: null });
    expect(getLoginBrand).toHaveBeenCalledWith("acme-corp.localhost:3000");
    // With a session, the session's tenant decides, never the host's brand.
    getLoginBrand.mockClear();
    getClaims.mockResolvedValueOnce({ tenantId: TENANT });
    getTenantTheme.mockResolvedValueOnce(null);
    expect(await getPageTheme()).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    expect(getLoginBrand).not.toHaveBeenCalled();
    expect(safeError).not.toHaveBeenCalled();
  });

  it("is Clean, reported, when the brand's preset fails themeCss", async () => {
    host.value = "acme-corp.localhost:3000";
    getLoginBrand.mockResolvedValue({ tenantName: "Acme", presetId: BROKEN, logoLight: null, logoDark: null, background: null, favicon: null, theme: NO_THEME });
    getClaims.mockResolvedValueOnce(null);
    expect(await getPageTheme()).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, favicon: null, glassVariant: null });
    expect(safeError).toHaveBeenCalledWith("theme.invalid", expect.any(ThemeValueError));
  });

  it("carries the published favicon: by /api/brand with a session, by /login/brand without one (PR 7e-2a)", async () => {
    const FAVICON = "2f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e";
    getClaims.mockResolvedValueOnce({ tenantId: TENANT });
    getTenantTheme.mockResolvedValueOnce({ ...stored("soft"), favicon: { fileId: FAVICON.toUpperCase(), sha256: "c".repeat(64) } });
    expect(await getPageTheme()).toEqual({ presetId: "soft", css: themeCss(PRESETS.soft), favicon: `/api/brand/${FAVICON}/${"c".repeat(64)}`, glassVariant: null });
    expect(safeError).not.toHaveBeenCalled();
    // A hash that is not as stored_files keeps it gives no link at all, and is reported once.
    getClaims.mockResolvedValueOnce({ tenantId: TENANT });
    getTenantTheme.mockResolvedValueOnce({ ...stored("soft"), favicon: { fileId: FAVICON, sha256: "C".repeat(64) } });
    expect(await getPageTheme()).toEqual({ presetId: "soft", css: themeCss(PRESETS.soft), favicon: null, glassVariant: null });
    expect(safeError).toHaveBeenCalledTimes(1);
    expect(safeError).toHaveBeenCalledWith("theme.favicon", new Error("the published favicon's id or hash is out of shape"));
    safeError.mockClear();
    host.value = "acme-corp.localhost:3000";
    const path = `/login/brand/${FAVICON}/${"c".repeat(64)}`;
    getLoginBrand.mockResolvedValue({ tenantName: "Acme", presetId: "soft", logoLight: null, logoDark: null, background: null, favicon: path, theme: NO_THEME });
    getClaims.mockResolvedValueOnce(null);
    expect(await getPageTheme()).toEqual({ presetId: "soft", css: themeCss(PRESETS.soft), favicon: path, glassVariant: null });
    expect(safeError).not.toHaveBeenCalled();
  });

  it.each(["soft", "glass", "editorial", "bento"] as const)("is the session tenant's published preset: %s", async (id) => {
    getClaims.mockResolvedValueOnce({ tenantId: TENANT });
    getTenantTheme.mockResolvedValueOnce(stored(id));
    expect(await getPageTheme()).toEqual({ presetId: id, css: themeCss(PRESETS[id]), favicon: null, glassVariant: null });
    expect(getTenantTheme).toHaveBeenCalledWith(TENANT);
    expect(safeError).not.toHaveBeenCalled();
  });

  it.each(["panel", "cards", "intense"] as const)("carries the published variant of Glass, and its own CSS only with «Intenso»: %s (PR 7f-3)", async (glassVariant) => {
    // «Intenso» last read first: what one variant left in the process's cache is not another's.
    for (const variant of ["intense", glassVariant] as const) {
      getTenantTheme.mockResolvedValueOnce(stored("glass", { glassVariant: variant }));
      const theme = await tenantPageTheme(TENANT);
      expect(theme).toEqual({ presetId: "glass", css: themeCss(withGlassVariant(PRESETS.glass, variant)), favicon: null, glassVariant: variant });
      expect(theme.css === themeCss(PRESETS.glass), variant).toBe(variant !== "intense");
    }
    expect(safeError).not.toHaveBeenCalled();
  });

  it("leaves out, with «Intenso», a stored primary that only the other variants take, and reports it (PR 7f-3)", async () => {
    getTenantTheme.mockResolvedValueOnce(stored("glass", { primary: "#dc2626", glassVariant: "cards" }));
    expect((await tenantPageTheme(TENANT)).css).toContain("--theme-accent:#dc2626;");
    expect(safeError).not.toHaveBeenCalled();
    getTenantTheme.mockResolvedValueOnce(stored("glass", { primary: "#dc2626", glassVariant: "intense" }));
    expect(await tenantPageTheme(TENANT)).toEqual({ presetId: "glass", css: themeCss(withGlassVariant(PRESETS.glass, "intense")), favicon: null, glassVariant: "intense" });
    expect(safeError).toHaveBeenCalledWith("theme.brand_dropped", expect.objectContaining({ message: expect.stringContaining("primary") }));
  });

  it.each(["neon", "", "Panel", "toString", 1])("is Clean for a stored variant outside the list (%j), reported (PR 7f-3)", async (glassVariant) => {
    getTenantTheme.mockResolvedValueOnce(stored("glass", { glassVariant }));
    expect(await tenantPageTheme(TENANT)).toBe(CLEAN_PAGE_THEME);
    expect(safeError).toHaveBeenCalledWith("theme.invalid", expect.any(ZodError));
  });

  it("gives the login of a company with Glass the preset's own colors and no variant (PR 7f-3, the user's answer 6)", async () => {
    host.value = "acme-corp.localhost:3000";
    getLoginBrand.mockResolvedValue({ tenantName: "Acme", presetId: "glass", logoLight: null, logoDark: null, background: null, favicon: null, theme: NO_THEME });
    getClaims.mockResolvedValueOnce(null);
    expect(await getPageTheme()).toEqual({ presetId: "glass", css: themeCss(PRESETS.glass), favicon: null, glassVariant: null });
  });

  it("is Clean when nothing is published, with nothing to report", async () => {
    getTenantTheme.mockResolvedValueOnce(null);
    expect(await tenantPageTheme(TENANT)).toBe(CLEAN_PAGE_THEME);
    expect(safeError).not.toHaveBeenCalled();
  });

  it.each([["neon"], [""], ["Clean"], ["toString"], [42], [{ id: "soft" }]])("is Clean for a stored id outside the list (%j), reported", async (raw) => {
    getTenantTheme.mockResolvedValueOnce(stored(raw));
    expect(await tenantPageTheme(TENANT)).toBe(CLEAN_PAGE_THEME);
    expect(safeError).toHaveBeenCalledTimes(1);
    expect(safeError).toHaveBeenCalledWith("theme.invalid", expect.any(ZodError));
  });

  it("is Clean when themeCss refuses a value (ThemeValueError), reported", async () => {
    getTenantTheme.mockResolvedValueOnce(stored(BROKEN));
    expect(await tenantPageTheme(TENANT)).toBe(CLEAN_PAGE_THEME);
    expect(safeError).toHaveBeenCalledWith("theme.invalid", expect.any(ThemeValueError));
  });

  it("is Clean when the read fails, reported", async () => {
    const failure = new Error("connection refused");
    getTenantTheme.mockRejectedValueOnce(failure);
    expect(await tenantPageTheme(TENANT)).toBe(CLEAN_PAGE_THEME);
    expect(safeError).toHaveBeenCalledWith("theme.read", failure);
  });

  it("renders the published brand: the colors and the font on the preset (PR 7d, answers 3 and 5)", async () => {
    const brand = { primary: "#0f766e", secondary: "#1f2a44", font: "atkinson-hyperlegible" } as const;
    getClaims.mockResolvedValueOnce({ tenantId: TENANT });
    getTenantTheme.mockResolvedValueOnce(stored("editorial", brand));
    const theme = await getPageTheme();
    expect(theme).toEqual({ presetId: "editorial", css: themeCss(brandedPreset(PRESETS.editorial, brand)), favicon: null, glassVariant: null });
    expect(theme.css).toContain("--theme-accent:#0f766e;");
    expect(theme.css).toContain("--theme-header:#1f2a44;");
    expect(theme.css).toContain("--font-atkinson-hyperlegible");
    expect(theme.css).not.toContain("--theme-font-heading");
    expect(safeError).not.toHaveBeenCalled();
  });

  it.each([
    [{ primary: "#ffffff" }, "primary"],
    [{ primary: "#1D4ED8" }, "primary"],
    [{ secondary: "navy" }, "secondary"],
    [{ font: "source-serif-4" }, "font"],
    [{ font: "comic" }, "font"],
  ])("leaves out a brand value it cannot use (%j), keeps the rest, and reports it", async (bad, role) => {
    const good = { primary: "#0f766e", secondary: "#1f2a44", font: "inter" } as const;
    getTenantTheme.mockResolvedValueOnce(stored("soft", { ...good, ...bad }));
    const kept = { ...good, [role]: null };
    expect(await tenantPageTheme(TENANT)).toEqual({ presetId: "soft", css: themeCss(brandedPreset(PRESETS.soft, kept)), favicon: null, glassVariant: null });
    expect(safeError).toHaveBeenCalledTimes(1);
    expect(safeError).toHaveBeenCalledWith("theme.brand_dropped", expect.objectContaining({ message: expect.stringContaining(role) }));
    // The same stored values again: the same page from the process's cache, not reported on every page.
    getTenantTheme.mockResolvedValueOnce(stored("soft", { ...good, ...bad }));
    expect(await tenantPageTheme(TENANT)).toEqual({ presetId: "soft", css: themeCss(brandedPreset(PRESETS.soft, kept)), favicon: null, glassVariant: null });
    expect(safeError).toHaveBeenCalledTimes(1);
  });

  it("checks the preset's fonts against the closed list before themeCss (ZodError, not ThemeValueError)", async () => {
    // pageThemeOf builds each preset's CSS once and only after it passes; this file has not built Clean's yet.
    const clean = PRESETS.clean as { font: string; headingFont?: string };
    const font = clean.font;
    try {
      clean.font = "comic-sans";
      await expect(pageThemeOf(stored("clean"))).rejects.toThrow(ZodError);
      clean.font = font;
      clean.headingFont = "papyrus";
      await expect(pageThemeOf(stored("clean"))).rejects.toThrow(ZodError);
    } finally {
      clean.font = font;
      delete clean.headingFont;
    }
    expect(await pageThemeOf(stored("clean"))).toEqual({ presetId: "clean", css: DEFAULT_THEME_CSS, glassVariant: null });
  });
});
