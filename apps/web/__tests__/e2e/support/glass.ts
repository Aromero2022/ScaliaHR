// D18 + D40, PR 7f-1: what the e2e reads of Glass's layer, shared since PR 7f-2 by theme-glass.spec.ts (the layer
// over the theme's gradient, with each image put on the background itself) and the last group of
// admin-theme.spec.ts (the company's image, served by the app). Moved here from theme-glass.spec.ts as they were.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { artifactsDir } from "./env";
import { layoutProblems } from "./pages";
import { textContrast } from "./text-contrast";
import { settle } from "./theme";

/** A PNG of `size` × `size` px as a CSS image, each pixel a gray from 0 (black) to 255 (white). */
export async function png(size: number, pixel: (x: number, y: number) => number): Promise<string> {
  const raw = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) raw.fill(pixel(x, y), (y * size + x) * 3, (y * size + x) * 3 + 3);
  const file = await sharp(raw, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
  return `url("data:image/png;base64,${file.toString("base64")}")`;
}

export const black = async () => `${await png(8, () => 0)} center / cover`;
/** Black and white squares of 24 px, with hard edges. */
export const board = async () => `${await png(48, (x, y) => ((x < 24) === (y < 24) ? 0 : 255))} 0 0 / 48px 48px repeat`;
export const BOARD = "imagen de tablero";

/** The backgrounds every text is measured over: the theme's gradient (null), and an image at its worst. */
export async function backdrops(): Promise<{ name: string; background: string | null; axe: boolean }[]> {
  return [
    { name: "degradado", background: null, axe: true },
    { name: "imagen negra", background: await black(), axe: false },
    { name: "imagen blanca", background: `${await png(8, () => 255)} center / cover`, axe: false },
    { name: BOARD, background: await board(), axe: true },
  ];
}

/** Puts an image on Glass's background in place of the gradient (on the page's and on its two blurred copies: under the content and, since PR 7f-2, under the navigation), as the company's image lies under the veil; null takes it away. */
export async function setBackdrop(page: Page, background: string | null): Promise<void> {
  const images = await page.locator("[data-glass-image]").evaluateAll((els, value) => {
    for (const el of els) (el as HTMLElement).style.background = value ?? "";
    return els.length;
  }, background);
  expect(images, "the background's image and its two copies").toBe(3);
  await settle(page);
}

/**
 * What the page has of the layer: whether its boxes show, and every translucent background, filter and
 * backdrop-filter, on every element (one that is not drawn too). A box inside a frost says so in its name, so
 * the background and its copies are told apart (PR 7f-2: «nav frost» for the copy under the navigation).
 */
export const layer = (page: Page) =>
  page.evaluate(() => {
    // The alpha of a computed color, any syntax; NaN for one it cannot read.
    const alpha = (color: string) => {
      if (color === "transparent") return 0;
      const m = color.match(/^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\((.*)\)$/);
      if (!m) return Number.NaN;
      const slash = m[1].split("/");
      const commas = m[1].split(",");
      const a = slash.length === 2 ? slash[1].trim() : commas.length === 4 ? commas[3].trim() : "1";
      return a.endsWith("%") ? Number(a.slice(0, -1)) / 100 : Number(a);
    };
    const name = (el: Element) =>
      `${el.parentElement?.closest("[data-glass-frost]") ? "frost " : el.parentElement?.closest("[data-glass-nav-frost]") ? "nav frost " : ""}${el.tagName.toLowerCase()}${[...el.attributes].filter((a) => a.name.startsWith("data-glass")).map((a) => `[${a.name}]`).join("")}`;
    const translucent: Record<string, number> = {};
    const blurred: Record<string, string> = {};
    const unread: string[] = [];
    for (const el of [document.documentElement, document.body, ...document.body.querySelectorAll("*")]) {
      const s = getComputedStyle(el);
      const a = alpha(s.backgroundColor);
      if (Number.isNaN(a)) unread.push(`${name(el)} ${s.backgroundColor}`);
      else if (a > 0 && a < 1) translucent[name(el)] = Math.round(a * 100) / 100;
      if (s.filter !== "none" && s.filter !== "") blurred[name(el)] = s.filter;
      if (s.backdropFilter !== "none" && s.backdropFilter !== "") blurred[`${name(el)} backdrop`] = s.backdropFilter;
    }
    const display = (selector: string) => {
      const el = document.querySelector(selector);
      return el ? getComputedStyle(el).display : "missing";
    };
    return { backdrop: display("[data-glass-backdrop]"), frost: display("[data-glass-frost]"), navFrost: display("[data-glass-nav-frost]"), translucent, blurred, unread };
  });

export const SOLID = { backdrop: "none", frost: "none", navFrost: "none", translucent: {}, blurred: {}, unread: [] };

/**
 * The closed list: the veil (the background's and its copies'), the pane under the content and the navigation's
 * pane; the blurs are the images of the two copies under those panes. PR 7f-2: the navigation's pane lies in a
 * frost of its own, drawn from 768 px (under it, the dock is solid: the frost's boxes keep the layer's colors and
 * are not drawn), and the navigation itself has no translucent color.
 */
export const shown = (width: number) => ({
  backdrop: "block",
  frost: "block",
  navFrost: width >= 768 ? "block" : "none",
  translucent: {
    "div[data-glass-veil]": 0.72,
    "frost div[data-glass-veil]": 0.72,
    "frost div[data-glass-pane]": 0.8,
    "nav frost div[data-glass-veil]": 0.72,
    "nav frost div[data-glass-nav-pane]": 0.8,
  },
  blurred: { "frost div[data-glass-image]": "blur(12px)", "nav frost div[data-glass-image]": "blur(12px)" },
  unread: [],
});

/** The theme's own gradient on the background and on its two copies, and where the frost lies inside <main>. */
export const shape = (page: Page) =>
  page.evaluate(() => {
    const frost = document.querySelector("[data-glass-frost]")?.getBoundingClientRect();
    const main = document.querySelector("main")?.getBoundingClientRect();
    return {
      gradients: [...document.querySelectorAll("[data-glass-image]")].map((el) => getComputedStyle(el).backgroundImage.match(/radial-gradient\(/g)?.length ?? 0),
      inset: frost && main ? [frost.top - main.top, main.right - frost.right, main.bottom - frost.bottom, frost.left - main.left] : [],
      // On a page shorter than the window too, <main> reaches the window's end; the pane ends 8 px above it.
      mainFillsWindow: main ? main.bottom + window.scrollY >= window.innerHeight : false,
    };
  });

/**
 * Appends a measure to the running spec file's own record (glass/contrast-<spec file>.jsonl). One per spec file,
 * not one for all: CI runs the suite in shards (D72), a spec file runs whole in one of them, and the merge of
 * their artifacts refuses a path two shards wrote (scripts/e2e-shards.mjs).
 */
export function record(entry: Record<string, unknown>): void {
  const file = path.join(artifactsDir(), "glass", `contrast-${path.basename(test.info().file, ".spec.ts")}.jsonl`);
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

/**
 * Measures the page as it stands and checks that the measure looked where the layer is and left nothing out.
 * Returns its misses, for the caller to assert once. `nothingDisabled` is for the pages known to show no
 * disabled control.
 */
export async function measure(page: Page, at: string, width: number, entry: Record<string, unknown>, nothingDisabled: boolean): Promise<string[]> {
  const report = await textContrast(page, at);
  const { misses, ...numbers } = report;
  record({ ...entry, ...numbers });
  // Text on the pane and, on the navigation, its icons from 768 px (the rail shows nothing else) and its labels
  // at 1280 px, where it is expanded; under 768 px the dock is solid.
  expect(report.measured.pane, `${at}: texts measured on the pane`).toBeGreaterThan(0);
  if (width >= 768) expect(report.icons.nav, `${at}: icons measured on the navigation`).toBeGreaterThan(0);
  if (width >= 1280) expect(report.measured.nav, `${at}: texts measured on the navigation`).toBeGreaterThan(0);
  if (width < 768) expect([report.measured.nav, report.icons.nav], `${at}: the dock is solid`).toEqual([0, 0]);
  // Nothing sits straight on the background, or on a translucent layer that is not the layer's.
  expect([report.measured.backdrop, report.icons.backdrop], `${at}: texts and icons straight on the background`).toEqual([0, 0]);
  expect([report.measured.other, report.icons.other], `${at}: texts and icons on another translucent layer`).toEqual([0, 0]);
  // A field's own text is not read: every field keeps a solid color under it, where D40's pairs and axe judge it.
  expect({ ...report.fields, solid: 0 }, `${at}: fields on a translucent layer`).toEqual({ pane: 0, nav: 0, backdrop: 0, solid: 0, other: 0 });
  // Nothing is left out because something is painted over it; nor, where no control is disabled, for that.
  expect(report.covered, `${at}: texts, icons and fields something is painted over`).toBe(0);
  if (nothingDisabled) expect(report.inactive, `${at}: texts, icons and fields of a disabled control`).toBe(0);
  return misses;
}

/** Gives the veil and the panes another alpha than the variant's, for a control. */
export async function setPanes(page: Page, percent: number): Promise<void> {
  await page.evaluate((value) => {
    document.documentElement.style.setProperty("--glass-veil", value);
    document.documentElement.style.setProperty("--glass-pane", value);
  }, `${percent}%`);
  await settle(page);
}

export async function expectNoSideScroll(page: Page, where: string): Promise<void> {
  const layout = await layoutProblems(page);
  expect(layout.horizontalScroll, `${where}: horizontal scroll`).toBe(0);
  expect(layout.unreachable, `${where}: navigation outside the window`).toEqual([]);
}
