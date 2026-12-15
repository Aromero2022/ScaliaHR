// D59 (Phase 10, PR 6): workflow configuration in Admin Center, end to end.
// The administrator creates the e2e workflow (scripts/e2e-accounts.mjs
// removes every version of it before and after the run), gives it two steps
// and a CC, moves a step with the keyboard, publishes it, changes it through
// a new draft version and publishes that one, which retires the first. The
// employee, without a second factor, is sent to enroll one and sees nothing
// of the workflow. axe runs on each screen and each dialog; the screenshots go
// to captures/workflows at 360, 768 and 1280 px, light and dark (the list's
// also come from pages.spec.ts). The tests are serial and build on each
// other (version 3 is the draft the captures make), so they run as a whole:
// --grep of one alone or --repeat-each does not apply.
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

const CODE = "e2e-config";
const NAME = "Cambio de puesto (e2e)";
const LIST = "/admin-center/workflows";
const VERSION_URL = /\/admin-center\/workflows\/[0-9a-f-]{36}$/;

async function signedIn(browser: Browser, person: "empleada" | "admin"): Promise<{ page: Page; done: () => Promise<void>; problems: () => string[] }> {
  const context = await browser.newContext({ storageState: storageStatePath(person) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** The toast after an action; it arrives once the page took the action's answer in (no action renders the page again), which can take a while on a fresh server. */
async function toast(page: Page, text: string) {
  await expect(page.getByRole("status").filter({ hasText: text })).toBeVisible({ timeout: 15_000 });
}

/** Opens a dialog with the keyboard from the button with this name, and checks it with axe. */
async function openDialog(page: Page, button: string, title: string, scan: string) {
  await page.getByRole("main").getByRole("button", { name: button, exact: true }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: title });
  await expect(dialog).toBeVisible();
  await expectNoWcagViolations(page, scan);
  return dialog;
}

/** The ordered steps of the route, each one's text. */
function steps(page: Page) {
  return page.getByRole("main").getByRole("list").first().locator(":scope > li");
}

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "workflows", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

test.describe.serial("Workflows en Administración (D59, PR 6)", () => {
  test("el admin crea, ordena y publica un workflow, y lo cambia con una versión nueva", async ({ browser }) => {
    test.setTimeout(180_000);
    const admin = await signedIn(browser, "admin");
    const { page } = admin;
    try {
      await openProtected(page, "/admin-center");
      await page.getByRole("link", { name: "Workflows" }).click();
      await page.waitForURL((u) => u.pathname === LIST, { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name: "Workflows" })).toBeVisible();

      // A new workflow: its first version, as a draft, opens on its own page.
      let dialog = await openDialog(page, "Nuevo workflow", "Nuevo workflow", "workflows nuevo (light)");
      await expect(dialog.getByLabel("Nombre")).toBeFocused();
      await dialog.getByLabel("Nombre").fill(NAME);
      await dialog.getByLabel("Código").fill(CODE);
      await dialog.getByLabel("Tipo de objeto").selectOption("ec_job_information");
      await dialog.getByRole("button", { name: "Crear borrador" }).click();
      await page.waitForURL(VERSION_URL, { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name: NAME })).toBeVisible({ timeout: 15_000 });
      // D70: the new workflow's own page says it was created.
      await toast(page, "Creamos el borrador.");
      await expect(page.getByRole("main")).toContainText("Versión 1");
      await expect(page.getByRole("main")).toContainText("Este borrador aún no tiene pasos.");

      // Step 1: the direct manager.
      dialog = await openDialog(page, "Agregar paso", "Agregar paso", "workflows paso (light)");
      await expect(dialog.getByLabel("Quién aprueba")).toBeFocused();
      await dialog.getByRole("button", { name: "Guardar paso" }).click();
      await toast(page, "Guardamos el cambio.");
      await expect(steps(page)).toHaveCount(1);

      // Step 2: a person, found by name.
      dialog = await openDialog(page, "Agregar paso", "Agregar paso", "workflows paso persona (light)");
      await dialog.getByLabel("Quién aprueba").selectOption("person");
      await dialog.getByRole("combobox", { name: "Buscar a la persona que aprueba" }).fill("Laura");
      await dialog.getByRole("option", { name: /^Laura Díaz/ }).click();
      await expectNoWcagViolations(page, "workflows paso persona elegida (light)");
      await dialog.getByRole("button", { name: "Guardar paso" }).click();
      await toast(page, "Guardamos el cambio.");
      await expect(steps(page)).toHaveCount(2);
      await expect(steps(page).nth(1)).toContainText("Laura Díaz");

      // A CC on step 1.
      dialog = await openDialog(page, "Agregar participante al paso 1", "Agregar participante al paso 1", "workflows participante (light)");
      await dialog.getByLabel("Participa como").selectOption("cc");
      await dialog.getByLabel("Quién participa").selectOption("second_manager");
      await dialog.getByRole("button", { name: "Agregar", exact: true }).click();
      await toast(page, "Guardamos el cambio.");
      await expect(steps(page).first()).toContainText("Jefe del jefe directo");

      // Laura's step moves up with the keyboard: the new place is read out and the focus stays on the step.
      await page.getByRole("button", { name: "Subir el paso 2" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByText("El paso quedó en la posición 1 de 2: Laura Díaz.")).toBeAttached({ timeout: 15_000 });
      await expect(steps(page).first()).toContainText("Laura Díaz");
      // First now, it cannot go up: the focus is on its «Bajar».
      await expect(page.getByRole("button", { name: "Bajar el paso 1" })).toBeFocused();
      await expect(page.getByRole("button", { name: "Subir el paso 1" })).toBeDisabled();
      // The scan is of the draft, not of the CC's toast on its way out: it leaves after TOAST_MS (5 s,
      // components/ui/toast.tsx), and its fade is motion's own animation, which the axe helper does not wait for (a
      // half-faded toast fails color-contrast).
      await expect(page.locator("[data-toast]")).toHaveCount(0, { timeout: 10_000 });
      await expectNoWcagViolations(page, "workflows borrador (light)");

      // Publish version 1.
      dialog = await openDialog(page, "Publicar", "Publicar la versión 1", "workflows publicar (light)");
      await expect(dialog).toContainText("queda publicada");
      await dialog.getByRole("button", { name: "Publicar", exact: true }).click();
      await toast(page, "Publicamos la versión 1.");
      // «Publicar» is gone: the focus is on the route's heading, not lost on the page.
      await expect(page.getByRole("heading", { level: 2, name: "Ruta de aprobación" })).toBeFocused();
      await expect(page.getByRole("main")).toContainText("Esta versión está publicada y no se modifica.");
      await expect(page.getByRole("button", { name: "Subir el paso 2" })).toHaveCount(0);

      // A change is a new draft version, with the same route.
      const v1 = new URL(page.url()).pathname;
      await page.getByRole("button", { name: "Crear versión nueva" }).click();
      await page.waitForURL((u) => VERSION_URL.test(u.pathname) && u.pathname !== v1, { timeout: 15_000 });
      await toast(page, "Creamos el borrador de la versión 2.");
      await expect(page.getByRole("main")).toContainText("Versión 2");
      await expect(steps(page)).toHaveCount(2);

      // Without the direct manager's step, then published: version 1 is retired.
      dialog = await openDialog(page, "Quitar paso 2", "Quitar paso 2", "workflows quitar paso (light)");
      await dialog.getByRole("button", { name: "Quitar paso" }).click();
      await toast(page, "Guardamos el cambio.");
      await expect(steps(page)).toHaveCount(1);
      dialog = await openDialog(page, "Publicar", "Publicar la versión 2", "workflows publicar v2 (light)");
      await expect(dialog).toContainText("reemplaza a la versión 1, que queda retirada");
      await dialog.getByRole("button", { name: "Publicar", exact: true }).click();
      await toast(page, "Publicamos la versión 2.");
      const versions = page.getByRole("table", { name: "Versiones de este workflow" });
      await expect(versions.getByRole("row").filter({ hasText: "Versión 1" })).toContainText("Retirada");
      await expect(versions.getByRole("row").filter({ hasText: "Versión 2" })).toContainText("Publicada");

      // The retired version is read only, and keeps its two steps.
      await versions.getByRole("link", { name: "Versión 1" }).click();
      await page.waitForURL((u) => u.pathname === v1, { timeout: 15_000 });
      await expect(page.getByRole("main")).toContainText("Esta versión está retirada.");
      await expect(steps(page)).toHaveCount(2);
      await expect(page.getByRole("button", { name: "Publicar" })).toHaveCount(0);

      await openProtected(page, LIST);
      const row = page.getByRole("row").filter({ hasText: CODE });
      await expect(row).toContainText("Versión 2: Publicada");
      await expect(row).toContainText("Versión 1: Retirada");
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  // Admin Center asks for AAL2 before anything (its layout): without a second factor the employee is sent to
  // enroll one and sees nothing of the workflow. With AAL2 and without admin.manage_workflows both pages are a
  // 404 and every action is refused: workflow-config.test.ts.
  test("la empleada no ve la configuración: Administración le pide MFA antes de mostrar nada", async ({ browser }) => {
    const admin = await signedIn(browser, "admin");
    const empleada = await signedIn(browser, "empleada");
    try {
      await openProtected(admin.page, LIST);
      const href = await admin.page.getByRole("row").filter({ hasText: CODE }).getByRole("link").getAttribute("href");
      expect(href).toMatch(VERSION_URL);
      for (const target of [LIST, String(href)]) {
        await empleada.page.goto(target);
        await empleada.page.waitForURL((u) => u.pathname === "/mfa/enroll");
        expect(new URL(empleada.page.url()).searchParams.get("next")).toMatch(/^\/admin-center/);
        await expect(empleada.page.getByText(NAME)).toHaveCount(0);
        await expect(empleada.page.getByText(CODE)).toHaveCount(0);
      }
      expect(empleada.problems()).toEqual([]);
    } finally {
      await Promise.all([admin.done(), empleada.done()]);
    }
  });

  test("capturas: lista, borrador y diálogos a 360, 768 y 1280 px, claro y oscuro", async ({ browser }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser, "admin");
    const { page } = admin;
    try {
      // A draft (version 3) to show the editor.
      await openProtected(page, LIST);
      await page.getByRole("row").filter({ hasText: CODE }).getByRole("link").click();
      await page.waitForURL(VERSION_URL, { timeout: 15_000 });
      const published = new URL(page.url()).pathname;
      await page.getByRole("button", { name: "Crear versión nueva" }).click();
      await page.waitForURL((u) => VERSION_URL.test(u.pathname) && u.pathname !== published, { timeout: 15_000 });
      await toast(page, "Creamos el borrador de la versión 3.");
      await expect(page.getByRole("main")).toContainText("Versión 3");
      const draft = new URL(page.url()).pathname;

      for (const [target, name] of [[LIST, "lista"], [draft, "borrador"]] as const) {
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: HEIGHTS[width] });
          await setTheme(page, "light");
          await openProtected(page, target);
          const layout = await layoutProblems(page);
          expect(layout.horizontalScroll, `${name}: horizontal scroll at ${width} px`).toBe(0);
          expect(layout.unreachable, `${name}: navigation outside the window at ${width} px`).toEqual([]);
          for (const theme of THEMES) {
            await setTheme(page, theme);
            await expectNoWcagViolations(page, `workflows/${name} ${width}px (${theme})`);
            await captureFullPage(page, capture(name, width, theme));
          }
        }
      }

      // Each dialog of the draft, at each width and theme; Esc closes it and the focus goes back to its button.
      const dialogs = [
        { button: "Agregar paso", title: "Agregar paso", name: "dialogo-paso" },
        { button: "Agregar participante al paso 1", title: "Agregar participante al paso 1", name: "dialogo-participante" },
        { button: "Publicar", title: "Publicar la versión 3", name: "dialogo-publicar" },
        { button: "Eliminar borrador", title: "Eliminar borrador", name: "dialogo-eliminar" },
      ];
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await openProtected(page, draft);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          for (const d of dialogs) {
            await openDialog(page, d.button, d.title, `workflows/${d.name} ${width}px (${theme})`);
            await page.screenshot({ path: capture(d.name, width, theme) });
            await page.keyboard.press("Escape");
            await expect(page.getByRole("dialog")).toBeHidden();
            await expect(page.getByRole("main").getByRole("button", { name: d.button, exact: true })).toBeFocused();
          }
        }
      }
      await setTheme(page, "light");
      await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  // Also the draft's page loaded in full (the flow above reaches it from the client): an action there once left its
  // response open when it revalidated the version's own path.
  test("con movimiento reducido, mover un paso no anima nada y el foco queda en el paso", async ({ browser }) => {
    const context = await browser.newContext({ storageState: storageStatePath("admin"), reducedMotion: "reduce" });
    const page = await context.newPage();
    const problems = watchPage(page);
    try {
      await openProtected(page, LIST);
      const href = await page.getByRole("row").filter({ hasText: CODE }).getByRole("link").getAttribute("href");
      await openProtected(page, String(href));
      await expect(page.getByRole("main")).toContainText("Versión 3");
      // The draft has one step: a second one to move.
      const dialog = await openDialog(page, "Agregar paso", "Agregar paso", "workflows paso reducido (light)");
      await dialog.getByRole("button", { name: "Guardar paso" }).click();
      await toast(page, "Guardamos el cambio.");
      await page.getByRole("button", { name: "Subir el paso 2" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByText("El paso quedó en la posición 1 de 2: Jefe directo.")).toBeAttached({ timeout: 15_000 });
      await expect(steps(page).first()).toContainText("Jefe directo");
      await expect(steps(page).nth(1)).toContainText("Laura Díaz");
      await expect(page.getByRole("button", { name: "Bajar el paso 1" })).toBeFocused();
      const running = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length);
      expect(running).toBe(0);
      expect(problems()).toEqual([]);
    } finally {
      await context.close();
    }
  });

  // Phase 11, PR 1 (D62): from the editor back to the list held in 7 of 12 tries before
  // admin-center/workflows/loading.tsx. Six tries, each from the editor's page loaded in full: every one arrives.
  test("del editor a la lista con su enlace, cada vez", async ({ browser }) => {
    const admin = await signedIn(browser, "admin");
    const { page } = admin;
    try {
      await openProtected(page, LIST);
      const href = String(await page.getByRole("row").filter({ hasText: CODE }).getByRole("link").getAttribute("href"));
      for (let attempt = 1; attempt <= 6; attempt++) {
        await openProtected(page, href);
        await page.getByRole("main").locator(`a[href="${LIST}"]`).first().click();
        await page.waitForURL((u) => u.pathname === LIST, { timeout: 5_000 });
        await expect(page.getByRole("row").filter({ hasText: CODE }), `vuelta ${attempt}`).toBeVisible();
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("eliminar el borrador: la confirmación empieza en «Conservar» y lleva a la lista sin la versión", async ({ browser }) => {
    const admin = await signedIn(browser, "admin");
    const { page } = admin;
    try {
      await openProtected(page, LIST);
      const href = await page.getByRole("row").filter({ hasText: CODE }).getByRole("link").getAttribute("href");
      // The draft's page loaded in full, as after a reload.
      await openProtected(page, String(href));
      await expect(page.getByRole("main")).toContainText("Versión 3");
      const dialog = await openDialog(page, "Eliminar borrador", "Eliminar borrador", "workflows eliminar (light)");
      await expect(dialog.getByRole("button", { name: "Conservar" })).toBeFocused();
      await dialog.getByRole("button", { name: "Eliminar borrador" }).click();
      // D70: the list loads in full and says it, once it has loaded; the notice is not shown before the
      // list (Phase 11, PR 0 and D61 waited for it there).
      await page.waitForURL((u) => u.pathname === LIST, { timeout: 15_000 });
      const row = page.getByRole("row").filter({ hasText: CODE });
      await expect(row).toContainText("Versión 2: Publicada");
      await expect(row).not.toContainText("Versión 3");
      await toast(page, "Eliminamos el borrador.");
      // The deleted draft's own address is now a page that does not exist.
      await page.goto(String(href));
      await expect(page.getByRole("heading", { name: "404" })).toBeVisible();
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });
});
