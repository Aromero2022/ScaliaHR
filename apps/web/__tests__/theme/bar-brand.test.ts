import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18 (PR 7e-2a): the bar's brand from the published version. None without a published version or a logo; the
 * name and the logos' paths and sizes with one; and Scalia's bar, reported with the request id, when the read fails
 * or a value is not as stored_files keeps it.
 */

vi.mock("server-only", () => ({}));
const getTenantTheme = vi.fn();
vi.mock("@/lib/theme/get-tenant-theme", () => ({ getTenantTheme: (id: string) => getTenantTheme(id) }));
const safeError = vi.fn(async (_event: string, _error: unknown) => "msg");
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (event: string, error: unknown) => safeError(event, error) }));

const { getBarBrand } = await import("@/lib/theme/bar-brand");

const TENANT = "11111111-1111-1111-1111-111111111111";
const LIGHT = { fileId: "0F6C3A52-1B7E-4C2D-9A4F-6D1E2B3C4D5E", sha256: "a".repeat(64), width: 480, height: 120 };
const DARK = { fileId: "1f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e", sha256: "b".repeat(64), width: 300, height: 100 };
const theme = (logos: { logoLight?: unknown; logoDark?: unknown; tenantName?: string }) => ({
  presetId: "soft",
  primary: null,
  secondary: null,
  font: null,
  tenantName: "Acme Corp",
  logoLight: null,
  logoDark: null,
  favicon: null,
  ...logos,
});

beforeEach(() => {
  getTenantTheme.mockReset();
  safeError.mockClear();
});

describe("getBarBrand (D18, PR 7e-2a)", () => {
  it("is null without a published version or without a logo, and reports nothing", async () => {
    getTenantTheme.mockResolvedValueOnce(null);
    expect(await getBarBrand(TENANT)).toBeNull();
    getTenantTheme.mockResolvedValueOnce(theme({}));
    expect(await getBarBrand(TENANT)).toBeNull();
    expect(getTenantTheme.mock.calls).toEqual([[TENANT], [TENANT]]);
    expect(safeError).not.toHaveBeenCalled();
  });

  it("gives the company's name and each logo's /api/brand path and size", async () => {
    getTenantTheme.mockResolvedValueOnce(theme({ logoLight: LIGHT, logoDark: DARK }));
    expect(await getBarBrand(TENANT)).toEqual({
      name: "Acme Corp",
      light: { src: `/api/brand/${LIGHT.fileId.toLowerCase()}/${LIGHT.sha256}`, width: 480, height: 120 },
      dark: { src: `/api/brand/${DARK.fileId}/${DARK.sha256}`, width: 300, height: 100 },
    });
    getTenantTheme.mockResolvedValueOnce(theme({ logoDark: DARK }));
    expect(await getBarBrand(TENANT)).toEqual({ name: "Acme Corp", light: null, dark: { src: `/api/brand/${DARK.fileId}/${DARK.sha256}`, width: 300, height: 100 } });
  });

  it("keeps Scalia's bar, reported, when the read fails or a value is not as stored", async () => {
    const failure = new Error("database down");
    getTenantTheme.mockRejectedValueOnce(failure);
    expect(await getBarBrand(TENANT)).toBeNull();
    for (const bad of [
      theme({ logoLight: { ...LIGHT, sha256: "A".repeat(64) } }),
      theme({ logoLight: { ...LIGHT, fileId: "not-a-uuid" } }),
      theme({ logoDark: { ...DARK, width: 0 } }),
      theme({ logoDark: { ...DARK, height: 2001 } }),
      theme({ logoDark: DARK, tenantName: "" }),
    ]) {
      getTenantTheme.mockResolvedValueOnce(bad);
      expect(await getBarBrand(TENANT)).toBeNull();
    }
    expect(safeError).toHaveBeenCalledTimes(6);
    expect(safeError.mock.calls.every(([event]) => event === "theme.bar_brand")).toBe(true);
    expect(safeError.mock.calls[0]).toEqual(["theme.bar_brand", failure]);
  });
});
