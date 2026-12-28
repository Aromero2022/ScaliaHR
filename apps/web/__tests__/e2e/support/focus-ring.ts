// D18, PR 7d-2, moved here in PR 7e-2a (the focus sweep, the user's answer 8 of
// PR 7e-2), so a11y-focus-presets.spec.ts and password-change.spec.ts measure
// the same way. The focus ring, measured in the browser: Tab collects a focus
// order once; each element is then focused again for every preset and mode,
// and the ring it really draws is read from the page:
// - it is there and is the token: a solid outline of 2 px or more, drawn
//   wholly outside the element (an offset under 0 draws it inward, in part or
//   whole), in the preset's focus color, or, on a field that draws no outline,
//   a ring of box-shadow and four borders in that color, 2 px or more with the
//   border (field.tsx: a 1 px border and a 1 px ring);
// - in the header zone (inside [data-app-header], the ⌘K dialog excepted) it
//   is the bar's text color, on-header; and those two tokens are the preset's
//   for that mode, also with a dark brand header;
// - it reaches 3:1 on what is really behind it: the colors under three points
//   of each side of the ring (a quarter, half and three quarters along it),
//   from document.elementsFromPoint, blended down to the first opaque layer.
//   While it measures, every element takes pointer events, so a layer with
//   pointer-events: none is read too; a layer drawn with an opacity under 1
//   (its own or an ancestor's) is a miss, as are a color
//   it cannot parse, no opaque layer, a ring drawn over the element itself and
//   a ring with no point inside the window. The ::backdrop of a modal dialog
//   is not an element, so a point outside the dialog's box reads the page
//   under it. A background image or gradient is a miss as well, but for the
//   image of Glass's layer (PR 7f-1, [data-glass-image]): it can show any
//   color, so it is read as its two ends, black and white, each under the
//   translucent layers over it (Glass's veil and panes). The ring must not
//   lie between the two and must reach 3:1 on both; with nothing over the
//   image the two ends are black and white, which no ring passes. PR 7f-3: a
//   card or a strip of Glass can paint its pane a few px beyond its own box (a
//   card with a box-shadow with no blur, a strip with a border image:
//   globals.css), and the ring of what lies in it rests there; elementsFromPoint
//   finds neither, so each one is read and put where it is painted: right over
//   what its box lies on, or over the page for the dock's;
// - in the page zone, with the page first scrolled to its end, the focused
//   element shows between the header bar and the dock (WCAG 2.4.11, D41): all
//   of it when it fits there, some of it when it is taller.
// Motion is reduced by the specs, so the color read is the final one. Every
// miss is collected, so one run reports all of them.
import type { Locator, Page } from "@playwright/test";
import { NO_BRAND, brandedPreset, secondarySuggestions, type Brand } from "../../../src/lib/theme/brand";
import { contrastRatio, luminance } from "../../../src/lib/theme/contrast";
import { withGlassVariant, type GlassVariant } from "../../../src/lib/theme/glass-variant";
import { PRESETS } from "../../../src/lib/theme/presets";
import { PRESET_IDS, type PresetId } from "../../../src/lib/theme/tokens";
import { MODES, applyPreset, expectedColors, setMode, type Mode } from "./theme";

/** WCAG 2.2 (1.4.11): a focus indicator needs 3:1 against the colors next to it. */
const RING_MIN = 3;
/** More Tab presses than any measured page's whole focus order; reaching it is a failure. */
export const MAX_STOPS = 120;
const navy = secondarySuggestions()[0];
if (!navy) throw new Error("brand.ts offers no secondary suggestion for the navy header");
const NAVY: Brand = { primary: null, secondary: navy.hex, font: null };
const CONTRAST_MODES = MODES.filter((m) => m.contrast === "no-preference");

export interface Variant {
  id: PresetId;
  brand: Brand;
  label: string;
  modes: readonly Mode[];
  /** PR 7f-3: Glass's variant; «Panel» without it. */
  glass?: GlassVariant;
}
/** PR 7f-3: Glass's other two variants. High contrast has no layer and the same colors in the three, so «Panel» measures it. */
export const GLASS_FOCUS_VARIANTS: readonly Variant[] = [
  { id: "glass", brand: NO_BRAND, label: "glass «Tarjetas»", modes: CONTRAST_MODES, glass: "cards" },
  { id: "glass", brand: NO_BRAND, label: "glass «Intenso»", modes: CONTRAST_MODES, glass: "intense" },
];
/** PR 7f-3: the three variants, for the walk over every protected page (walkGlass). */
export const GLASS_VARIANT_SWEEP: readonly Variant[] = [{ id: "glass", brand: NO_BRAND, label: "glass «Panel»", modes: CONTRAST_MODES }, ...GLASS_FOCUS_VARIANTS];
const variantsOf = (id: PresetId): Variant[] => [
  { id, brand: NO_BRAND, label: id, modes: MODES },
  { id, brand: NAVY, label: `${id} con encabezado de marca`, modes: CONTRAST_MODES },
];
/** Every preset in its 4 modes, and with the navy header in light and dark; and Glass's other two variants in light and dark (PR 7f-3). */
export const VARIANTS: readonly Variant[] = [...PRESET_IDS.flatMap(variantsOf), ...GLASS_FOCUS_VARIANTS];
/** Clean, the theme every company has until it publishes one, in its 4 modes and with the navy header. */
export const CLEAN_VARIANTS: readonly Variant[] = variantsOf("clean");

/** A window the sweep measures in. */
export interface FocusWindow {
  name: string;
  width: number;
  height: number;
}
/** The widths of D44, and 1280 × 800 with the browser at 200 %: the same window in CSS pixels. */
export const FOCUS_WINDOWS: readonly FocusWindow[] = [
  { name: "360", width: 360, height: 800 },
  { name: "768", width: 768, height: 1024 },
  { name: "1280", width: 1280, height: 800 },
  { name: "1280 al 200 %", width: 640, height: 400 },
];

/** The shell's stops before the page's own: the dock under 768 px, the rail at 768, the sidebar from 1280 (D41). */
export function shellStops(view: FocusWindow, admin: boolean): string[] {
  const skip = ['link "Saltar al contenido"', 'button "Buscar"'];
  if (view.width < 768) return [...skip, 'button "Cerrar sesión"', 'link "Inicio"', 'link "Pendientes"', 'link "Empleados"', 'link "Perfil"', 'button "Más"'];
  const nav = ['link "Inicio"', 'link "Mis pendientes"', 'link "Empleados"', 'link "Mi perfil"', 'link "Organigrama"', 'link "Desempeño"', 'link "Habilidades"'];
  if (admin) nav.push('link "Administración"');
  return [...skip, ...(view.width < 1280 ? [] : ['button "Contraer menú" [expanded]']), ...nav, 'button "Cerrar sesión"'];
}

/** The focus orders a page keeps, each by its own name: the page's and an open dialog's. */
export type StopSet = "page" | "dialog";

declare global {
  interface Window {
    /** The focus orders collectStops() found, in Tab order, kept on the page for measureStops(). */
    __e2eStops?: Partial<Record<StopSet, HTMLElement[]>>;
  }
}

/** #rrggbb in lowercase: an opaque sRGB color this module read. */
type Hex = string & { readonly __brand: "Hex" };
const isHex = (value: string): value is Hex => /^#[0-9a-f]{6}$/.test(value);
/** A color the page gave, as a Hex, or null when it is not one. */
const hexOf = (value: string | null): Hex | null => (value !== null && isHex(value) ? value : null);

/** The tokens a ring must be: the preset's focus, or on-header on the bar. */
interface FocusTokens {
  focus: Hex;
  onHeader: Hex;
}

/** Where a stop is: on the header bar, in a dialog, or anywhere else on the page. */
type Zone = "header" | "dialog" | "page";

/** What draws the focus, as the page reports it: colors are #rrggbb, or null when not opaque. */
type Indicator =
  | { kind: "outline"; style: string; width: number; offset: number; color: string | null }
  | { kind: "ring"; spread: number; thickness: number; color: string | null; borders: [string | null, string | null, string | null, string | null] }
  | { kind: "none" };

/**
 * The color under one point of the ring, or why it could not be read. PR 7f-1: over the image of Glass's layer,
 * the two colors the point lies between: the layers over the image, on black and on white.
 */
type Sample = { hex: string } | { between: [string, string] } | { unreadable: string };

/** What the page says about one focused element; judged in Node with contrast.ts. */
export interface Measured {
  label: string;
  zone: Zone;
  focusVisible: boolean;
  indicator: Indicator;
  /** The points of the ring that fall inside the window. */
  behind: Sample[];
  /** In the page zone, focused from the page's end: why it does not show between the bar and the dock, or null. */
  obscured: string | null;
}

/** The focused element as a screen reader names it: its role and accessible name, from Playwright's ARIA snapshot. */
async function focusedName(page: Page): Promise<string> {
  const snapshot = await page.locator(":focus").ariaSnapshot();
  const line = (snapshot.split("\n")[0] ?? "").replace(/^- /, "").replace(/:$/, "");
  // A name with a colon comes quoted as YAML: 'button "Subir: Favicon"'.
  return /^'.*'$/.test(line) ? line.slice(1, -1).replaceAll("''", "'") : line;
}

/**
 * Presses Tab until focus leaves the page or comes back to a stop already seen, and keeps the stops on window under
 * `set`, in that order. `names` are the stops' roles and names, in the same order; `closed` is false when MAX_STOPS
 * presses were not enough.
 */
export async function collectStops(page: Page, set: StopSet, startWithFocused: boolean): Promise<{ names: string[]; closed: boolean }> {
  await page.evaluate(
    ({ set, keep }) => {
      const active = document.activeElement;
      window.__e2eStops = { ...window.__e2eStops, [set]: keep && active instanceof HTMLElement && active !== document.body ? [active] : [] };
    },
    { set, keep: startWithFocused },
  );
  const names = startWithFocused && (await page.evaluate((set) => (window.__e2eStops?.[set]?.length ?? 0) > 0, set)) ? [await focusedName(page)] : [];
  for (let i = 0; i < MAX_STOPS; i++) {
    await page.keyboard.press("Tab");
    const done = await page.evaluate((set) => {
      const stops = window.__e2eStops?.[set] ?? [];
      const el = document.activeElement;
      if (!(el instanceof HTMLElement) || el === document.body || stops.includes(el)) return true;
      stops.push(el);
      return false;
    }, set);
    if (done) return { names, closed: true };
    names.push(await focusedName(page));
  }
  return { names, closed: false };
}

/** PR 7i-1: keeps these controls as the stops of `set`, for a sweep of them alone. `set` names the list to sweep; the controls may be anywhere on the page. */
export async function keepStops(controls: Locator, set: StopSet): Promise<void> {
  await controls.evaluateAll((els, set) => {
    window.__e2eStops = { ...window.__e2eStops, [set]: els.filter((el) => el instanceof HTMLElement) };
  }, set);
}

/** Focuses every stop of `set` again, in order, and reads its indicator, what lies behind it and whether it shows. */
export function measureStops(page: Page, set: StopSet): Promise<Measured[]> {
  return page.evaluate((set) => {
    const stops = window.__e2eStops?.[set];
    if (!stops) throw new Error(`collectStops() did not collect «${set}» on this page`);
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
    /** The opacity a layer is drawn with: its own times its ancestors'. */
    const drawnOpacity = (el: Element) => {
      let o = 1;
      for (let p: Element | null = el; p; p = p.parentElement) o *= Number(getComputedStyle(p).opacity);
      return o;
    };
    /**
     * PR 7f-3: the panes Glass paints beyond the box of a card (a box-shadow with no offset and no blur, in the pane's
     * color) or of a strip (a border image in the strip's own color, solid up to its last tenth); and the dock's, over
     * the page (`over`).
     */
    const spreads = () =>
      [...document.querySelectorAll("[data-glass-card], [data-glass-strip], nav[data-collapsed]")].flatMap((box) => {
        const s = getComputedStyle(box);
        const shadow = /^(.+\)) 0px 0px 0px ([\d.]+)px$/.exec(s.boxShadow);
        const outset = s.borderImageSource.startsWith("radial-gradient(") ? /^([\d.]+)px$/.exec(s.borderImageOutset) : null;
        const [color, spread] = shadow ? [shadow[1], Number(shadow[2])] : outset ? [s.backgroundColor, Number(outset[1]) * 0.9] : [null, 0];
        const c = color && parse(color);
        return c && c[3] > 0 ? [{ box, rect: box.getBoundingClientRect(), spread, color: c, over: s.position === "fixed" }] : [];
      });
    /**
     * The color under (x, y) without `el`: the layers from the top down to the first opaque one, blended. PR 7f-1:
     * the image of Glass's layer ends the list too, as black and as white, and the answer is the two blends.
     */
    const behindAt = (el: Element, x: number, y: number): Sample => {
      const layers: [number, number, number, number][] = [];
      let bases: number[][] | null = null;
      // Those whose shadow is under the point: outside the box and within its spread.
      const shadows = spreads().filter(({ rect: r, spread }) => {
        const beyond = Math.max(r.left - x, x - r.right, r.top - y, y - r.bottom);
        return beyond > 0 && beyond <= spread;
      });
      for (let i = shadows.length - 1; i >= 0; i--) if (shadows[i].over) layers.push(shadows.splice(i, 1)[0].color);
      for (const layer of document.elementsFromPoint(x, y)) {
        if (layer === el || el.contains(layer)) continue;
        for (let i = shadows.length - 1; i >= 0; i--) if (layer.contains(shadows[i].box)) layers.push(shadows.splice(i, 1)[0].color);
        const s = getComputedStyle(layer);
        const name = layer.tagName.toLowerCase();
        const image = s.backgroundImage !== "none";
        if (image && !layer.matches("[data-glass-image]")) return { unreadable: `${name} background-image` };
        const c = parse(s.backgroundColor);
        if (!c) return { unreadable: `${name} background ${s.backgroundColor}` };
        if (c[3] === 0 && !image) continue;
        const o = drawnOpacity(layer);
        if (o < 1) return { unreadable: `${name} drawn at opacity ${o}` };
        if (image) bases = [[0, 0, 0], [255, 255, 255]];
        else if (c[3] === 1) bases = [c.slice(0, 3)];
        else layers.push(c);
        if (bases) break;
      }
      if (!bases) return { unreadable: `no opaque layer under (${Math.round(x)}, ${Math.round(y)})` };
      const blended = bases.map((base) => {
        let rgb = base;
        for (const [r, g, b, a] of [...layers].reverse()) rgb = [r * a + rgb[0] * (1 - a), g * a + rgb[1] * (1 - a), b * a + rgb[2] * (1 - a)];
        return hex(rgb);
      });
      return blended.length === 2 ? { between: [blended[0], blended[1]] } : { hex: blended[0] };
    };
    /** The nearest fixed or sticky box around el: the header, the navigation, a dialog's. */
    const barOf = (el: Element) => {
      for (let p: Element | null = el; p && p !== document.body; p = p.parentElement) {
        const position = getComputedStyle(p).position;
        if (position === "fixed" || position === "sticky") return p;
      }
      return null;
    };
    /** In the page zone: the stop, focused with the page at its end, between the header bar and a fixed dock. */
    const obscuredOf = (el: HTMLElement): string | null => {
      if (barOf(el)) return null;
      window.scrollTo(0, document.documentElement.scrollHeight);
      el.focus();
      const r = el.getBoundingClientRect();
      const header = document.querySelector("[data-app-header]")?.getBoundingClientRect();
      const nav = document.querySelector('nav[aria-label="Principal"]');
      const dock = nav && getComputedStyle(nav).position === "fixed" ? nav.getBoundingClientRect() : null;
      const top = header ? Math.max(0, header.bottom) : 0;
      const bottom = dock ? Math.min(innerHeight, dock.top) : innerHeight;
      if (r.height <= bottom - top) {
        return r.top >= top - 0.5 && r.bottom <= bottom + 0.5 ? null : `shows ${Math.round(r.top)}–${Math.round(r.bottom)}, not wholly within ${Math.round(top)}–${Math.round(bottom)}`;
      }
      return r.bottom > top && r.top < bottom ? null : `taller than ${Math.round(bottom - top)} px and wholly hidden`;
    };
    // Every layer takes pointer events while this runs, so elementsFromPoint reads them all.
    const everyLayer = document.createElement("style");
    everyLayer.textContent = "*, *::before, *::after { pointer-events: auto !important; }";
    document.head.append(everyLayer);
    try {
      return stops.map((el) => {
        const zone = el.closest("dialog") !== null ? "dialog" : el.closest("[data-app-header]") !== null ? "header" : "page";
        const obscured = zone === "page" ? obscuredOf(el) : null;
        el.focus();
        const s = getComputedStyle(el);
        let indicator: Indicator = { kind: "none" };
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
            const borders: [string | null, string | null, string | null, string | null] = [
              opaque(s.borderTopColor),
              opaque(s.borderRightColor),
              opaque(s.borderBottomColor),
              opaque(s.borderLeftColor),
            ];
            // The thinnest side: its border plus the box-shadow drawn outside it.
            const thickness = Math.min(...[s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].map(parseFloat)) + widest.spread;
            indicator = { kind: "ring", spread: widest.spread, thickness, color: opaque(widest.color), borders };
          }
        }
        const r = el.getBoundingClientRect();
        const behind: Sample[] = [];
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
          // PR 7e-2a: a ring wholly outside the window cannot be judged, and is a miss rather than a pass.
          if (behind.length === 0) behind.push({ unreadable: "no point of the ring falls inside the window" });
        }
        const name = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
        return {
          label: `${el.tagName.toLowerCase()}${el.getAttribute("href") ? `[href=${el.getAttribute("href")}]` : ""} «${name}»`,
          zone,
          focusVisible: el.matches(":focus-visible"),
          indicator,
          behind,
          obscured,
        };
      });
    } finally {
      everyLayer.remove();
      window.scrollTo(0, 0);
    }
  }, set);
}

/** The misses of one stop: no indicator, not the token, not readable, under 3:1 behind it, or hidden. */
function judge(m: Measured, want: FocusTokens, where: string): string[] {
  const misses: string[] = [];
  const at = `${where}: ${m.label}`;
  const header = m.zone === "header";
  const token = header ? want.onHeader : want.focus;
  const tokenName = header ? "on-header" : "focus";
  if (!m.focusVisible) misses.push(`${at}: does not match :focus-visible`);
  if (m.obscured !== null) misses.push(`${at}: from the page's end, ${m.obscured}`);
  const ind = m.indicator;
  if (ind.kind === "none") {
    misses.push(`${at}: no focus indicator`);
    return misses;
  }
  if (ind.kind === "outline" && (ind.style !== "solid" || ind.width < 2)) misses.push(`${at}: outline ${ind.style} ${ind.width}px, not solid 2px`);
  if (ind.kind === "outline" && ind.offset < 0) {
    misses.push(`${at}: outline drawn ${ind.offset + ind.width > 0 ? "partly" : "wholly"} inward (offset ${ind.offset}px, width ${ind.width}px)`);
  }
  if (ind.kind === "ring" && ind.thickness < 2) misses.push(`${at}: ring ${ind.thickness}px with its border, not 2px`);
  if (ind.kind === "ring" && ind.borders.some((b) => hexOf(b) !== token)) misses.push(`${at}: ring without its borders in ${token} (${ind.borders.map((b) => b ?? "unreadable").join(" ")})`);
  const color = hexOf(ind.color);
  if (color === null) {
    misses.push(`${at}: the ring's color is not an opaque sRGB color`);
    return misses;
  }
  if (color !== token) misses.push(`${at}: ring ${color}, not ${tokenName} ${token}`);
  if (m.behind.length === 0) misses.push(`${at}: no point of the ring inside the window`);
  for (const sample of m.behind) {
    if ("unreadable" in sample) {
      misses.push(`${at}: cannot read what is behind the ring (${sample.unreadable})`);
      continue;
    }
    // PR 7f-1: under an image, the ring's luminance outside the two ends, and 3:1 on both.
    if ("between" in sample) {
      const [low, high] = sample.between.map((end) => luminance(end)).sort((a, b) => a - b);
      const own = luminance(color);
      if (own >= low && own <= high) misses.push(`${at}: an image behind the ring can show the ring's own color (between ${sample.between.join(" and ")})`);
    }
    for (const behind of "between" in sample ? sample.between : [sample.hex]) {
      const ratio = contrastRatio(color, behind);
      if (ratio < RING_MIN) misses.push(`${at}: ${ratio.toFixed(2)}:1 on ${behind}`);
    }
  }
  return misses;
}

/** A token as a Hex, lowercased; a value that is not one is a miss, and the test stops on it. */
function tokenHex(value: string, what: string): Hex {
  const hex = hexOf(value.trim().toLowerCase());
  if (hex === null) throw new Error(`${what} is ${JSON.stringify(value)}, not #rrggbb`);
  return hex;
}

/**
 * The tokens on <html> must be the preset's for the mode: the focus color stays the preset's with a brand, and
 * on-header is the branded preset's. Both are read and compared in lowercase. A difference is a miss; the ring is
 * then judged against the expected tokens.
 */
async function readTokens(page: Page, v: Variant, mode: Mode, where: string): Promise<{ want: FocusTokens; misses: string[] }> {
  const raw = await page.evaluate(() => {
    const s = getComputedStyle(document.documentElement);
    return { focus: s.getPropertyValue("--theme-focus"), onHeader: s.getPropertyValue("--theme-on-header") };
  });
  const read = { focus: hexOf(raw.focus.trim().toLowerCase()), onHeader: hexOf(raw.onHeader.trim().toLowerCase()) };
  const own = withGlassVariant(PRESETS[v.id], v.glass ?? "panel");
  const want: FocusTokens = {
    focus: tokenHex(expectedColors(own, mode).focus, `${v.label} ${mode.name} focus`),
    onHeader: tokenHex(expectedColors(brandedPreset(own, v.brand), mode)["on-header"], `${v.label} ${mode.name} on-header`),
  };
  const same = read.focus === want.focus && read.onHeader === want.onHeader;
  return { want, misses: same ? [] : [`${where}: the focus tokens on <html> are ${JSON.stringify(raw)}, not ${JSON.stringify(want)}`] };
}

/** Every variant and mode: swaps the theme in place, reads the tokens and judges every stop of `set`. */
export async function sweep(
  page: Page,
  where: string,
  variants: readonly Variant[],
  set: StopSet,
  extra: (m: Measured, at: string) => string[] = () => [],
): Promise<string[]> {
  const misses: string[] = [];
  for (const v of variants) {
    const preset = withGlassVariant(brandedPreset(PRESETS[v.id], v.brand), v.glass ?? "panel");
    await applyPreset(page, preset, v.glass);
    for (const mode of v.modes) {
      await setMode(page, preset, mode);
      const at = `${where} ${v.label} ${mode.name}`;
      const { want, misses: tokens } = await readTokens(page, v, mode, at);
      misses.push(...tokens);
      const measured = await measureStops(page, set);
      // PR 7e-2a: a sweep that measured nothing would pass without having looked.
      if (measured.length === 0) misses.push(`${at}: no stop was measured`);
      for (const m of measured) misses.push(...extra(m, at), ...judge(m, want, at));
    }
  }
  return misses;
}
