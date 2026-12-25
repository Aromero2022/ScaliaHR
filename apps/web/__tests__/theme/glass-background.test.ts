import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D18, D40 (PR 7f-2): the image behind Glass's layer, from the published version. Its /api/brand path only while
 * the published preset is Glass and the version has an image; null otherwise (the layer keeps the theme's
 * gradient), and null, reported with the request id, when the read fails or a value is not as stored_files keeps it.
 */

vi.mock("server-only", () => ({}));
const getTenantTheme = vi.fn();
vi.mock("@/lib/theme/get-tenant-theme", () => ({ getTenantTheme: (id: string) => getTenantTheme(id) }));
const safeError = vi.fn(async (_event: string, _error: unknown) => "msg");
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (event: string, error: unknown) => safeError(event, error) }));

const { getGlassBackground } = await import("@/lib/theme/glass-background");

const TENANT = "11111111-1111-1111-1111-111111111111";
const IMAGE = { fileId: "3F6C3A52-1B7E-4C2D-9A4F-6D1E2B3C4D5E", sha256: "d".repeat(64) };
const theme = (presetId: string, glassBackground: unknown = null) => ({
  presetId,
  primary: null,
  secondary: null,
  font: null,
  tenantName: "Acme Corp",
  logoLight: null,
  logoDark: null,
  favicon: null,
  glassBackground,
});

beforeEach(() => {
  getTenantTheme.mockReset();
  safeError.mockClear();
});

describe("getGlassBackground (D18, D40, PR 7f-2)", () => {
  it("gives the image's /api/brand path while the published preset is Glass", async () => {
    getTenantTheme.mockResolvedValueOnce(theme("glass", IMAGE));
    expect(await getGlassBackground(TENANT)).toBe(`/api/brand/${IMAGE.fileId.toLowerCase()}/${IMAGE.sha256}`);
    expect(getTenantTheme.mock.calls).toEqual([[TENANT]]);
    expect(safeError).not.toHaveBeenCalled();
  });

  it("is null without a published version, without an image, and with any other preset published, and reports nothing", async () => {
    getTenantTheme.mockResolvedValueOnce(null);
    expect(await getGlassBackground(TENANT)).toBeNull();
    getTenantTheme.mockResolvedValueOnce(theme("glass"));
    expect(await getGlassBackground(TENANT)).toBeNull();
    // tenant_theme() gives no image with another preset; were one to arrive (an entry of a cache, say), it is not used.
    for (const presetId of ["clean", "soft", "midnight", "editorial", "bento"]) {
      getTenantTheme.mockResolvedValueOnce(theme(presetId, IMAGE));
      expect(await getGlassBackground(TENANT), presetId).toBeNull();
    }
    expect(safeError).not.toHaveBeenCalled();
  });

  it("keeps the gradient, reported, when the read fails or the id or the hash is not as stored", async () => {
    const failure = new Error("database down");
    getTenantTheme.mockRejectedValueOnce(failure);
    expect(await getGlassBackground(TENANT)).toBeNull();
    expect(safeError).toHaveBeenLastCalledWith("theme.glass_background", failure);

    for (const bad of [
      { fileId: "not-a-uuid", sha256: IMAGE.sha256 },
      { fileId: IMAGE.fileId, sha256: "D".repeat(64) },
      { fileId: IMAGE.fileId, sha256: `${"d".repeat(63)}"` },
      { fileId: `${IMAGE.fileId}/../x`, sha256: IMAGE.sha256 },
    ]) {
      safeError.mockClear();
      getTenantTheme.mockResolvedValueOnce(theme("glass", bad));
      expect(await getGlassBackground(TENANT), JSON.stringify(bad)).toBeNull();
      expect(safeError).toHaveBeenCalledTimes(1);
      expect(safeError.mock.calls[0]?.[0]).toBe("theme.glass_background");
    }
  });
});
