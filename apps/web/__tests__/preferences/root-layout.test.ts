import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DisplayPreferences } from "@/lib/preferences/display";

/**
 * D18, D40 (PR 7h-1): the person's preferences reach the first paint from the
 * server: <html> already carries them, and no script changes it afterwards
 * (D40's boot script is gone), so there is no flash and the CSP stays as it is.
 */
const getDisplayPreferences = vi.hoisted(() => vi.fn());
const getPageTheme = vi.hoisted(() => vi.fn());
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("@/app/fonts", () => ({ FONT_VARIABLES: "fonts" }));
vi.mock("@/app/globals.css", () => ({}));
vi.mock("@/lib/auth/current-user", () => ({ getDisplayPreferences }));
vi.mock("@/lib/theme/page-theme", () => ({ getPageTheme }));

import RootLayout from "@/app/layout";
import { CONTRAST_MODES, THEME_MODES } from "@/lib/theme/tokens";
import { DEFAULT_DISPLAY_PREFERENCES, DENSITIES, displayAttributes, FONT_SIZES, REDUCE_MODES } from "@/lib/preferences/display";

const SRC = path.resolve(__dirname, "../../src");

/** The attributes of <html> in the server's HTML, without lang and class. */
async function htmlAttributes(preferences: DisplayPreferences | null): Promise<Record<string, string>> {
  getDisplayPreferences.mockResolvedValue(preferences);
  const html = renderToStaticMarkup(await RootLayout({ children: createElement("p", null, "contenido") }));
  const tag = /^<html([^>]*)>/.exec(html)![1];
  return Object.fromEntries([...tag.matchAll(/ (data-[a-z-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
}

beforeEach(() => {
  vi.clearAllMocks();
  getPageTheme.mockResolvedValue({ presetId: "glass", css: ":root{}", favicon: null, glassVariant: "cards" });
});

const PRESET = { "data-preset": "glass", "data-glass-variant": "cards" };

describe("<html> as the server sends it (D18, D40)", () => {
  it("carries every combination of the person's choices, beside the company's preset", async () => {
    for (const theme of THEME_MODES) {
      for (const contrast of CONTRAST_MODES) {
        for (const motion of REDUCE_MODES) {
          for (const transparency of REDUCE_MODES) {
            for (const fontSize of FONT_SIZES) {
              for (const density of DENSITIES) {
                expect(await htmlAttributes({ theme, contrast, motion, transparency, fontSize, density })).toEqual({
                  ...PRESET,
                  "data-theme": theme,
                  "data-contrast": contrast,
                  ...(motion === "reduce" ? { "data-motion": "reduce" } : {}),
                  ...(transparency === "reduce" ? { "data-transparency": "reduce" } : {}),
                  // PR 7h-2: named only when they are not today's 100 % and paddings.
                  ...(fontSize === "normal" ? {} : { "data-font-size": fontSize }),
                  ...(density === "comfortable" ? {} : { "data-density": density }),
                });
              }
            }
          }
        }
      }
    }
  });

  it("leaves no preference out: each one, chosen alone, changes <html>", () => {
    const other: DisplayPreferences = { theme: "dark", contrast: "more", motion: "reduce", transparency: "reduce", fontSize: "large", density: "compact" };
    const defaults = displayAttributes(DEFAULT_DISPLAY_PREFERENCES);
    for (const key of Object.keys(DEFAULT_DISPLAY_PREFERENCES)) {
      expect(displayAttributes({ ...DEFAULT_DISPLAY_PREFERENCES, [key]: other[key as keyof DisplayPreferences] }), key).not.toEqual(defaults);
    }
  });

  it("follows the device by default, and when the preferences could not be read", async () => {
    const device = { ...PRESET, "data-theme": "system", "data-contrast": "auto" };
    expect(await htmlAttributes(DEFAULT_DISPLAY_PREFERENCES)).toEqual(device);
    expect(await htmlAttributes(null)).toEqual(device);
  });

  it("offers no value that turns off what the device asks for", () => {
    expect(REDUCE_MODES).toEqual(["system", "reduce"]);
    expect(CONTRAST_MODES).toEqual(["auto", "more"]);
    // The user's answers of 2026-12-27: no «Pequeña», and two densities.
    expect(FONT_SIZES).toEqual(["normal", "large", "extra_large"]);
    expect(DENSITIES).toEqual(["comfortable", "compact"]);
    expect(displayAttributes(DEFAULT_DISPLAY_PREFERENCES)).toEqual({ "data-theme": "system", "data-contrast": "auto" });
  });
});

describe("no script decides the theme (D29, D40)", () => {
  it("the root layout has no script and hides no difference from React", () => {
    const layout = readFileSync(path.join(SRC, "app/layout.tsx"), "utf-8").replace(/\/\/.*$|\{\/\*[\s\S]*?\*\/\}/gm, "");
    expect(layout).not.toMatch(/<script|dangerouslySetInnerHTML|suppressHydrationWarning|nonce/i);
    expect(layout).toContain("{...displayAttributes(preferences)}");
  });

  it("nothing in the app writes those attributes or keeps them in the browser", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf-8" }).filter((f) => /\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThan(200);
    const writes = files.filter((f) => {
      const source = readFileSync(path.join(SRC, f), "utf-8");
      return /scalia\.(theme|contrast)|documentElement\.(setAttribute|toggleAttribute|removeAttribute|dataset)/.test(source);
    });
    expect(writes).toEqual([]);
  });
});
