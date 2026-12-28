// D18 (Phase 11, PR 7c): «Tema» and the company's login, end to end. This
// suite's own administrator (E2E_SUITE_ADMINS: Teresa Lozano, adminTema) holds
// admin.manage_theme alone (the user's answer 5): the hub and ⌘K show her
// «Tema» only, and no other tool opens. scripts/e2e-accounts.mjs stores
// the company's brand files through local Storage and leaves a draft of Clean
// without the login brand that names them. With the keyboard she saves Soft
// with the brand and publishes it; both web processes serve it within their
// 60 s (get-tenant-theme.ts). On the company's subdomain the login and
// «Olvidé mi contraseña» carry its preset, its logo (its name as text) and its
// background, which /login/brand serves; the privacy notice keeps its solid
// place. The app's own host, a subdomain of no company and a version without
// the opt-in all show Scalia's brand and ask /login/brand for nothing. The
// layout shift of the login is measured with the fonts late (Source Sans 3 for
// Soft, Source Serif 4 for Editorial's headings, Inter for Clean). A restore
// publishes a copy of version 1; going back to the default theme ends the
// suite, and it waits until both processes serve Clean again, so the next
// suite starts from it. If a step fails, afterAll retires what is published.
//
// PR 7d, the editor (the user's answers 2 to 8 of 2026-12-19): before any save,
// the exact-color fields start hidden; a malformed color and one under 3:1 are
// said in plain words, block saving and publishing (no Server Action leaves
// the page) and stay out of the preview; «Aplicar sugerencia» puts the nearest
// color that passes; another preset keeps the color and checks it again;
// «Descartar cambios» puts the form back; axe runs on the form with its error.
// Version 1 then carries a primary suggestion, the navy header and Atkinson
// Hyperlegible, chosen with the arrows: the app and the company's login show
// them (the app's host and the company code keep Clean), the ring on the
// header bar is the bar's text and the ⌘K dialog keeps the preset's, and the
// layout shift is measured with Atkinson too. Version 2, Editorial with «Usar
// la del estilo», keeps the serif headings. At the end «Descartar borrador»
// discards a new draft with its confirmation, and the theme in use stays.
//
// PR 7d-2 (the user's answer 11): axe in the 6 presets × 4 modes at 360 and
// 1280 px on three of this tool's states, the presets swapped in place
// (support/theme.ts): right after the first test, with draft 1 and nothing
// published, «Publicar»'s confirmation (cancelled) and the editor with a
// malformed color (taken back with «Descartar cambios»), with no Server
// Action sent; and, at the end, the version history with the suite's four
// versions, Clean served again.
//
// PR 7e-1 (the user's answers 4 to 8 of 2026-12-21), before that history: the
// draft's images. With an unsaved preset chosen, a JPEG wider than 2000 px
// goes into a new draft as WebP within the box, without reloading (the form
// keeps the preset); with a browser that cannot write WebP, a JPEG background
// goes as PNG, without the login opt-in and with its help; an SVG with
// arrowheads is refused with its plain message; a replaced logo's file is
// soft-deleted; «Quitar» with the keyboard; the logo's colors are offered
// under each color and none is checked on its own. Another tab's upload makes
// this one out of date: its upload is refused with the 7d conflict and
// «Cargar la versión vigente» shows the draft as it is. axe in the 6 presets ×
// 4 modes at 360 and 1280 px with the images and the logo's colors; the draft
// is discarded at the end. The images are made on each run.
//
// PR 7f-2 (D18, D40, D75), a second group of tests after all of that, with a version of its own: the company's
// image behind Glass's layer. The administrator finds the space «Fondo de Glass» with any style, uploads a picture
// made on this run (support/glass-photo.ts: a drawing with a photograph's character; no picture is kept in the
// repository), sees it in the preview once Glass is the style chosen (the draft's image, from its signed link;
// «Claro» and «Oscuro» only, and solid for whoever asks for more contrast, forced colors or less transparency) and
// publishes it with Glass. Both web processes then name the image in the page (/api/brand/<id>/<sha256>, as the
// logos). As an employee, on /dashboard and /employees at 360, 768 and 1280 px, in light and dark, the layer is
// the closed list of support/glass.ts over that image, framed as decided (it covers the window, centered, and
// does not scroll), and every text and icon is measured on the pixels behind it (support/text-contrast.ts, WCAG
// 2.2 AA), over the picture and over the three adverse images of PR 7f-1 (black, white, a board of both), which
// the test serves in the image's place at its own address, so each one goes through the page's own CSS. In high
// contrast (the system's, or the app's own setting), with forced colors and with prefers-reduced-transparency,
// set before the page loads, there is no layer and the image is never asked for. No page scrolls sideways. The
// company's login, with its brand and Glass published, neither names nor asks for the image. At the end the
// administrator goes back to the default theme: both processes serve Clean again, no page names the image, and
// its address answers as one that never existed. The contrast measured goes to the artifacts as numbers
// (glass/contrast-admin-theme.jsonl), never with the page's text. These tests live here because «Tema» opens with this
// suite's administrator and no other suite's (__tests__/scripts/e2e-suite-admins.test.ts).
//
// PR 7f-3 (D18, D40; the user's answers 8 to 12 of 2026-12-25), a third group, from the default theme again: Glass's
// variants in the editor. «Variante de Glass» is there only with Glass chosen, right under «Estilo», with «Panel» the
// first time; the preview's «Claro» and «Oscuro» change as the arrows move it, before saving, with the variant's own
// values and colors, and its texts are measured on their pixels; the samples with more contrast, and all of them for
// whoever asks for more contrast, forced colors or less transparency, stay solid. #dc2626 is taken by «Panel»,
// «Tarjetas» and another style and refused by «Intenso», with today's notice: nothing is saved, and «Aplicar
// sugerencia» puts a color that passes. «Tarjetas» and then «Intenso» are saved and published with the keyboard: both
// web processes serve each one, an employee gets its layer and its colors, and the versions say «Glass · Tarjetas» and
// «Glass · Intenso». The variant waits in the draft with another style chosen; a restore brings its version's; after
// «Volver al tema predeterminado» the next draft starts in «Panel». The contrast of every page in the three variants
// is theme-glass-routes.spec.ts's.
//
// PR 7g-1 (the user's answer 13 of 2026-12-25), a last group: the crop. The uploads above choose «Usar la imagen
// completa» in it, so what they store is what they stored before. Here a JPEG that is not square becomes the favicon
// with the keyboard alone, and the part stored is the part chosen (its color says so); a logo is cropped by dragging
// the frame and its corner; a background starts with the shape of a screen; leaving the crop by any of its three ways
// sends nothing and gives the focus back. An animated WebP, larger than the space's box, is refused in words instead
// of being sent as a still picture, and an image that is too heavy or too small says the space's limit and what to do,
// all before any request. axe and no side scroll with the crop open, at 360, 768 and 1280 px, in light and dark.
//
// PR 7g-2 (the user's decisions of 2026-12-25 and 2026-12-26), in the same group: an animated PNG or SVG is refused as
// the animated WebP is, before any request; an SVG of one color over a clear canvas is stored, and one that draws
// nothing is refused by the server, in words, the image of the space as it was. With each write held back, as on a slow
// connection, the focus waits on the image's space and comes back.
import { randomBytes, randomInt } from "node:crypto";
import path from "node:path";
import { expect, test, type Browser, type Locator, type Page, type Response, type Route } from "@playwright/test";
import sharp from "sharp";
import { messages } from "../../src/lib/i18n/es-MX";
import { BRAND_FONTS, NO_BRAND, brandedPreset, primaryPasses, primarySuggestions, secondarySuggestions, suggestPrimary, type Brand } from "../../src/lib/theme/brand";
import { barLogoVariant } from "../../src/lib/theme/bar-logo";
import { THEME_IMAGE_SPACES, type ThemeImageSpace } from "../../src/lib/theme/image-spaces";
import { GLASS_LAYER, GLASS_VARIANTS, paintedColors, withGlassVariant, type GlassVariant } from "../../src/lib/theme/glass-variant";
import { PRESETS } from "../../src/lib/theme/presets";
import { FONT_STACKS, PRESET_IDS, type FontId, type PresetId, type ThemePreset } from "../../src/lib/theme/tokens";
import { ANIMATED_SVGS, EMPTY_SVGS, STILL_SVGS, animatedPng, pngText } from "../storage/image-fixtures";
import { expectNoWcagViolations } from "./support/axe";
import { setStoredPreferences } from "./support/display-preferences";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { SOLID, expectLayer, expectNoSideScroll, layer, measure, record, shape, shown } from "./support/glass";
import {
  FRAMED,
  LIGHT_AND_DARK,
  NOT_FOUND,
  PHOTO_IN_PAGE,
  SHOWS,
  discardDraft,
  distance,
  fetched,
  framing,
  images,
  intercept,
  photoPath,
  published,
  retirePublished,
  strip,
  untilImageShows,
  withoutPhoto,
  type Published,
} from "./support/glass-image";
import { glassPhoto } from "./support/glass-photo";
import { withDb } from "./support/local-stack";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";
import { CLEAN_VARIANTS, FOCUS_WINDOWS, collectStops, shellStops, sweep } from "./support/focus-ring";
import { DEMO_TENANT, untilBothShow } from "./support/tenant-zone";
import { textContrast } from "./support/text-contrast";
import { MODES, axeEveryPreset, expectServerTheme, expectedColors, setMode, settle } from "./support/theme";

const PAGE = "/admin-center/theme";
/** PR 7g-4: named whole for assistive technology, «Quitar» on the screen (the user's answer 1 of 2026-12-27). */
const removeStop = (space: string) => `'button "Quitar: ${space}"': Quitar`;
/** «Tema» as the seed leaves it: a draft with both logos, the favicon and the login's background; PR 7f-2: and no background for Glass, whose space has no «Quitar». */
const THEME_EDITOR = [
  'link "Volver a Administración"',
  // PR 7g-3: the way to the assistant, inside its invitation: this company has published nothing yet.
  'link "Usar el asistente"',
  'radio "Clean" [checked]',
  'radio "Usar el del estilo" [checked]',
  'radio "Usar el del estilo" [checked]',
  'radio "Usar la del estilo" [checked]',
  'button "Opciones avanzadas"',
  'checkbox "Usar la marca de la empresa en el inicio de sesión"',
  'button "Subir: Logo para fondos claros"',
  removeStop("Logo para fondos claros"),
  'button "Subir: Logo para fondos oscuros"',
  removeStop("Logo para fondos oscuros"),
  'button "Subir: Favicon"',
  removeStop("Favicon"),
  'button "Subir: Fondo del inicio de sesión"',
  removeStop("Fondo del inicio de sesión"),
  'button "Subir: Fondo de Glass"',
  'button "Guardar borrador"',
  'button "Publicar"',
  'button "Descartar borrador"',
];

const DEMO_SLUG = "acme-corp";
/** Both processes serve a new published version within 60 s (get-tenant-theme.ts); 15 s of margin. */
const BOTH_PROCESSES_MS = 75_000;
/** How late every font arrives in the layout-shift measurement: after the first paint, as on a slow connection. */
const FONT_DELAY_MS = 1_500;
/** The layout shift the login may have when its fonts arrive late (Core Web Vitals call 0.1 good; the plan's budget). */
const CLS_BUDGET = 0.02;
// Both processes are polled on the hub: it spends no read token, and /dashboard does (listMyTakeAction, D28), so
// polling it would use up the account's 30 reads a minute and the next page would answer «Demasiados intentos».
const POLL = "/admin-center";
// PR 7e-2a: one logo in the bar, an <img> from /api/brand with no variant anywhere in the page (its HTML or its RSC
// payload). Version 2's two logos carry data-bar-logo, so this tells version 3's bar from version 2's.
const ONE_BAR_LOGO = /^(?![\s\S]*data-bar-logo(?!-))[\s\S]*<img[^>]*src="\/api\/brand\//;

const t = messages.themeManager;
/** Version 1's primary color: the first suggestion of Soft that Editorial takes too, since version 2 is Editorial with it. */
const V1_PRIMARY = primarySuggestions(PRESETS.soft).findIndex((s) => primaryPasses(PRESETS.editorial, s.hex));
const V1_PRIMARY_SUGGESTION = primarySuggestions(PRESETS.soft)[V1_PRIMARY];
const NAVY = secondarySuggestions()[0]!;
/** Version 1's brand, chosen with the arrows: that primary color, the first header suggestion (navy) and Atkinson. */
const V1_BRAND: Brand = { primary: V1_PRIMARY_SUGGESTION?.hex ?? null, secondary: NAVY.hex, font: "atkinson-hyperlegible" };
/** A light blue that does not reach 3:1 on Clean's light surfaces. */
const LOW = "#93c5fd";

const main = (page: Page) => page.getByRole("main");
const draftSection = (page: Page) => main(page).getByRole("region", { name: t.draftHeading, exact: true });
const group = (page: Page, legend: string) => main(page).getByRole("group", { name: legend, exact: true });
const colorRadio = (page: Page, legend: string, name: string) => group(page, legend).getByRole("radio", { name, exact: true });
const fontRadio = (page: Page, name: string) => group(page, t.fontLegend).getByRole("radio", { name, exact: true });
/** A --theme-* variable on one preview tile (light, dark, more-light, more-dark): what the inert sample is drawn with. */
const previewVar = (page: Page, mode: string, variable: string) =>
  page.locator(`[data-theme-preview="${mode}"] [inert]`).evaluate((el, name) => (el as HTMLElement).style.getPropertyValue(name).trim(), variable);
/** #rrggbb as getComputedStyle writes it. */
const rgb = (hex: string) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")})`;
const toast = (page: Page, text: string) => page.locator("[data-toast]").filter({ hasText: text });
const presetRadio = (page: Page, id: PresetId) => main(page).getByRole("radio", { name: PRESETS[id].label, exact: true });
const brandBox = (page: Page) => main(page).getByRole("checkbox", { name: "Usar la marca de la empresa en el inicio de sesión" });
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });

/** A URL of the app on a subdomain of its host (acme-corp.localhost), which names the company by itself (D21). */
function onSubdomain(pathname: string, subdomain = DEMO_SLUG): string {
  const base = new URL(test.info().project.use.baseURL ?? "http://localhost:3000");
  base.hostname = `${subdomain}.${base.hostname}`;
  return new URL(pathname, base).href;
}

/** The same path on the app's own host. */
function onAppHost(pathname: string): string {
  return new URL(pathname, test.info().project.use.baseURL ?? "http://localhost:3000").href;
}

async function signedIn(browser: Browser) {
  const context = await browser.newContext({ storageState: storageStatePath("adminTema") });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** PR 7f-2: an employee with no key of «Tema»: who sees the published theme, and its image, in the app. */
async function asEmployee(browser: Browser) {
  const context = await browser.newContext({ storageState: storageStatePath("empleada") });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** As postgres: no draft and nothing published; if something was, waits until both processes serve Clean. */
async function backToTheDefaultTheme(browser: Browser) {
  await discardDraft();
  if (!(await retirePublished())) return;
  const admin = await signedIn(browser);
  try {
    await untilBothShow(admin.page.request, POLL, /data-preset="clean"/, { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });
  } finally {
    await admin.done();
  }
}

// PR 7f-2: the image behind Glass's layer (the second group of tests).
const glass = PRESETS.glass;
const GLASS_SPACE = t.images.spaces.glass_background;
const GLASS_PAGES = [
  { name: "inicio", path: "/dashboard" },
  { name: "empleados", path: "/employees" },
] as const;
/** The picture uploaded: within the space's 3840 × 2160 px, so it is stored at its own size. */
const GLASS_PHOTO = { width: 2400, height: 1600 };
/** A second photo, told apart from the first by its size. */
const SECOND_PHOTO = { width: 1800, height: 1200 };
const glassSlot = (page: Page) => main(page).locator('[data-theme-image="glass_background"]');
/**
 * PR 7g-1: a PNG, JPEG or WebP opens the crop, and the whole image is sent. With the keyboard, so the focus comes back
 * as it did when nothing was asked.
 */
async function pickWhole(page: Page, space: ThemeImageSpace, file: { name: string; mimeType: string; buffer: Buffer }) {
  await main(page).locator(`[data-theme-image="${space}"] input[type="file"]`).setInputFiles(file);
  const crop = page.getByRole("dialog", { name: `Recortar: ${t.images.spaces[space].label}`, exact: true });
  await crop.getByRole("button", { name: "Usar la imagen completa", exact: true }).press("Enter");
  await expect(crop).toHaveCount(0);
}
const previewTile = (page: Page, mode: string) => page.locator(`[data-theme-preview="${mode}"]`);

/**
 * PR 7e-2a: the published logo in the top bar, in each of the four modes: the company's name as its alternative, in
 * place of Scalia's mark, loaded, at most 32 × 160 px, and neither a link nor a stop of its own. With both logos the
 * one that shows follows the bar's color in that mode (barLogoVariant); with one, that one shows in every mode.
 */
async function expectBarLogos(page: Page, preset: ThemePreset, company: string, logos: "both" | "light") {
  const bar = page.locator("[data-app-header]");
  await expect(bar.getByText("Scalia HR", { exact: true })).toHaveCount(0);
  const images = bar.locator("img");
  await expect(images).toHaveCount(logos === "both" ? 2 : 1);
  const facts = await images.evaluateAll((all) =>
    (all as HTMLImageElement[]).map((img) => ({
      alt: img.getAttribute("alt"),
      src: img.getAttribute("src") ?? "",
      variant: img.dataset.barLogo ?? null,
      loading: img.getAttribute("loading"),
      shown: getComputedStyle(img).display !== "none",
      loaded: img.complete && img.naturalWidth > 0,
      inControl: img.closest("a, button, [tabindex]") !== null,
    })),
  );
  const path = /^\/api\/brand\/[0-9a-f-]{36}\/[0-9a-f]{64}$/;
  expect(facts.map(({ alt, variant, loading, inControl }) => ({ alt, variant, loading, inControl }))).toEqual(
    (logos === "both" ? ["light", "dark"] : [null]).map((variant) => ({ alt: company, variant, loading: logos === "both" ? "lazy" : null, inControl: false })),
  );
  // With both, the one this mode hides is not loaded (PR 7e-2a): only the one shown costs a download.
  if (logos === "both") expect(facts.filter((f) => !f.shown).map((f) => f.loaded)).toEqual([false]);
  for (const { src } of facts) expect(src).toMatch(path);
  for (const mode of MODES) {
    await setMode(page, preset, mode);
    const shown = bar.getByRole("img", { name: company, exact: true });
    await expect(shown, mode.name).toHaveCount(1);
    await expect.poll(() => shown.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), { message: `${mode.name}: loaded` }).toBe(true);
    if (logos === "both") await expect(shown, mode.name).toHaveAttribute("data-bar-logo", barLogoVariant(expectedColors(preset, mode).header));
    const box = await shown.boundingBox();
    expect(box && box.height <= 32 && box.width <= 160, `${mode.name}: ${JSON.stringify(box)}`).toBe(true);
  }
  await setMode(page, preset, MODES[0]);
}

/**
 * PR 7h-2: at 360 px and with the person's «Muy grande» (125 %), a logo as wide as the bar lets it be gives way to the
 * bar's buttons instead of pushing the page sideways, and keeps showing.
 */
async function expectWideLogoFits(page: Page, company: string) {
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: 360, height: HEIGHTS[360] });
  const logo = page.locator("[data-app-header]").getByRole("img", { name: company, exact: true });
  await page.evaluate(() => {
    document.documentElement.dataset.fontSize = "extra_large";
    for (const img of document.querySelectorAll<HTMLImageElement>("[data-app-header] img")) img.style.width = "10rem";
  });
  const layout = await layoutProblems(page);
  expect(layout.horizontalScroll, "a 10rem logo at 360 px with 125 %").toBe(0);
  expect(layout.unreachable).toEqual([]);
  expect((await logo.boundingBox())!.width, "the logo gives way, and not all of it").toBeGreaterThan(150);
  expect((await logo.boundingBox())!.width).toBeLessThan(200);
  await page.evaluate(() => {
    delete document.documentElement.dataset.fontSize;
    for (const img of document.querySelectorAll<HTMLImageElement>("[data-app-header] img")) img.style.width = "";
  });
  await page.setViewportSize(size);
}

/**
 * PR 7e-2a: the page links the published favicon, a PNG, at `route`: what it answers with the session's cookies (or
 * none, for /login/brand), with its own headers, and what a request without cookies gets (`bare`).
 */
async function expectFavicon(page: Page, route: "/api/brand/" | "/login/brand/", bare: 200 | "to the login") {
  const link = page.locator('head link[rel="icon"]');
  await expect(link).toHaveCount(1);
  await expect(link).toHaveAttribute("type", "image/png");
  const href = (await link.getAttribute("href")) ?? "";
  expect(href).toMatch(new RegExp(`^${route.replaceAll("/", "\\/")}[0-9a-f-]{36}\\/[0-9a-f]{64}$`));
  // Fetched by the page itself, on its own host (the company's subdomain for /login/brand, which Node does not resolve):
  // with the session's cookies, then with none.
  const fetched = (credentials: RequestCredentials) =>
    page.evaluate(
      async ([url, mode]) => {
        const r = await fetch(url, { credentials: mode, redirect: "manual", cache: "no-store" });
        const bytes = r.status === 200 ? Array.from(new Uint8Array(await r.arrayBuffer())) : [];
        return { status: r.status, type: r.type, headers: Object.fromEntries(r.headers), bytes };
      },
      [href, credentials] as const,
    );
  const icon = await fetched("include");
  expect(icon.status, href).toBe(200);
  expect(icon.headers).toMatchObject({
    "content-type": "image/png",
    "cache-control": "private, max-age=31536000, immutable",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
  });
  const meta = await sharp(Buffer.from(icon.bytes)).metadata();
  expect({ format: meta.format, width: meta.width, height: meta.height }).toEqual({ format: "png", width: 64, height: 64 });
  // Without a session /api/brand sends to the login (the middleware's 307), which a manual fetch reads as an opaque
  // redirect; /login/brand needs none.
  const without = await fetched("omit");
  expect(bare === 200 ? without.status : without.type, `${href} without cookies`).toBe(bare === 200 ? 200 : "opaqueredirect");
}

/** A browser without a session, which records every answer of /login/brand. */
async function anonymous(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const problems = watchPage(page);
  const brandAnswers: Response[] = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname.startsWith("/login/brand/")) brandAnswers.push(response);
  });
  return { page, problems, brandAnswers, done: () => context.close() };
}

async function tenantName(): Promise<string> {
  const { rows } = await withDb((db) => db.query<{ name: string }>("SELECT name FROM public.tenants WHERE id = $1", [DEMO_TENANT]));
  if (!rows[0]) throw new Error("the demo tenant is missing: run supabase db reset (seed.sql)");
  return rows[0].name;
}

/** Saves the draft and publishes it, with the keyboard, then waits for the page that says so. Returns nothing: the toast names the version. */
async function publishWithKeyboard(page: Page, version: number) {
  await button(page, "Publicar").focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Publicar el borrador del tema" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Publicar versión" }).focus();
  await page.keyboard.press("Enter");
  await expect(toast(page, `Publicamos la versión ${version}. Ya se usa.`)).toBeVisible({ timeout: 15_000 });
}

async function saveWithKeyboard(page: Page, message: string) {
  await button(page, "Guardar borrador").focus();
  await page.keyboard.press("Enter");
  await expect(toast(page, message)).toBeVisible({ timeout: 15_000 });
}

/**
 * The login (or «Olvidé mi contraseña») of the company's subdomain with its brand: preset, logo for each mode,
 * background and the notice's place; PR 7d: and the published colors and font (the user's answer 8).
 */
async function expectBranded(page: Page, name: string, preset: PresetId, brand: Brand = NO_BRAND) {
  await expectServerTheme(page, preset, brand);
  if (brand.primary !== null) await expect(main(page).locator("button[type='submit']").first()).toHaveCSS("background-color", rgb(brand.primary));
  if (brand.font !== null) {
    const family = await familyOf(page, brand.font);
    const first = (selector: string) =>
      page.evaluate((s) => getComputedStyle(document.querySelector(s)!).fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, ""), selector);
    expect(await first("body"), "the body's font").toBe(family);
    expect(await first("main form button[type='submit']"), "the button's font").toBe(family);
  }
  const logo = page.getByRole("img", { name, exact: true });
  await expect(logo).toHaveCount(1);
  await expect(logo).toHaveAttribute("data-brand-logo", "light");
  await expect.poll(() => logo.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { message: "the light logo loaded" }).toBe(320);
  const background = page.locator("img[data-brand-background]");
  await expect(background).toHaveAttribute("alt", "");
  await expect(background).toHaveAttribute("aria-hidden", "true");
  await expect.poll(() => background.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), { message: "the background loaded" }).toBe(1600);
  await expect(page.getByText("Scalia HR", { exact: true })).toHaveCount(0);
  // Over the background, the company's name and the tagline sit on an opaque surface too (WCAG 1.4.3).
  await expect(page.locator("[data-login-header]")).toHaveCSS("background-color", /^rgb\(/);
  await expectNotice(page);
}

/** The privacy notice's place (DPCS), with or without a brand: visible, on an opaque surface (rgb, not rgba). */
async function expectNotice(page: Page) {
  const notice = page.getByRole("region", { name: "Aviso de privacidad" });
  await expect(notice).toBeVisible();
  await expect(notice).toHaveCSS("background-color", /^rgb\(/);
}

/** Scalia's brand: its name, the default theme, no logo or background of the company. */
async function expectScalia(page: Page, name: string) {
  await expectServerTheme(page, "clean");
  await expect(page.getByText("Scalia HR", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("img", { name, exact: true })).toHaveCount(0);
  await expect(page.locator("img[data-brand-background], img[data-brand-logo]")).toHaveCount(0);
  await expectNotice(page);
}

/** axe at each width, in light and dark; in dark the logo is the dark one. */
async function axeEverywhere(page: Page, where: string, logo?: string) {
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of THEMES) {
      await setTheme(page, theme);
      if (logo) {
        const shown = page.getByRole("img", { name: logo, exact: true });
        await expect(shown).toHaveCount(1);
        await expect(shown).toHaveAttribute("data-brand-logo", theme);
      }
      await expectNoWcagViolations(page, `${where} ${width} px (${theme})`);
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await setTheme(page, "light");
}

/** The first family of a --font-<id> variable: the name next/font gave the font. */
const familyOf = (page: Page, id: FontId) =>
  page.evaluate((variable) => getComputedStyle(document.documentElement).getPropertyValue(variable).split(",")[0].trim().replace(/^["']|["']$/g, ""), `--font-${id}`);

/**
 * The login's cumulative layout shift, in a new browser, every font held back FONT_DELAY_MS: the page paints with the
 * size-adjusted fallback (next/font), then swaps. Waits until the fonts the preset needs have loaded.
 */
async function loginShift(browser: Browser, url: string, fonts: FontId[]): Promise<number> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.route(/\.woff2$/, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, FONT_DELAY_MS));
      await route.continue();
    });
    await page.addInitScript(() => {
      const shift = window as unknown as { __shift: number };
      shift.__shift = 0;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
          if (!entry.hadRecentInput) shift.__shift += entry.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    await page.goto(url);
    for (const font of fonts) {
      const family = await familyOf(page, font);
      expect(family, `--font-${font} on <html>`).not.toBe("");
      await expect
        .poll(() => page.evaluate((name) => [...document.fonts].some((face) => face.family.replace(/["']/g, "") === name && face.status === "loaded"), family), {
          message: `${font} loaded`,
          timeout: 15_000,
        })
        .toBe(true);
    }
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return await page.evaluate(() => (window as unknown as { __shift: number }).__shift);
  } finally {
    await context.close();
  }
}

test.describe.serial("Tema de la empresa y su inicio de sesión (D18, PR 7c)", () => {
  let name = "";

  test.beforeAll(async () => {
    name = await tenantName();
  });

  // If a step failed with a version published, the next suite would start from it: as postgres, it goes to retired
  // (the guard lets a published version go only there), and the suite waits for both processes as at its end.
  test.afterAll(async ({ browser }) => {
    test.setTimeout(BOTH_PROCESSES_MS + 30_000);
    const { rowCount } = await withDb((db) =>
      db.query("UPDATE public.theme_versions SET status = 'retired' WHERE tenant_id = $1 AND status = 'published'", [DEMO_TENANT]),
    );
    if (!rowCount) return;
    const admin = await signedIn(browser);
    try {
      await untilBothShow(admin.page.request, POLL, /data-preset="clean"/, { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });
    } finally {
      await admin.done();
    }
  });

  test("solo «Tema» en el hub y en ⌘K, y otra herramienta no se abre", async ({ browser }) => {
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await openProtected(page, "/admin-center");
      await expect(page.getByRole("heading", { level: 3, name: "Plataforma" })).toBeVisible();
      await expect(page.getByRole("heading", { level: 3, name: "Seguridad" })).toHaveCount(0);
      const search = main(page).getByRole("combobox", { name: "Buscar herramientas" });
      await search.focus();
      await page.keyboard.press("ArrowDown");
      await expect(main(page).getByRole("listbox", { name: "Buscar herramientas" }).getByRole("option")).toHaveText([/^Tema/]);
      await page.keyboard.press("Escape");
      await expectNoWcagViolations(page, "hub con solo «Tema»");

      await openProtected(page, "/dashboard");
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", { name: "Buscar secciones, herramientas, pendientes y personas" });
      await expect(palette).toBeVisible();
      // She has a tool, so the group is there; another tool's name or synonym finds none.
      const tools = palette.getByRole("group", { name: "Herramientas de Administración" });
      for (const other of ["bitácora", "cuentas de usuario", "límites"]) {
        await page.keyboard.press("Control+a");
        await page.keyboard.type(other);
        await expect(tools, other).toContainText("Ninguna herramienta coincide.");
        await expect(tools.getByRole("option"), other).toHaveCount(0);
      }
      await page.keyboard.press("Control+a");
      await page.keyboard.type("tema");
      await expect(tools.getByRole("option")).toHaveText([/^Tema/]);
      await page.keyboard.press("Escape");

      // Each tool's page is its own guard (D41): without its key it calls notFound(). admin-center/loading.tsx has
      // streamed by then, so the answer is a 200 that renders Next's not-found page in place of the tool.
      for (const other of ["rate-limits", "audit-log", "manage-roles"] as const) {
        await page.goto(`/admin-center/${other}`);
        await expect(page.getByRole("heading", { name: "This page could not be found." }), other).toBeVisible();
        await expect(page.getByRole("heading", { level: 1, name: messages.adminCenter.tools[other].name }), other).toHaveCount(0);
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("el anillo de foco de «Tema» a 360, 768 y 1280 px y al 200 %: las paradas esperadas; el token del preset (on-header en la barra), 3:1 y visible desde el final de la página, en Clean, claro, oscuro y alto contraste, también con encabezado de marca (PR 7e-2a)", async ({ browser }) => {
    // The focus sweep (the user's answer 8 of PR 7e-2), measured as a11y-focus-presets.spec.ts measures the other
    // pages, here with this suite's own administrator (D66); the draft is still the seed's. Nothing is sent.
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      const misses: string[] = [];
      for (const view of FOCUS_WINDOWS) {
        await page.setViewportSize({ width: view.width, height: view.height });
        await openProtected(page, PAGE);
        const stops = await collectStops(page, "page", false);
        expect.soft(stops, `${view.name} px: the focus order`).toEqual({ closed: true, names: [...shellStops(view, true), ...THEME_EDITOR] });
        misses.push(...(await sweep(page, `${PAGE} ${view.name}px`, CLEAN_VARIANTS, "page")));
      }
      expect([...new Set(misses)]).toEqual([]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("axe en los 6 presets y los 4 modos a 360 y 1280 px: la confirmación de «Publicar», cancelada, sin enviar nada (PR 7d-2)", async ({ browser }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.headers()["next-action"]) sent.push(request.url());
    });
    try {
      await openProtected(page, PAGE);
      await expect(main(page)).toContainText("Borrador 1: aún no se usa.");
      const publish = button(page, t.publish);
      for (const width of [360, 1280] as const) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await publish.focus();
        await page.keyboard.press("Enter");
        const dialog = page.getByRole("dialog", { name: t.publishDialog.title });
        await expect(dialog).toBeVisible();
        // PR 7g-3: with nothing published it does not say that a published version is retired.
        await expect(dialog.getByText(t.publishDialog.firstBody, { exact: true })).toBeVisible();
        await axeEveryPreset(page, `«Tema», confirmación de «Publicar» ${width} px`, () => expect(dialog).toBeVisible());
        await dialog.getByRole("button", { name: t.cancel, exact: true }).focus();
        await page.keyboard.press("Enter");
        await expect(dialog).toBeHidden();
        await expect(publish).toBeFocused();
      }
      expect(sent, "Server Actions sent").toEqual([]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("axe en los 6 presets y los 4 modos a 360 y 1280 px: el editor con un color mal escrito, sin enviar nada (PR 7d-2)", async ({ browser }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.headers()["next-action"]) sent.push(request.url());
    });
    try {
      await openProtected(page, PAGE);
      await expect(main(page)).toContainText("Borrador 1: aún no se usa.");
      const advanced = button(page, t.advanced);
      const primaryField = main(page).getByLabel(t.primaryHexLabel, { exact: true });
      await advanced.focus();
      await page.keyboard.press("Enter");
      await expect(primaryField).toBeVisible();
      for (const width of [360, 1280] as const) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await primaryField.focus();
        await page.keyboard.type("#14d");
        await expect(primaryField).toHaveAttribute("aria-invalid", "true");
        await expect(primaryField).toHaveAccessibleDescription(`${t.seenIn.primaryHex} ${t.hexFormat}`);
        await expect(button(page, t.save)).toHaveAttribute("aria-disabled", "true");
        await axeEveryPreset(page, `«Tema», editor con un color mal escrito ${width} px`, async () => {
          await expect(primaryField).toHaveValue("#14d");
          await expect(primaryField).toHaveAttribute("aria-invalid", "true");
        });
        await button(page, t.discardChanges).focus();
        await page.keyboard.press("Enter");
        await expect(primaryField).toHaveValue("");
        await expect(primaryField).not.toHaveAttribute("aria-invalid", "true");
      }
      expect(sent, "Server Actions sent").toEqual([]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("el editor: lo avanzado empieza oculto; un color que no cumple se marca y no se guarda, «Aplicar sugerencia» lo corrige y otro estilo lo revisa de nuevo; «Descartar cambios»; axe con el error a 360, 768 y 1280 px", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    // A Server Action is a POST with a Next-Action header: none may leave this test, which saves nothing.
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.headers()["next-action"]) sent.push(request.url());
    });
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await openProtected(page, PAGE);
      await expect(main(page)).toContainText("Borrador 1: aún no se usa.");
      const draft = draftSection(page);
      const save = button(page, t.save);
      const publish = button(page, t.publish);

      // The basic view: each color and the font «del estilo», eight suggestions per color, three fonts.
      for (const legend of [t.primaryLegend, t.secondaryLegend]) {
        await expect(colorRadio(page, legend, t.usePresetColor), legend).toBeChecked();
        // PR 7e-1: the seeded draft's logos are of one color each, so each group also offers one «Color del logo», unchecked.
        // PR 7e-2a: named by its place, «Color del logo 1»; the hex beside it is shown, not read (an observation of PR 166).
        const fromLogo = group(page, legend).getByRole("radio", { name: "Color del logo 1", exact: true });
        await expect(fromLogo, legend).toHaveCount(1);
        await expect(fromLogo.locator("xpath=..")).toContainText(/^Color del logo 1 #[0-9a-f]{6}$/);
        await expect(fromLogo, legend).not.toBeChecked();
        await expect(group(page, legend).getByRole("radio"), legend).toHaveCount(9 + 1);
      }
      await expect(fontRadio(page, t.usePresetFont)).toBeChecked();
      await expect(group(page, t.fontLegend).getByRole("radio")).toHaveCount(1 + BRAND_FONTS.length);
      // The advanced options are hidden until asked for (the user's answer 6).
      const advanced = button(page, t.advanced);
      const primaryField = main(page).getByLabel(t.primaryHexLabel, { exact: true });
      await expect(advanced).toHaveAttribute("aria-expanded", "false");
      await expect(primaryField).toBeHidden();
      await expect(main(page).getByLabel(t.secondaryHexLabel, { exact: true })).toBeHidden();
      // The preview: four inert tiles.
      await expect(draft.locator("[data-theme-preview] [inert]")).toHaveCount(4);

      // Editorial: with «Usar la del estilo», its serif headings; with a chosen font, that one for everything.
      await presetRadio(page, "editorial").focus();
      await page.keyboard.press("Space");
      await expect(presetRadio(page, "editorial")).toBeChecked();
      await expect.poll(() => previewVar(page, "light", "--theme-font-heading")).toBe(FONT_STACKS["source-serif-4"]);
      await fontRadio(page, t.fontNames["atkinson-hyperlegible"]).focus();
      await page.keyboard.press("Space");
      for (const variable of ["--theme-font-sans", "--theme-font-heading"]) {
        await expect.poll(() => previewVar(page, "light", variable), variable).toBe(FONT_STACKS["atkinson-hyperlegible"]);
      }
      // A header color: its text and its dark variant are derived, and the preview shows them.
      await colorRadio(page, t.secondaryLegend, t.secondaryHues.navy).focus();
      await page.keyboard.press("Space");
      const navyEditorial = brandedPreset(PRESETS.editorial, { primary: null, secondary: NAVY.hex, font: "atkinson-hyperlegible" });
      await expect.poll(() => previewVar(page, "light", "--theme-header")).toBe(NAVY.hex);
      await expect.poll(() => previewVar(page, "light", "--theme-on-header")).toBe(navyEditorial.light.colors["on-header"]);
      await expect.poll(() => previewVar(page, "dark", "--theme-header")).toBe(navyEditorial.dark.colors.header);
      // Back to Clean: the brand stays on the form.
      await presetRadio(page, "clean").focus();
      await page.keyboard.press("Space");
      await expect(colorRadio(page, t.secondaryLegend, t.secondaryHues.navy)).toBeChecked();
      await expect(fontRadio(page, t.fontNames["atkinson-hyperlegible"])).toBeChecked();

      // A malformed exact color: said beside its field, and saving waits.
      await advanced.focus();
      await page.keyboard.press("Enter");
      await expect(advanced).toHaveAttribute("aria-expanded", "true");
      await expect(primaryField).toBeVisible();
      await primaryField.focus();
      // The short form is not taken: only the six digits the database stores.
      await page.keyboard.type("#14d");
      await expect(primaryField).toHaveAttribute("aria-invalid", "true");
      await page.keyboard.press("Control+a");
      await page.keyboard.type("12345");
      await expect(primaryField).toHaveAttribute("aria-invalid", "true");
      await expect(primaryField).toHaveAccessibleDescription(`${t.seenIn.primaryHex} ${t.hexFormat}`);
      await expect(save).toHaveAttribute("aria-disabled", "true");
      await expect(save).toHaveAccessibleDescription(t.brandBlocked);

      // A color under 3:1 (six characters, without the #): the plain message, no ratio; it stays out of the
      // preview; saving and publishing wait, and pressing them sends nothing (the user's answer 2).
      expect(primaryPasses(PRESETS.clean, LOW), "LOW does not pass on Clean").toBe(false);
      await page.keyboard.press("Control+a");
      // Typed in capitals and without the #: the editor writes it as the database's format, #rrggbb in lowercase.
      await page.keyboard.type(LOW.slice(1).toUpperCase());
      await expect(primaryField).not.toHaveAttribute("aria-invalid", "true");
      await expect(draft.getByText(t.primaryLow, { exact: true })).toBeVisible();
      await expect(colorRadio(page, t.primaryLegend, t.customColor(LOW))).toBeChecked();
      // The message is read with the color group, not only where it appears (WCAG 3.3.1); PR 7e-1: after the hint of the seeded logo's colors.
      await expect(group(page, t.primaryLegend)).toHaveAccessibleDescription(`${t.seenIn.primary} ${t.primaryHint} ${t.images.fromLogoHint} ${t.primaryLow} ${t.applySuggestion}`);
      expect(await draft.innerText(), "no contrast ratio is shown").not.toMatch(/\d\s*:\s*1(?!\d)/);
      await expect.poll(() => previewVar(page, "light", "--theme-accent")).toBe(PRESETS.clean.light.colors.accent);
      await expect(save).toHaveAttribute("aria-disabled", "true");
      await expect(publish).toHaveAttribute("aria-disabled", "true");
      await expect(publish).toHaveAccessibleDescription(t.brandBlocked);
      for (const blocked of [save, publish]) {
        await blocked.focus();
        await page.keyboard.press("Enter");
      }
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await axeEverywhere(page, "editor con un color que no cumple");

      // «Aplicar sugerencia»: the nearest color that passes, in the field, the choice and the preview.
      const fixed = suggestPrimary(PRESETS.clean, LOW)!;
      await button(page, t.applySuggestion).focus();
      await page.keyboard.press("Enter");
      await expect(draft.getByText(t.primaryLow, { exact: true })).toHaveCount(0);
      await expect(primaryField).toHaveValue(fixed);
      await expect(colorRadio(page, t.primaryLegend, t.customColor(fixed))).toBeChecked();
      // The button is gone: the focus is on the color now checked, not lost to the page (WCAG 2.4.3).
      await expect(colorRadio(page, t.primaryLegend, t.customColor(fixed))).toBeFocused();
      await expect(group(page, t.primaryLegend)).toHaveAccessibleDescription(`${t.seenIn.primary} ${t.primaryHint} ${t.images.fromLogoHint}`);
      await expect.poll(() => previewVar(page, "light", "--theme-accent")).toBe(fixed);
      await expect(save).not.toHaveAttribute("aria-disabled", "true");

      // Another style keeps the color and checks it again: one that does not take it (the user's answer 4).
      const other = PRESET_IDS.find((id) => !primaryPasses(PRESETS[id], fixed));
      expect(other, "a preset that does not take the suggestion for Clean").toBeDefined();
      await presetRadio(page, other!).focus();
      await page.keyboard.press("Space");
      await expect(draft.getByText(t.primaryLow, { exact: true })).toBeVisible();
      await expect(primaryField).toHaveValue(fixed);
      await expect(save).toHaveAttribute("aria-disabled", "true");
      await expect(publish).toHaveAttribute("aria-disabled", "true");
      await button(page, t.applySuggestion).focus();
      await page.keyboard.press("Enter");
      await expect(primaryField).toHaveValue(suggestPrimary(PRESETS[other!], fixed)!);
      await expect(draft.getByText(t.primaryLow, { exact: true })).toHaveCount(0);
      await expect(save).not.toHaveAttribute("aria-disabled", "true");

      // «Descartar cambios»: the form as saved (Clean, «del estilo» everywhere), the exact fields emptied.
      await button(page, t.discardChanges).focus();
      await page.keyboard.press("Enter");
      await expect(presetRadio(page, "clean")).toBeChecked();
      for (const legend of [t.primaryLegend, t.secondaryLegend]) await expect(colorRadio(page, legend, t.usePresetColor), legend).toBeChecked();
      await expect(fontRadio(page, t.usePresetFont)).toBeChecked();
      await expect(primaryField).toHaveValue("");
      await expect(button(page, t.discardChanges)).toHaveCount(0);
      await expect(publish).not.toHaveAttribute("aria-disabled", "true");
      // Half a color typed over the saved form is a change too: «Descartar cambios» is offered and takes it back.
      await primaryField.focus();
      await page.keyboard.type("#12");
      await expect(save).toHaveAttribute("aria-disabled", "true");
      await button(page, t.discardChanges).focus();
      await page.keyboard.press("Enter");
      await expect(primaryField).toHaveValue("");
      await expect(primaryField).not.toHaveAttribute("aria-invalid", "true");
      await expect(button(page, t.discardChanges)).toHaveCount(0);

      // Nothing was saved: no Server Action left the page, and draft 1 is as the accounts script left it.
      expect(sent, "Server Actions sent").toEqual([]);
      const { rows } = await withDb((db) =>
        db.query("SELECT version, preset_id, primary_color, secondary_color, font_id FROM public.theme_versions WHERE tenant_id = $1 AND status = 'draft'", [
          DEMO_TENANT,
        ]),
      );
      expect(rows).toEqual([{ version: 1, preset_id: "clean", primary_color: null, secondary_color: null, font_id: null }]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("con el teclado guarda Soft con la marca y lo publica; los dos procesos lo sirven; axe a 360, 768 y 1280 px", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await openProtected(page, PAGE);
      await expect(page.getByRole("heading", { level: 1, name: "Tema" })).toBeVisible();
      await expectServerTheme(page, "clean");
      await expect(main(page)).toContainText("Borrador 1: aún no se usa.");
      await expect(main(page)).toContainText("Se usa el tema de Scalia (Clean)");
      await expect(presetRadio(page, "clean")).toBeChecked();
      await expect(brandBox(page)).not.toBeChecked();
      await axeEverywhere(page, "tema con borrador");

      // From the skip link to the draft's controls, with Tab only; the arrows choose the preset.
      await page.keyboard.press("Tab");
      await expect(page.getByRole("link", { name: "Saltar al contenido" })).toBeFocused();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");
      await expect(main(page).getByRole("link", { name: "Volver a Administración" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(main(page).getByRole("link", { name: t.assistant.open, exact: true })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(presetRadio(page, "clean")).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await expect(presetRadio(page, "soft")).toBeChecked();
      await expect(presetRadio(page, "soft")).toBeFocused();
      // PR 7d: version 1's brand, with the arrows: a primary suggestion, the navy header and Atkinson Hyperlegible.
      expect(V1_PRIMARY, "a primary suggestion of Soft that Editorial takes").toBeGreaterThanOrEqual(0);
      const v1Primary = t.primaryHues[V1_PRIMARY_SUGGESTION!.id as keyof typeof t.primaryHues];
      await page.keyboard.press("Tab");
      await expect(colorRadio(page, t.primaryLegend, t.usePresetColor)).toBeFocused();
      for (let i = 0; i <= V1_PRIMARY; i++) await page.keyboard.press("ArrowDown");
      await expect(colorRadio(page, t.primaryLegend, v1Primary)).toBeChecked();
      await page.keyboard.press("Tab");
      await expect(colorRadio(page, t.secondaryLegend, t.usePresetColor)).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(colorRadio(page, t.secondaryLegend, t.secondaryHues.navy)).toBeChecked();
      await page.keyboard.press("Tab");
      await expect(fontRadio(page, t.usePresetFont)).toBeFocused();
      for (let i = 0; i <= BRAND_FONTS.indexOf("atkinson-hyperlegible"); i++) await page.keyboard.press("ArrowDown");
      await expect(fontRadio(page, t.fontNames["atkinson-hyperlegible"])).toBeChecked();
      // The advanced options stay closed: Tab passes their button and none of their fields.
      await page.keyboard.press("Tab");
      await expect(button(page, t.advanced)).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(brandBox(page)).toBeFocused();
      await page.keyboard.press("Space");
      await expect(brandBox(page)).toBeChecked();
      // PR 7e-1: then the draft's images, each «Elegir» and its «Quitar» (the seeded draft has the four, the favicon
      // since PR 7e-2a).
      for (const space of THEME_IMAGE_SPACES) {
        await page.keyboard.press("Tab");
        await expect(main(page).locator(`[data-theme-image="${space}"] input[type="file"]`), space).toBeFocused();
        // PR 7f-2: the seeded draft has no background for Glass: its space is there, empty and with no «Quitar».
        if (space === "glass_background") {
          await expect(main(page).locator(`[data-theme-image="${space}"]`)).toContainText(t.images.empty);
          await expect(main(page).locator(`[data-theme-image="${space}"]`)).toContainText("Solo se ve con el estilo Glass.");
          await expect(button(page, t.images.remove(t.images.spaces[space].label)), space).toHaveCount(0);
          continue;
        }
        await page.keyboard.press("Tab");
        await expect(button(page, t.images.remove(t.images.spaces[space].label)), space).toBeFocused();
      }
      // Unsaved: «Publicar» is still reached, and says why it waits.
      await page.keyboard.press("Tab");
      await expect(button(page, "Guardar borrador")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(button(page, "Publicar")).toBeFocused();
      await expect(button(page, "Publicar")).toHaveAttribute("aria-disabled", "true");
      await expect(button(page, "Publicar")).toHaveAccessibleDescription("Guarda el borrador antes de publicarlo.");
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Enter");
      await expect(toast(page, "Guardamos el borrador.")).toBeVisible({ timeout: 15_000 });
      await expect(presetRadio(page, "soft")).toBeChecked();
      await expect(brandBox(page)).toBeChecked();
      await expect(colorRadio(page, t.primaryLegend, v1Primary)).toBeChecked();
      await expect(colorRadio(page, t.secondaryLegend, t.secondaryHues.navy)).toBeChecked();
      await expect(fontRadio(page, t.fontNames["atkinson-hyperlegible"])).toBeChecked();
      await expect(button(page, t.discardChanges)).toHaveCount(0);

      await publishWithKeyboard(page, 1);
      // The other process keeps Clean until its entry expires; the page then has Soft from both.
      // The hub (POLL), not this page: each render of «Tema» spends a read token (limitRead).
      await untilBothShow(page.request, POLL, /data-preset="soft"/, { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });
      await page.reload();
      await expectServerTheme(page, "soft", V1_BRAND);
      await expect(main(page)).toContainText("Se usa la versión 1: Soft.");
      await expect(main(page)).toContainText(t.brandSummary(V1_BRAND.primary, NAVY.hex, t.fontNames["atkinson-hyperlegible"]));
      await expect(main(page)).toContainText("El inicio de sesión del subdominio de tu empresa lleva su marca.");
      await expect(main(page)).toContainText("Tiene logo y fondo.");
      await expect(page.locator("[data-app-header]")).toHaveCSS("background-color", rgb(NAVY.hex));
      const themed = brandedPreset(PRESETS.soft, V1_BRAND);
      // PR 7e-2a: both logos in the bar, each where the bar's color asks for it, and the favicon by /api/brand: with
      // the session it is the PNG; without one the middleware sends the request to the login.
      await expectBarLogos(page, themed, name, "both");
      await expectWideLogoFits(page, name);
      await expectFavicon(page, "/api/brand/", "to the login");

      // The ring on the header bar is the bar's text, white on navy; inside the ⌘K dialog it is the preset's (PR 7d).
      const trigger = page.locator("[data-app-header] button[aria-keyshortcuts]");
      await trigger.focus();
      expect(await trigger.evaluate((el) => el.matches(":focus-visible")), "the ⌘K button shows its ring").toBe(true);
      await expect(trigger).toHaveCSS("outline-color", rgb(themed.light.colors["on-header"]));
      await page.keyboard.press("Enter");
      await expect(page.getByRole("dialog", { name: "Buscar secciones, herramientas, pendientes y personas" })).toBeVisible();
      const inDialog = page.locator("dialog :focus");
      await expect(inDialog).toHaveCount(1);
      await expect(inDialog).toHaveCSS("outline-color", rgb(PRESETS.soft.light.colors.focus));
      await page.keyboard.press("Escape");
      await axeEverywhere(page, "tema publicado (Soft con la marca)");
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("el login y «Olvidé mi contraseña» del subdominio llevan la marca; la app y otro subdominio, la de Scalia", async ({ browser }) => {
    test.setTimeout(240_000);
    const visitor = await anonymous(browser);
    const { page } = visitor;
    try {
      for (const pathname of ["/login", "/login/forgot"]) {
        await page.goto(onSubdomain(pathname));
        await expectBranded(page, name, "soft", V1_BRAND);
        await axeEverywhere(page, `${pathname} de la empresa`, name);
        // PR 7e-2a: with the opt-in, the favicon by /login/brand, which needs no session.
        await expectFavicon(page, "/login/brand/", 200);
      }
      // What /login/brand answered the browser: the files with their hash, kept for a year, for this origin only.
      expect(visitor.brandAnswers.length).toBeGreaterThan(0);
      for (const answer of visitor.brandAnswers) {
        expect(answer.status(), answer.url()).toBe(200);
        expect(answer.headers()).toMatchObject({
          "content-type": "image/png",
          "cache-control": "private, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
          "cross-origin-resource-policy": "same-origin",
        });
      }

      // The app's own host: Scalia's brand, before and after the company code is typed; and a subdomain of no company.
      const asked = visitor.brandAnswers.length;
      await page.goto(onAppHost("/login"));
      await expectScalia(page, name);
      await expect(page.locator('head link[rel="icon"]'), "no favicon on the app's own host").toHaveCount(0);
      await main(page).getByLabel("Código de empresa (opcional)").fill(DEMO_SLUG);
      await page.waitForLoadState("networkidle");
      await expectScalia(page, name);
      await axeEverywhere(page, "login de la app con el código de empresa");
      await page.goto(onAppHost("/login/forgot"));
      await expectScalia(page, name);
      await page.goto(onSubdomain("/login", "no-existe"));
      await expectScalia(page, name);
      await axeEverywhere(page, "login de un subdominio sin empresa");
      expect(visitor.brandAnswers.length, "requests to /login/brand without the brand").toBe(asked);
      expect(visitor.problems()).toEqual([]);
    } finally {
      await visitor.done();
    }
  });

  test("el desplazamiento del login con las fuentes tarde: Atkinson Hyperlegible, Source Sans 3, Source Serif 4 e Inter", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      // Version 1 is Soft with Atkinson Hyperlegible, for its body and its headings (PR 7d).
      const soft = await loginShift(browser, onSubdomain("/login"), ["atkinson-hyperlegible"]);

      // Editorial with the brand, as version 2: a draft starts from what is published (Soft, with the brand).
      await openProtected(page, PAGE);
      await expect(main(page)).toContainText("No hay borrador.");
      await presetRadio(page, "soft").focus();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await expect(presetRadio(page, "editorial")).toBeChecked();
      await expect(brandBox(page)).toBeChecked();
      // «Usar la del estilo»: Editorial's Source Sans 3 and its Source Serif 4 headings; the colors stay and pass.
      await fontRadio(page, t.usePresetFont).focus();
      await page.keyboard.press("Space");
      await expect(fontRadio(page, t.usePresetFont)).toBeChecked();
      await expect(draftSection(page).getByText(t.primaryLow, { exact: true })).toHaveCount(0);
      await saveWithKeyboard(page, "Guardamos el borrador 2.");
      await publishWithKeyboard(page, 2);
      const editorial = await loginShift(browser, onSubdomain("/login"), ["source-sans-3", "source-serif-4"]);
      const clean = await loginShift(browser, onAppHost("/login"), ["inter"]);

      const shifts = { soft, editorial, clean };
      test.info().annotations.push({ type: "CLS del login (fuentes con 1.5 s de retraso)", description: JSON.stringify(shifts) });
      for (const [preset, shift] of Object.entries(shifts)) expect(shift, `${preset}: layout shift`).toBeLessThanOrEqual(CLS_BUDGET);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("sin la marca el subdominio vuelve a Scalia; restaurar publica una copia; volver a Clean llega a los dos procesos", async ({ browser }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const visitor = await anonymous(browser);
    const { page } = admin;
    try {
      // Version 3: Editorial without the brand.
      await openProtected(page, PAGE);
      await brandBox(page).focus();
      await page.keyboard.press("Space");
      await expect(brandBox(page)).not.toBeChecked();
      // PR 7e-2a: and without the logo for dark backgrounds, so the bar has one logo in every mode.
      const dropDark = button(page, t.images.remove(t.images.spaces.logo_dark.label));
      await dropDark.focus();
      await page.keyboard.press("Enter");
      // «Quitar» starts draft 3 from the published version; «Guardar» then saves that draft, so its notice has no number.
      await expect(main(page).locator('[data-theme-image="logo_dark"] [aria-live="polite"]')).toHaveText(
        t.images.removed(t.images.spaces.logo_dark.label, 3),
        { timeout: 15_000 },
      );
      await expect(main(page).locator('[data-theme-image="logo_dark"]')).toContainText(t.images.empty);
      await expect(main(page).locator("[data-bar-logo-fallback]")).toHaveText(t.images.barLogoFallback("dark"));
      await saveWithKeyboard(page, "Guardamos el borrador.");
      await publishWithKeyboard(page, 3);
      await expect(main(page)).toContainText("El inicio de sesión lleva la marca de Scalia.");
      // Versions 2 and 3 are both Editorial: the other process keeps version 2's two logos until its entry expires
      // (D18's 60 s window), so the reload waits until both processes answer with version 3's one logo.
      await untilBothShow(page.request, POLL, ONE_BAR_LOGO, { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });
      await page.reload();
      // Version 2 took Editorial with version 1's colors and the preset's font; version 3 keeps them.
      await expectBarLogos(page, brandedPreset(PRESETS.editorial, { ...V1_BRAND, font: null }), name, "light");
      await visitor.page.goto(onSubdomain("/login"));
      await expectScalia(visitor.page, name);
      await expect(visitor.page.locator('head link[rel="icon"]'), "no favicon without the opt-in").toHaveCount(0);
      await axeEverywhere(visitor.page, "login de la empresa sin la marca");
      expect(visitor.brandAnswers, "requests to /login/brand without the opt-in").toEqual([]);

      // Restore version 1: a copy, version 4, published; version 1 stays as it was.
      const restore = main(page).getByRole("button", { name: "Restaurar versión 1", exact: true });
      await restore.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Restaurar la versión 1" });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Restaurar versión" }).focus();
      await page.keyboard.press("Enter");
      await expect(toast(page, "Publicamos la versión 4. Ya se usa.")).toBeVisible({ timeout: 15_000 });
      await expect(main(page)).toContainText("Se usa la versión 4: Soft.");
      await expect(main(page).getByRole("table")).toContainText("Copia de la versión 1");
      const { rows } = await withDb((db) =>
        db.query<{
          version: number;
          status: string;
          preset_id: string;
          login_brand: boolean;
          restored_from_version: number | null;
          primary_color: string | null;
          secondary_color: string | null;
          font_id: string | null;
        }>(
          `SELECT version, status, preset_id, login_brand, restored_from_version, primary_color, secondary_color, font_id
             FROM public.theme_versions WHERE tenant_id = $1 ORDER BY version`,
          [DEMO_TENANT],
        ),
      );
      // PR 7d: the colors go along from version to version, and the restored copy has version 1's font again.
      const colors = { primary_color: V1_BRAND.primary, secondary_color: NAVY.hex };
      expect(rows).toEqual([
        { version: 1, status: "retired", preset_id: "soft", login_brand: true, restored_from_version: null, ...colors, font_id: "atkinson-hyperlegible" },
        { version: 2, status: "retired", preset_id: "editorial", login_brand: true, restored_from_version: null, ...colors, font_id: null },
        { version: 3, status: "retired", preset_id: "editorial", login_brand: false, restored_from_version: null, ...colors, font_id: null },
        { version: 4, status: "published", preset_id: "soft", login_brand: true, restored_from_version: 1, ...colors, font_id: "atkinson-hyperlegible" },
      ]);
      await visitor.page.goto(onSubdomain("/login"));
      await expectBranded(visitor.page, name, "soft", V1_BRAND);

      // Back to the default theme: Clean everywhere, also on the subdomain's login.
      await button(page, "Volver al tema predeterminado").focus();
      await page.keyboard.press("Enter");
      const reset = page.getByRole("dialog", { name: "Volver al tema predeterminado" });
      await expect(reset).toBeVisible();
      await reset.getByRole("button", { name: "Volver al tema predeterminado" }).focus();
      await page.keyboard.press("Enter");
      await expect(toast(page, "Retiramos la versión 4. Ya se usa el tema de Scalia.")).toBeVisible({ timeout: 15_000 });
      await expect(main(page)).toContainText("Se usa el tema de Scalia (Clean)");
      await visitor.page.goto(onSubdomain("/login"));
      await expectScalia(visitor.page, name);
      await untilBothShow(page.request, POLL, /data-preset="clean"/, { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });
      expect(admin.problems()).toEqual([]);
      expect(visitor.problems()).toEqual([]);
    } finally {
      await admin.done();
      await visitor.done();
    }
  });

  test("«Descartar borrador» con el teclado y su confirmación: el tema en uso no cambia y el borrador queda registrado", async ({ browser }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await openProtected(page, PAGE);
      await expect(main(page)).toContainText(t.noDraft);
      await expect(button(page, t.discardDraft)).toHaveCount(0);
      await presetRadio(page, "glass").focus();
      await page.keyboard.press("Space");
      await saveWithKeyboard(page, t.created(5));
      await expect(main(page)).toContainText(t.draftStatus(5));
      await expect(button(page, t.discardChanges)).toHaveCount(0);

      await button(page, t.discardDraft).focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: t.discardDialog.title });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(t.discardDialog.body);
      await expectNoWcagViolations(page, "diálogo «Descartar borrador»");
      await dialog.getByRole("button", { name: t.discardDialog.submit }).focus();
      await page.keyboard.press("Enter");
      await expect(toast(page, t.discarded(5))).toBeVisible({ timeout: 15_000 });
      await expect(main(page)).toContainText(t.noDraft);
      await expect(main(page)).toContainText("Se usa el tema de Scalia (Clean)");
      await expectServerTheme(page, "clean");
      // Only published versions are listed: the four of the suite, not the discarded draft.
      await expect(main(page).getByRole("table").getByRole("row")).toHaveCount(1 + 4);

      // A soft delete with its entry (the user's answer 7): stamped, never removed.
      const { rows } = await withDb((db) =>
        db.query<{ status: string; stamped: boolean; entry: { action: string; version: number } | null }>(
          `SELECT v.status, v.discarded_at IS NOT NULL AND v.discarded_by IS NOT NULL AS stamped,
                  (SELECT a.diff FROM public.audit_logs a WHERE a.tenant_id = v.tenant_id AND a.entity_id = v.id::text AND a.action = 'THEME_UPDATED'
                    ORDER BY a.created_at DESC LIMIT 1) AS entry
             FROM public.theme_versions v WHERE v.tenant_id = $1 AND v.version = 5`,
          [DEMO_TENANT],
        ),
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "discarded", stamped: true, entry: { action: "discard_draft", version: 5 } });
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("las imágenes del borrador: JPEG a WebP o PNG, SVG rechazado, reemplazar, «Quitar», colores del logo que no se aplican solos y el conflicto con «Cargar la versión vigente»; axe en los 6 presets × 4 modos (PR 7e-1)", async ({ browser }) => {
    test.setTimeout(420_000);
    const im = t.images;
    const admin = await signedIn(browser);
    const { page } = admin;
    const slot = (p: Page, space: string) => main(p).locator(`[data-theme-image="${space}"]`);
    const fileInput = (p: Page, space: string) => slot(p, space).locator('input[type="file"]');
    const status = (p: Page, space: string) => slot(p, space).locator('[aria-live="polite"]');
    const color = () => ({ r: randomInt(0, 200), g: randomInt(0, 200), b: randomInt(0, 200) });
    const jpeg = (width: number, height: number) =>
      sharp({ create: { width, height, channels: 3, background: color() } }).jpeg().toBuffer();
    const pngFile = (width: number, height: number) =>
      sharp({ create: { width, height, channels: 4, background: { ...color(), alpha: 1 } } }).png().toBuffer();
    /** The draft's file in a space, as stored. */
    const stored = async (column: string) =>
      (
        await withDb((db) =>
          db.query<{ id: string; content_type: string; width: number; height: number; deleted_at: string | null }>(
            `SELECT f.id::text, f.content_type, f.width, f.height, f.deleted_at::text FROM public.theme_versions v
               JOIN public.stored_files f ON f.id = v.${column} WHERE v.tenant_id = $1 AND v.status = 'draft'`,
            [DEMO_TENANT],
          ),
        )
      ).rows[0];
    const fileRow = async (id: string) =>
      (await withDb((db) => db.query<{ deleted_at: string | null }>("SELECT deleted_at::text FROM public.stored_files WHERE id = $1", [id]))).rows[0];
    const other = await browser.newContext({ storageState: storageStatePath("adminTema") });
    try {
      await openProtected(page, PAGE);
      await expect(main(page)).toContainText(t.noDraft);
      const { rows: last } = await withDb((db) =>
        db.query<{ version: number }>("SELECT max(version) AS version FROM public.theme_versions WHERE tenant_id = $1", [DEMO_TENANT]),
      );
      const version = (last[0]?.version ?? 0) + 1;

      // An unsaved choice, then a JPEG wider than the logo's box: a new draft, WebP inside 2000 × 2000, the form kept.
      await presetRadio(page, "soft").focus();
      await page.keyboard.press("Space");
      const light = im.spaces.logo_light.label;
      await pickWhole(page, "logo_light", { name: "logo.jpg", mimeType: "image/jpeg", buffer: await jpeg(randomInt(2100, 2600), randomInt(200, 500)) });
      await expect(status(page, "logo_light")).toHaveText(im.uploaded(light, version), { timeout: 30_000 });
      await expect(slot(page, "logo_light").getByRole("img", { name: im.preview(light) })).toBeVisible();
      await expect(presetRadio(page, "soft")).toBeChecked();
      await expect(main(page)).toContainText(t.draftStatus(version));
      const first = await stored("logo_light_file_id");
      expect(first).toMatchObject({ content_type: "image/webp", width: 2000, deleted_at: null });

      // The logo's colors are offered under «Color principal» and «Color del encabezado»; none is checked on its own.
      const fromLogo = group(page, t.primaryLegend).getByRole("radio", { name: /^Color del logo \d+$/ });
      await expect(fromLogo.first()).toBeVisible();
      await expect(group(page, t.primaryLegend)).toContainText(im.fromLogoHint);
      for (const radio of await fromLogo.all()) await expect(radio).not.toBeChecked();
      await expect(colorRadio(page, t.primaryLegend, t.usePresetColor)).toBeChecked();
      await expect(colorRadio(page, t.secondaryLegend, t.usePresetColor)).toBeChecked();

      // A browser that cannot write WebP answers PNG: the background goes as PNG, without the opt-in, with its help.
      await page.evaluate(() => {
        const original = HTMLCanvasElement.prototype.toBlob;
        HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
          original.call(this, callback, type === "image/webp" ? "image/png" : type, quality);
        };
      });
      await expect(brandBox(page)).not.toBeChecked();
      await expect(slot(page, "login_background")).toContainText(im.spaces.login_background.hint);
      const background = im.spaces.login_background.label;
      await pickWhole(page, "login_background", { name: "fondo.jpg", mimeType: "image/jpeg", buffer: await jpeg(randomInt(800, 1200), randomInt(400, 700)) });
      await expect(status(page, "login_background")).toHaveText(im.uploaded(background, version), { timeout: 30_000 });
      expect(await stored("login_background_file_id")).toMatchObject({ content_type: "image/png", deleted_at: null });

      // An SVG with arrowheads: refused with the plain message, the draft as it was.
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><defs><marker id="m${randomInt(1, 1e6)}"/></defs><path d="M0 0L40 40"/></svg>`;
      await fileInput(page, "logo_dark").setInputFiles({ name: "logo.svg", mimeType: "image/svg+xml", buffer: Buffer.from(svg) });
      await expect(status(page, "logo_dark")).toHaveText(t.imageErrors.unsafe_svg, { timeout: 30_000 });
      await expect(page.getByRole("dialog"), "an SVG is not cropped").toHaveCount(0);
      await expect(slot(page, "logo_dark")).toContainText(im.empty);

      // Replacing the light logo soft-deletes the old file (only this draft named it); the focus comes back to «Elegir».
      await fileInput(page, "logo_light").focus();
      await pickWhole(page, "logo_light", { name: "logo.png", mimeType: "image/png", buffer: await pngFile(randomInt(200, 400), randomInt(60, 120)) });
      await expect(status(page, "logo_light")).toHaveText(im.uploaded(light, version), { timeout: 30_000 });
      await expect(fileInput(page, "logo_light")).toBeFocused();
      const second = await stored("logo_light_file_id");
      expect(second?.id).not.toBe(first?.id);
      expect((await fileRow(first!.id))?.deleted_at).not.toBeNull();

      // «Quitar» with the keyboard: the button goes with the image, and the focus to «Elegir».
      await button(page, im.remove(light)).focus();
      await page.keyboard.press("Enter");
      await expect(status(page, "logo_light")).toHaveText(im.removed(light, version), { timeout: 15_000 });
      await expect(slot(page, "logo_light")).toContainText(im.empty);
      await expect(fileInput(page, "logo_light")).toBeFocused();
      expect((await fileRow(second!.id))?.deleted_at).not.toBeNull();
      await expect(presetRadio(page, "soft")).toBeChecked();

      // Another tab uploads the dark logo: this one is out of date, its upload is refused and it offers the draft as it is.
      const tab = await other.newPage();
      const tabProblems = watchPage(tab);
      await openProtected(tab, PAGE);
      const dark = im.spaces.logo_dark.label;
      await pickWhole(tab, "logo_dark", { name: "oscuro.png", mimeType: "image/png", buffer: await pngFile(randomInt(200, 400), randomInt(60, 120)) });
      await expect(status(tab, "logo_dark")).toHaveText(im.uploaded(dark, version), { timeout: 30_000 });
      await pickWhole(page, "logo_dark", { name: "oscuro.png", mimeType: "image/png", buffer: await pngFile(randomInt(200, 400), randomInt(60, 120)) });
      const alert = main(page).getByRole("alert");
      // PR 7e-2a: said once, by the editor's alert, and the focus waits on «Cargar la versión vigente», described by
      // why; the space's own status stays empty and its input is not described by it.
      await expect(alert).toContainText(t.errors.draftChanged, { timeout: 30_000 });
      const reload = alert.getByRole("button", { name: t.errors.reloadCurrent });
      await expect(reload).toBeFocused();
      // The editor's error, with the request id safeError adds (D27).
      const why = t.errors.draftChanged.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      await expect(reload).toHaveAccessibleDescription(new RegExp(`^${why} Código: [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`));
      await expect(status(page, "logo_dark")).toHaveText("");
      await expect(fileInput(page, "logo_dark")).toHaveAttribute("aria-describedby", "theme-image-logo_dark-hint");
      await expect(fileInput(page, "login_background")).toBeDisabled();
      await expect(button(page, t.save)).toHaveAttribute("aria-disabled", "true");
      await expectNoWcagViolations(page, "«Tema», imagen rechazada por un borrador que cambió");
      await expect(reload).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(slot(page, "logo_dark").getByRole("img", { name: im.preview(dark) })).toBeVisible({ timeout: 15_000 });
      await expect(main(page).getByRole("alert")).toHaveCount(0);
      expect(tabProblems()).toEqual([]);

      // axe with the images and the dark logo's colors offered, in the 6 presets × 4 modes.
      for (const width of [360, 1280] as const) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await axeEveryPreset(page, `«Tema», imágenes del borrador ${width} px`, () =>
          expect(slot(page, "login_background").getByRole("img", { name: im.preview(background) })).toBeVisible(),
        );
      }

      // The suite's history stays at four versions: the draft is discarded.
      await button(page, t.discardDraft).focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: t.discardDialog.title });
      await dialog.getByRole("button", { name: t.discardDialog.submit }).focus();
      await page.keyboard.press("Enter");
      await expect(toast(page, t.discarded(version))).toBeVisible({ timeout: 15_000 });
      await expect(main(page)).toContainText(t.noDraft);

      // Chromium logs each refused answer as a failed load: exactly the SVG's 422 and the conflict's 409, nothing else.
      const refused = /^console: Failed to load resource: the server responded with a status of (409|422) /;
      expect(admin.problems().filter((p) => !refused.test(p))).toEqual([]);
      expect(admin.problems().filter((p) => refused.test(p)).map((p) => refused.exec(p)![1])).toEqual(["422", "409"]);
    } finally {
      await other.close();
      await admin.done();
    }
  });

  test("axe en los 6 presets y los 4 modos a 360 y 1280 px: el historial con las cuatro versiones de la suite (PR 7d-2)", async ({ browser }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.headers()["next-action"]) sent.push(request.url());
    });
    try {
      await openProtected(page, PAGE);
      await expectServerTheme(page, "clean");
      const history = main(page).getByRole("table");
      for (const width of [360, 1280] as const) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await expect(history.getByRole("row")).toHaveCount(1 + 4);
        await axeEveryPreset(page, `«Tema», historial de versiones ${width} px`, () => expect(history.getByRole("row")).toHaveCount(1 + 4));
      }
      expect(sent, "Server Actions sent").toEqual([]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });
});

test.describe.serial("la imagen de fondo de Glass (D18, D40, D75, PR 7f-2)", () => {
  let image: Published;

  // These tests start from the default theme and no draft, whatever the tests above left (or the seed's draft, when
  // they run alone): their version and its number are their own.
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(BOTH_PROCESSES_MS + 30_000);
    await backToTheDefaultTheme(browser);
  });

  // If a step failed with Glass published, the next suite would start from it: as postgres it goes to retired, and
  // the suite waits for both processes as at its end.
  test.afterAll(async ({ browser }) => {
    test.setTimeout(BOTH_PROCESSES_MS + 30_000);
    await backToTheDefaultTheme(browser);
  });

  test("«Tema»: el espacio «Fondo de Glass» está con cualquier estilo; una foto subida se ve en la vista previa al elegir Glass, no con más contraste ni con transparencia reducida, y se publica con Glass", async ({ browser }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await openProtected(page, PAGE);
      await expectServerTheme(page, "clean");
      await expect(main(page)).toContainText(t.noDraft);
      const { rows: last } = await withDb((db) => db.query<{ version: number | null }>("SELECT max(version) AS version FROM public.theme_versions WHERE tenant_id = $1", [DEMO_TENANT]));
      const version = (last[0]?.version ?? 0) + 1;

      // The space is there with Clean chosen, with its help, and the preview draws no layer.
      await expect(presetRadio(page, "clean")).toBeChecked();
      await expect(main(page).getByRole("heading", { name: "Logos, favicon y fondos", exact: true })).toBeVisible();
      await expect(glassSlot(page)).toContainText("Fondo de Glass");
      await expect(glassSlot(page)).toContainText("Solo se ve con el estilo Glass.");
      await expect(glassSlot(page)).toContainText(GLASS_SPACE.hint);
      await expect(glassSlot(page)).toContainText(t.images.empty);
      await expect(button(page, t.images.remove(GLASS_SPACE.label))).toHaveCount(0);
      await expect(page.locator("[data-glass-preview]")).toHaveCount(0);

      // A JPEG of 2400 × 1600 px: the browser sends it as WebP, within the space's 3840 × 2160 px, and the server
      // stores its own copy. The draft starts with it, the style still Clean.
      await pickWhole(page, "glass_background", { name: "atardecer.jpg", mimeType: "image/jpeg", buffer: await glassPhoto(GLASS_PHOTO.width, GLASS_PHOTO.height) });
      await expect(glassSlot(page).locator('[aria-live="polite"]')).toHaveText(`Guardamos el fondo de Glass en el borrador ${version}.`, { timeout: 30_000 });
      await expect(main(page)).toContainText(t.draftStatus(version));
      const thumbnail = glassSlot(page).getByRole("img", { name: t.images.preview(GLASS_SPACE.label) });
      await expect(thumbnail).toBeVisible();
      // The draft's image comes from its signed link (/api/files), never from /api/brand.
      await expect(thumbnail).toHaveAttribute("src", /^\/api\/files\/[0-9a-f-]{36}\?e=\d+&s=/);
      await expect(button(page, t.images.remove(GLASS_SPACE.label))).toBeVisible();
      const { rows: stored } = await withDb((db) =>
        db.query<{ preset_id: string; purpose: string; content_type: string; width: number; height: number; byte_size: number }>(
          `SELECT v.preset_id, f.purpose, f.content_type, f.width, f.height, f.byte_size
             FROM public.theme_versions v JOIN public.stored_files f ON f.tenant_id = v.tenant_id AND f.id = v.glass_background_file_id
            WHERE v.tenant_id = $1 AND v.status = 'draft' AND f.deleted_at IS NULL`,
          [DEMO_TENANT],
        ),
      );
      expect(stored).toEqual([{ preset_id: "clean", purpose: "glass_background", content_type: "image/webp", width: GLASS_PHOTO.width, height: GLASS_PHOTO.height, byte_size: expect.any(Number) }]);
      expect(stored[0].byte_size).toBeGreaterThan(10_000);
      expect(stored[0].byte_size).toBeLessThanOrEqual(4 * 1024 * 1024);
      await expect(page.locator("[data-glass-preview]"), "with Clean chosen the preview draws no layer").toHaveCount(0);

      // Glass chosen in the form: «Claro» and «Oscuro» draw the layer with the draft's image, read once into the
      // page; the two samples with more contrast stay solid. The page itself is still Clean.
      await presetRadio(page, "glass").check();
      await expect(main(page)).toContainText(t.previewGlassHint);
      for (const mode of ["light", "dark"]) {
        await expect(previewTile(page, mode).locator("[data-glass-preview]"), mode).toHaveCount(1);
        await expect
          .poll(() => previewTile(page, mode).locator("[data-glass-preview-image]").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundImage.startsWith('url("blob:'))), {
            message: `${mode}: the draft's image on the sample's background and on its blurred copy`,
            timeout: 20_000,
          })
          .toEqual([true, true]);
      }
      for (const mode of ["more-light", "more-dark"]) await expect(previewTile(page, mode).locator("[data-glass-preview], [data-glass-preview-backdrop]"), mode).toHaveCount(0);
      await expectServerTheme(page, "clean");
      const sample = (mode: string) =>
        previewTile(page, mode)
          .locator("[data-glass-preview]")
          .evaluate((root) => {
            const style = (selector: string) => getComputedStyle(root.querySelector(selector)!);
            return {
              backdrop: style("[data-glass-preview-backdrop]").display,
              veil: style("[data-glass-preview-veil]").backgroundColor.match(/[\d.]+\)$/)?.[0] ?? "",
              pane: style("[data-glass-preview-pane]").backgroundColor.match(/[\d.]+\)$/)?.[0] ?? "",
              blur: style("[data-glass-preview-frost] [data-glass-preview-image]").filter,
              sharp: style("[data-glass-preview-backdrop] > [data-glass-preview-image]").filter,
            };
          });
      const SAMPLE_ON = { backdrop: "block", veil: "0.72)", pane: "0.8)", blur: "blur(12px)", sharp: "none" };
      for (const mode of ["light", "dark"]) expect(await sample(mode), mode).toEqual(SAMPLE_ON);
      // The picture is really drawn in the sample: the strip beside its pane, down its right edge, differs from the
      // same strip with the gradient alone (the whole height: the sky, the horizon and the ridges, so in dark too).
      const edge = async (box: Locator) => {
        const at = (await box.boundingBox())!;
        return sharp(await page.screenshot({ clip: { x: at.x + at.width - 7, y: at.y + 1, width: 6, height: at.height - 2 }, scale: "css" })).removeAlpha().raw().toBuffer();
      };
      for (const mode of ["light", "dark"]) {
        const box = previewTile(page, mode).locator("[data-glass-preview-backdrop]");
        await box.scrollIntoViewIfNeeded();
        const gradient = await withoutPhoto(page, `[data-theme-preview="${mode}"] [data-glass-preview-image]`, () => edge(box));
        await expect.poll(async () => distance(await edge(box), gradient), { message: `${mode}: the sample shows the picture`, timeout: 20_000 }).toBeGreaterThan(SHOWS);
      }
      for (const mode of LIGHT_AND_DARK) {
        await page.emulateMedia({ colorScheme: mode.colorScheme, contrast: "no-preference", reducedMotion: "reduce" });
        await settle(page);
        await expectNoWcagViolations(page, `glass-imagen/tema con la vista previa de Glass (${mode.name})`);
      }
      await page.emulateMedia({ colorScheme: "light", contrast: "no-preference", reducedMotion: "reduce" });

      // Whoever looks at the editor with more contrast, forced colors, the app's own high contrast or reduced
      // transparency gets the two samples solid: their layer is not drawn, and nothing in them is blurred.
      const drawn = async (mode: string) => {
        const { backdrop, blur } = await sample(mode);
        return { backdrop, blur };
      };
      const SAMPLE_OFF = { backdrop: "none", blur: "none" };
      await page.emulateMedia({ contrast: "more", reducedMotion: "reduce" });
      await settle(page);
      for (const mode of ["light", "dark"]) expect(await drawn(mode), `${mode}, prefers-contrast: more`).toEqual(SAMPLE_OFF);
      await page.emulateMedia({ contrast: "no-preference", forcedColors: "active", reducedMotion: "reduce" });
      await settle(page);
      for (const mode of ["light", "dark"]) expect(await drawn(mode), `${mode}, forced colors`).toEqual(SAMPLE_OFF);
      await page.emulateMedia({ forcedColors: "none", reducedMotion: "reduce" });
      await page.evaluate(() => document.documentElement.setAttribute("data-contrast", "more"));
      await settle(page);
      for (const mode of ["light", "dark"]) expect(await drawn(mode), `${mode}, the app's own high contrast`).toEqual(SAMPLE_OFF);
      await page.evaluate(() => document.documentElement.setAttribute("data-contrast", "auto"));
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] });
      await settle(page);
      expect(await page.evaluate(() => matchMedia("(prefers-reduced-transparency: reduce)").matches), "reduced transparency applies").toBe(true);
      for (const mode of ["light", "dark"]) expect(await drawn(mode), `${mode}, reduced transparency`).toEqual(SAMPLE_OFF);
      await cdp.send("Emulation.setEmulatedMedia", { features: [] });
      await cdp.detach();
      await page.emulateMedia({ colorScheme: "light", contrast: "no-preference", reducedMotion: "reduce" });
      await settle(page);
      for (const mode of ["light", "dark"]) expect(await sample(mode), `${mode}: the layer is back`).toEqual(SAMPLE_ON);

      // Under 1280 px the editor with Glass's samples has no side scroll either.
      for (const width of [360, 768] as const) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await settle(page);
        for (const mode of ["light", "dark"]) expect(await sample(mode), `${width}px ${mode}`).toEqual(SAMPLE_ON);
        await expectNoSideScroll(page, `tema ${width}px, la vista previa de Glass`);
      }
      await page.setViewportSize({ width: 1280, height: 900 });
      await settle(page);

      // «Quitar»: the samples go back to the gradient (nothing of the removed image stays drawn), under the same layer.
      const pictures = (mode: string) =>
        previewTile(page, mode)
          .locator("[data-glass-preview-image]")
          .evaluateAll((els) => els.map((el) => /^url\("(blob:[^"]+)"\)/.exec(getComputedStyle(el).backgroundImage)?.[1] ?? null));
      // The picture a sample draws, by its address and its own size (the blob the page made from the draft's image):
      // two images of different sizes are told apart by it. Null without a picture, or with one that no longer loads.
      const drawnPicture = (mode: string) =>
        previewTile(page, mode)
          .locator("[data-glass-preview-image]")
          .first()
          .evaluate(async (el) => {
            const url = /^url\("(blob:[^"]+)"\)/.exec(getComputedStyle(el).backgroundImage)?.[1];
            if (url === undefined) return null;
            const picture = new Image();
            picture.src = url;
            try {
              await picture.decode();
            } catch {
              return null;
            }
            return { url, width: picture.naturalWidth, height: picture.naturalHeight };
          });
      const firstPicture = (await pictures("light"))[0];
      expect(firstPicture, "the first image's picture").toEqual(expect.stringMatching(/^blob:/));
      expect(await pictures("light"), "one picture, on the background and on its blurred copy").toEqual([firstPicture, firstPicture]);
      expect(await drawnPicture("light"), "the first image's picture is the stored image").toEqual({ url: firstPicture, ...GLASS_PHOTO });
      await button(page, t.images.remove(GLASS_SPACE.label)).click();
      await expect(glassSlot(page).locator('[aria-live="polite"]')).toHaveText(`Quitamos el fondo de Glass del borrador ${version}.`, { timeout: 15_000 });
      await expect(thumbnail).toHaveCount(0);
      for (const mode of ["light", "dark"]) {
        await expect.poll(() => pictures(mode), { message: `${mode}: no picture after «Quitar»` }).toEqual([null, null]);
        expect(await sample(mode), `${mode}: the layer over the gradient`).toEqual(SAMPLE_ON);
      }
      await expect(main(page)).not.toContainText(t.previewGlassFailed);
      expect(admin.problems(), "nothing failed in the page up to here").toEqual([]);

      // A new image, of another size, whose read for the preview fails (the field's own <img> does load): the
      // samples keep the gradient and a line says that the picture could not be loaded. The browser logs that
      // answer, and only it.
      const failRead = (route: Route) => (route.request().resourceType() === "fetch" ? route.fulfill({ status: 503, body: "" }) : route.continue());
      await page.route("**/api/files/**", failRead);
      await pickWhole(page, "glass_background", { name: "otra.jpg", mimeType: "image/jpeg", buffer: await glassPhoto(SECOND_PHOTO.width, SECOND_PHOTO.height) });
      await expect(glassSlot(page).locator('[aria-live="polite"]')).toHaveText(`Guardamos el fondo de Glass en el borrador ${version}.`, { timeout: 30_000 });
      await expect(thumbnail).toBeVisible();
      await expect(main(page)).toContainText(t.previewGlassFailed);
      for (const mode of ["light", "dark"]) expect(await pictures(mode), `${mode}: no picture while its read failed`).toEqual([null, null]);
      await page.unroute("**/api/files/**", failRead);
      const logged = admin.problems();
      expect(logged.length, "the failed read is logged by the browser").toBeGreaterThan(0);
      for (const problem of logged) expect(problem).toMatch(/^console: Failed to load resource: the server responded with a status of 503 .*\(\/api\/files\/[0-9a-f-]{36}\)$/);

      // The page loaded again reads the image with a fresh link: Glass chosen once more (the form's choice is not
      // saved yet), the samples draw the second image's picture (its size says so) and the line is gone.
      await openProtected(page, PAGE);
      await expect(main(page)).toContainText(t.draftStatus(version));
      await presetRadio(page, "glass").check();
      const sizeOf = async (mode: string) => {
        const picture = await drawnPicture(mode);
        return picture === null ? null : { width: picture.width, height: picture.height };
      };
      for (const mode of ["light", "dark"]) {
        await expect.poll(() => sizeOf(mode), { message: `${mode}: the second image's picture`, timeout: 20_000 }).toEqual(SECOND_PHOTO);
      }
      await expect(main(page)).toContainText(t.previewGlassHint);
      await expect(main(page)).not.toContainText(t.previewGlassFailed);

      // Replaced while its picture is drawn, in the same document: the samples change to the new image's picture,
      // on the background and on its blurred copy, and nothing of the replaced one stays drawn.
      const secondPicture = (await pictures("light"))[0];
      await pickWhole(page, "glass_background", { name: "atardecer.jpg", mimeType: "image/jpeg", buffer: await glassPhoto(GLASS_PHOTO.width, GLASS_PHOTO.height) });
      await expect(glassSlot(page).locator('[aria-live="polite"]')).toHaveText(`Guardamos el fondo de Glass en el borrador ${version}.`, { timeout: 30_000 });
      for (const mode of ["light", "dark"]) {
        await expect.poll(() => sizeOf(mode), { message: `${mode}: the replacement's picture`, timeout: 20_000 }).toEqual(GLASS_PHOTO);
        const [onBackground, onBlurredCopy] = await pictures(mode);
        expect(onBackground, `${mode}: one picture on both boxes`).toBe(onBlurredCopy);
        expect(onBackground, `${mode}: not the replaced image's picture`).not.toBe(secondPicture);
      }
      await expect(main(page)).not.toContainText(t.previewGlassFailed);

      // Saved with Glass and the company's brand on its login, then published.
      await brandBox(page).check();
      await button(page, "Guardar borrador").click();
      await expect(toast(page, "Guardamos el borrador.")).toBeVisible({ timeout: 15_000 });
      await button(page, "Publicar").click();
      const dialog = page.getByRole("dialog", { name: "Publicar el borrador del tema" });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "Publicar versión" }).click();
      await expect(toast(page, `Publicamos la versión ${version}. Ya se usa.`)).toBeVisible({ timeout: 15_000 });
      const now = await published();
      expect(now).toMatchObject({ version, preset: "glass", purpose: "glass_background", contentType: "image/webp", width: GLASS_PHOTO.width, height: GLASS_PHOTO.height });
      image = now!;
      // Both processes name the image on the layer's boxes within their 60 s.
      await untilBothShow(page.request, POLL, PHOTO_IN_PAGE, { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });
      await page.reload();
      await expectServerTheme(page, "glass");
      await expect(main(page)).toContainText(t.publishedStatus(version, t.presetWithVariant(glass.label, t.glassVariants.panel.name)));
      // The version's line in the history says it has the image.
      await expect(main(page)).toContainText("Con fondo de Glass.");

      // «Tema» itself now lies on the layer, over the picture: its texts are measured too, in light and dark. The
      // closed list here is the page's layer and the two samples' (the same values on the preview's own boxes).
      const pageLayer = shown(1280);
      const withSamples = {
        ...pageLayer,
        translucent: { ...pageLayer.translucent, "div[data-glass-preview-veil]": 0.72, "div[data-glass-preview-pane]": 0.8 },
        blurred: { ...pageLayer.blurred, "div[data-glass-preview-image]": "blur(12px)" },
      };
      const misses: string[] = [];
      for (const mode of LIGHT_AND_DARK) {
        await setMode(page, glass, mode);
        if (mode === LIGHT_AND_DARK[0]) await untilImageShows(page, "tema");
        expect(await layer(page), `tema ${mode.name}: the layer`).toEqual(withSamples);
        const report = await textContrast(page, `tema 1280px ${mode.name}, foto`);
        expect(report.measured.pane + report.measured.solid, `tema ${mode.name}: texts measured`).toBeGreaterThan(20);
        expect(report.measured.nav + report.icons.nav, `tema ${mode.name}: measured on the navigation`).toBeGreaterThan(0);
        expect([report.measured.backdrop, report.icons.backdrop, report.measured.other, report.icons.other], `tema ${mode.name}: nothing straight on the background or on another translucent layer`).toEqual([0, 0, 0, 0]);
        misses.push(...report.misses);
        await expectNoWcagViolations(page, `glass-imagen/tema publicado con Glass (${mode.name})`);
      }
      expect([...new Set(misses)]).toEqual([]);
      await setMode(page, glass, LIGHT_AND_DARK[0]);

      // Another style chosen in the form: the image stays in its space and the samples draw no layer («Descartar cambios» puts Glass back).
      await presetRadio(page, "soft").check();
      await expect(page.locator("[data-glass-preview]")).toHaveCount(0);
      await expect(glassSlot(page).getByRole("img", { name: t.images.preview(GLASS_SPACE.label) })).toBeVisible();
      await button(page, t.discardChanges).click();
      await expect(presetRadio(page, "glass")).toBeChecked();
      // Nothing else failed in the page after the read that was made to fail.
      expect(admin.problems().slice(logged.length)).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  for (const target of GLASS_PAGES) {
    for (const width of WIDTHS) {
      test(`${target.name} a ${width} px: la imagen bajo la capa en claro y oscuro, con el contraste medido sobre la foto y sobre las imágenes adversas; sin imagen ni capa en alto contraste y con transparencia reducida`, async ({ browser }) => {
        // 4 loads with an image, each measured in 2 modes, 4 axe scans and 2 captures; then 2 loads without the layer.
        test.setTimeout(300_000);
        const employee = await asEmployee(browser);
        const { page } = employee;
        try {
          const { serve, asked } = await intercept(page, photoPath(image));
          await page.setViewportSize({ width, height: HEIGHTS[width] });
          await page.emulateMedia({ reducedMotion: "reduce" });
          const misses: string[] = [];

          for (const picture of await images()) {
            serve.bytes = picture.bytes;
            asked.length = 0;
            await openProtected(page, target.path);
            // The server's own theme and image: nothing is swapped in the page.
            await expectServerTheme(page, "glass");
            const loaded = `${target.name} ${width}px, ${picture.name}`;
            await setMode(page, glass, picture.seenIn);
            await untilImageShows(page, loaded);
            // The page asked for it at the published version's own address.
            expect(asked.length, `${loaded}: requests for the image`).toBeGreaterThan(0);
            for (const mode of LIGHT_AND_DARK) {
              await setMode(page, glass, mode);
              const at = `${target.name} ${width}px ${mode.name}, ${picture.name}`;
              expect(await layer(page), `${at}: the layer`).toEqual(shown(width));
              // The gradient stays under the image, on the background and on its two copies; the pane 8 px inside <main>.
              expect(await shape(page), `${at}: the gradient under the image and the pane's place`).toEqual({ gradients: [2, 2, 2], inset: [8, 8, 8, 8], mainFillsWindow: true });
              expect(await framing(page), `${at}: the image's framing`).toEqual(FRAMED);
              misses.push(...(await measure(page, at, width, { suite: "imagen", page: target.name, width, mode: mode.name, background: picture.name }, true)));
              if (picture.axe) await expectNoWcagViolations(page, `glass-imagen/${target.name} ${width}px (${mode.name}, ${picture.name})`);
              if (picture.capture) await captureFullPage(page, path.join(artifactsDir(), "captures", "glass-imagen", `${target.name}-${width}-${mode.name}.png`));
              await expectNoSideScroll(page, at);
            }
            // The image does not scroll: at the page's end the background is still the window's box.
            await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
            await settle(page);
            expect(await framing(page), `${loaded}: the framing at the page's end`).toEqual(FRAMED);
          }

          // High contrast, chosen before the page loads: no layer, and the image is never asked for.
          serve.bytes = null;
          asked.length = 0;
          await page.emulateMedia({ colorScheme: "light", contrast: "more", reducedMotion: "reduce" });
          await openProtected(page, target.path);
          await expectServerTheme(page, "glass");
          for (const mode of MODES.filter((m) => m.contrast === "more")) {
            await setMode(page, glass, mode);
            const at = `${target.name} ${width}px ${mode.name}`;
            expect(await layer(page), `${at}: no layer`).toEqual(SOLID);
            // Measured on pixels here too: every text lies on a solid color, and none misses.
            const { misses: missed, ...numbers } = await textContrast(page, at);
            record({ suite: "imagen", page: target.name, width, mode: mode.name, background: "sin capa (alto contraste)", ...numbers });
            expect(numbers.measured.solid, `${at}: texts measured`).toBeGreaterThan(0);
            expect(
              [numbers.measured.pane, numbers.measured.nav, numbers.measured.backdrop, numbers.measured.other, numbers.icons.nav, numbers.icons.backdrop, numbers.icons.other],
              `${at}: nothing on the layer, which is not drawn`,
            ).toEqual([0, 0, 0, 0, 0, 0, 0]);
            misses.push(...missed);
            await expectNoWcagViolations(page, `glass-imagen/${target.name} ${width}px (${mode.name})`);
            await expectNoSideScroll(page, at);
          }
          expect(asked, `${target.name} ${width}px: the image is not asked for in high contrast`).toEqual([]);

          // prefers-reduced-transparency goes through CDP (Playwright has no option for it), all the features in
          // each call and before the page loads; after this the page's media are the CDP's, so it comes last.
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
            if (scheme === "light") await openProtected(page, target.path);
            await settle(page);
            const media = await page.evaluate(() =>
              ["(prefers-reduced-transparency: reduce)", "(prefers-color-scheme: dark)", "(prefers-contrast: more)"].map((q) => matchMedia(q).matches),
            );
            expect(media, "the emulated media features apply").toEqual([true, scheme === "dark", false]);
            expect(await layer(page), `${target.name} ${width}px ${scheme}: no layer with reduced transparency`).toEqual(SOLID);
            await expectNoSideScroll(page, `${target.name} ${width}px ${scheme}, reduced transparency`);
          }
          await cdp.detach();
          expect(asked, `${target.name} ${width}px: the image is not asked for with reduced transparency`).toEqual([]);

          expect([...new Set(misses)]).toEqual([]);
          expect(employee.problems()).toEqual([]);
        } finally {
          await employee.done();
        }
      });
    }
  }

  test("la imagen llega solo con la capa: se sirve inmutable a la sesión de la empresa; con colores forzados y con el alto contraste de la app no se pide; si no llega, queda el degradado", async ({ browser }) => {
    test.setTimeout(120_000);
    const employee = await asEmployee(browser);
    const { page } = employee;
    try {
      const { serve, asked } = await intercept(page, photoPath(image));
      await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await openProtected(page, "/dashboard");
      await expectServerTheme(page, "glass");
      await untilImageShows(page, "inicio 1280px");
      expect(asked.length, "requests for the image").toBeGreaterThan(0);

      // The image as the app serves it to this session: its stored bytes, cached for good by its hash, as the logos.
      expect(await fetched(page, photoPath(image))).toEqual({
        status: 200,
        headers: {
          "cache-control": "private, max-age=31536000, immutable",
          "content-type": image.contentType,
          "content-disposition": "inline",
          "x-content-type-options": "nosniff",
          "cross-origin-resource-policy": "same-origin",
        },
        size: image.bytes,
      });
      // Forced colors, set before the page loads: no layer, nothing asked.
      asked.length = 0;
      await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
      await openProtected(page, "/dashboard");
      expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches), "forced colors apply").toBe(true);
      expect(await layer(page), "forced colors").toEqual(SOLID);
      expect(asked, "the image is not asked for with forced colors").toEqual([]);

      // The app's own high contrast (PR 7h-1: the person's «Más contraste», which the server writes on <html>): no
      // layer, nothing asked. The choice is stored first and the page is left before forced colors end: a page still
      // open would draw its layer again at that moment, and ask for the image.
      await setStoredPreferences(e2eAccounts().accounts.empleada.userId, { contrast: "more" });
      await page.goto("about:blank");
      await page.emulateMedia({ forcedColors: "none", reducedMotion: "reduce" });
      expect(asked, "nothing asked while leaving forced colors").toEqual([]);
      await openProtected(page, "/dashboard");
      expect(await page.evaluate(() => matchMedia("(forced-colors: active)").matches), "forced colors ended").toBe(false);
      expect(await page.evaluate(() => document.documentElement.getAttribute("data-contrast"))).toBe("more");
      expect(await layer(page), "the app's own high contrast").toEqual(SOLID);
      expect(asked, "the image is not asked for with the app's own high contrast").toEqual([]);
      // Up to here nothing failed in the page; what follows are answers of 404, which the browser logs.
      expect(employee.problems()).toEqual([]);

      // Another hash, or another file: the 404 of a file that does not exist (asked from the app's page, still solid).
      expect(await fetched(page, `/api/brand/${image.fileId}/${"0".repeat(64)}`)).toEqual(NOT_FOUND);
      expect(await fetched(page, `/api/brand/00000000-0000-4000-8000-000000000000/${image.sha256}`)).toEqual(NOT_FOUND);

      // PR 7h-1: «Reducir transparencia», the person's own: the same, and with Glass published their screen offers it.
      asked.length = 0;
      await setStoredPreferences(e2eAccounts().accounts.empleada.userId, { transparency: "reduce" });
      for (const own of ["/dashboard", "/profile/appearance"]) {
        await openProtected(page, own);
        expect(await page.evaluate(() => document.documentElement.getAttribute("data-transparency"))).toBe("reduce");
        expect(await layer(page), `${own}: the person's own reduced transparency`).toEqual(SOLID);
      }
      await expect(
        page.getByRole("group", { name: messages.appearance.fields.transparency.legend }).getByRole("radio", { name: messages.appearance.fields.transparency.options.reduce }),
      ).toBeChecked();
      await expectNoWcagViolations(page, "apariencia con Glass publicado y transparencia reducida 1280px");
      expect(asked, "the image is not asked for with the person's own reduced transparency").toEqual([]);
      await setStoredPreferences(e2eAccounts().accounts.empleada.userId, null);

      // The image does not arrive (a 404 at its address): the layer stays, over the theme's gradient, and every text keeps its contrast.
      serve.status = 404;
      asked.length = 0;
      await openProtected(page, "/dashboard");
      await expect.poll(() => asked.length, { message: "the page asks for the image, which answers 404" }).toBeGreaterThan(0);
      const misses: string[] = [];
      for (const mode of LIGHT_AND_DARK) {
        await setMode(page, glass, mode);
        expect(await layer(page), `${mode.name}: the layer without its image`).toEqual(shown(1280));
        expect(await shape(page), `${mode.name}: the gradient`).toEqual({ gradients: [2, 2, 2], inset: [8, 8, 8, 8], mainFillsWindow: true });
        misses.push(...(await measure(page, `inicio 1280px ${mode.name}, la imagen no llega`, 1280, { suite: "imagen", page: "inicio", width: 1280, mode: mode.name, background: "sin imagen (404)" }, true)));
      }
      expect([...new Set(misses)]).toEqual([]);
      // Beside the pane there is the gradient alone: the same strip as with the image taken off the boxes.
      await setMode(page, glass, LIGHT_AND_DARK[0]);
      const gradient = await withoutPhoto(page, "[data-glass-image]", () => strip(page));
      expect(distance(await strip(page), gradient), "the gradient alone beside the pane").toBeLessThan(1);
    } finally {
      await setStoredPreferences(e2eAccounts().accounts.empleada.userId, null);
      await employee.done();
    }
  });

  test("el inicio de sesión de la empresa, con su marca y Glass publicado, no nombra ni pide la imagen", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const problems = watchPage(page);
    const asked: string[] = [];
    page.on("request", (request) => asked.push(new URL(request.url()).pathname));
    try {
      for (const pathname of ["/login", "/forgot-password"]) {
        asked.length = 0;
        const response = await page.goto(onSubdomain(pathname));
        expect(response?.status(), pathname).toBe(200);
        // The company's own style, from its published version (the login's opt-in); nothing of the layer, nor (PR 7f-3) its variant.
        await expectServerTheme(page, "glass", NO_BRAND, 5_000, null);
        await page.waitForLoadState("networkidle");
        const html = await page.content();
        // The messages name what is looked for and never carry the id or the hash: next to a path such as
        // /forgot-password, the secret scan of the artifacts reads such a value as a credential.
        for (const [what, part] of [
          ["the file's id", image.fileId],
          ["the file's hash", image.sha256],
          ["the image's variable", "--glass-photo"],
          ["a box of the layer", "data-glass"],
        ]) {
          expect(html, `${pathname} names ${what}`).not.toContain(part);
        }
        expect(await page.locator("[data-glass-backdrop], [data-glass-image], [data-glass-frost], [data-glass-nav-frost]").count(), pathname).toBe(0);
        expect(asked.filter((asking) => asking.includes(image.fileId) || asking.startsWith("/api/brand/")), `${pathname}: requests for the image`).toEqual([]);
        expect(await layer(page), `${pathname}: nothing translucent`).toMatchObject({ backdrop: "missing", frost: "missing", navFrost: "missing", translucent: {}, blurred: {} });
      }
      // Nothing failed in either page; the answer asked for next is a 404, which the browser logs.
      expect(problems()).toEqual([]);
      // The login's own route for the company's files does not serve it either.
      expect(await fetched(page, `/login/brand/${image.fileId}/${image.sha256}`)).toMatchObject({ status: 404, size: 0 });
    } finally {
      await context.close();
    }
  });

  test("al volver al tema predeterminado, ninguna página nombra la imagen y su dirección responde como una que no existe", async ({ browser }) => {
    test.setTimeout(BOTH_PROCESSES_MS + 90_000);
    const admin = await signedIn(browser);
    const employee = await asEmployee(browser);
    try {
      const { page } = admin;
      await page.setViewportSize({ width: 1280, height: 900 });
      await openProtected(page, PAGE);
      await button(page, t.reset).click();
      const dialog = page.getByRole("dialog", { name: t.resetDialog.title });
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: t.resetDialog.submit }).click();
      await expect(toast(page, `Retiramos la versión ${image.version}. Ya se usa el tema de Scalia.`)).toBeVisible({ timeout: 15_000 });
      await untilBothShow(page.request, POLL, /data-preset="clean"/, { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });
      // Neither process names the image any more.
      for (let i = 0; i < 6; i++) {
        const answer = await page.request.get(POLL, { headers: { connection: "close" } });
        expect(answer.status(), "the hub answers").toBe(200);
        const html = await answer.text();
        expect(html, "the hub's HTML, with Clean").toMatch(/data-preset="clean"/);
        expect(html, "the hub's HTML").not.toMatch(/--glass-photo|\/api\/brand\//);
      }

      const asked: string[] = [];
      employee.page.on("request", (request) => asked.push(new URL(request.url()).pathname));
      await employee.page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
      await openProtected(employee.page, "/dashboard");
      await expectServerTheme(employee.page, "clean");
      expect(await layer(employee.page), "Clean has no layer").toEqual(SOLID);
      expect(asked.filter((asking) => asking.startsWith("/api/brand/")), "nothing asked of /api/brand").toEqual([]);
      // The version still names the file (it is not deleted), and its address answers as one that never existed.
      const { rows } = await withDb((db) => db.query<{ deleted_at: string | null }>("SELECT deleted_at::text FROM public.stored_files WHERE id = $1", [image.fileId]));
      expect(rows).toEqual([{ deleted_at: null }]);
      const missing = await fetched(employee.page, `/api/brand/00000000-0000-4000-8000-000000000000/${"0".repeat(64)}`);
      expect(missing).toEqual(NOT_FOUND);
      expect(await fetched(employee.page, photoPath(image)), "the image, with nothing published").toEqual(missing);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
      await employee.done();
    }
  });
});

// PR 7f-3: a red that «Panel», «Tarjetas» and every other style take, and «Intenso» does not (2.76:1 on its light pane's dark end).
const RED = "#dc2626";
const variantRadio = (page: Page, variant: GlassVariant) => group(page, t.glassVariantLegend).getByRole("radio", { name: t.glassVariants[variant].name, exact: true });
const named = (variant: GlassVariant) => t.presetWithVariant(glass.label, t.glassVariants[variant].name);
/** A new version's number: the next after the ones the tests above left. */
const nextVersion = async () =>
  ((await withDb((db) => db.query<{ version: number | null }>("SELECT max(version) AS version FROM public.theme_versions WHERE tenant_id = $1", [DEMO_TENANT]))).rows[0]?.version ?? 0) + 1;

/** What a sample of the preview is drawn with: the background's boxes, and the alpha of each pane it has (null for one it has not). */
const sampleLayer = (page: Page, mode: string) =>
  previewTile(page, mode)
    .locator("[inert]")
    .evaluate((root) => {
      const style = (selector: string) => {
        const el = root.querySelector(selector);
        return el ? getComputedStyle(el) : null;
      };
      const alpha = (selector: string) => {
        const color = style(selector)?.backgroundColor;
        if (color === undefined) return null;
        const m = /^rgb\(|^rgba\(.*, ([\d.]+)\)$|^color\(srgb .*?(?: \/ ([\d.]+))?\)$/.exec(color);
        return m ? Number(m[1] ?? m[2] ?? 1) : Number.NaN;
      };
      return {
        variant: (root as HTMLElement).dataset.glassPreviewVariant ?? null,
        backdrop: style("[data-glass-preview-backdrop]")?.display ?? null,
        veil: alpha("[data-glass-preview-veil]"),
        blur: style("[data-glass-preview-backdrop] > [data-glass-preview-image]")?.filter ?? null,
        pane: alpha("[data-glass-preview-pane]"),
        card: alpha("[data-glass-preview-card]"),
        strip: alpha("[data-glass-preview-strip]"),
      };
    });

/** The closed list of a sample in a variant: «Panel» has one pane; the others, a card and a strip over the blurred background. */
function sampleShown(variant: GlassVariant) {
  const { veil, pane } = GLASS_LAYER[variant];
  return variant === "panel"
    ? { variant, backdrop: "block", veil, blur: "none", pane, card: null, strip: null }
    : { variant, backdrop: "block", veil, blur: "blur(12px)", pane: null, card: pane, strip: pane };
}

test.describe.serial("las variantes de Glass (D18, D40, PR 7f-3)", () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(BOTH_PROCESSES_MS + 30_000);
    await backToTheDefaultTheme(browser);
  });

  test.afterAll(async ({ browser }) => {
    test.setTimeout(BOTH_PROCESSES_MS + 30_000);
    await backToTheDefaultTheme(browser);
  });

  test("«Tema»: «Variante de Glass» solo con Glass; la vista previa cambia con las flechas, sin guardar, y queda sólida con más contraste o sin transparencia; un color que «Intenso» no admite se marca y «Aplicar sugerencia» lo corrige", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    // Nothing is saved in this test: no Server Action leaves the page.
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.headers()["next-action"]) sent.push(request.url());
    });
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await openProtected(page, PAGE);
      await expectServerTheme(page, "clean");
      await expect(main(page)).toContainText(t.noDraft);
      const choice = group(page, t.glassVariantLegend);
      for (const id of PRESET_IDS.filter((preset) => preset !== "glass")) {
        await presetRadio(page, id).check();
        await expect(choice, id).toHaveCount(0);
      }

      // With Glass: right after «Estilo», described, each option with its own help, «Panel» the first time.
      await presetRadio(page, "glass").check();
      await expect(choice).toBeVisible();
      await expect(choice).toHaveAccessibleDescription(`${t.seenIn.glassVariant} ${t.glassVariantHint}`);
      expect(
        await group(page, t.presetLegend).evaluate((el) => el.nextElementSibling?.querySelector("legend")?.textContent),
        "the group after «Estilo»",
      ).toBe(t.glassVariantLegend);
      await expect(choice.getByRole("radio")).toHaveCount(GLASS_VARIANTS.length);
      for (const variant of GLASS_VARIANTS) await expect(variantRadio(page, variant)).toHaveAccessibleDescription(t.glassVariants[variant].hint);
      await expect(variantRadio(page, "panel")).toBeChecked();

      // The arrows move it, and the two samples follow, each with the variant's values and colors; the two with more contrast draw no layer.
      await variantRadio(page, "panel").focus();
      for (const variant of GLASS_VARIANTS) {
        if (variant !== "panel") await page.keyboard.press("ArrowDown");
        await expect(variantRadio(page, variant)).toBeChecked();
        const painted = withGlassVariant(glass, variant);
        for (const mode of ["light", "dark"] as const) {
          expect(await sampleLayer(page, mode), `${variant}, ${mode}`).toEqual(sampleShown(variant));
          for (const token of ["fg-muted", "control", "accent", "on-accent"] as const) {
            expect(await previewVar(page, mode, `--theme-${token}`), `${variant}, ${mode}: ${token}`).toBe(paintedColors(painted, mode)[token]);
          }
        }
        for (const mode of ["more-light", "more-dark"]) await expect(previewTile(page, mode).locator("[data-glass-preview], [data-glass-preview-backdrop], [data-glass-preview-card]"), `${variant}, ${mode}`).toHaveCount(0);

        // The samples are pictures (inert), which the measure leaves out: without the attribute their texts are measured too.
        await page.locator("[data-theme-preview] [inert]").evaluateAll((els) => {
          for (const el of els) {
            el.removeAttribute("inert");
            el.setAttribute("data-measured", "");
          }
        });
        const report = await textContrast(page, `tema 1280px con la muestra de Glass, ${variant}`);
        expect(report.measured.other, `${variant}: texts of the samples measured on their panes`).toBeGreaterThanOrEqual(4);
        expect(report.misses, `${variant}: the samples and the form`).toEqual([]);
        await page.locator("[data-measured]").evaluateAll((els) => {
          for (const el of els) {
            el.removeAttribute("data-measured");
            el.setAttribute("inert", "");
          }
        });
        await expectNoWcagViolations(page, `glass-variantes/tema con la muestra (${variant})`);
      }

      // Whoever looks at the editor with more contrast, forced colors, the app's own high contrast or less transparency
      // gets the samples solid in the two new variants, as «Panel»'s are (the group above).
      const cdp = await page.context().newCDPSession(page);
      const off: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
        ["prefers-contrast: more", () => page.emulateMedia({ contrast: "more", reducedMotion: "reduce" }), () => page.emulateMedia({ contrast: "no-preference", reducedMotion: "reduce" })],
        ["the app's own high contrast", () => page.evaluate(() => document.documentElement.setAttribute("data-contrast", "more")), () => page.evaluate(() => document.documentElement.setAttribute("data-contrast", "auto"))],
        ["reduced transparency", () => cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] }), () => cdp.send("Emulation.setEmulatedMedia", { features: [] })],
        ["forced colors", () => page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" }), () => page.emulateMedia({ forcedColors: "none", reducedMotion: "reduce" })],
      ];
      for (const variant of ["cards", "intense"] as const) {
        await variantRadio(page, variant).check();
        for (const [what, turnOn, turnOff] of off) {
          await turnOn();
          await settle(page);
          for (const mode of ["light", "dark"]) {
            const { backdrop, blur, card, strip: behindTitle } = await sampleLayer(page, mode);
            expect({ backdrop, blur }, `${variant}, ${mode}, ${what}`).toEqual({ backdrop: "none", blur: "none" });
            // Forced colors paint their own backgrounds; elsewhere the card is solid and nothing lies behind the title.
            if (what !== "forced colors") expect([card, behindTitle], `${variant}, ${mode}, ${what}: the card and the strip`).toEqual([1, 0]);
          }
          await turnOff();
          await settle(page);
          expect(await sampleLayer(page, "light"), `${variant}, after ${what}: the layer is back`).toEqual(sampleShown(variant));
        }
      }
      await cdp.detach();

      // The selector and its samples at 360 and 768 px: nothing wider than the window.
      for (const width of [360, 768, 1280] as const) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await settle(page);
        await expectNoSideScroll(page, `tema ${width}px, la variante de Glass`);
        for (const variant of ["cards", "intense"] as const) {
          await variantRadio(page, variant).check();
          await captureFullPage(page, path.join(artifactsDir(), "glass", `tema-selector-${variant === "cards" ? "tarjetas" : "intenso"}-${width}.png`));
        }
      }

      // The red: taken by «Panel», «Tarjetas» and another style; «Intenso» marks it, and nothing can be saved.
      const save = button(page, t.save);
      const low = main(page).getByText(t.primaryLow, { exact: true });
      await button(page, t.advanced).click();
      await variantRadio(page, "panel").check();
      await main(page).getByLabel(t.primaryHexLabel, { exact: true }).fill(RED);
      for (const variant of ["panel", "cards"] as const) {
        await variantRadio(page, variant).check();
        await expect(low, variant).toHaveCount(0);
        await expect(save, variant).not.toHaveAttribute("aria-disabled", "true");
      }
      await variantRadio(page, "intense").check();
      await expect(low).toBeVisible();
      await expect(save).toHaveAttribute("aria-disabled", "true");
      await expect(save).toHaveAccessibleDescription(t.brandBlocked);
      await save.click({ force: true });
      await presetRadio(page, "clean").check();
      await expect(low, "another style takes the color").toHaveCount(0);
      await presetRadio(page, "glass").check();
      await expect(variantRadio(page, "intense"), "the variant waits while another style is chosen").toBeChecked();
      await expect(low).toBeVisible();
      await expectNoWcagViolations(page, "glass-variantes/tema con un color que «Intenso» no admite");
      const suggested = suggestPrimary(withGlassVariant(glass, "intense"), RED);
      expect(suggested, "a color that passes, near the red").toMatch(/^#[0-9a-f]{6}$/);
      await button(page, t.applySuggestion).focus();
      await page.keyboard.press("Enter");
      await expect(low).toHaveCount(0);
      await expect(main(page).getByLabel(t.primaryHexLabel, { exact: true })).toHaveValue(suggested!);
      await expect(save).not.toHaveAttribute("aria-disabled", "true");
      await expect(page.locator('input[name="theme-primary"]:checked'), "the focus is on the color now chosen").toBeFocused();

      await button(page, t.discardChanges).click();
      await expect(presetRadio(page, "clean")).toBeChecked();
      await presetRadio(page, "glass").check();
      await expect(variantRadio(page, "panel"), "«Descartar cambios» took the variant back too").toBeChecked();
      expect(sent, "Server Actions sent").toEqual([]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("con el teclado publica «Tarjetas» y luego «Intenso»: los dos procesos los sirven, las versiones dicen su variante, restaurar trae la de su versión y el tema predeterminado empieza de nuevo en «Panel»", async ({ browser }) => {
    test.setTimeout(4 * BOTH_PROCESSES_MS + 180_000);
    const admin = await signedIn(browser);
    const employee = await asEmployee(browser);
    const { page } = admin;
    const served = (variant: GlassVariant) => untilBothShow(page.request, POLL, new RegExp(`data-glass-variant="${variant}"`), { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });
    /** Both processes serve the variant: «Tema» says so and an employee's page has its layer and its colors. */
    const expectServed = async (variant: GlassVariant, version: number) => {
      await served(variant);
      await page.reload();
      await expectServerTheme(page, "glass", NO_BRAND, 5_000, variant);
      await expect(main(page)).toContainText(t.publishedStatus(version, named(variant)));
      await expect(main(page).getByRole("table").getByRole("row").filter({ hasText: t.statusNames.published })).toContainText(named(variant));
      await openProtected(employee.page, "/dashboard");
      await expectServerTheme(employee.page, "glass", NO_BRAND, 5_000, variant);
      for (const mode of LIGHT_AND_DARK) {
        await setMode(employee.page, withGlassVariant(glass, variant), mode);
        await expectLayer(employee.page, `inicio ${mode.name} con ${named(variant)} publicado`, 1280, variant);
      }
    };
    try {
      for (const visitor of [page, employee.page]) {
        await visitor.setViewportSize({ width: 1280, height: 900 });
        await visitor.emulateMedia({ reducedMotion: "reduce" });
      }
      const first = await nextVersion();
      await openProtected(page, PAGE);
      await presetRadio(page, "glass").focus();
      await page.keyboard.press("Space");
      await variantRadio(page, "panel").focus();
      await page.keyboard.press("ArrowDown");
      await expect(variantRadio(page, "cards")).toBeChecked();
      await saveWithKeyboard(page, t.created(first));
      await expect(variantRadio(page, "cards"), "the draft keeps the variant").toBeChecked();
      await publishWithKeyboard(page, first);
      await expectServed("cards", first);

      // A draft with another style keeps the variant (answer 9): saved with Soft and «Intenso», it shows «Intenso» again with Glass.
      await variantRadio(page, "intense").check();
      await presetRadio(page, "soft").check();
      await saveWithKeyboard(page, t.created(first + 1));
      await expect(presetRadio(page, "soft")).toBeChecked();
      await presetRadio(page, "glass").check();
      await expect(variantRadio(page, "intense")).toBeChecked();
      await saveWithKeyboard(page, "Guardamos el borrador.");
      await publishWithKeyboard(page, first + 1);
      await expectServed("intense", first + 1);
      // The version before says its own.
      await expect(main(page).getByRole("table").getByRole("row").filter({ hasText: t.restore(first) })).toContainText(named("cards"));

      // «Restaurar»: a copy of «Tarjetas»' version, with its variant.
      await main(page).getByRole("button", { name: t.restore(first), exact: true }).focus();
      await page.keyboard.press("Enter");
      const restoring = page.getByRole("dialog", { name: t.restoreDialog.title(first) });
      await expect(restoring).toBeVisible();
      await restoring.getByRole("button", { name: t.restoreDialog.submit }).focus();
      await page.keyboard.press("Enter");
      await expect(toast(page, `Publicamos la versión ${first + 2}. Ya se usa.`)).toBeVisible({ timeout: 15_000 });
      await expectServed("cards", first + 2);

      // The default theme: no variant anywhere, and Glass chosen again starts in «Panel».
      await button(page, t.reset).click();
      const reset = page.getByRole("dialog", { name: t.resetDialog.title });
      await expect(reset).toBeVisible();
      await reset.getByRole("button", { name: t.resetDialog.submit }).click();
      await expect(toast(page, `Retiramos la versión ${first + 2}. Ya se usa el tema de Scalia.`)).toBeVisible({ timeout: 15_000 });
      await untilBothShow(page.request, POLL, /data-preset="clean"/, { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });
      expect(await (await page.request.get(POLL)).text(), "the hub's HTML with Clean names no variant").not.toContain("data-glass-variant=");
      await presetRadio(page, "glass").check();
      await expect(variantRadio(page, "panel")).toBeChecked();

      const { rows } = await withDb((db) =>
        db.query<{ version: number; status: string; preset_id: string; glass_variant: string; restored_from_version: number | null }>(
          "SELECT version, status, preset_id, glass_variant, restored_from_version FROM public.theme_versions WHERE tenant_id = $1 AND version >= $2 ORDER BY version",
          [DEMO_TENANT, first],
        ),
      );
      expect(rows).toEqual([
        { version: first, status: "retired", preset_id: "glass", glass_variant: "cards", restored_from_version: null },
        { version: first + 1, status: "retired", preset_id: "glass", glass_variant: "intense", restored_from_version: null },
        { version: first + 2, status: "retired", preset_id: "glass", glass_variant: "cards", restored_from_version: first },
      ]);
      expect(admin.problems()).toEqual([]);
      expect(employee.problems()).toEqual([]);
    } finally {
      await admin.done();
      await employee.done();
    }
  });
});

test.describe.serial("el recorte antes de subir una imagen (D18, PR 7g-1)", () => {
  const im = t.images;
  const slot = (page: Page, space: ThemeImageSpace) => main(page).locator(`[data-theme-image="${space}"]`);
  const fileInput = (page: Page, space: ThemeImageSpace) => slot(page, space).locator('input[type="file"]');
  const status = (page: Page, space: ThemeImageSpace) => slot(page, space).locator('[aria-live="polite"]');
  const crop = (page: Page, space: ThemeImageSpace) => page.getByRole("dialog", { name: `Recortar: ${im.spaces[space].label}`, exact: true });
  const result = (page: Page, space: ThemeImageSpace) => crop(page, space).locator("[data-crop-result]");
  const jpegFile = (buffer: Buffer) => ({ name: "foto.jpg", mimeType: "image/jpeg", buffer });
  const pngFile = (buffer: Buffer) => ({ name: "imagen.png", mimeType: "image/png", buffer });

  /** An image in three bands of equal width: red, green and blue. */
  async function bands(width: number, height: number, format: "jpeg" | "png"): Promise<Buffer> {
    const band = Math.round(width / 3);
    const block = (background: string, left: number) => ({ input: { create: { width: band, height, channels: 3 as const, background } }, left, top: 0 });
    const image = sharp({ create: { width, height, channels: 3, background: "#ff0000" } }).composite([block("#00ff00", band), block("#0000ff", width - band)]);
    return format === "jpeg" ? image.jpeg({ quality: 95 }).toBuffer() : image.png().toBuffer();
  }

  /** The draft's image in a space as it is stored, read through the link the page shows. */
  async function stored(page: Page, space: ThemeImageSpace) {
    const src = await slot(page, space).getByRole("img", { name: im.preview(im.spaces[space].label) }).getAttribute("src");
    const answer = await page.request.get(src!);
    expect(answer.status()).toBe(200);
    const image = sharp(await answer.body());
    const { format, width, height } = await image.metadata();
    const { channels } = await image.stats();
    return { format, width, height, mean: channels.slice(0, 3).map((c) => Math.round(c.mean)) };
  }

  /** Every upload the page sends, by its space. */
  function uploads(page: Page): string[] {
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "PUT") sent.push(new URL(request.url()).pathname);
    });
    return sent;
  }

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(BOTH_PROCESSES_MS + 30_000);
    await backToTheDefaultTheme(browser);
    // The groups above upload with this account too, and a person has 10 uploads every 5 minutes.
    await withDb((db) => db.query("DELETE FROM public.rate_limits WHERE action = 'theme_upload'"));
  });

  test.afterAll(async () => {
    await discardDraft();
  });

  test("cada opción de «Tema» y cada imagen dice dónde se ve, a la vista y sin abrir nada", async ({ browser }) => {
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 360, height: HEIGHTS[360] });
      await openProtected(page, PAGE);
      await presetRadio(page, "glass").check();
      await button(page, t.advanced).click();
      for (const [choice, text] of [...Object.entries(t.seenIn), ...THEME_IMAGE_SPACES.map((space) => [space, im.spaces[space].seenIn] as const)]) {
        await expect(main(page).getByText(text, { exact: true }).first(), choice).toBeVisible();
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("con el teclado, una foto que no es cuadrada queda como favicon cuadrado, y se guarda la parte elegida", async ({ browser }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    const sent = uploads(page);
    try {
      await openProtected(page, PAGE);
      const label = im.spaces.favicon.label;
      await fileInput(page, "favicon").focus();
      await fileInput(page, "favicon").setInputFiles(jpegFile(await bands(1800, 600, "jpeg")));
      const dialog = crop(page, "favicon");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText(im.crop.intro)).toHaveText(`${im.crop.intro} ${im.crop.shapes.square}`);
      await expect(dialog.getByRole("img", { name: "La imagen que vas a recortar", exact: true })).toBeVisible();
      // It is not square: the whole image is not offered.
      await expect(dialog.getByRole("button", { name: "Usar la imagen completa" })).toHaveCount(0);
      await expect(result(page, "favicon")).toHaveText("Medida final: 512 × 512 px. Lo máximo en este espacio es 512 × 512 px.");

      // The frame starts in the middle (the green band). Tab reaches each slider; End takes it to the right (the blue one).
      const across = dialog.getByRole("slider", { name: "Posición de izquierda a derecha", exact: true });
      const size = dialog.getByRole("slider", { name: "Tamaño del recuadro", exact: true });
      await expect(across).toHaveAttribute("aria-valuetext", "a 600 px del borde izquierdo");
      await expect(size).toHaveAttribute("aria-valuetext", "600 × 600 px");
      await expect(dialog.getByRole("slider", { name: "Posición de arriba a abajo", exact: true }), "no room up or down").toBeDisabled();
      await expect(dialog.getByRole("button", { name: messages.common.close, exact: true })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(size).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(across).toBeFocused();
      await page.keyboard.press("End");
      await expect(across).toHaveAttribute("aria-valuetext", "a 1200 px del borde izquierdo");
      await page.keyboard.press("Home");
      await expect(across).toHaveAttribute("aria-valuetext", "a 0 px del borde izquierdo");
      await page.keyboard.press("End");
      // Smaller, from its middle: then it can move up and down too.
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("PageDown");
      await expect(size).toHaveAttribute("aria-valuetext", /^5\d\d × 5\d\d px$/);
      await expect(dialog.getByRole("slider", { name: "Posición de arriba a abajo", exact: true })).toBeEnabled();
      expect(sent, "nothing is sent while cropping").toEqual([]);

      const use = dialog.getByRole("button", { name: "Usar este recorte", exact: true });
      for (let i = 0; i < 3; i++) await page.keyboard.press("Tab");
      await expect(use).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(dialog).toHaveCount(0);
      await expect(status(page, "favicon")).toHaveText(/^Guardamos el favicon en el borrador \d+\.$/, { timeout: 30_000 });
      await expect(fileInput(page, "favicon")).toBeFocused();
      const kept = await stored(page, "favicon");
      // The blue band alone, as a square PNG as large as the space allows.
      expect(kept).toMatchObject({ format: "png", width: 512, height: 512 });
      expect(kept.mean[2], `${label}: ${kept.mean.join()}`).toBeGreaterThan(245);
      expect(Math.max(kept.mean[0]!, kept.mean[1]!), `${label}: ${kept.mean.join()}`).toBeLessThan(10);
      expect(sent).toEqual(["/api/theme/images/favicon"]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("arrastrando: el logo se recorta con la esquina y el recuadro, sin salirse de la imagen; un fondo empieza con la forma de una pantalla", async ({ browser }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await openProtected(page, PAGE);
      // A logo starts whole. Its corner is dragged to a third of the width; the frame, then, to the right end and past it.
      await fileInput(page, "logo_light").setInputFiles(pngFile(await bands(900, 300, "png")));
      const dialog = crop(page, "logo_light");
      await expect(result(page, "logo_light")).toHaveText("Medida final: 900 × 300 px. Lo máximo en este espacio es 2000 × 2000 px.");
      await expect(dialog.getByText(im.crop.intro)).toHaveText(im.crop.intro);
      const stage = (await dialog.locator("[data-crop-stage]").boundingBox())!;
      const scale = 900 / stage.width;
      const drag = async (from: Locator, dx: number, dy: number) => {
        const box = (await from.boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 8 });
        await page.mouse.up();
      };
      await drag(dialog.locator("[data-crop-corner]"), -620 / scale, 0);
      const width = dialog.getByRole("slider", { name: "Ancho del recuadro", exact: true });
      const across = dialog.getByRole("slider", { name: "Posición de izquierda a derecha", exact: true });
      const pixels = async (slider: Locator) => Number(/\d+/.exec((await slider.getAttribute("aria-valuetext"))!)![0]);
      await expect.poll(async () => Math.abs((await pixels(width)) - 280)).toBeLessThanOrEqual(3);
      expect(await pixels(across), "the corner leaves the top left where it is").toBe(0);
      await drag(dialog.locator("[data-crop-frame]"), stage.width * 2, 40);
      const kept = await pixels(width);
      await expect.poll(() => pixels(across), "it stops at the edge").toBe(900 - kept);
      await expect(result(page, "logo_light")).toHaveText(`Medida final: ${kept} × 300 px. Lo máximo en este espacio es 2000 × 2000 px.`);
      const use = dialog.getByRole("button", { name: "Usar este recorte", exact: true });
      await expect(use).toHaveAccessibleDescription(`Medida final: ${kept} × 300 px. Lo máximo en este espacio es 2000 × 2000 px.`);
      await use.click();
      await expect(status(page, "logo_light")).toHaveText(/^Guardamos el logo para fondos claros en el borrador \d+\.$/, { timeout: 30_000 });
      const logo = await stored(page, "logo_light");
      expect(logo).toMatchObject({ format: "png", width: kept, height: 300, mean: [0, 0, 255] });

      // The login's background starts as wide as the photo, with a screen's shape, and is stored so.
      await fileInput(page, "login_background").setInputFiles(jpegFile(await bands(1600, 1200, "jpeg")));
      await expect(result(page, "login_background")).toHaveText("Medida final: 1600 × 900 px. Lo máximo en este espacio es 3840 × 2160 px.");
      await expect(crop(page, "login_background").getByText(im.crop.intro)).toHaveText(`${im.crop.intro} ${im.crop.shapes.screen}`);
      await crop(page, "login_background").getByRole("button", { name: "Usar este recorte", exact: true }).click();
      await expect(status(page, "login_background")).toHaveText(/^Guardamos el fondo del inicio de sesión en el borrador \d+\.$/, { timeout: 30_000 });
      expect(await stored(page, "login_background")).toMatchObject({ format: "webp", width: 1600, height: 900 });
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("mientras la imagen sube y mientras se quita, el foco espera en su espacio, que tiene nombre, y vuelve; un SVG de un solo color sobre transparente se guarda, y uno que sale vacío se rechaza en palabras (PR 7g-2)", async ({ browser }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    const sent = uploads(page);
    const svg = (buffer: Buffer) => ({ name: "logo.svg", mimeType: "image/svg+xml", buffer });
    // Each write waits until the test lets it go, as with a slow connection.
    let release = () => {};
    const held = () => new Promise<void>((resolve) => (release = resolve));
    let writing = held();
    await page.route(/\/admin-center\/theme$|\/api\/theme\/images\//, async (route) => {
      if (route.request().method() !== "GET") await writing;
      await route.continue();
    });
    try {
      await openProtected(page, PAGE);
      const label = im.spaces.logo_dark.label;
      const space = main(page).getByRole("group", { name: label, exact: true });
      const waiting = async (text: string) => {
        await expect(status(page, "logo_dark")).toHaveText(text);
        await expect(fileInput(page, "logo_dark")).toBeDisabled();
        await expect(space).toBeFocused();
        await expect(space.locator("[aria-live]"), "what happens is said once, by the space's own status").toHaveCount(1);
      };

      // One color over a clear canvas is a drawing: it is sent as it is, and stored.
      await fileInput(page, "logo_dark").focus();
      await fileInput(page, "logo_dark").setInputFiles(svg(STILL_SVGS["one color over a transparent canvas"]!));
      await waiting(im.uploading);
      await expectNoWcagViolations(page, "«Tema», mientras sube una imagen");
      release();
      await expect(status(page, "logo_dark")).toHaveText(/^Guardamos el logo para fondos oscuros en el borrador \d+\.$/, { timeout: 30_000 });
      await expect(fileInput(page, "logo_dark")).toBeFocused();
      const kept = await slot(page, "logo_dark").getByRole("img", { name: im.preview(label) }).getAttribute("src");
      expect(admin.problems()).toEqual([]);

      // A picture that was cropped waits the same way, once its dialog has closed.
      writing = held();
      await pickWhole(page, "logo_dark", pngFile(await bands(300, 100, "png")));
      await waiting(im.uploading);
      release();
      await expect(status(page, "logo_dark")).toHaveText(/^Guardamos el logo/, { timeout: 30_000 });
      await expect(fileInput(page, "logo_dark")).toBeFocused();
      const second = await slot(page, "logo_dark").getByRole("img", { name: im.preview(label) }).getAttribute("src");
      expect(second).not.toBe(kept);

      // An SVG that draws nothing is known once the server draws it: the space says so, and keeps the image it had.
      for (const buffer of [EMPTY_SVGS["one rectangle over the whole canvas"]!, EMPTY_SVGS["a drawing that is not visible"]!]) {
        writing = held();
        await fileInput(page, "logo_dark").setInputFiles(svg(buffer));
        await waiting(im.uploading);
        release();
        await expect(status(page, "logo_dark")).toHaveText(
          "La imagen quedó vacía: el SVG sale todo transparente o todo de un mismo color, sin ningún dibujo. Revisa que el dibujo se vea, expórtalo de nuevo y vuelve a subirlo, o súbelo en PNG.",
          { timeout: 30_000 },
        );
        await expect(fileInput(page, "logo_dark")).toBeFocused();
        await expect(slot(page, "logo_dark").getByRole("img", { name: im.preview(label) })).toHaveAttribute("src", second!);
      }
      expect(sent).toEqual(Array.from({ length: 4 }, () => "/api/theme/images/logo_dark"));

      // «Quitar», with the keyboard: its button goes with the image, so the focus comes back to «Subir».
      writing = held();
      await button(page, im.remove(label)).focus();
      await page.keyboard.press("Enter");
      await waiting(im.removing);
      release();
      await expect(status(page, "logo_dark")).toHaveText(/^Quitamos el logo para fondos oscuros del borrador \d+\.$/, { timeout: 15_000 });
      await expect(fileInput(page, "logo_dark")).toBeFocused();
      expect(admin.problems()).toHaveLength(2);
      for (const problem of admin.problems()) expect(problem).toMatch(/^console: Failed to load resource: the server responded with a status of 422 .*\(\/api\/theme\/images\/logo_dark\)$/);
    } finally {
      release();
      await admin.done();
    }
  });

  test("nada se envía: salir del recorte, una imagen animada (WebP, PNG o SVG), y una imagen pesada, pequeña o de otro tipo, con su límite y qué hacer; axe y sin scroll horizontal", async ({ browser }) => {
    test.setTimeout(180_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    const sent = uploads(page);
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await openProtected(page, PAGE);
      const before = await slot(page, "logo_dark").innerText();
      const photo = pngFile(await bands(900, 600, "png"));
      for (const leave of ["Escape", "Cancelar", messages.common.close]) {
        await fileInput(page, "logo_dark").focus();
        await fileInput(page, "logo_dark").setInputFiles(photo);
        const dialog = crop(page, "logo_dark");
        await expect(dialog, leave).toBeVisible();
        if (leave === "Escape") await page.keyboard.press("Escape");
        else await dialog.getByRole("button", { name: leave, exact: true }).click();
        await expect(dialog, leave).toHaveCount(0);
        await expect(fileInput(page, "logo_dark"), `${leave}: the focus comes back`).toBeFocused();
        expect(await slot(page, "logo_dark").innerText(), leave).toBe(before);
        await expect(button(page, t.save), `${leave}: the editor can be used again`).toBeEnabled();
      }

      // Every slider of a free shape does what it says, with the keyboard; a square picture may go whole as the favicon.
      await fileInput(page, "logo_dark").setInputFiles(photo);
      const free = (name: string) => crop(page, "logo_dark").getByRole("slider", { name, exact: true });
      const says = async (name: string, key: string, value: string, stores: string) => {
        await free(name).press(key);
        await expect(free(name)).toHaveAttribute("aria-valuetext", value);
        await expect(result(page, "logo_dark")).toHaveText(`Medida final: ${stores} px. Lo máximo en este espacio es 2000 × 2000 px.`);
      };
      await says("Alto del recuadro", "Home", "1 px", "900 × 1");
      await says("Posición de arriba a abajo", "End", "a 599 px del borde de arriba", "900 × 1");
      await says("Posición de arriba a abajo", "Home", "a 0 px del borde de arriba", "900 × 1");
      await says("Alto del recuadro", "End", "600 px", "900 × 600");
      await says("Ancho del recuadro", "Home", "1 px", "1 × 600");
      await says("Posición de izquierda a derecha", "End", "a 899 px del borde izquierdo", "1 × 600");
      await expect(free("Posición de arriba a abajo")).toBeDisabled();
      await page.keyboard.press("Escape");
      await fileInput(page, "favicon").setInputFiles(pngFile(await bands(300, 300, "png")));
      await expect(crop(page, "favicon").getByRole("button", { name: "Usar la imagen completa", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(crop(page, "favicon")).toHaveCount(0);

      // Refused before the crop, and said in the space's own status.
      const refused = async (space: ThemeImageSpace, file: { name: string; mimeType: string; buffer: Buffer }, text: string) => {
        await fileInput(page, space).focus();
        await fileInput(page, space).setInputFiles(file);
        await expect(status(page, space)).toHaveText(text, { timeout: 30_000 });
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(fileInput(page, space)).toBeFocused();
        await expect(fileInput(page, space)).toHaveAttribute("aria-describedby", `theme-image-${space}-hint theme-image-${space}-status`);
      };
      const frames = await Promise.all(["#ff0000", "#0000ff"].map((background) => sharp({ create: { width: 2100, height: 60, channels: 3, background } }).png().toBuffer()));
      const animated = await sharp(frames, { join: { animated: true } }).webp().toBuffer();
      await refused("logo_dark", { name: "logo.webp", mimeType: "image/webp", buffer: animated }, "Las imágenes animadas no se aceptan. Sube una imagen fija, por ejemplo en PNG o JPEG.");
      // PR 7g-2: nor an animated PNG, also one that says so after its first 64 KB and one larger than the space, nor an
      // animated SVG, in any of its ways: nothing opens the crop and nothing is sent.
      const moving = "Las imágenes animadas no se aceptan. Sube una imagen fija, por ejemplo en PNG o JPEG.";
      await refused("logo_dark", pngFile(animatedPng()), moving);
      await refused("favicon", pngFile(animatedPng([64, 64], [pngText("a".repeat(100_000))])), moving);
      await refused("login_background", pngFile(animatedPng([4000, 4])), moving);
      for (const [name, buffer] of Object.entries(ANIMATED_SVGS)) {
        // Another refusal in between: the message is this file's own.
        await refused("glass_background", { name: "nada.txt", mimeType: "text/plain", buffer: Buffer.from(name) }, t.imageErrors.unsupported_type);
        await refused("glass_background", { name: "fondo.svg", mimeType: "image/svg+xml", buffer }, moving);
      }
      await refused("favicon", pngFile(await bands(300, 30, "png")), "La imagen tiene que medir al menos 32 × 32 px. Sube una más grande.");
      await refused("logo_dark", { name: "logo.png", mimeType: "image/png", buffer: Buffer.from("GIF89a, no es un PNG") }, "Ese archivo no es una imagen PNG, WebP, SVG o JPEG. Guárdalo en uno de esos formatos y vuelve a subirlo.");

      // Noise does not compress: over 1 MB however it is written. It is known after the crop, and nothing is sent either.
      const side = 900;
      const noise = await sharp(randomBytes(side * side * 3), { raw: { width: side, height: side, channels: 3 } }).png().toBuffer();
      await pickWhole(page, "logo_dark", pngFile(noise));
      await expect(status(page, "logo_dark")).toHaveText(
        "La imagen pesa más de 1 MB, lo máximo en este espacio. Sube una más pequeña o con menos detalle.",
        { timeout: 30_000 },
      );
      await expect(fileInput(page, "logo_dark")).toBeFocused();
      expect(sent, "no upload left the page").toEqual([]);

      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        for (const space of ["favicon", "login_background"] as const) {
          await fileInput(page, space).setInputFiles(photo);
          const dialog = crop(page, space);
          await expect(dialog).toBeVisible();
          for (const theme of THEMES) {
            await setTheme(page, theme);
            await expectNoWcagViolations(page, `recorte de ${space}, ${width} px, ${theme}`);
          }
          expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth), `${space}, ${width} px: the dialog scrolls sideways`).toBe(0);
          await expectNoSideScroll(page, `recorte de ${space}, ${width} px`);
          await page.keyboard.press("Escape");
          await expect(dialog).toHaveCount(0);
        }
      }
      expect(sent).toEqual([]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });
});
