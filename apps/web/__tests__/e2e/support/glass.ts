// D18 + D40, PR 7f-1: what the e2e reads of Glass's layer, shared since PR 7f-2 by theme-glass.spec.ts (the layer
// over the theme's gradient, with each image put on the background itself) and the last group of
// admin-theme.spec.ts (the company's image, served by the app). Moved here from theme-glass.spec.ts as they were.
// PR 7f-3: the three variants («Panel», «Tarjetas», «Intenso»). In the last two the panes are the cards and the strips
// behind loose text and controls, each a marked element, over one blurred background.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { GLASS_LAYER, GLASS_VARIANTS, withGlassVariant, type GlassVariant } from "../../../src/lib/theme/glass-variant";
import { PRESETS } from "../../../src/lib/theme/presets";
import { artifactsDir } from "./env";
import { GLASS_VARIANT_SWEEP, collectStops, sweep } from "./focus-ring";
import { glassPhoto } from "./glass-photo";
import { HEIGHTS, WIDTHS, layoutProblems } from "./pages";
import { growToPage, textContrast, type TextContrast } from "./text-contrast";
import { MODES, applyPreset, setMode, settle, type Mode } from "./theme";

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
export const white = async () => `${await png(8, () => 255)} center / cover`;
export const BOARD = "imagen de tablero";
const BLACK = "imagen negra";
const WHITE = "imagen blanca";
export const GRADIENT = "degradado";
export const PHOTO = "foto generada";

/** The names of the three variants in the tests' titles, records and pictures. */
export const VARIANT_NAME: Readonly<Record<GlassVariant, string>> = { panel: "Panel", cards: "Tarjetas", intense: "Intenso" };
/** Glass without high contrast: the modes that have the layer. */
export const LIGHT_AND_DARK = MODES.filter((m) => m.contrast === "no-preference");
type LayerMode = (typeof LIGHT_AND_DARK)[number]["name"];

/**
 * PR 7f-3: the image under which a pane is worst in each mode, in the three variants: a light pane is darkest over
 * black, and a dark one lightest over white. theme-glass.spec.ts proves it on its three pages, where every
 * background is measured (expectWorstImage); the walk over the 39 routes measures over this one.
 */
export const WORST_IMAGE: Readonly<Partial<Record<LayerMode, { name: string; background: () => Promise<string> }>>> = {
  claro: { name: BLACK, background: black },
  oscuro: { name: WHITE, background: white },
};

/** The backgrounds every text is measured over: the theme's gradient (null), an image at its worst and, since PR 7f-3, a generated photograph (glass-photo.ts). */
export async function backdrops(): Promise<{ name: string; background: string | null; axe: boolean }[]> {
  const photo = `url("data:image/jpeg;base64,${(await glassPhoto(1200, 800)).toString("base64")}") center / cover`;
  return [
    { name: GRADIENT, background: null, axe: true },
    { name: BLACK, background: await black(), axe: false },
    { name: WHITE, background: await white(), axe: false },
    { name: BOARD, background: await board(), axe: true },
    { name: PHOTO, background: photo, axe: false },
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
    // PR 7f-3: a card and a strip are named by their mark alone, whatever element carries it.
    const name = (el: Element) =>
      el.matches("[data-glass-card]") ? "card" : el.matches("[data-glass-strip]") ? "strip" : `${el.parentElement?.closest("[data-glass-frost]") ? "frost " : el.parentElement?.closest("[data-glass-nav-frost]") ? "nav frost " : ""}${el.tagName.toLowerCase()}${[...el.attributes].filter((a) => a.name.startsWith("data-glass")).map((a) => `[${a.name}]`).join("")}`;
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

/** PR 7f-3: the alphas of every marked card and strip, drawn or not, without repeats. */
const marks = (page: Page) =>
  page.evaluate(() => {
    const alphas = (selector: string) => [
      ...new Set(
        [...document.querySelectorAll(selector)].map((el) => {
          const color = getComputedStyle(el).backgroundColor;
          const m = /^rgb\(|^rgba\(.*, ([\d.]+)\)$|^color\(srgb .*?(?: \/ ([\d.]+))?\)$/.exec(color);
          return m ? Math.round(Number(m[1] ?? m[2] ?? 1) * 100) / 100 : Number.NaN;
        }),
      ),
    ];
    return { card: alphas("[data-glass-card]"), strip: alphas("[data-glass-strip]") };
  });

/**
 * PR 7f-3: the page has the variant's layer and nothing else translucent. Every marked card and strip has the pane's
 * color in «Tarjetas» and «Intenso»; in «Panel», and without the layer (null), a card is solid and a strip paints
 * nothing. Returns whether the page has cards and strips. PR 7g-3: `sample` is «Panel» on a page that also draws a
 * sample of it (the assistant's step 2), whose own boxes join the list with their own values.
 */
export async function expectLayer(page: Page, at: string, width: number, variant: GlassVariant | null, sample?: "panel"): Promise<{ card: boolean; strip: boolean }> {
  const found = await marks(page);
  const panes = variant !== null && variant !== "panel";
  expect(found.card.filter((a) => a !== (panes ? GLASS_LAYER[variant].pane : 1)), `${at}: cards with another opacity`).toEqual([]);
  expect(found.strip.filter((a) => a !== (panes ? GLASS_LAYER[variant].pane : 0)), `${at}: strips with another opacity`).toEqual([]);
  const has = { card: found.card.length > 0, strip: found.strip.length > 0 };
  const expected = variant === null ? SOLID : shown(width, variant, has);
  const { veil, pane } = GLASS_LAYER.panel;
  expect(await layer(page), `${at}: ${variant === null ? "no layer" : "the layer"}`).toEqual(
    sample
      ? {
          ...expected,
          translucent: { ...expected.translucent, "div[data-glass-preview-veil]": veil, "div[data-glass-preview-pane]": pane },
          blurred: { ...expected.blurred, "div[data-glass-preview-image]": "blur(12px)" },
        }
      : expected,
  );
  return has;
}

/**
 * The closed list: the veil (the background's and its copies'), the pane under the content and the navigation's
 * pane; the blurs are the images of the two copies under those panes. PR 7f-2: the navigation's pane lies in a
 * frost of its own, drawn from 768 px (under it, the dock is solid: the frost's boxes keep the layer's colors and
 * are not drawn), and the navigation itself has no translucent color.
 * PR 7f-3: in «Tarjetas» and «Intenso» there is no pane under the content (its frost is not drawn): the page's
 * background is the one that is blurred, and the panes are the cards and the strips `has` says the page has.
 */
export const shown = (width: number, variant: GlassVariant = "panel", has: { card: boolean; strip: boolean } = { card: true, strip: true }) => {
  const { veil, pane } = GLASS_LAYER[variant];
  const panel = variant === "panel";
  return {
    backdrop: "block",
    frost: panel ? "block" : "none",
    navFrost: width >= 768 ? "block" : "none",
    translucent: {
      "div[data-glass-veil]": veil,
      "frost div[data-glass-veil]": veil,
      "frost div[data-glass-pane]": pane,
      "nav frost div[data-glass-veil]": veil,
      "nav frost div[data-glass-nav-pane]": pane,
      ...(!panel && has.card ? { card: pane } : {}),
      ...(!panel && has.strip ? { strip: pane } : {}),
    },
    blurred: {
      ...(panel ? {} : { "div[data-glass-image]": "blur(12px)" }),
      "frost div[data-glass-image]": "blur(12px)",
      "nav frost div[data-glass-image]": "blur(12px)",
    },
    unread: [],
  };
};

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
  return (await measured(page, at, width, "panel", entry, nothingDisabled)).misses;
}

/** measure() in any of the variants (PR 7f-3), with the whole report. */
export async function measured(
  page: Page,
  at: string,
  width: number,
  variant: GlassVariant,
  entry: Record<string, unknown>,
  nothingDisabled: boolean,
): Promise<TextContrast> {
  const report = await textContrast(page, at);
  const { misses: _misses, ...numbers } = report;
  record({ ...entry, variant: VARIANT_NAME[variant], ...numbers });
  // Text on the pane and, on the navigation, its icons from 768 px (the rail shows nothing else) and its labels
  // at 1280 px, where it is expanded; under 768 px the dock is solid.
  // PR 7f-3: the panes are the one under the content in «Panel», and the cards and the strips in the other two.
  const { pane, card, strip } = report.measured;
  if (variant === "panel") {
    expect(pane, `${at}: texts measured on the pane`).toBeGreaterThan(0);
    expect([card, strip, report.icons.card, report.icons.strip], `${at}: nothing on a translucent card or strip`).toEqual([0, 0, 0, 0]);
  } else {
    expect(card + strip, `${at}: texts measured on the cards and the strips`).toBeGreaterThan(0);
    expect([pane, report.icons.pane], `${at}: nothing on a pane under the content`).toEqual([0, 0]);
  }
  if (width >= 768) expect(report.icons.nav, `${at}: icons measured on the navigation`).toBeGreaterThan(0);
  if (width >= 1280) expect(report.measured.nav, `${at}: texts measured on the navigation`).toBeGreaterThan(0);
  if (width < 768) expect([report.measured.nav, report.icons.nav], `${at}: the dock is solid`).toEqual([0, 0]);
  // Nothing sits straight on the background, or on a translucent layer that is not the layer's.
  expect([report.measured.backdrop, report.icons.backdrop], `${at}: texts and icons straight on the background`).toEqual([0, 0]);
  expect([report.measured.other, report.icons.other], `${at}: texts and icons on another translucent layer`).toEqual([0, 0]);
  // A field's own text is not read: every field keeps a solid color under it, where D40's pairs and axe judge it.
  expect({ ...report.fields, solid: 0 }, `${at}: fields on a translucent layer`).toEqual({ pane: 0, nav: 0, card: 0, strip: 0, backdrop: 0, solid: 0, other: 0 });
  // Nothing is left out because something is painted over it; nor, where no control is disabled, for that.
  expect(report.covered, `${at}: texts, icons and fields something is painted over`).toBe(0);
  if (nothingDisabled) expect(report.inactive, `${at}: texts, icons and fields of a disabled control`).toBe(0);
  return report;
}

/** The lowest ratios of a report over the layer: of its texts and icons on a pane, and of its controls' boundaries; Infinity for a kind it has none of. */
function lowest(report: TextContrast): Record<"texts" | "icons" | "boundaries", number> {
  const onPanes = (worst: TextContrast["worst"]) => Math.min(...(["pane", "nav", "card", "strip"] as const).map((under) => worst[under] ?? Number.POSITIVE_INFINITY));
  return { texts: onPanes(report.worst), icons: onPanes(report.worstIcon), boundaries: report.worstBorder ?? Number.POSITIVE_INFINITY };
}

/** PR 7f-3: over every background of one page, width, variant and mode, the lowest ratio of each kind is over the mode's worst image (WORST_IMAGE). */
export function expectWorstImage(reports: ReadonlyMap<string, TextContrast>, mode: Mode, at: string): void {
  const worst = WORST_IMAGE[mode.name as LayerMode];
  const own = worst && reports.get(worst.name);
  if (!own) throw new Error(`${at}: nothing measured over the worst image`);
  for (const kind of ["texts", "icons", "boundaries"] as const) {
    const lower = [...reports].filter(([, report]) => lowest(report)[kind] < lowest(own)[kind]).map(([name, report]) => `${name}: ${lowest(report)[kind].toFixed(2)}:1`);
    expect(lower, `${at}: backgrounds with ${kind} under the ${lowest(own)[kind].toFixed(2)}:1 of «${worst.name}»`).toEqual([]);
  }
}

/** The place and size of everything the page shows, without the layer's own boxes: a variant moves nothing (D41). */
const places = (page: Page) =>
  page.evaluate(() =>
    [...document.body.querySelectorAll("*")]
      .filter((el) => !el.closest("[data-glass-backdrop], [data-glass-frost], [data-glass-nav-frost], script, style"))
      .map((el) => {
        const r = el.getBoundingClientRect();
        return `${el.tagName.toLowerCase()} ${[r.x, r.y, r.width, r.height].map((v) => Math.round(v * 2) / 2).join(" ")}`;
      }),
  );

/** PR 7f-3: the page is the one its route names, whole: not a denied access or a missing record, and no read of it failed. */
async function expectWholePage(page: Page, name: string): Promise<void> {
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 1, name: /^(Acceso denegado|404)$/ }), `${name}: the page itself`).toHaveCount(0);
  expect((await main.getByRole("alert").allInnerTexts()).filter((text) => text.trim() !== ""), `${name}: alerts on a page just opened`).toEqual([]);
}

/** Leaves the page as it opened: no focus, so the next Tab starts from its top, and every scroller back at its start, where a sweep of the focus moved it. */
const startOver = (page: Page) =>
  page.evaluate(() => {
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute("tabindex");
    for (const el of document.querySelectorAll("body *")) if (el.scrollLeft !== 0 || el.scrollTop !== 0) el.scrollTo(0, 0);
  });

/** The two editors whose messages take a solid box of their own along with their text (mdf-config-editor.tsx, template-editor.tsx). */
const BOXED_WITH_TEXT = "#config-status, #template-status";

/**
 * PR 7f-3: the places of the page's messages (alert, status, aria-live) that have no card, strip or solid color
 * behind them. Most are empty when a page opens, so no measure of its texts reads them. One that is not in the page
 * until it has something to say is glass-cards.test.ts's, in the source.
 */
const bareMessages = (page: Page) =>
  page.evaluate((boxed) =>
    [...document.querySelectorAll("main :is([role='alert'], [role='status'], [aria-live])")]
      .filter((el) => {
        if (el.closest(`dialog, .sr-only, ${boxed}`)) return false;
        for (let p: Element | null = el; p && p.tagName !== "MAIN"; p = p.parentElement) {
          if (p.matches("[data-glass-card], [data-glass-strip]")) return false;
          const color = getComputedStyle(p).backgroundColor;
          if (color !== "transparent" && !/, 0\)$/.test(color)) return false;
        }
        return true;
      })
      .map((el) => `${el.tagName.toLowerCase()}#${el.id} ${el.getAttribute("role") ?? "aria-live"} in ${el.parentElement?.className}`),
    BOXED_WITH_TEXT,
  );

/**
 * PR 7f-3: measures one protected page, already open, in the three variants, in light and dark, at 360, 768 and
 * 1280 px, each over its mode's worst image, and checks that a variant moves nothing. At each width it also reads
 * the focus ring of every control of the page over any image (focus-ring.ts). Returns its misses, for the caller to
 * assert once. The page is loaded once: the window grows to the page's height at each width, and the variant, the
 * mode and the image are put in place.
 */
export async function walkGlass(page: Page, route: string, name: string, sample?: "panel"): Promise<string[]> {
  const misses: string[] = [];
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expectWholePage(page, name);
  expect(await bareMessages(page), `${name}: messages that would show straight on the background`).toEqual([]);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: HEIGHTS[width] });
    await startOver(page);
    const stops = await collectStops(page, "page", false);
    expect([stops.names[0], stops.closed], `${name} ${width}px: the page's focus order, from its first stop to its last`).toEqual(['link "Saltar al contenido"', true]);
    misses.push(...(await sweep(page, `${name} ${width}px, foco`, GLASS_VARIANT_SWEEP, "page")));
    await startOver(page);
    await growToPage(page);
    let still: string[] | null = null;
    for (const variant of GLASS_VARIANTS) {
      await applyPreset(page, PRESETS.glass, variant);
      for (const mode of LIGHT_AND_DARK) {
        const worst = WORST_IMAGE[mode.name as LayerMode];
        if (!worst) throw new Error(`no worst image for ${mode.name}`);
        await setBackdrop(page, await worst.background());
        await setMode(page, withGlassVariant(PRESETS.glass, variant), mode);
        const at = `${name} ${width}px ${VARIANT_NAME[variant]} ${mode.name}, ${worst.name}`;
        await expectLayer(page, at, width, variant, sample);
        misses.push(...(await measured(page, at, width, variant, { suite: "rutas", route, page: name, width, mode: mode.name, background: worst.name }, false)).misses);
        const now = await places(page);
        still ??= now;
        expect(now.filter((place, i) => place !== still?.[i]).slice(0, 5), `${at}: what the variant or the mode moved`).toEqual([]);
        expect(now.length, `${at}: elements on the page`).toBe(still.length);
      }
    }
    await expectNoSideScroll(page, `${name} ${width}px`);
  }
  return [...new Set(misses)];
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
