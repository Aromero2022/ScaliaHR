// D64 (Phase 11, PR 3b): «Módulos activos» end to end, with the keyboard. The
// administrator turns «Desempeño y metas» off (the Dialog of D43 says what
// stops being visible and that the data stays), sees its menu entry and its
// route go, turns it on again and sees them back. «Aprendizaje» has no
// license in the demo tenant: it is shown «Sin licencia», with no switch. EC
// is the base module, with no switch either. axe runs on the list and the
// dialog; the screenshots go to captures/modulos at 360, 768 and 1280 px,
// light and dark. The employee does not reach the page. The tests are serial;
// scripts/e2e-accounts.mjs switches every licensed demo module back on
// before and after the run.
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

const MODULES = "/admin-center/modules";
const PERFORMANCE = "/performance";

async function signedIn(browser: Browser, account: "admin" | "empleada" = "admin") {
  const context = await browser.newContext({ storageState: storageStatePath(account) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

async function toast(page: Page, text: string) {
  await expect(page.getByRole("status").filter({ hasText: text })).toBeVisible({ timeout: 15_000 });
}

async function press(page: Page, name: string, key = "Enter") {
  const control = page.getByRole("button", { name, exact: true });
  await control.focus();
  await page.keyboard.press(key);
}

/** A module's row in the list, by its heading. */
const row = (page: Page, name: string) =>
  page.getByRole("main").getByRole("list", { name: "Módulos" }).getByRole("listitem").filter({ has: page.getByRole("heading", { level: 2, name, exact: true }) });

const menuLink = (page: Page, name: string) => page.getByRole("navigation", { name: "Principal" }).getByRole("link", { name, exact: true });

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "modulos", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

test.describe.serial("Módulos activos (D64, PR 3b)", () => {
  test("el admin apaga y enciende un módulo con el teclado; el menú y la ruta se van y vuelven", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, MODULES);
      await expect(page.getByRole("heading", { level: 1, name: "Módulos activos" })).toBeVisible();

      // EC: base, no switch. Aprendizaje: no license, no switch, «Contacta a tu proveedor».
      await expect(row(page, "Employee Central")).toContainText("Activo");
      await expect(row(page, "Employee Central")).toContainText("Módulo base: siempre activo.");
      await expect(row(page, "Employee Central").getByRole("button")).toHaveCount(0);
      await expect(row(page, "Aprendizaje")).toContainText("Sin licencia");
      await expect(row(page, "Aprendizaje")).toContainText("Contacta a tu proveedor");
      await expect(row(page, "Aprendizaje").getByRole("button")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Activar Aprendizaje" })).toHaveCount(0);

      // The module is on, and so are its menu entry and its page.
      await expect(row(page, "Desempeño y metas")).toContainText("Activo");
      await expect(menuLink(page, "Desempeño")).toBeVisible();

      // Off, with the keyboard, after the Dialog says what stops being visible and that the data stays.
      await press(page, "Desactivar Desempeño y metas");
      const dialog = page.getByRole("dialog", { name: "Desactivar Desempeño y metas" });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("Desempeño");
      await expect(dialog).toContainText("Sus datos se conservan");
      await expectNoWcagViolations(page, "módulos: confirmación de desactivar");
      // Esc cancels and the focus goes back to the switch.
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Desactivar Desempeño y metas" })).toBeFocused();
      await press(page, "Desactivar Desempeño y metas");
      await dialog.getByRole("button", { name: "Desactivar módulo" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, "Desactivamos Desempeño y metas.");
      await expect(row(page, "Desempeño y metas")).toContainText("Inactivo");
      await expect(page.getByRole("button", { name: "Activar Desempeño y metas" })).toBeFocused();

      // The next page: no menu entry, and the route no longer shows the module.
      await page.reload();
      await expect(menuLink(page, "Desempeño")).toHaveCount(0);
      await openProtected(page, PERFORMANCE);
      await expect(page.getByRole("heading", { level: 1, name: "Desempeño y Objetivos" })).toHaveCount(0);

      // On again: the menu entry and the page are back as they were.
      await openProtected(page, MODULES);
      await press(page, "Activar Desempeño y metas");
      await toast(page, "Activamos Desempeño y metas.");
      await expect(row(page, "Desempeño y metas")).toContainText("Activo");
      await expect(page.getByRole("button", { name: "Desactivar Desempeño y metas" })).toBeFocused();
      await page.reload();
      await expect(menuLink(page, "Desempeño")).toBeVisible();
      // The route reads the flags through a cache of up to 60 s until PR 3c (D64, option A): it comes back within it.
      await expect(async () => {
        await openProtected(page, PERFORMANCE);
        await expect(page.getByRole("heading", { level: 1, name: "Desempeño y Objetivos" })).toBeVisible({ timeout: 2_000 });
      }).toPass({ timeout: 90_000, intervals: [2_000, 5_000] });

      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la pantalla a 360, 768 y 1280 px, claro y oscuro: axe, sin scroll horizontal y capturas", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await setTheme(page, "light");
        await openProtected(page, MODULES);
        await expect(row(page, "Desempeño y metas")).toContainText("Activo");
        expect((await layoutProblems(page)).horizontalScroll, `módulos: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `módulos lista ${width}px (${theme})`);
          await captureFullPage(page, capture("lista", width, theme));
        }
        await setTheme(page, "light");
        await press(page, "Desactivar Desempeño y metas");
        await expect(page.getByRole("dialog", { name: "Desactivar Desempeño y metas" })).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `confirmación: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `módulos confirmación ${width}px (${theme})`);
          await captureFullPage(page, capture("confirmacion", width, theme));
        }
        await page.keyboard.press("Escape");
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la empleada no llega a la pantalla", async ({ browser }) => {
    const employee = await signedIn(browser, "empleada");
    try {
      // Without a second factor the Admin Center's layout stops her first (D63 PR 2c); the page's own 404
      // without the permission is __tests__/admin-center/tools.test.ts.
      await employee.page.goto(MODULES);
      await expect(employee.page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
      await expect(employee.page.getByRole("heading", { level: 1, name: "Módulos activos" })).toHaveCount(0);
      // The layout shows her «Activar MFA»; no module's list or switch.
      await expect(employee.page.getByRole("list", { name: "Módulos" })).toHaveCount(0);
      await expect(employee.page.getByRole("button", { name: /^(Activar|Desactivar) (Desempeño y metas|Sucesión y desarrollo)$/ })).toHaveCount(0);
    } finally {
      await employee.done();
    }
  });
});
