import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * D18, D40 (PR 7h-1): the screen «Apariencia». Preferences that could not be
 * used show the error with its request id, and no form that would save over
 * them; «Reducir transparencia» is offered only while Glass is published.
 */
const getCurrentUser = vi.fn();
const getDisplayPreferences = vi.fn();
const getPageTheme = vi.fn();
vi.mock("next/headers", () => ({ headers: vi.fn(async () => new Map([["x-request-id", "req-appearance"]])) }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/supabase/claims", () => ({ requireAuth: vi.fn() }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: () => getCurrentUser(), getDisplayPreferences: () => getDisplayPreferences() }));
vi.mock("@/lib/theme/page-theme", () => ({ getPageTheme: () => getPageTheme() }));
vi.mock("@/app/(protected)/profile/appearance/actions", () => ({ saveMyDisplayPreferences: vi.fn() }));

import AppearancePage from "@/app/(protected)/profile/appearance/page";
import { messages } from "@/lib/i18n/es-MX";
import { DEFAULT_DISPLAY_PREFERENCES } from "@/lib/preferences/display";
import { PRESET_IDS } from "@/lib/theme/tokens";

const t = messages.appearance;
const show = async () => renderToStaticMarkup(await AppearancePage());

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  getCurrentUser.mockResolvedValue({ id: "u1", tenant_id: "t1", position_id: null });
  getDisplayPreferences.mockResolvedValue(DEFAULT_DISPLAY_PREFERENCES);
  getPageTheme.mockResolvedValue({ presetId: "clean" });
});

describe("AppearancePage", () => {
  it("preferences that could not be used: the error with its request id, and nothing to save with", async () => {
    getDisplayPreferences.mockResolvedValue(null);
    const html = await show();
    expect(html).toContain(t.loadError);
    expect(html).toContain("req-appearance");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<input");
    expect(html).not.toContain(t.save);
  });

  it.each(PRESET_IDS.filter((id) => id !== "glass"))("with %s it does not offer «Reducir transparencia»", async (presetId) => {
    getPageTheme.mockResolvedValue({ presetId });
    const html = await show();
    expect(html).toContain("<form");
    for (const field of ["theme", "contrast", "fontSize", "density", "motion"] as const) expect(html).toContain(t.fields[field].legend);
    expect(html).not.toContain(t.fields.transparency.legend);
  });

  it("with Glass it does", async () => {
    getPageTheme.mockResolvedValue({ presetId: "glass" });
    expect(await show()).toContain(t.fields.transparency.legend);
  });

  it("an account without an employee row goes to the login", async () => {
    getCurrentUser.mockResolvedValue(null);
    await expect(show()).rejects.toThrow("redirect /login");
  });
});
