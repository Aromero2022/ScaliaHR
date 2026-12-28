// D66 (Phase 11, PR 5b): «Gestionar datos» end to end, with the keyboard.
// The administrator finds the tool in ⌘K, opens the departments, searches
// and filters them, creates one (a repeated code is refused under its field),
// edits it, ends its validity, deactivates and activates it, and sees that a
// department active employees use cannot be deactivated (the Dialog says so
// and the button is off). The CSV block: the export, a refused file (its
// report, its focus, axe) and an accepted one. axe runs on every state; the
// screenshots go to captures/gestionar-datos at 360, 768 and 1280 px, light
// and dark. The employee does not reach the pages. The tests are serial; what
// they create carries the run's own code (scripts/e2e-accounts.mjs removes it).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { expectAccessibleLoading, expectLinksArrive } from "./support/nested-links";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

const HUB = "/admin-center/manage-data";
const DEPARTMENTS = "/admin-center/manage-data/department";
/** Engineering, a department of seed.sql. */
const ENGINEERING = "/admin-center/manage-data/department/d0000000-0000-0000-0000-000000000002";
const RUN = Date.now().toString(36).toUpperCase();
const HEADER = "code,label_es-MX,label_en-US,status,effective_start,effective_end,parent,legal_entity,business_unit,location,cost_center";

// D66 (PR 5c): this suite's own administrator (E2E_SUITE_ADMINS in scripts/e2e-accounts.mjs), so its reads of
// «Gestionar datos» (the organization's objects) never spend another suite's «api» bucket.
async function signedIn(browser: Browser, account: "adminDatosOrg" | "empleada" = "adminDatosOrg") {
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

const table = (page: Page) => page.getByRole("table", { name: "Departamentos" });
const row = (page: Page, name: string) => table(page).getByRole("row").filter({ has: page.getByRole("link", { name: `Abrir ${name}`, exact: true }) });

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "gestionar-datos", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

test.describe.serial("Gestionar datos (D66, PR 5b)", () => {
  test("el admin la abre desde ⌘K, crea, edita, termina la vigencia, desactiva y activa un departamento, con el teclado", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });

      // ⌘K finds the tool by a synonym.
      await openProtected(page, "/dashboard");
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", { name: "Buscar secciones, herramientas, pendientes y personas" });
      await expect(palette).toBeVisible();
      await page.keyboard.type("datos maestros");
      await expect(palette.getByRole("group", { name: "Herramientas de Administración" }).getByRole("option", { name: /Gestionar datos/ })).toBeVisible();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === HUB, { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name: "Gestionar datos" })).toBeVisible();

      // The five objects (PR 5c: «Motivos del evento» too; PR 5d: the three job structures, so eight), each with its
      // count; open the departments with the keyboard.
      const objects = page.getByRole("list", { name: "Objetos" }).getByRole("link");
      await expect(objects).toHaveCount(8);
      await expect(objects.filter({ hasText: "Motivos del evento" })).toContainText(/\d+ registros?/);
      await expect(objects.filter({ hasText: "Entidades legales" })).toContainText(/\d+ registros?/);
      await objects.filter({ hasText: "Departamentos" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: "Departamentos" })).toBeVisible({ timeout: 15_000 });

      // The seed's departments; the search says how many it shows (WCAG 4.1.3).
      await expect(row(page, "Engineering")).toContainText("ENG");
      await fill(page.getByRole("main"), "Buscar por código o nombre", "back");
      await expect(page.getByRole("main").getByRole("status").filter({ hasText: "1 registro." })).toBeAttached();
      await expect(table(page).getByRole("row")).toHaveCount(2);
      await expect(row(page, "Backend")).toBeVisible();
      await page.getByRole("main").getByLabel("Buscar por código o nombre").fill("");
      const filter = page.getByLabel("Estado", { exact: true });
      await filter.focus();
      await filter.selectOption("inactive");
      await expect(page.getByText("No hay registros con estos filtros.")).toBeVisible();
      await filter.selectOption("all");
      // Engineering is in use: the list says so.
      await expect(row(page, "Engineering")).toContainText("En uso");

      // Create: the Dialog of D43; a code that exists is refused under its field, which takes the focus.
      const code = `E2E-${RUN}`;
      const name = `Departamento e2e ${RUN}`;
      await press(page, "Crear departamento");
      const create = page.getByRole("dialog", { name: "Nuevo registro: Departamento" });
      await expect(create).toBeVisible();
      await expectNoWcagViolations(page, "gestionar datos: crear");
      await page.keyboard.press("Escape");
      await expect(create).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Crear departamento", exact: true })).toBeFocused();
      await press(page, "Crear departamento");
      await fill(create, "Código", "ENG");
      await fill(create, "Nombre en español", name);
      await create.getByLabel("Departamento superior").selectOption("ENG");
      await create.getByRole("button", { name: "Crear registro" }).focus();
      await page.keyboard.press("Enter");
      const codeField = create.getByLabel("Código");
      await expect(codeField).toHaveAttribute("aria-invalid", "true", { timeout: 15_000 });
      await expect(codeField).toHaveAccessibleDescription(/Ya hay un registro con ese código\./);
      await expect(codeField).toBeFocused();
      await codeField.fill(code);
      await create.getByRole("button", { name: "Crear registro" }).focus();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname.startsWith(`${DEPARTMENTS}/`), { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
      await toast(page, `Creamos ${name}.`);
      const details = page.getByRole("region", { name: "Datos del registro" });
      await expect(details).toContainText(code);
      await expect(details).toContainText("Engineering (ENG)");

      // Edit: the English name; the focus back on «Editar».
      await press(page, "Editar");
      const edit = page.getByRole("dialog", { name: `Editar ${name}` });
      await expect(edit).toBeVisible();
      await expectNoWcagViolations(page, "gestionar datos: editar");
      await fill(edit, "Nombre en inglés", `E2E department ${RUN}`);
      await edit.getByRole("button", { name: "Guardar" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `Guardamos ${name}.`);
      await expect(details).toContainText(`E2E department ${RUN}`);
      await expect(page.getByRole("button", { name: "Editar", exact: true })).toBeFocused();

      // End its validity: a date dialog; the record stays, with its end.
      await press(page, "Terminar vigencia");
      const end = page.getByRole("dialog", { name: `Terminar la vigencia de ${name}` });
      await expect(end).toBeVisible();
      await expectNoWcagViolations(page, "gestionar datos: terminar vigencia");
      await end.getByLabel("Último día de vigencia").fill("2099-12-31");
      await end.getByRole("button", { name: "Terminar vigencia" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `La vigencia de ${name} termina el 2099-12-31.`);
      await expect(details).toContainText("– 2099-12-31");
      await expect(page.getByRole("button", { name: "Terminar vigencia", exact: true })).toBeFocused();

      // Deactivate: nothing uses it; Esc cancels and the focus goes back; then the same button, «Activar».
      await press(page, "Desactivar");
      const off = page.getByRole("dialog", { name: `Desactivar ${name}` });
      await expect(off).toContainText("Los registros que ya lo usan lo siguen mostrando");
      await expectNoWcagViolations(page, "gestionar datos: desactivar");
      await page.keyboard.press("Escape");
      await expect(off).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Desactivar", exact: true })).toBeFocused();
      await press(page, "Desactivar");
      await off.getByRole("button", { name: "Desactivar registro" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `Desactivamos ${name}.`);
      await expect(details).toContainText("Inactivo");
      await expect(page.getByRole("button", { name: "Activar", exact: true })).toBeFocused();
      await press(page, "Activar");
      await toast(page, `Activamos ${name}.`);
      await expect(details).toContainText("Activo");
      await expect(page.getByRole("button", { name: "Desactivar", exact: true })).toBeFocused();

      // A department active employees use: the Dialog says why and its button is off.
      await openProtected(page, DEPARTMENTS);
      await row(page, "Engineering").getByRole("link").focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: "Engineering" })).toBeVisible({ timeout: 15_000 });
      await press(page, "Desactivar");
      const inUse = page.getByRole("dialog", { name: "Desactivar Engineering" });
      await expect(inUse).toContainText("así que no se puede desactivar");
      await expect(inUse.getByRole("button", { name: "Desactivar registro" })).toBeDisabled();
      await expect(inUse.getByRole("button", { name: "Desactivar registro" })).toHaveAccessibleDescription(/no se puede desactivar/);
      await expectNoWcagViolations(page, "gestionar datos: en uso");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Desactivar", exact: true })).toBeFocused();

      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("exporta e importa departamentos en CSV con el teclado: el reporte de errores, axe y los archivos", async ({ browser }) => {
    test.setTimeout(180_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, DEPARTMENTS);
      const csv = page.getByRole("region", { name: "Importar y exportar en CSV" });
      await expect(csv).toBeVisible();

      // The export: a CSV with a BOM, the import's header, references by code (D58).
      await csv.getByRole("link", { name: "Exportar departamentos a CSV" }).focus();
      const [file] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
      expect(file.suggestedFilename()).toBe("departments.csv");
      const text = await readFile(await file.path(), "utf-8");
      expect(text.startsWith(`﻿${HEADER}\r\n`)).toBe(true);
      expect(text).toMatch(/\r\nBE,Backend,,active,\d{4}-\d{2}-\d{2},,ENG,/);

      // A refused file: chosen with the keyboard (Space opens the file dialog), nothing imported, the summary takes the focus.
      const input = csv.getByLabel("Archivo CSV");
      const choose = async (name: string, rows: string[]) => {
        // Listening before the focus, not only before the key: a slow browser could open the dialog before Playwright intercepts it.
        const [chooser] = await Promise.all([page.waitForEvent("filechooser"), input.focus().then(() => page.keyboard.press("Space"))]);
        await chooser.setFiles({ name, mimeType: "text/csv", buffer: Buffer.from([HEADER, ...rows, ""].join("\r\n")) });
      };
      await choose("errores.csv", [`csv-bad-${RUN},Minúsculas,,active,2026-01-01,,,,,,`, `CSV-X-${RUN},Sin padre,,active,2026-01-01,,NO-EXISTE,,,,`]);
      await press(page, "Importar CSV");
      const alert = csv.getByRole("alert");
      await expect(alert).toHaveText("No se importó nada: el archivo tiene 2 errores.", { timeout: 15_000 });
      await expect(alert).toBeFocused();
      const issues = csv.getByRole("list", { name: "Errores del archivo" }).getByRole("listitem");
      await expect(issues).toHaveCount(2);
      await expect(issues.first()).toContainText("Línea 2, columna code:");
      await expect(issues.nth(1)).toContainText("Línea 3, columna parent: No hay departamento con el código NO-EXISTE (ni en el archivo).");
      for (const theme of THEMES) {
        await setTheme(page, theme);
        await expectNoWcagViolations(page, `gestionar datos importar con errores (${theme})`);
        await captureFullPage(page, capture("importar-errores", 1280, theme));
      }
      await setTheme(page, "light");
      await page.getByRole("button", { name: "Descargar el reporte de errores (CSV)" }).focus();
      const [report] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
      expect(report.suggestedFilename()).toBe("reporte-importacion-department.csv");
      const reportText = await readFile(await report.path(), "utf-8");
      expect(reportText.split("\r\n")[0]).toBe("﻿linea,columna,mensaje");
      expect(reportText).toContain("\r\n3,parent,No hay departamento con el código NO-EXISTE (ni en el archivo).\r\n");

      // An accepted file: a parent and its child in the same file; the reload says what changed.
      const parent = `CSV-P-${RUN}`;
      const child = `CSV-H-${RUN}`;
      await choose("departamentos.csv", [`${child},Hijo CSV ${RUN},,active,2026-01-01,,${parent},,,,`, `${parent},Padre CSV ${RUN},CSV parent ${RUN},active,2026-01-01,,ENG,,,,CC-1`]);
      await press(page, "Importar CSV");
      await toast(page, "Importamos el archivo: 2 registros creados, 0 actualizados y 0 sin cambios.");
      await expect(row(page, `Hijo CSV ${RUN}`)).toContainText(child);
      await expect(row(page, `Padre CSV ${RUN}`)).toContainText(parent);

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

        await openProtected(page, HUB);
        await expect(page.getByRole("list", { name: "Objetos" })).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `objetos: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `gestionar datos objetos ${width}px (${theme})`);
          await captureFullPage(page, capture("objetos", width, theme));
        }

        await setTheme(page, "light");
        await openProtected(page, DEPARTMENTS);
        await expect(row(page, "Engineering")).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `lista: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `gestionar datos lista ${width}px (${theme})`);
          await captureFullPage(page, capture("lista", width, theme));
        }

        await setTheme(page, "light");
        await press(page, "Crear departamento");
        await expect(page.getByRole("dialog", { name: "Nuevo registro: Departamento" })).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `crear: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `gestionar datos crear ${width}px (${theme})`);
          await captureFullPage(page, capture("crear", width, theme));
        }
        await page.keyboard.press("Escape");
        await expect(page.getByRole("button", { name: "Crear departamento", exact: true })).toBeFocused();

        await setTheme(page, "light");
        await row(page, "Engineering").getByRole("link").click();
        await expect(page.getByRole("heading", { level: 1, name: "Engineering" })).toBeVisible({ timeout: 15_000 });
        expect((await layoutProblems(page)).horizontalScroll, `registro: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `gestionar datos registro ${width}px (${theme})`);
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
      // The Admin Center's layout stops her first (D63 PR 2c); the page's own 404 is __tests__/admin-center/tools.test.ts.
      for (const url of [HUB, DEPARTMENTS]) {
        await employee.page.goto(url);
        await expect(employee.page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
        await expect(employee.page.getByRole("heading", { level: 1, name: /Gestionar datos|Departamentos/ })).toHaveCount(0);
        await expect(employee.page.getByRole("table", { name: "Departamentos" })).toHaveCount(0);
      }
    } finally {
      await employee.done();
    }
  });
});

// D62, D18 (Phase 11): support/nested-links.ts says why.
test.describe("Gestionar datos: de los objetos a sus registros, a uno de ellos y de vuelta", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("adminDatosOrg")), viewport: { width: 1280, height: 800 } });

  test("objetos y registros: los enlaces llegan siempre, ida y vuelta, en una computadora lenta", async ({ browser, storageState }) => {
    await expectLinksArrive(browser, storageState, { list: HUB, detail: DEPARTMENTS });
  });

  test("objetos y registros: la pantalla de carga, con axe a 360 y 1280 px, en claro y oscuro", async ({ page }) => {
    await expectAccessibleLoading(page, { list: HUB, detail: DEPARTMENTS }, "mdf_config_versions");
  });

  test("registros y uno: los enlaces llegan siempre, ida y vuelta, en una computadora lenta", async ({ browser, storageState }) => {
    await expectLinksArrive(browser, storageState, { list: DEPARTMENTS, detail: ENGINEERING });
  });

  test("registros y uno: la pantalla de carga, con axe a 360 y 1280 px, en claro y oscuro", async ({ page }) => {
    await expectAccessibleLoading(page, { list: DEPARTMENTS, detail: ENGINEERING }, "mdf_config_versions");
  });
});
