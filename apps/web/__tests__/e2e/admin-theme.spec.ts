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
import { expect, test, type Browser, type Page, type Response } from "@playwright/test";
import { messages } from "../../src/lib/i18n/es-MX";
import { PRESETS } from "../../src/lib/theme/presets";
import type { FontId, PresetId } from "../../src/lib/theme/tokens";
import { expectNoWcagViolations } from "./support/axe";
import { storageStatePath } from "./support/env";
import { withDb } from "./support/local-stack";
import { THEMES, WIDTHS, openProtected, setTheme, watchPage } from "./support/pages";
import { DEMO_TENANT, untilBothShow } from "./support/tenant-zone";
import { expectServerTheme } from "./support/theme";

const PAGE = "/admin-center/theme";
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

const main = (page: Page) => page.getByRole("main");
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

/** The login (or «Olvidé mi contraseña») of the company's subdomain with its brand: preset, logo for each mode, background and the notice's place. */
async function expectBranded(page: Page, name: string, preset: PresetId) {
  await expectServerTheme(page, preset);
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
      await expect(presetRadio(page, "clean")).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await expect(presetRadio(page, "soft")).toBeChecked();
      await expect(presetRadio(page, "soft")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(brandBox(page)).toBeFocused();
      await page.keyboard.press("Space");
      await expect(brandBox(page)).toBeChecked();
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

      await publishWithKeyboard(page, 1);
      // The other process keeps Clean until its entry expires; the page then has Soft from both.
      // /dashboard, not this page: each render of «Tema» spends a read token (limitRead).
      await untilBothShow(page.request, POLL, /data-preset="soft"/, { since: Date.now(), timeoutMs: BOTH_PROCESSES_MS });
      await page.reload();
      await expectServerTheme(page, "soft");
      await expect(main(page)).toContainText("Se usa la versión 1: Soft.");
      await expect(main(page)).toContainText("El inicio de sesión del subdominio de tu empresa lleva su marca.");
      await expect(main(page)).toContainText("Tiene logo y fondo.");
      await axeEverywhere(page, "tema publicado (Soft)");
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
        await expectBranded(page, name, "soft");
        await axeEverywhere(page, `${pathname} de la empresa`, name);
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

  test("el desplazamiento del login con las fuentes tarde: Source Sans 3, Source Serif 4 e Inter", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      const soft = await loginShift(browser, onSubdomain("/login"), ["source-sans-3"]);

      // Editorial with the brand, as version 2: a draft starts from what is published (Soft, with the brand).
      await openProtected(page, PAGE);
      await expect(main(page)).toContainText("No hay borrador.");
      await presetRadio(page, "soft").focus();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await expect(presetRadio(page, "editorial")).toBeChecked();
      await expect(brandBox(page)).toBeChecked();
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
      await saveWithKeyboard(page, "Guardamos el borrador 3.");
      await publishWithKeyboard(page, 3);
      await expect(main(page)).toContainText("El inicio de sesión lleva la marca de Scalia.");
      await visitor.page.goto(onSubdomain("/login"));
      await expectScalia(visitor.page, name);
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
        db.query<{ version: number; status: string; preset_id: string; login_brand: boolean; restored_from_version: number | null }>(
          "SELECT version, status, preset_id, login_brand, restored_from_version FROM public.theme_versions WHERE tenant_id = $1 ORDER BY version",
          [DEMO_TENANT],
        ),
      );
      expect(rows).toEqual([
        { version: 1, status: "retired", preset_id: "soft", login_brand: true, restored_from_version: null },
        { version: 2, status: "retired", preset_id: "editorial", login_brand: true, restored_from_version: null },
        { version: 3, status: "retired", preset_id: "editorial", login_brand: false, restored_from_version: null },
        { version: 4, status: "published", preset_id: "soft", login_brand: true, restored_from_version: 1 },
      ]);
      await visitor.page.goto(onSubdomain("/login"));
      await expectBranded(visitor.page, name, "soft");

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
});
