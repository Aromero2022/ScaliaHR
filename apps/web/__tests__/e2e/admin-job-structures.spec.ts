// D66 (Phase 11, PR 5d): the job structures in «Gestionar datos», end to end,
// with the keyboard. The administrator finds the tool in ⌘K by «estructura de
// puestos», sees the eight objects, creates a job family, a role in it and a
// classification in that role (each names the other by code), edits the
// classification, ends its validity, deactivates and activates it; a role
// with an active classification and a classification active employees hold
// cannot be deactivated (the Dialog says so and the button is off). The CSV
// block: the classifications' export (references by code, D58), a refused
// file (its report, its focus, axe) and an accepted one. axe runs on every
// state; the screenshots go to captures/estructura-de-puestos at 360, 768 and
// 1280 px, light and dark. The employee does not reach the pages. The tests
// are serial; what they create carries the run's own code
// (scripts/e2e-accounts.mjs removes it).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";
import { slowNavigation } from "./support/slow-navigation";

const HUB = "/admin-center/manage-data";
const FAMILIES = "/admin-center/manage-data/job_family";
const ROLES = "/admin-center/manage-data/job_role";
const CLASSIFICATIONS = "/admin-center/manage-data/job_classification";
const RUN = Date.now().toString(36).toUpperCase();
const HEADER = "code,label_es-MX,label_en-US,status,effective_start,effective_end,job_role,pay_grade";

// This suite's own administrator (E2E_SUITE_ADMINS in scripts/e2e-accounts.mjs), so its reads of «Gestionar datos»
// never spend another suite's «api» bucket.
async function signedIn(browser: Browser, account: "adminPuestos" | "empleada" = "adminPuestos") {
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

/** Types into a field by its label, reached with the keyboard's focus. */
async function fill(scope: ReturnType<Page["getByRole"]>, label: string, value: string) {
  const field = scope.getByLabel(label, { exact: false }).first();
  await field.focus();
  await field.fill(value);
}

const table = (page: Page, name: string) => page.getByRole("table", { name });
const row = (page: Page, list: string, name: string) =>
  table(page, list).getByRole("row").filter({ has: page.getByRole("link", { name: `Abrir ${name}`, exact: true }) });

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "estructura-de-puestos", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

/** A record's own page in «Gestionar datos»: /admin-center/manage-data/<object>/<id>. */
const RECORD_PAGE = /^\/admin-center\/manage-data\/[^/]+\/[^/]+$/;

/**
 * Creates a record from its list's «Crear …» Dialog with the keyboard; `more` fills the object's own fields.
 * D70: the new record's page answers slowly (slowNavigation), and the notice is waited for on that page, once its
 * heading is there.
 */
async function create(page: Page, object: string, code: string, name: string, more: (dialog: ReturnType<Page["getByRole"]>) => Promise<void>) {
  await press(page, `Crear ${object.toLowerCase()}`);
  const dialog = page.getByRole("dialog", { name: `Nuevo registro: ${object}` });
  await expect(dialog).toBeVisible();
  await fill(dialog, "Código", code);
  await fill(dialog, "Nombre en español", name);
  await more(dialog);
  const release = await slowNavigation(page, (pathname) => RECORD_PAGE.test(pathname), { router: true });
  try {
    await dialog.getByRole("button", { name: "Crear registro" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible({ timeout: 15_000 });
    await toast(page, `Creamos ${name}.`);
  } finally {
    await release();
  }
}

test.describe.serial("Estructura de puestos en Gestionar datos (D66, PR 5d)", () => {
  test("el admin la abre desde ⌘K y crea una familia, un rol y una clasificación; la edita, termina su vigencia, la desactiva y activa, con el teclado", async ({
    browser,
  }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });

      // ⌘K finds the tool by a synonym of the job structures.
      await openProtected(page, "/dashboard");
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", { name: "Buscar secciones, herramientas, pendientes y personas" });
      await expect(palette).toBeVisible();
      await page.keyboard.type("estructura de puestos");
      await expect(palette.getByRole("group", { name: "Herramientas de Administración" }).getByRole("option", { name: /Gestionar datos/ })).toBeVisible();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === HUB, { timeout: 15_000 });

      // The eight objects; the three job structures with their counts.
      const objects = page.getByRole("list", { name: "Objetos" }).getByRole("link");
      await expect(objects).toHaveCount(8);
      for (const name of ["Familias de puestos", "Roles de puesto", "Clasificaciones de puesto"]) {
        await expect(objects.filter({ hasText: name })).toContainText(/\d+ registros?/);
      }
      await expectNoWcagViolations(page, "estructura de puestos: objetos");
      await objects.filter({ hasText: "Familias de puestos" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: "Familias de puestos" })).toBeVisible({ timeout: 15_000 });
      // A family with active roles says it is in use.
      await expect(row(page, "Familias de puestos", "Engineering")).toContainText("En uso");
      await expectNoWcagViolations(page, "estructura de puestos: familias");

      // A family, a role in it, a classification in that role: each names the other by code.
      const family = `E2E-F-${RUN}`;
      const role = `E2E-R-${RUN}`;
      const job = `E2E-J-${RUN}`;
      const jobName = `Puesto e2e ${RUN}`;
      await create(page, "Familia de puestos", family, `Familia e2e ${RUN}`, async () => {});

      await openProtected(page, ROLES);
      await expect(page.getByRole("heading", { level: 1, name: "Roles de puesto" })).toBeVisible();
      await create(page, "Rol de puesto", role, `Rol e2e ${RUN}`, async (dialog) => {
        const select = dialog.getByLabel("Familia de puestos");
        await select.focus();
        await select.selectOption(family);
      });
      await expect(page.getByRole("region", { name: "Datos del registro" })).toContainText(`Familia e2e ${RUN} (${family})`);

      await openProtected(page, CLASSIFICATIONS);
      await expect(page.getByRole("heading", { level: 1, name: "Clasificaciones de puesto" })).toBeVisible();
      await press(page, "Crear clasificación de puesto");
      const dialog = page.getByRole("dialog", { name: "Nuevo registro: Clasificación de puesto" });
      await expect(dialog).toBeVisible();
      await expectNoWcagViolations(page, "estructura de puestos: crear clasificación");
      // A code that exists is refused under its field, which takes the focus.
      await fill(dialog, "Código", "SWE-L1");
      await fill(dialog, "Nombre en español", jobName);
      await dialog.getByLabel("Rol de puesto").selectOption(role);
      await fill(dialog, "Grado salarial", "IC-9");
      await dialog.getByRole("button", { name: "Crear registro" }).focus();
      await page.keyboard.press("Enter");
      const codeField = dialog.getByLabel("Código");
      await expect(codeField).toHaveAttribute("aria-invalid", "true", { timeout: 15_000 });
      await expect(codeField).toHaveAccessibleDescription(/Ya hay un registro con ese código\./);
      await expect(codeField).toBeFocused();
      await codeField.fill(job);
      await dialog.getByRole("button", { name: "Crear registro" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: jobName })).toBeVisible({ timeout: 15_000 });
      await toast(page, `Creamos ${jobName}.`);
      const details = page.getByRole("region", { name: "Datos del registro" });
      await expect(details).toContainText(job);
      await expect(details).toContainText(`Rol e2e ${RUN} (${role})`);
      await expect(details).toContainText("IC-9");

      // Edit: the English name and the pay grade; the focus back on «Editar».
      await press(page, "Editar");
      const edit = page.getByRole("dialog", { name: `Editar ${jobName}` });
      await expect(edit).toBeVisible();
      await expectNoWcagViolations(page, "estructura de puestos: editar");
      await fill(edit, "Nombre en inglés", `E2E job ${RUN}`);
      await fill(edit, "Grado salarial", "IC-10");
      await edit.getByRole("button", { name: "Guardar" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `Guardamos ${jobName}.`);
      await expect(details).toContainText(`E2E job ${RUN}`);
      await expect(details).toContainText("IC-10");
      await expect(page.getByRole("button", { name: "Editar", exact: true })).toBeFocused();

      // End its validity: the record stays, with its end.
      await press(page, "Terminar vigencia");
      const end = page.getByRole("dialog", { name: `Terminar la vigencia de ${jobName}` });
      await expect(end).toBeVisible();
      await end.getByLabel("Último día de vigencia").fill("2099-12-31");
      await end.getByRole("button", { name: "Terminar vigencia" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `La vigencia de ${jobName} termina el 2099-12-31.`);
      await expect(details).toContainText("– 2099-12-31");

      // Deactivate: nothing uses it; Esc cancels and the focus goes back; then «Activar».
      await press(page, "Desactivar");
      const off = page.getByRole("dialog", { name: `Desactivar ${jobName}` });
      await expect(off).toBeVisible();
      await expectNoWcagViolations(page, "estructura de puestos: desactivar");
      await page.keyboard.press("Escape");
      await expect(off).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Desactivar", exact: true })).toBeFocused();
      await press(page, "Desactivar");
      await off.getByRole("button", { name: "Desactivar registro" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `Desactivamos ${jobName}.`);
      await expect(details).toContainText("Inactivo");
      await expect(page.getByRole("button", { name: "Activar", exact: true })).toBeFocused();
      await press(page, "Activar");
      await toast(page, `Activamos ${jobName}.`);
      await expect(details).toContainText("Activo");

      // The role holds that active classification: its Dialog says why and its button is off.
      await openProtected(page, ROLES);
      await row(page, "Roles de puesto", `Rol e2e ${RUN}`).getByRole("link").focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: `Rol e2e ${RUN}` })).toBeVisible({ timeout: 15_000 });
      await press(page, "Desactivar");
      const roleInUse = page.getByRole("dialog", { name: `Desactivar Rol e2e ${RUN}` });
      await expect(roleInUse).toContainText("así que no se puede desactivar");
      await expect(roleInUse.getByRole("button", { name: "Desactivar registro" })).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Desactivar", exact: true })).toBeFocused();

      // A classification active employees hold (Software Engineer): the same, and axe on that Dialog.
      await openProtected(page, CLASSIFICATIONS);
      await row(page, "Clasificaciones de puesto", "Software Engineer").getByRole("link").focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: "Software Engineer" })).toBeVisible({ timeout: 15_000 });
      await expect(details).toContainText("Software Engineer (SWE)");
      await press(page, "Desactivar");
      const inUse = page.getByRole("dialog", { name: "Desactivar Software Engineer" });
      await expect(inUse).toContainText("así que no se puede desactivar");
      await expect(inUse.getByRole("button", { name: "Desactivar registro" })).toBeDisabled();
      await expect(inUse.getByRole("button", { name: "Desactivar registro" })).toHaveAccessibleDescription(/no se puede desactivar/);
      await expectNoWcagViolations(page, "estructura de puestos: en uso");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Desactivar", exact: true })).toBeFocused();

      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("exporta e importa clasificaciones en CSV con el teclado: referencias por código, el reporte de errores y axe", async ({ browser }) => {
    test.setTimeout(180_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, CLASSIFICATIONS);
      const csv = page.getByRole("region", { name: "Importar y exportar en CSV" });
      await expect(csv).toBeVisible();

      // The export: a BOM, the import's header, the role by its code (D58).
      await csv.getByRole("link", { name: "Exportar clasificaciones de puesto a CSV" }).focus();
      const [file] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
      expect(file.suggestedFilename()).toBe("job_classifications.csv");
      const text = await readFile(await file.path(), "utf-8");
      expect(text.startsWith(`﻿${HEADER}\r\n`)).toBe(true);
      expect(text).toMatch(/\r\nSWE-L1,Software Engineer,,active,\d{4}-\d{2}-\d{2},,SWE,IC-3\r\n/);

      const input = csv.getByLabel("Archivo CSV");
      const choose = async (name: string, rows: string[]) => {
        // Listening before the focus, not only before the key: a slow browser could open the dialog before Playwright intercepts it.
        const [chooser] = await Promise.all([page.waitForEvent("filechooser"), input.focus().then(() => page.keyboard.press("Space"))]);
        await chooser.setFiles({ name, mimeType: "text/csv", buffer: Buffer.from([HEADER, ...rows, ""].join("\r\n")) });
      };
      // A refused file: a pay grade over 64 characters and a repeated code; nothing imported. The file's own
      // checks come first; its references are resolved only once the file is well formed (below).
      await choose("errores.csv", [
        `CSV-J-Y-${RUN},Grado largo,,active,2026-01-01,,SWE,${"G".repeat(65)}`,
        `CSV-J-Z-${RUN},Uno,,active,2026-01-01,,SWE,IC-1`,
        `CSV-J-Z-${RUN},Repetido,,active,2026-01-01,,SWE,IC-1`,
      ]);
      await press(page, "Importar CSV");
      const alert = csv.getByRole("alert");
      await expect(alert).toHaveText("No se importó nada: el archivo tiene 2 errores.", { timeout: 15_000 });
      await expect(alert).toBeFocused();
      const issues = csv.getByRole("list", { name: "Errores del archivo" }).getByRole("listitem");
      await expect(issues).toHaveCount(2);
      await expect(issues.first()).toContainText("Línea 2, columna pay_grade:");
      await expect(issues.nth(1)).toContainText("Línea 4, columna code:");
      for (const theme of THEMES) {
        await setTheme(page, theme);
        await expectNoWcagViolations(page, `estructura de puestos importar con errores (${theme})`);
        await captureFullPage(page, capture("importar-errores", 1280, theme));
      }
      await setTheme(page, "light");

      // A well-formed file whose role is not there: refused, naming the line and the code.
      await choose("rol-desconocido.csv", [`CSV-J-X-${RUN},Rol raro,,active,2026-01-01,,NO-EXISTE,`]);
      await press(page, "Importar CSV");
      await expect(alert).toHaveText("No se importó nada: el archivo tiene 1 error.", { timeout: 15_000 });
      await expect(alert).toBeFocused();
      await expect(issues).toHaveCount(1);
      await expect(issues.first()).toContainText("Línea 2, columna job_role: No hay rol de puesto con el código NO-EXISTE (ni en el archivo).");
      await expectNoWcagViolations(page, "estructura de puestos importar con un rol desconocido");

      // An accepted file: a classification in the seed's role, by its code.
      const code = `CSV-J-${RUN}`;
      await choose("clasificaciones.csv", [`${code},Clasificación CSV ${RUN},CSV job ${RUN},active,2026-01-01,,SWE,IC-4`]);
      await press(page, "Importar CSV");
      await toast(page, "Importamos el archivo: 1 registro creado, 0 actualizados y 0 sin cambios.");
      await expect(row(page, "Clasificaciones de puesto", `Clasificación CSV ${RUN}`)).toContainText(code);

      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("las pantallas a 360, 768 y 1280 px, claro y oscuro: axe, sin scroll horizontal y capturas", async ({ browser }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await setTheme(page, "light");
        await openProtected(page, CLASSIFICATIONS);
        await expect(row(page, "Clasificaciones de puesto", "Software Engineer")).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `lista: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `estructura de puestos lista ${width}px (${theme})`);
          await captureFullPage(page, capture("lista", width, theme));
        }

        await setTheme(page, "light");
        await row(page, "Clasificaciones de puesto", "Software Engineer").getByRole("link").focus();
        await page.keyboard.press("Enter");
        await expect(page.getByRole("heading", { level: 1, name: "Software Engineer" })).toBeVisible({ timeout: 15_000 });
        expect((await layoutProblems(page)).horizontalScroll, `registro: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `estructura de puestos registro ${width}px (${theme})`);
          await captureFullPage(page, capture("registro", width, theme));
        }
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la empleada no llega a las pantallas", async ({ browser }) => {
    const employee = await signedIn(browser, "empleada");
    try {
      // The Admin Center's layout stops her first (D63 PR 2c), before each page's own guard (the object's key).
      for (const url of [FAMILIES, ROLES, CLASSIFICATIONS]) {
        await employee.page.goto(url);
        await expect(employee.page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
        await expect(employee.page.getByRole("heading", { level: 1, name: /Familias de puestos|Roles de puesto|Clasificaciones de puesto/ })).toHaveCount(0);
        await expect(employee.page.getByRole("table")).toHaveCount(0);
      }
    } finally {
      await employee.done();
    }
  });
});
