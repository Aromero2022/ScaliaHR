// D18, PR 7d-2 (the user's answer 10 of 2026-12-19): the focus ring of every
// preset, measured in the browser, in light, dark and both high-contrast
// variants, at 360 and 1280 px. The page is loaded once per width and the
// presets are swapped in place (support/theme.ts). Tab collects the page's
// focus order once; each element is then focused again for every preset and
// mode, and the ring it really draws is read from the page:
// - it is there and is the token: a solid outline of 2 px or more in the
//   preset's focus color, or, on a field that draws no outline, a ring of
//   box-shadow and four borders in that color;
// - on the header bar (inside [data-app-header], the ⌘K dialog excepted) it
//   is the bar's text color, on-header (the user's precision of 2026-12-19);
//   and those two tokens are the preset's for that mode, also with a dark
//   brand header;
// - it reaches 3:1 on what is really behind it: the colors under the middle
//   of each side of the ring, from document.elementsFromPoint, blended until
//   opaque.
// Each preset also runs with a navy brand header in light and dark. In high
// contrast the header gives way to the surface (high-contrast.ts), so the
// brand changes nothing there. The ⌘K dialog is opened once per width: each
// opening spends a read token (listMyPending), and the presets swap with it
// open. Motion is reduced, so the color read is the final one and no
// transition runs (D40's durations drop to 0). Every miss is collected first,
// so one run reports all of them.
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
/** Enough Tab presses for the page's whole focus order (the dashboard has about 30 stops at 1280 px). */
const MAX_STOPS = 80;
const NAVY: Brand = { primary: null, secondary: secondarySuggestions()[0]!.hex, font: null };
const CONTRAST_MODES = MODES.filter((m) => m.contrast === "no-preference");
/** Every preset in its 4 modes, and with the navy header in light and dark. */
const VARIANTS = PRESET_IDS.flatMap((id) => [
  { id, brand: NO_BRAND as Brand, label: id, modes: MODES as readonly Mode[] },
  { id, brand: NAVY, label: `${id} con encabezado de marca`, modes: CONTRAST_MODES as readonly Mode[] },
]);

/** What the page says about one focused element; judged in Node with contrast.ts. */
interface Measured {
  label: string;
  /** On the header bar and outside any dialog: the ring must be on-header. */
  onHeader: boolean;
  focusVisible: boolean;
  outline: { style: string; width: number; color: string } | null;
  /** The widest box-shadow ring (no offset, no blur), for a field drawn with outline-none. */
  ring: { spread: number; color: string } | null;
  borders: string[];
  /** #rrggbb behind the middle of each side of the ring that is inside the window. */
  behind: string[];
  /** A color behind the ring this test cannot blend (not rgb, rgba or color(srgb)), or a background image. */
  unreadable: string[];
}

/** Presses Tab until focus leaves the page or comes back to a stop already seen; keeps the stops on window. */
async function collectStops(page: Page, startWithFocused: boolean): Promise<number> {
  await page.evaluate((keep) => {
    const w = window as unknown as { __e2eStops: Element[] };
    w.__e2eStops = keep && document.activeElement && document.activeElement !== document.body ? [document.activeElement] : [];
  }, startWithFocused);
  for (let i = 0; i < MAX_STOPS; i++) {
    await page.keyboard.press("Tab");
    const done = await page.evaluate(() => {
      const w = window as unknown as { __e2eStops: Element[] };
      const el = document.activeElement;
      if (!el || el === document.body || w.__e2eStops.includes(el)) return true;
      w.__e2eStops.push(el);
      return false;
    });
    if (done) break;
  }
  return page.evaluate(() => (window as unknown as { __e2eStops: Element[] }).__e2eStops.length);
}

/** Focuses every collected stop again and reads its ring and what lies behind it. */
function measureStops(page: Page): Promise<Measured[]> {
  return page.evaluate(() => {
    const stops = (window as unknown as { __e2eStops: HTMLElement[] }).__e2eStops;
    const parse = (c: string): [number, number, number, number] | null => {
      let m = /^rgba?\((\d+(?:\.\d+)?), (\d+(?:\.\d+)?), (\d+(?:\.\d+)?)(?:, (\d+(?:\.\d+)?))?\)$/.exec(c);
      if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
      m = /^color\(srgb (\d+(?:\.\d+)?) (\d+(?:\.\d+)?) (\d+(?:\.\d+)?)(?: \/ (\d+(?:\.\d+)?))?\)$/.exec(c);
      if (m) return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255, m[4] === undefined ? 1 : Number(m[4])];
      return null;
    };
    const hex = (rgb: number[]) => `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
    /** The color under (x, y) without `el`: the layers from the top down to the first opaque one, blended. */
    const behindAt = (el: Element, x: number, y: number, unreadable: string[]): string => {
      const layers: [number, number, number, number][] = [];
      for (const layer of document.elementsFromPoint(x, y)) {
        if (layer === el || el.contains(layer)) continue;
        const s = getComputedStyle(layer);
        if (s.backgroundImage !== "none") unreadable.push(`${layer.tagName.toLowerCase()} background-image`);
        const c = parse(s.backgroundColor);
        if (!c) {
          unreadable.push(s.backgroundColor);
          continue;
        }
        if (c[3] === 0) continue;
        layers.push(c);
        if (c[3] === 1) break;
      }
      let rgb = [255, 255, 255];
      for (const [r, g, b, a] of layers.reverse()) rgb = [r * a + rgb[0] * (1 - a), g * a + rgb[1] * (1 - a), b * a + rgb[2] * (1 - a)];
      return hex(rgb);
    };
    return stops.map((el) => {
      el.focus();
      const s = getComputedStyle(el);
      const outline = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 ? { style: s.outlineStyle, width: parseFloat(s.outlineWidth), color: s.outlineColor } : null;
      let ring: Measured["ring"] = null;
      for (const shadow of s.boxShadow === "none" ? [] : s.boxShadow.split(/,(?![^(]*\))/)) {
        const m = /^\s*(.+\)) (-?[\d.]+)px (-?[\d.]+)px ([\d.]+)px ([\d.]+)px\s*$/.exec(shadow);
        if (!m || Number(m[2]) !== 0 || Number(m[3]) !== 0 || Number(m[4]) !== 0 || Number(m[5]) === 0) continue;
        if (!ring || Number(m[5]) > ring.spread) ring = { spread: Number(m[5]), color: m[1] };
      }
      const r = el.getBoundingClientRect();
      const out = outline ? parseFloat(s.outlineOffset) + outline.width / 2 : ring ? ring.spread / 2 : 1;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const unreadable: string[] = [];
      const behind = [
        [cx, r.top - out],
        [cx, r.bottom + out],
        [r.left - out, cy],
        [r.right + out, cy],
      ]
        .filter(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight)
        .map(([x, y]) => behindAt(el, x, y, unreadable));
      const name = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
      return {
        label: `${el.tagName.toLowerCase()}${el.getAttribute("href") ? `[href=${el.getAttribute("href")}]` : ""} «${name}»`,
        onHeader: el.closest("[data-app-header]") !== null && el.closest("dialog") === null,
        focusVisible: el.matches(":focus-visible"),
        outline,
        ring,
        borders: [s.borderTopColor, s.borderRightColor, s.borderBottomColor, s.borderLeftColor],
        behind,
        unreadable,
      };
    });
  });
}

const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
const toHex = (color: string) => {
  const m = /^rgba?\((\d+), (\d+), (\d+)/.exec(color);
  return m ? `#${m.slice(1, 4).map((v) => Number(v).toString(16).padStart(2, "0")).join("")}` : color;
};

/** The misses of one stop: no ring, not the token, or under 3:1 on what is behind it. */
function judge(m: Measured, want: { focus: string; onHeader: string }, where: string): string[] {
  const misses: string[] = [];
  const at = `${where}: ${m.label}`;
  const token = m.onHeader ? want.onHeader : want.focus;
  if (!m.focusVisible) misses.push(`${at}: does not match :focus-visible`);
  let color: string | null = null;
  if (m.outline) {
    if (m.outline.style !== "solid" || m.outline.width < 2) misses.push(`${at}: outline ${m.outline.style} ${m.outline.width}px, not solid 2px`);
    color = m.outline.color;
  } else if (m.ring) {
    if (m.borders.some((b) => b !== rgb(token))) misses.push(`${at}: ring without its borders in ${token} (${m.borders.join(" ")})`);
    color = m.ring.color;
  } else {
    misses.push(`${at}: no focus indicator`);
  }
  if (color === null) return misses;
  if (color !== rgb(token)) misses.push(`${at}: ring ${color}, not ${m.onHeader ? "on-header" : "focus"} ${token}`);
  for (const u of m.unreadable) misses.push(`${at}: cannot read what is behind the ring (${u})`);
  for (const bg of m.behind) {
    const ratio = contrastRatio(toHex(color), bg);
    if (ratio < RING_MIN) misses.push(`${at}: ${ratio.toFixed(2)}:1 on ${bg}`);
  }
  return misses;
}

/** The tokens on <html> are the preset's for the mode: the focus color stays the preset's with a brand, and on-header is the branded preset's. */
async function expectTokens(page: Page, id: PresetId, brand: Brand, mode: Mode): Promise<{ focus: string; onHeader: string }> {
  const read = await page.evaluate(() => {
    const s = getComputedStyle(document.documentElement);
    return { focus: s.getPropertyValue("--theme-focus").trim(), onHeader: s.getPropertyValue("--theme-on-header").trim() };
  });
  const want = { focus: expectedColors(PRESETS[id], mode).focus, onHeader: expectedColors(brandedPreset(PRESETS[id], brand), mode)["on-header"] };
  expect(read, `${id} ${mode.name}: the focus tokens on <html>`).toEqual(want);
  return want;
}

test.describe("el anillo de foco de cada preset, medido en el navegador (D18, PR 7d-2)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

  for (const width of [360, 1280] as const) {
    test(`a ${width} px: el anillo es el token del preset (on-header en la barra) y llega a 3:1 en los 6 presets, claro, oscuro y alto contraste, también con encabezado de marca y en ⌘K`, async ({ page }) => {
      // 6 presets × (4 + 2) modes, about 30 stops each, plus the dialog's: under a minute locally.
      test.setTimeout(240_000);
      const problems = watchPage(page);
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await openProtected(page, "/dashboard");
      const misses: string[] = [];

      const stops = await collectStops(page, false);
      expect(stops, "the dashboard's focus order").toBeGreaterThan(5);
      for (const v of VARIANTS) {
        const preset = brandedPreset(PRESETS[v.id], v.brand);
        await applyPreset(page, preset);
        for (const mode of v.modes) {
          await setMode(page, preset, mode);
          const want = await expectTokens(page, v.id, v.brand, mode);
          for (const m of await measureStops(page)) misses.push(...judge(m, want, `${width}px ${v.label} ${mode.name}`));
        }
      }

      // ⌘K, opened with the keyboard so focus stays keyboard focus; the presets swap with it open.
      const trigger = page.locator("[data-app-header] button[aria-keyshortcuts]");
      await trigger.focus();
      await page.keyboard.press("Enter");
      const palette = page.getByRole("dialog");
      await expect(palette).toBeVisible();
      await expect(palette.locator(":focus")).toHaveCount(1);
      const inDialog = await collectStops(page, true);
      expect(inDialog, "the ⌘K dialog's focus order").toBeGreaterThan(0);
      for (const v of VARIANTS) {
        const preset = brandedPreset(PRESETS[v.id], v.brand);
        await applyPreset(page, preset);
        for (const mode of v.modes) {
          await setMode(page, preset, mode);
          const want = await expectTokens(page, v.id, v.brand, mode);
          for (const m of await measureStops(page)) {
            expect(m.onHeader, `${m.label}: inside the ⌘K dialog, not on the bar`).toBe(false);
            misses.push(...judge(m, want, `${width}px ⌘K ${v.label} ${mode.name}`));
          }
        }
      }
      await page.keyboard.press("Escape");
      await expect(palette).toBeHidden();

      // One line per miss: the sides of one ring that fail together say it once.
      expect([...new Set(misses)]).toEqual([]);
      expect(problems()).toEqual([]);
    });
  }
});
