// D18, PR 7d-2 (the user's answer 10 of 2026-12-19): the focus ring of every
// preset, measured in the browser, in light, dark and both high-contrast
// variants, at 360 and 1280 px. The page is loaded once per width and the
// presets are swapped in place (support/theme.ts). Tab collects the page's
// focus order once; each element is then focused again for every preset and
// mode, and the ring it really draws is read from the page:
// - it is there and is the token: a solid outline of 2 px or more, not drawn
//   inward, in the preset's focus color, or, on a field that draws no outline,
//   a ring of box-shadow and four borders in that color, 2 px or more with the
//   border (field.tsx: a 1 px border and a 1 px ring);
// - on the header bar (inside [data-app-header], the ⌘K dialog excepted) it
//   is the bar's text color, on-header (the user's precision of 2026-12-19);
//   and those two tokens are the preset's for that mode, also with a dark
//   brand header;
// - it reaches 3:1 on what is really behind it: the colors under three points
//   of each side of the ring (a quarter, half and three quarters along it),
//   from document.elementsFromPoint, blended down to the first opaque layer.
//   A point it cannot read (a background image, a color it cannot parse, no
//   opaque layer, a ring drawn over the element itself) is a miss, and so is
//   a ring with no point inside the window. The ::backdrop of a modal dialog
//   is not an element, so a point outside the dialog's box reads the page
//   under it; the ⌘K dialog's controls sit inside its box. elementsFromPoint
//   skips layers with pointer-events: none, and a layer's opacity is not
//   read, only the alpha of its background color.
// Each preset also runs with a navy brand header in light and dark. In high
// contrast the header gives way to the surface (high-contrast.ts), so the
// brand changes nothing there. The ⌘K dialog is opened once per width: each
// opening spends a read token (listMyPending), and the presets swap with it
// open. Motion is reduced, so the color read is the final one and no
// transition runs (D40's durations drop to 0). Every miss is collected first,
// so one run reports all of them. The focus order is collected once per width
// in Clean light; a stop a later preset or mode hid would no longer match
// :focus-visible, which is a miss.
import { expect, test, type Page } from "@playwright/test";
import { NO_BRAND, brandedPreset, secondarySuggestions, type Brand } from "../../src/lib/theme/brand";
import { contrastRatio } from "../../src/lib/theme/contrast";
import { PRESETS } from "../../src/lib/theme/presets";
import { PRESET_IDS, type PresetId } from "../../src/lib/theme/tokens";
import { storageStatePath } from "./support/env";
import { HEIGHTS, openProtected, watchPage } from "./support/pages";
import { MODES, applyPreset, expectedColors, setMode, type Mode } from "./support/theme";

/** WCAG 2.2 (1.4.11): a focus indicator needs 3:1 against the colors next to it. */
const RING_MIN = 3;
/** More Tab presses than the page's whole focus order; reaching it fails the test. */
const MAX_STOPS = 80;
const navy = secondarySuggestions()[0];
if (!navy) throw new Error("brand.ts offers no secondary suggestion for the navy header");
const NAVY: Brand = { primary: null, secondary: navy.hex, font: null };
const CONTRAST_MODES = MODES.filter((m) => m.contrast === "no-preference");

interface Variant {
  id: PresetId;
  brand: Brand;
  label: string;
  modes: readonly Mode[];
}
/** Every preset in its 4 modes, and with the navy header in light and dark. */
const VARIANTS: Variant[] = PRESET_IDS.flatMap((id) => [
  { id, brand: NO_BRAND, label: id, modes: MODES },
  { id, brand: NAVY, label: `${id} con encabezado de marca`, modes: CONTRAST_MODES },
]);

declare global {
  interface Window {
    /** The focus order collectStops() found, kept on the page for measureStops(). */
    __e2eStops?: HTMLElement[];
  }
}

/** The tokens a ring must be: the preset's focus, or on-header on the bar. */
interface FocusTokens {
  focus: string;
  onHeader: string;
}

/** #rrggbb, or null when the color is not an opaque sRGB color this test can read. */
type Hex = string | null;

/** What draws the focus: an outline, or, on a field drawn with outline-none, a box-shadow ring and its four borders. */
type Indicator =
  | { kind: "outline"; style: string; width: number; offset: number; color: Hex }
  | { kind: "ring"; spread: number; thickness: number; color: Hex; borders: [Hex, Hex, Hex, Hex] }
  | { kind: "none" };

/** The color under one point of the ring, or why it could not be read. */
type Sample = { hex: string } | { unreadable: string };

/** What the page says about one focused element; judged in Node with contrast.ts. */
interface Measured {
  label: string;
  /** On the header bar and outside any dialog: the ring must be on-header. */
  onHeader: boolean;
  inDialog: boolean;
  focusVisible: boolean;
  indicator: Indicator;
  /** The points of the ring that fall inside the window. */
  behind: Sample[];
}

/**
 * Presses Tab until focus leaves the page or comes back to a stop already seen, and keeps the stops on window.
 * `closed` is false when MAX_STOPS presses were not enough.
 */
async function collectStops(page: Page, startWithFocused: boolean): Promise<{ count: number; closed: boolean }> {
  await page.evaluate((keep) => {
    const active = document.activeElement;
    window.__e2eStops = keep && active instanceof HTMLElement && active !== document.body ? [active] : [];
  }, startWithFocused);
  for (let i = 0; i < MAX_STOPS; i++) {
    await page.keyboard.press("Tab");
    const done = await page.evaluate(() => {
      const stops = window.__e2eStops ?? [];
      const el = document.activeElement;
      if (!(el instanceof HTMLElement) || el === document.body || stops.includes(el)) return true;
      stops.push(el);
      return false;
    });
    if (done) return { count: await page.evaluate(() => window.__e2eStops?.length ?? 0), closed: true };
  }
  return { count: await page.evaluate(() => window.__e2eStops?.length ?? 0), closed: false };
}

/** Focuses every collected stop again and reads its indicator and what lies behind it. */
function measureStops(page: Page): Promise<Measured[]> {
  return page.evaluate(() => {
    const stops = window.__e2eStops;
    if (!stops) throw new Error("collectStops() did not run on this page");
    const parse = (c: string): [number, number, number, number] | null => {
      let m = /^rgba?\((\d+(?:\.\d+)?), (\d+(?:\.\d+)?), (\d+(?:\.\d+)?)(?:, (\d+(?:\.\d+)?))?\)$/.exec(c);
      if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      m = /^color\(srgb (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)(?: \/ (\d+(?:\.\d+)?))?\)$/.exec(c);
      if (m) return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255, m[4] === undefined ? 1 : Number(m[4])];
      return null;
    };
    const hex = (rgb: number[]) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
    /** An indicator's own color: only an opaque one is the token. */
    const opaque = (c: string): string | null => {
      const p = parse(c);
      return p && p[3] === 1 ? hex(p.slice(0, 3)) : null;
    };
    /** The color under (x, y) without `el`: the layers from the top down to the first opaque one, blended. */
    const behindAt = (el: Element, x: number, y: number): { hex: string } | { unreadable: string } => {
      const layers: [number, number, number, number][] = [];
      for (const layer of document.elementsFromPoint(x, y)) {
        if (layer === el || el.contains(layer)) continue;
        const s = getComputedStyle(layer);
        if (s.backgroundImage !== "none") return { unreadable: `${layer.tagName.toLowerCase()} background-image` };
        const c = parse(s.backgroundColor);
        if (!c) return { unreadable: `${layer.tagName.toLowerCase()} background ${s.backgroundColor}` };
        if (c[3] === 0) continue;
        layers.push(c);
        if (c[3] === 1) break;
      }
      const base = layers.pop();
      if (!base || base[3] !== 1) return { unreadable: `no opaque layer under (${Math.round(x)}, ${Math.round(y)})` };
      let rgb = base.slice(0, 3);
      for (const [r, g, b, a] of layers.reverse()) rgb = [r * a + rgb[0] * (1 - a), g * a + rgb[1] * (1 - a), b * a + rgb[2] * (1 - a)];
      return { hex: hex(rgb) };
    };
    return stops.map((el) => {
      el.focus();
      const s = getComputedStyle(el);
      let indicator: Measured["indicator"] = { kind: "none" };
      if (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) {
        indicator = { kind: "outline", style: s.outlineStyle, width: parseFloat(s.outlineWidth), offset: parseFloat(s.outlineOffset), color: opaque(s.outlineColor) };
      } else {
        let widest: { spread: number; color: string } | null = null;
        for (const shadow of s.boxShadow === "none" ? [] : s.boxShadow.split(/,(?![^(]*\))/)) {
          const m = /^\s*(.+\)) (-?[\d.]+)px (-?[\d.]+)px ([\d.]+)px ([\d.]+)px\s*$/.exec(shadow);
          if (!m || Number(m[2]) !== 0 || Number(m[3]) !== 0 || Number(m[4]) !== 0 || Number(m[5]) === 0) continue;
          if (!widest || Number(m[5]) > widest.spread) widest = { spread: Number(m[5]), color: m[1] };
        }
        if (widest) {
          const borders: [Hex, Hex, Hex, Hex] = [opaque(s.borderTopColor), opaque(s.borderRightColor), opaque(s.borderBottomColor), opaque(s.borderLeftColor)];
          // The thinnest side: its border plus the box-shadow drawn outside it.
          const thickness = Math.min(...[s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].map(parseFloat)) + widest.spread;
          indicator = { kind: "ring", spread: widest.spread, thickness, color: opaque(widest.color), borders };
        }
      }
      const r = el.getBoundingClientRect();
      const behind: Measured["behind"] = [];
      // The middle of the line the ring draws, outside the element's box.
      const out = indicator.kind === "outline" ? indicator.offset + indicator.width / 2 : indicator.kind === "ring" ? indicator.spread / 2 : 0;
      if (indicator.kind === "outline" && out <= 0) behind.push({ unreadable: `outline drawn over the element itself (offset ${indicator.offset}px)` });
      else if (indicator.kind !== "none") {
        const along = [0.25, 0.5, 0.75];
        const points = [
          ...along.map((f) => [r.left + r.width * f, r.top - out]),
          ...along.map((f) => [r.left + r.width * f, r.bottom + out]),
          ...along.map((f) => [r.left - out, r.top + r.height * f]),
          ...along.map((f) => [r.right + out, r.top + r.height * f]),
        ];
        for (const [x, y] of points) if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) behind.push(behindAt(el, x, y));
      }
      const name = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
      return {
        label: `${el.tagName.toLowerCase()}${el.getAttribute("href") ? `[href=${el.getAttribute("href")}]` : ""} «${name}»`,
        onHeader: el.closest("[data-app-header]") !== null && el.closest("dialog") === null,
        inDialog: el.closest("dialog") !== null,
        focusVisible: el.matches(":focus-visible"),
        indicator,
        behind,
      };
    });
  });
}

/** The misses of one stop: no indicator, not the token, not readable, or under 3:1 on what is behind it. */
function judge(m: Measured, want: FocusTokens, where: string): string[] {
  const misses: string[] = [];
  const at = `${where}: ${m.label}`;
  const token = (m.onHeader ? want.onHeader : want.focus).toLowerCase();
  const tokenName = m.onHeader ? "on-header" : "focus";
  if (!m.focusVisible) misses.push(`${at}: does not match :focus-visible`);
  const ind = m.indicator;
  if (ind.kind === "none") {
    misses.push(`${at}: no focus indicator`);
    return misses;
  }
  if (ind.kind === "outline" && (ind.style !== "solid" || ind.width < 2)) misses.push(`${at}: outline ${ind.style} ${ind.width}px, not solid 2px`);
  if (ind.kind === "outline" && ind.offset < 0) misses.push(`${at}: outline drawn inward (offset ${ind.offset}px)`);
  if (ind.kind === "ring" && ind.thickness < 2) misses.push(`${at}: ring ${ind.thickness}px with its border, not 2px`);
  if (ind.kind === "ring" && ind.borders.some((b) => b !== token)) misses.push(`${at}: ring without its borders in ${token} (${ind.borders.map((b) => b ?? "unreadable").join(" ")})`);
  if (ind.color === null) {
    misses.push(`${at}: the ring's color is not an opaque sRGB color`);
    return misses;
  }
  if (ind.color !== token) misses.push(`${at}: ring ${ind.color}, not ${tokenName} ${token}`);
  if (m.behind.length === 0) misses.push(`${at}: no point of the ring inside the window`);
  for (const sample of m.behind) {
    if ("unreadable" in sample) {
      misses.push(`${at}: cannot read what is behind the ring (${sample.unreadable})`);
      continue;
    }
    const ratio = contrastRatio(ind.color, sample.hex);
    if (ratio < RING_MIN) misses.push(`${at}: ${ratio.toFixed(2)}:1 on ${sample.hex}`);
  }
  return misses;
}

/**
 * The tokens on <html> must be the preset's for the mode: the focus color stays the preset's with a brand, and
 * on-header is the branded preset's. A difference is a miss; the ring is then judged against the expected tokens.
 */
async function readTokens(page: Page, v: Variant, mode: Mode, where: string): Promise<{ want: FocusTokens; misses: string[] }> {
  const read: FocusTokens = await page.evaluate(() => {
    const s = getComputedStyle(document.documentElement);
    return { focus: s.getPropertyValue("--theme-focus").trim(), onHeader: s.getPropertyValue("--theme-on-header").trim() };
  });
  const want: FocusTokens = { focus: expectedColors(PRESETS[v.id], mode).focus, onHeader: expectedColors(brandedPreset(PRESETS[v.id], v.brand), mode)["on-header"] };
  const same = read.focus.toLowerCase() === want.focus.toLowerCase() && read.onHeader.toLowerCase() === want.onHeader.toLowerCase();
  return { want, misses: same ? [] : [`${where}: the focus tokens on <html> are ${JSON.stringify(read)}, not ${JSON.stringify(want)}`] };
}

/** Every variant and mode: swaps the theme in place, reads the tokens and judges every collected stop. */
async function sweep(page: Page, where: string, extra: (m: Measured, at: string) => string[] = () => []): Promise<string[]> {
  const misses: string[] = [];
  for (const v of VARIANTS) {
    const preset = brandedPreset(PRESETS[v.id], v.brand);
    await applyPreset(page, preset);
    for (const mode of v.modes) {
      await setMode(page, preset, mode);
      const at = `${where} ${v.label} ${mode.name}`;
      const { want, misses: tokens } = await readTokens(page, v, mode, at);
      misses.push(...tokens);
      for (const m of await measureStops(page)) misses.push(...extra(m, at), ...judge(m, want, at));
    }
  }
  return misses;
}

test.describe("el anillo de foco de cada preset, medido en el navegador (D18, PR 7d-2)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

  for (const width of [360, 1280] as const) {
    test(`a ${width} px: el anillo es el token del preset (on-header en la barra) y llega a 3:1 en los 6 presets, claro, oscuro y alto contraste, también con encabezado de marca y en ⌘K`, async ({ page }) => {
      // 6 presets × (4 + 2) modes, about 30 stops each, plus the dialog's: under 15 s locally.
      test.setTimeout(120_000);
      const problems = watchPage(page);
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await openProtected(page, "/dashboard");

      // The focus order as served (Clean, light): whole, starting at the skip link, with stops on the bar.
      const stops = await collectStops(page, false);
      expect(stops.closed, `the dashboard's focus order closes within ${MAX_STOPS} Tab presses`).toBe(true);
      expect(stops.count, "the dashboard's focus order").toBeGreaterThan(5);
      const served = await measureStops(page);
      expect(served[0]?.label, "the first stop").toBe("a[href=#contenido] «Saltar al contenido»");
      expect(served.filter((m) => m.onHeader).length, "stops on the header bar").toBeGreaterThan(0);
      const misses = await sweep(page, `${width}px`);

      // ⌘K, opened with the keyboard so focus stays keyboard focus; the presets swap with it open.
      const trigger = page.locator("[data-app-header] button[aria-keyshortcuts]");
      await trigger.focus();
      await page.keyboard.press("Enter");
      const palette = page.getByRole("dialog");
      await expect(palette).toBeVisible();
      await expect(palette.locator(":focus")).toHaveCount(1);
      const inDialog = await collectStops(page, true);
      expect(inDialog.closed, `the ⌘K dialog's focus order closes within ${MAX_STOPS} Tab presses`).toBe(true);
      expect(inDialog.count, "the ⌘K dialog's focus order").toBeGreaterThan(1);
      misses.push(
        ...(await sweep(page, `${width}px ⌘K`, (m, at) => (m.inDialog ? [] : [`${at}: ${m.label}: Tab left the ⌘K dialog`]))),
      );
      await page.keyboard.press("Escape");
      await expect(palette).toBeHidden();

      // One line per miss: the points of one ring that fail together say it once.
      expect([...new Set(misses)]).toEqual([]);
      expect(problems()).toEqual([]);
    });
  }
});
