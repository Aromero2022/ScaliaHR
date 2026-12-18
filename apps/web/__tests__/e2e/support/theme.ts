// D18, PR 7b: puts a preset on a page of the production image. The app renders
// Clean for every company until PR 7c, so the e2e replaces the theme's <style>
// (DEFAULT_THEME_CSS) with themeCss(preset), the same function the layout
// will call. The app and its CSP stay as they are: 'unsafe-inline' already
// covers the <style> the test edits.
import { expect, type Page } from "@playwright/test";
import { DEFAULT_THEME_CSS } from "../../../src/lib/theme";
import { themeCss } from "../../../src/lib/theme/css";
import { deriveHighContrast } from "../../../src/lib/theme/high-contrast";
import type { ThemePreset } from "../../../src/lib/theme/tokens";

/** Light and dark, each also with prefers-contrast: more (data-contrast="auto" follows it). */
export const MODES = [
  { name: "claro", colorScheme: "light", contrast: "no-preference" },
  { name: "oscuro", colorScheme: "dark", contrast: "no-preference" },
  { name: "alto contraste claro", colorScheme: "light", contrast: "more" },
  { name: "alto contraste oscuro", colorScheme: "dark", contrast: "more" },
] as const;
export type Mode = (typeof MODES)[number];

/** The --theme-fg a mode must leave on <html>: proof that its block of the CSS applies. */
export function expectedFg(preset: ThemePreset, mode: Mode): string {
  const scheme = mode.colorScheme === "dark" ? "dark" : "light";
  const colors = preset[scheme].colors;
  return mode.contrast === "more" ? deriveHighContrast(colors, preset.contrastOverrides?.[scheme]).fg : colors.fg;
}

/** Waits two frames, the color transitions under way (D40's motion tokens) and the fonts the page now needs. */
export async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => undefined)));
    await document.fonts.ready;
  });
}

/**
 * Replaces the theme's CSS with the preset's. The page must hold exactly one
 * <style> with the default theme's text, the one the layout renders, or with
 * a preset this helper put there before.
 */
export async function applyPreset(page: Page, preset: ThemePreset): Promise<void> {
  const swapped = await page.evaluate(
    ({ known, css, id }) => {
      const styles = [...document.head.querySelectorAll("style")].filter((s) => s.dataset.e2ePreset !== undefined || s.textContent === known);
      if (styles.length !== 1) return styles.length;
      styles[0].textContent = css;
      styles[0].dataset.e2ePreset = id;
      document.documentElement.setAttribute("data-preset", id);
      return 1;
    },
    { known: DEFAULT_THEME_CSS, css: themeCss(preset), id: preset.id },
  );
  expect(swapped, "the page holds the default theme's <style> once").toBe(1);
  await settle(page);
}

/** Emulates the mode's color scheme and contrast, then checks the variant that applies. */
export async function setMode(page: Page, preset: ThemePreset, mode: Mode): Promise<void> {
  await page.emulateMedia({ colorScheme: mode.colorScheme, contrast: mode.contrast });
  await settle(page);
  await expect
    .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--theme-fg").trim()), {
      message: `${preset.id} ${mode.name}: --theme-fg`,
    })
    .toBe(expectedFg(preset, mode));
  const media = await page.evaluate(() => [matchMedia("(prefers-color-scheme: dark)").matches, matchMedia("(prefers-contrast: more)").matches]);
  expect(media, `${preset.id} ${mode.name}: emulated media`).toEqual([mode.colorScheme === "dark", mode.contrast === "more"]);
}
