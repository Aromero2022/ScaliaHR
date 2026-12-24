// D18 + D40, PR 7f-1: Glass's layer («Panel») on real pages of the production image.
// In light and dark the layer is there: the background with its veil, the pane under the page's content and,
// from 768 px, the navigation; nothing else on the page is translucent, and the one blur is the copy of the
// background under the pane (no backdrop-filter anywhere). Every text is measured on the pixels behind it, and
// every icon drawn in the text's color (support/text-contrast.ts), over the theme's own gradient and over three
// images at their worst: black, white, and a board of both with hard edges. No company can upload a background
// before PR 7f-2, so the test puts each image on the background itself. axe runs with the gradient and with the
// board. That is on /dashboard, /employees and /profile at 360, 768 and 1280 px; the other pages the suite lists
// (PROTECTED_PAGES, support/pages.ts: 17 of the 38 protected pages in all) are measured over the board at 360 and
// 1280 px, since the pane lies under all of a page's content. The pages outside that list are not measured here.
// In high contrast (the system's, or the app's own setting), with forced colors and with
// prefers-reduced-transparency there is no layer: no translucent color, no blur, no background; that is read on
// every element, drawn or not. The contrast measured goes to the artifacts as numbers (glass/contrast.jsonl),
// never with the page's text.
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { NO_BRAND } from "../../src/lib/theme/brand";
import { PRESETS } from "../../src/lib/theme/presets";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { collectStops, sweep, type Variant } from "./support/focus-ring";
import { HEIGHTS, PROTECTED_PAGES, WIDTHS, captureFullPage, layoutProblems, openProtected, watchPage } from "./support/pages";
import { textContrast } from "./support/text-contrast";
import { MODES, applyPreset, setMode, settle } from "./support/theme";

const glass = PRESETS.glass;
const PAGES = [
  { name: "inicio", path: "/dashboard" },
  { name: "empleados", path: "/employees" },
  { name: "mi-perfil", path: "/profile" },
] as const;
const LIGHT = MODES[0];
const LIGHT_AND_DARK = MODES.filter((m) => m.contrast === "no-preference");

/** A PNG of `size` × `size` px as a CSS image, each pixel a gray from 0 (black) to 255 (white). */
async function png(size: number, pixel: (x: number, y: number) => number): Promise<string> {
  const raw = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) raw.fill(pixel(x, y), (y * size + x) * 3, (y * size + x) * 3 + 3);
  const file = await sharp(raw, { raw: { width: size, height: size, channels: 3 } }).png().toBuffer();
  return `url("data:image/png;base64,${file.toString("base64")}")`;
}

const black = async () => `${await png(8, () => 0)} center / cover`;
/** Black and white squares of 24 px, with hard edges. */
const board = async () => `${await png(48, (x, y) => ((x < 24) === (y < 24) ? 0 : 255))} 0 0 / 48px 48px repeat`;
const BOARD = "imagen de tablero";

/** The backgrounds every text is measured over: the theme's gradient (null), and an image at its worst. */
async function backdrops(): Promise<{ name: string; background: string | null; axe: boolean }[]> {
  return [
    { name: "degradado", background: null, axe: true },
    { name: "imagen negra", background: await black(), axe: false },
    { name: "imagen blanca", background: `${await png(8, () => 255)} center / cover`, axe: false },
    { name: BOARD, background: await board(), axe: true },
  ];
}

/** Puts an image on Glass's background in place of the gradient (on the page's and on its blurred copy), as the image of PR 7f-2 will lie under the veil; null takes it away. */
async function setBackdrop(page: Page, background: string | null): Promise<void> {
  const images = await page.locator("[data-glass-image]").evaluateAll((els, value) => {
    for (const el of els) (el as HTMLElement).style.background = value ?? "";
    return els.length;
  }, background);
  expect(images, "the background's image and its copy").toBe(2);
  await settle(page);
}

/**
 * What the page has of the layer: whether its two boxes show, and every translucent background, filter and
 * backdrop-filter, on every element (one that is not drawn too). A box inside the frost says so in its name, so
 * the background and its copy are told apart.
 */
const layer = (page: Page) =>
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
      `${el.parentElement?.closest("[data-glass-frost]") ? "frost " : ""}${el.tagName.toLowerCase()}${[...el.attributes].filter((a) => a.name.startsWith("data-glass")).map((a) => `[${a.name}]`).join("")}`;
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
    return { backdrop: display("[data-glass-backdrop]"), frost: display("[data-glass-frost]"), translucent, blurred, unread };
  });

const SOLID = { backdrop: "none", frost: "none", translucent: {}, blurred: {}, unread: [] };

/**
 * The closed list: the veil (the background's and its copy's), the pane under the content and, from 768 px, the
 * navigation (under it, the dock is solid); the one blur is the image of the copy under that pane.
 */
const shown = (width: number) => ({
  backdrop: "block",
  frost: "block",
  translucent: {
    "div[data-glass-veil]": 0.72,
    "frost div[data-glass-veil]": 0.72,
    "frost div[data-glass-pane]": 0.8,
    ...(width >= 768 ? { "nav[data-glass-nav]": 0.8 } : {}),
  },
  blurred: { "frost div[data-glass-image]": "blur(12px)" },
  unread: [],
});

/** The theme's own gradient on the background and on its copy, and where the frost lies inside <main>. */
const shape = (page: Page) =>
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

function record(entry: Record<string, unknown>): void {
  const file = path.join(artifactsDir(), "glass", "contrast.jsonl");
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(entry)}\n`);
}

/**
 * Measures the page as it stands and checks that the measure looked where the layer is and left nothing out.
 * Returns its misses, for the caller to assert once. `nothingDisabled` is for the pages known to show no
 * disabled control.
 */
async function measure(page: Page, at: string, width: number, entry: Record<string, unknown>, nothingDisabled: boolean): Promise<string[]> {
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
async function setPanes(page: Page, percent: number): Promise<void> {
  await page.evaluate((value) => {
    document.documentElement.style.setProperty("--glass-veil", value);
    document.documentElement.style.setProperty("--glass-pane", value);
  }, `${percent}%`);
  await settle(page);
}

async function expectNoSideScroll(page: Page, where: string): Promise<void> {
  const layout = await layoutProblems(page);
  expect(layout.horizontalScroll, `${where}: horizontal scroll`).toBe(0);
  expect(layout.unreachable, `${where}: navigation outside the window`).toEqual([]);
}

test.describe("la capa de vidrio de Glass, «Panel» (D18, D40, PR 7f-1)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

  for (const target of PAGES) {
    for (const width of WIDTHS) {
      test(`${target.name} a ${width} px: translúcido en claro y oscuro con el contraste medido sobre el degradado y sobre imágenes adversas; sólido en alto contraste y con transparencia reducida`, async ({ page }) => {
        // 2 modes × 4 backgrounds measured, 6 axe scans and 4 captures on one load.
        test.setTimeout(180_000);
        const problems = watchPage(page);
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await openProtected(page, target.path);
        await applyPreset(page, glass);
        const images = await backdrops();
        const misses: string[] = [];

        for (const mode of MODES) {
          await setMode(page, glass, mode);
          const where = `${target.name} ${width}px ${mode.name}`;
          if (mode.contrast === "more") {
            expect(await layer(page), `${where}: no layer in high contrast`).toEqual(SOLID);
            await expectNoWcagViolations(page, `glass/${target.name} ${width}px (${mode.name})`);
            await expectNoSideScroll(page, where);
            continue;
          }
          expect(await layer(page), `${where}: the layer`).toEqual(shown(width));
          // The theme's gradient on the background and on its copy; the pane 8 px inside <main> on its four sides.
          expect(await shape(page), `${where}: the gradient and the pane's place`).toEqual({ gradients: [2, 2], inset: [8, 8, 8, 8], mainFillsWindow: true });
          for (const image of images) {
            await setBackdrop(page, image.background);
            const at = `${where}, ${image.name}`;
            misses.push(...(await measure(page, at, width, { page: target.name, width, mode: mode.name, background: image.name }, true)));
            if (image.axe) {
              await expectNoWcagViolations(page, `glass/${target.name} ${width}px (${mode.name}, ${image.name})`);
              await captureFullPage(page, path.join(artifactsDir(), "captures", "glass", `${target.name}-${width}-${mode.name}-${image.name.replaceAll(" ", "-")}.png`));
            }
          }
          await setBackdrop(page, null);
          await expectNoSideScroll(page, where);
        }

        // prefers-reduced-transparency goes through CDP (Playwright has no option for it), all the features in
        // each call; after this the page's media are the CDP's, so it comes last.
        const cdp = await page.context().newCDPSession(page);
        for (const scheme of ["light", "dark"] as const) {
          await cdp.send("Emulation.setEmulatedMedia", {
            features: [
              { name: "prefers-reduced-transparency", value: "reduce" },
              { name: "prefers-color-scheme", value: scheme },
              { name: "prefers-contrast", value: "no-preference" },
              { name: "prefers-reduced-motion", value: "reduce" },
            ],
          });
          await settle(page);
          const media = await page.evaluate(() =>
            ["(prefers-reduced-transparency: reduce)", "(prefers-color-scheme: dark)", "(prefers-contrast: more)"].map((q) => matchMedia(q).matches),
          );
          expect(media, "the emulated media features apply").toEqual([true, scheme === "dark", false]);
          expect(await layer(page), `${target.name} ${width}px ${scheme}: no layer with reduced transparency`).toEqual(SOLID);
          await expectNoSideScroll(page, `${target.name} ${width}px ${scheme}, reduced transparency`);
        }
        await cdp.detach();

        expect([...new Set(misses)]).toEqual([]);
        expect(problems()).toEqual([]);
      });
    }
  }

  test("la medida sí falla con un panel más claro: 30 % de velo y de panel sobre una imagen negra", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openProtected(page, "/dashboard");
    await applyPreset(page, glass);
    await setMode(page, glass, LIGHT);
    await setPanes(page, 30);
    await setBackdrop(page, await black());
    const report = await textContrast(page, "control");
    expect(report.worst.pane, "the worst text on the pane").toBeLessThan(4.5);
    expect(report.worst.nav, "the worst text on the navigation").toBeLessThan(4.5);
    expect(report.misses.some((m) => m.includes("(pane)")), "misses on the pane").toBe(true);
    expect(report.misses.some((m) => m.includes("(nav)")), "misses on the navigation").toBe(true);
  });

  test("el barrido del foco lee la imagen bajo la capa: pasa con los valores de «Panel» y falla sin velo ni panel", async ({ page }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openProtected(page, "/dashboard");
    const stops = await collectStops(page, "page", false);
    expect(stops.closed, "the page's focus order closes").toBe(true);
    // The navigation's links are among them: their rings lie over the translucent navigation.
    expect(stops.names.filter((name) => name.startsWith("link ")).length, "links in the focus order").toBeGreaterThan(3);
    const variant: Variant = { id: "glass", brand: NO_BRAND, label: "glass", modes: [LIGHT] };
    expect(await sweep(page, "control", [variant], "page"), "the rings over the layer as shipped").toEqual([]);
    // With nothing over the image its two ends are black and white: every ring lies between them. Glass's ring
    // reaches 3:1 on both, so only the check of the interval can fail it.
    await setPanes(page, 0);
    const misses = await sweep(page, "control", [variant], "page");
    expect(misses.filter((m) => m.includes("an image behind the ring can show the ring's own color")).length, "rings between the image's two ends").toBeGreaterThan(0);
    expect(misses.filter((m) => m.includes("cannot read")), "rings the sweep could not read").toEqual([]);
  });

  test("en una página más corta que la ventana, el panel llega al final de la ventana", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 6000 });
    await openProtected(page, "/profile");
    await applyPreset(page, glass);
    await setMode(page, glass, LIGHT);
    expect(await page.evaluate(() => document.documentElement.scrollHeight === window.innerHeight), "the page is shorter than the window").toBe(true);
    expect(await shape(page)).toEqual({ gradients: [2, 2], inset: [8, 8, 8, 8], mainFillsWindow: true });
  });

  test("sin capa también con el ajuste de alto contraste de la app (data-contrast=more), con colores forzados y en otro preset", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await openProtected(page, "/dashboard");
    await applyPreset(page, glass);
    await setMode(page, glass, LIGHT);
    expect(await layer(page), "the layer shows before").toEqual(shown(1280));

    await page.evaluate(() => document.documentElement.setAttribute("data-contrast", "more"));
    await settle(page);
    expect(await layer(page), "the app's own high contrast").toEqual(SOLID);
    await page.evaluate(() => document.documentElement.setAttribute("data-contrast", "auto"));
    await settle(page);
    expect(await layer(page), "the layer is back").toEqual(shown(1280));

    await page.emulateMedia({ forcedColors: "active" });
    await settle(page);
    expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches), "forced colors apply").toBe(true);
    expect(await layer(page), "forced colors").toEqual(SOLID);
    await page.emulateMedia({ forcedColors: "none" });
    await settle(page);
    expect(await layer(page), "the layer is back").toEqual(shown(1280));

    await applyPreset(page, PRESETS.clean);
    expect(await layer(page), "another preset").toEqual(SOLID);
  });
});

test.describe("la capa de vidrio bajo el contenido de las demás páginas que lista la suite (D18, D40, PR 7f-1)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });

  // The administrator opens every page of PROTECTED_PAGES; the three of the suite above are measured there.
  for (const target of PROTECTED_PAGES.filter((p) => !PAGES.some((own) => own.path === p.path))) {
    for (const width of [360, 1280] as const) {
      test(`${target.name} a ${width} px: sobre la imagen de tablero, en claro y oscuro, todo texto queda sobre el panel, la navegación o una superficie sólida, con su contraste`, async ({ page }) => {
        test.setTimeout(90_000);
        const problems = watchPage(page);
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await openProtected(page, target.path);
        await applyPreset(page, glass);
        await setBackdrop(page, await board());
        const misses: string[] = [];
        for (const mode of LIGHT_AND_DARK) {
          await setMode(page, glass, mode);
          const at = `${target.name} ${width}px ${mode.name}, ${BOARD}`;
          expect(await layer(page), `${at}: the layer`).toEqual(shown(width));
          misses.push(...(await measure(page, at, width, { page: target.name, width, mode: mode.name, background: BOARD }, false)));
          await expectNoSideScroll(page, at);
        }
        expect([...new Set(misses)]).toEqual([]);
        expect(problems()).toEqual([]);
      });
    }
  }
});
