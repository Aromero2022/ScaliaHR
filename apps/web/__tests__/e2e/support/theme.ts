// D18, PR 7b: puts a preset on a page of the production image. The e2e
// replaces the theme's <style> (DEFAULT_THEME_CSS on a company without a
// published theme) with themeCss(preset), the function the layout calls. The
// app and its CSP stay as they are: 'unsafe-inline' already covers the <style>
// the test edits. PR 7c: expectServerTheme checks the theme the server itself
// rendered for a company's published version. PR 7d: with its brand values.
import { expect, type Page } from "@playwright/test";
import { DEFAULT_THEME_CSS, themeAttributes } from "../../../src/lib/theme";
import { NO_BRAND, brandedPreset, type Brand } from "../../../src/lib/theme/brand";
import { themeCss } from "../../../src/lib/theme/css";
import { DEFAULT_GLASS_VARIANT, paintedColors, withGlassVariant, type GlassVariant } from "../../../src/lib/theme/glass-variant";
import { deriveHighContrast } from "../../../src/lib/theme/high-contrast";
import { PRESETS } from "../../../src/lib/theme/presets";
import { PRESET_IDS, type ColorSet, type PresetId, type ThemePreset } from "../../../src/lib/theme/tokens";
import { expectNoWcagViolations } from "./axe";

/** Light and dark, each also with prefers-contrast: more (data-contrast="auto" follows it). */
export const MODES = [
  { name: "claro", colorScheme: "light", contrast: "no-preference" },
  { name: "oscuro", colorScheme: "dark", contrast: "no-preference" },
  { name: "alto contraste claro", colorScheme: "light", contrast: "more" },
  { name: "alto contraste oscuro", colorScheme: "dark", contrast: "more" },
] as const;
export type Mode = (typeof MODES)[number];

/**
 * PR 7d-2: the colors a mode must leave on <html>: the preset's own set, or the high-contrast set derived from it.
 * PR 7f-3: Glass in «Intenso» (withGlassVariant) paints its corrected colors; high contrast does not change with it.
 */
export function expectedColors(preset: ThemePreset, mode: Mode): ColorSet {
  const scheme = mode.colorScheme === "dark" ? "dark" : "light";
  return mode.contrast === "more" ? deriveHighContrast(preset[scheme].colors, preset.contrastOverrides?.[scheme]) : paintedColors(preset, scheme);
}

/** The --theme-fg a mode must leave on <html>: proof that its block of the CSS applies. */
export function expectedFg(preset: ThemePreset, mode: Mode): string {
  return expectedColors(preset, mode).fg;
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
 * <style>, the layout's (data-theme-style), with the default theme's text or
 * with a preset this helper put there before, and no other <style> with either.
 * PR 7f-3: Glass takes one of its variants, as the layout does: its name on
 * <html data-glass-variant> and, in «Intenso», its colors. No other preset has the attribute.
 */
export async function applyPreset(page: Page, preset: ThemePreset, glassVariant: GlassVariant = DEFAULT_GLASS_VARIANT): Promise<void> {
  const variant = themeAttributes(preset.id, preset.id === "glass" ? glassVariant : null)["data-glass-variant"] ?? null;
  const swapped = await page.evaluate(
    ({ known, css, id, variant }) => {
      const all = [...document.querySelectorAll("style")].filter((s) => s.dataset.e2ePreset !== undefined || s.textContent === known);
      const styles = all.filter((s) => s.parentElement === document.head && s.dataset.themeStyle !== undefined);
      if (styles.length !== 1 || all.length !== 1) return -all.length;
      styles[0].textContent = css;
      styles[0].dataset.e2ePreset = id;
      document.documentElement.setAttribute("data-preset", id);
      if (variant === null) document.documentElement.removeAttribute("data-glass-variant");
      else document.documentElement.setAttribute("data-glass-variant", variant);
      return 1;
    },
    { known: DEFAULT_THEME_CSS, css: themeCss(withGlassVariant(preset, glassVariant)), id: preset.id, variant },
  );
  expect(swapped, "the page holds the default theme's <style> once").toBe(1);
  await settle(page);
}

/**
 * Emulates the mode's color scheme and contrast, then checks the variant that applies: --theme-fg, and since
 * PR 7d-2 also --theme-canvas and --theme-focus, so two presets or modes that share a text color cannot pass for
 * each other.
 */
export async function setMode(page: Page, preset: ThemePreset, mode: Mode): Promise<void> {
  await page.emulateMedia({ colorScheme: mode.colorScheme, contrast: mode.contrast });
  await settle(page);
  await expectPainted(page, preset, mode);
  const media = await page.evaluate(() => [matchMedia("(prefers-color-scheme: dark)").matches, matchMedia("(prefers-contrast: more)").matches]);
  expect(media, `${preset.id} ${mode.name}: emulated media`).toEqual([mode.colorScheme === "dark", mode.contrast === "more"]);
}

/** The page paints the preset in this mode, whatever the media are: the person's own choice may be the reason (PR 7h-1). */
export async function expectPainted(page: Page, preset: ThemePreset, mode: Mode): Promise<void> {
  const colors = expectedColors(preset, mode);
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const s = getComputedStyle(document.documentElement);
          return { fg: s.getPropertyValue("--theme-fg").trim(), canvas: s.getPropertyValue("--theme-canvas").trim(), focus: s.getPropertyValue("--theme-focus").trim() };
        }),
      { message: `${preset.id} ${mode.name}: --theme-fg, --theme-canvas and --theme-focus` },
    )
    .toEqual({ fg: expectedFg(preset, mode), canvas: colors.canvas, focus: colors.focus });
}

/**
 * PR 7d-2 (the user's answer 11): axe on the page as it stands (a dialog open, a field with its error), in the 6
 * presets × 4 modes, swapping the theme's CSS in place as theme-presets.spec.ts does. `state` runs before every
 * scan and proves the page still shows what is scanned, so a swap that closed the dialog or cleared the error
 * cannot pass as a clean scan of it. When every scan passes, it leaves the page in Clean, light, as the server
 * sent it (DEFAULT_THEME_CSS is themeCss of Clean).
 */
export async function axeEveryPreset(page: Page, where: string, state: () => Promise<void>): Promise<void> {
  for (const id of PRESET_IDS) {
    const preset = PRESETS[id];
    await applyPreset(page, preset);
    for (const mode of MODES) {
      await setMode(page, preset, mode);
      await state();
      await expectNoWcagViolations(page, `${where}: preset ${id} (${mode.name})`);
    }
  }
  await applyPreset(page, PRESETS.clean);
  await setMode(page, PRESETS.clean, MODES[0]);
}

/**
 * The page holds the theme the server rendered for the preset: <html data-preset="id"> and exactly one theme
 * <style> (data-theme-style), whose text is themeCss of that preset. Polls: another web process may serve the
 * previous version for up to 60 s (get-tenant-theme.ts). PR 7d: with `brand`, themeCss of the preset with it
 * (brandedPreset); without one, the preset alone, as before. PR 7f-3: Glass names its variant on
 * <html data-glass-variant>, «Panel» unless another is given, and no other preset has the attribute; null for a page
 * without the layer (the login), which names none and keeps Glass's own colors.
 */
export async function expectServerTheme(
  page: Page,
  id: PresetId,
  brand: Brand = NO_BRAND,
  timeout = 5_000,
  glassVariant: GlassVariant | null = DEFAULT_GLASS_VARIANT,
): Promise<void> {
  const themed = withGlassVariant(brandedPreset(PRESETS[id], brand), glassVariant ?? DEFAULT_GLASS_VARIANT);
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const styles = [...document.querySelectorAll("style[data-theme-style]")];
          const { preset, glassVariant } = document.documentElement.dataset;
          return { preset: preset ?? null, variant: glassVariant ?? null, count: styles.length, css: styles[0]?.textContent ?? null };
        }),
      { message: `the server's theme is ${id}`, timeout },
    )
    .toEqual({ preset: id, variant: id === "glass" ? glassVariant : null, count: 1, css: themeCss(themed) });
}
