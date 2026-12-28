// D65 (Phase 11, PR 4a): the Picklist Center end to end, with the keyboard.
// The administrator finds the tool in the hub's search, opens the seed's
// test picklist (país de prueba → estado de prueba), sees an inactive value
// and one whose validity ended, adds a value, deactivates it after the
// Dialog of D43 says the records keep it, activates it again, creates a
// customer picklist and opens the child picklist, whose values name their
// parent. axe runs on the list, the values and the dialogs; the screenshots
// go to captures/picklists at 360, 768 and 1280 px, light and dark. The
// employee does not reach the page. The tests are serial; what they create
// carries the run's own code (nothing is ever deleted). PR 4c: the CSV block,
// with the keyboard: both exports, a refused file (its report, its focus, axe)
// and an accepted one.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { expectAccessibleLoading, expectLinksArrive } from "./support/nested-links";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

const LIST = "/admin-center/picklists";
const COUNTRY = "/admin-center/picklists/test_country";
const STATE = "/admin-center/picklists/test_state";
const RUN = Date.now().toString(36).toUpperCase();

// D66 (PR 5c): this suite's own administrator (E2E_SUITE_ADMINS in scripts/e2e-accounts.mjs), so its reads of
// the Picklist Center never spend another suite's «api» bucket.
async function signedIn(browser: Browser, account: "adminPicklists" | "empleada" = "adminPicklists") {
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
async function fill(page: Page, scope: ReturnType<Page["getByRole"]>, label: string, value: string) {
  const field = scope.getByLabel(label, { exact: false }).first();
  await field.focus();
  await field.fill(value);
}

/** A value's row in the values table, by its es-MX label (through its «Editar» button, named the same at every width). */
const valueRow = (page: Page, label: string) =>
  page.getByRole("table", { name: /^Valores de / }).getByRole("row").filter({ has: page.getByRole("button", { name: `Editar ${label}`, exact: true }) });

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "picklists", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

test.describe.serial("Picklist Center (D65, PR 4a)", () => {
  test("el admin la encuentra en el hub, agrega, desactiva y activa un valor, y crea una picklist, con el teclado", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });

      // The hub's search finds it by a synonym.
      await openProtected(page, "/admin-center");
      await page.getByRole("main").getByRole("combobox", { name: "Buscar herramientas" }).focus();
      await page.keyboard.type("listas de valores");
      await expect(page.getByRole("main").getByRole("status")).toHaveText("1 herramienta encontrada.");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === "/admin-center/picklists", { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name: "Picklist Center" })).toBeVisible();

      // The list: the seed's two picklists, the child naming its parent.
      const list = page.getByRole("table", { name: "Picklists" });
      await expect(list.getByRole("row").filter({ hasText: "Estado de prueba" })).toContainText("País de prueba");
      await expect(list.getByRole("row").filter({ hasText: "País de prueba" }).first()).toContainText("Del cliente");

      // The filter by status: no inactive picklist in the seed.
      const filter = page.getByLabel("Estado", { exact: true });
      await filter.focus();
      await filter.selectOption("inactive");
      await expect(page.getByText("No hay picklists con este estado.")).toBeVisible();
      await filter.selectOption("all");

      // Open «País de prueba» with the keyboard.
      await page.getByRole("link", { name: "Abrir País de prueba" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: "País de prueba" })).toBeVisible();
      await expect(valueRow(page, "País B")).toContainText("Inactivo");
      await expect(valueRow(page, "País C")).toContainText("2020-01-01 – 2024-12-31");
      await expect(valueRow(page, "País A")).toContainText("Country A");

      // Add a value: the Dialog of D43, a toast, the focus back on «Agregar valor».
      const code = `E2E-${RUN}`;
      const label = `Valor e2e ${RUN}`;
      await press(page, "Agregar valor");
      const add = page.getByRole("dialog", { name: "Agregar valor" });
      await expect(add).toBeVisible();
      await expectNoWcagViolations(page, "picklists: agregar valor");
      await fill(page, add, "Código externo", code);
      await fill(page, add, "Etiqueta en español", label);
      await add.getByRole("button", { name: "Agregar valor" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `Agregamos ${label}.`);
      await expect(valueRow(page, label)).toContainText(code);
      await expect(page.getByRole("button", { name: "Agregar valor", exact: true })).toBeFocused();

      // A code that exists already: the error stays in the dialog, under its field (aria-invalid,
      // described by the message), and the focus goes to that field.
      await press(page, "Agregar valor");
      await fill(page, add, "Código externo", "PA");
      await fill(page, add, "Etiqueta en español", "Repetido");
      await add.getByRole("button", { name: "Agregar valor" }).click();
      const codeField = add.getByLabel("Código externo");
      await expect(codeField).toHaveAttribute("aria-invalid", "true");
      await expect(codeField).toHaveAccessibleDescription(/Ya hay un valor con ese código en esta picklist\./);
      await expect(codeField).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(add).toHaveCount(0);

      // Deactivate: the dialog says the records keep it; Esc cancels and the focus goes back.
      await press(page, `Desactivar ${label}`);
      const off = page.getByRole("dialog", { name: `Desactivar ${label}` });
      await expect(off).toContainText("Los registros que ya lo usan lo siguen mostrando");
      await expectNoWcagViolations(page, "picklists: desactivar valor");
      await page.keyboard.press("Escape");
      await expect(off).toHaveCount(0);
      await expect(page.getByRole("button", { name: `Desactivar ${label}` })).toBeFocused();
      await press(page, `Desactivar ${label}`);
      await off.getByRole("button", { name: "Desactivar valor" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `Desactivamos ${label}.`);
      await expect(valueRow(page, label)).toContainText("Inactivo");
      // D65, «Value toggle focus»: the same button, now named «Activar».
      await expect(page.getByRole("button", { name: `Activar ${label}` })).toBeFocused();

      // And active again: the focus stays on that button, named «Desactivar» again.
      await press(page, `Activar ${label}`);
      await toast(page, `Activamos ${label}.`);
      await expect(valueRow(page, label)).toContainText("Activo");
      await expect(page.getByRole("button", { name: `Desactivar ${label}` })).toBeFocused();

      // Edit its order and English label.
      await press(page, `Editar ${label}`);
      const edit = page.getByRole("dialog", { name: `Editar ${label}` });
      await fill(page, edit, "Etiqueta en inglés", `E2E value ${RUN}`);
      await edit.getByRole("button", { name: "Guardar" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `Guardamos ${label}.`);
      await expect(valueRow(page, label)).toContainText(`E2E value ${RUN}`);
      await expect(page.getByRole("button", { name: `Editar ${label}` })).toBeFocused();

      // The child picklist: each value names its parent value.
      await openProtected(page, STATE);
      await expect(page.getByRole("heading", { level: 1, name: "Estado de prueba" })).toBeVisible();
      await expect(valueRow(page, "Norte de A")).toContainText("País A");
      await expect(valueRow(page, "Centro de B")).toContainText("País B");

      // A customer picklist, created from the list: its page opens.
      await openProtected(page, LIST);
      await press(page, "Crear picklist");
      const create = page.getByRole("dialog", { name: "Crear picklist" });
      await expect(create).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(create).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Crear picklist", exact: true })).toBeFocused();
      await press(page, "Crear picklist");
      await fill(page, create, "Código", `e2e_${RUN.toLowerCase()}`);
      await fill(page, create, "Nombre en español", `Lista e2e ${RUN}`);
      await create.getByRole("button", { name: "Crear picklist" }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: `Lista e2e ${RUN}` })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText("Esta picklist todavía no tiene valores.")).toBeVisible();
      // D70: the picklist's own page says it was created.
      await toast(page, `Creamos la picklist Lista e2e ${RUN}.`);

      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("exporta e importa en CSV con el teclado: el reporte de errores, axe y los archivos (D65, PR 4c)", async ({ browser }) => {
    test.setTimeout(180_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, LIST);
      const csv = page.getByRole("region", { name: "Importar y exportar en CSV" });
      await expect(csv).toBeVisible();

      // Every picklist, from the list: a CSV with a BOM and the import's header.
      await csv.getByRole("link", { name: "Exportar todas a CSV" }).focus();
      const [all] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
      expect(all.suggestedFilename()).toBe("picklists.csv");
      const allText = await readFile(await all.path(), "utf-8");
      expect(allText.startsWith("\uFEFFpicklist_code,external_code,label_es-MX,label_en-US,sort_order,status,effective_start,effective_end,parent_external_code\r\n")).toBe(true);
      expect(allText).toContain("\r\ntest_state,PA-NORTE,Norte de A,");

      // A refused file: chosen with the keyboard (Space opens the file dialog), nothing imported, the summary takes the focus.
      const input = csv.getByLabel("Archivo CSV");
      const choose = async (name: string, rows: string[]) => {
        // Listening before the focus, not only before the key: a slow browser could open the dialog before Playwright intercepts it.
        const [chooser] = await Promise.all([page.waitForEvent("filechooser"), input.focus().then(() => page.keyboard.press("Space"))]);
        await chooser.setFiles({ name, mimeType: "text/csv", buffer: Buffer.from([allText.split("\r\n")[0].slice(1), ...rows, ""].join("\r\n")) });
      };
      await choose("errores.csv", ["nope,X,Equis,,10,active,2020-01-01,,", "test_state,NUEVO,Nuevo,,10,active,2020-01-01,,"]);
      await press(page, "Importar CSV");
      const alert = csv.getByRole("alert");
      await expect(alert).toHaveText("No se importó nada: el archivo tiene 2 errores.", { timeout: 15_000 });
      await expect(alert).toBeFocused();
      await expect(csv.getByRole("list", { name: "Errores del archivo" }).getByRole("listitem")).toHaveText([
        "Línea 2, columna picklist_code: No hay una picklist con el código nope. El CSV no crea picklists: créala primero en el Picklist Center.",
        "Línea 3, columna parent_external_code: Esta picklist depende de test_country: escribe el código del valor padre.",
      ]);
      for (const theme of THEMES) {
        await setTheme(page, theme);
        await expectNoWcagViolations(page, `picklists importar con errores (${theme})`);
        await captureFullPage(page, capture("importar-errores", 1280, theme));
      }
      await setTheme(page, "light");
      await page.getByRole("button", { name: "Descargar el reporte de errores (CSV)" }).focus();
      const [report] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
      expect(report.suggestedFilename()).toBe("reporte-importacion-picklists.csv");
      const reportText = await readFile(await report.path(), "utf-8");
      expect(reportText.split("\r\n")[0]).toBe("\uFEFFlinea,columna,mensaje");
      expect(reportText).toContain("\r\n3,parent_external_code,Esta picklist depende de test_country: escribe el código del valor padre.\r\n");

      // An accepted file: the toast says what changed, and the value is there.
      const code = `CSV-${RUN}`;
      const label = `Valor CSV ${RUN}`;
      await choose("valores.csv", [`test_country,${code},${label},CSV value ${RUN},90,active,2020-01-01,,`]);
      await press(page, "Importar CSV");
      await toast(page, "Importamos el archivo: 1 valor creado, 0 actualizados y 0 sin cambios.");
      await expect(csv.getByRole("alert")).toHaveCount(0);

      // One picklist, from its page: its file only.
      await openProtected(page, COUNTRY);
      await expect(valueRow(page, label)).toContainText(code);
      // Only the export here, and the block says so.
      const one = page.getByRole("region", { name: "Exportar en CSV" });
      await expect(one.getByLabel("Archivo CSV")).toHaveCount(0);
      await one.getByRole("link", { name: "Exportar País de prueba a CSV" }).focus();
      const [single] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
      expect(single.suggestedFilename()).toBe("picklist-test_country.csv");
      const singleText = await readFile(await single.path(), "utf-8");
      expect(singleText).toContain(`\r\ntest_country,${code},${label},CSV value ${RUN},90,active,2020-01-01,,\r\n`);
      expect(singleText).not.toContain("test_state,");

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

        await openProtected(page, LIST);
        await expect(page.getByRole("link", { name: "Abrir País de prueba" })).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `lista: horizontal scroll at ${width} px`).toBe(0);
        // D65, «Value toggle focus», at every width: a cancelled dialog gives the focus back to what opened it.
        await press(page, "Crear picklist");
        await expect(page.getByRole("dialog", { name: "Crear picklist" })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByRole("button", { name: "Crear picklist", exact: true })).toBeFocused();
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `picklists lista ${width}px (${theme})`);
          await captureFullPage(page, capture("lista", width, theme));
        }

        await setTheme(page, "light");
        await openProtected(page, STATE);
        await expect(valueRow(page, "Norte de A")).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `valores: horizontal scroll at ${width} px`).toBe(0);
        await press(page, "Desactivar Norte de A");
        await expect(page.getByRole("dialog", { name: "Desactivar Norte de A" })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.getByRole("button", { name: "Desactivar Norte de A", exact: true })).toBeFocused();
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `picklists valores ${width}px (${theme})`);
          await captureFullPage(page, capture("valores", width, theme));
        }

        await setTheme(page, "light");
        await press(page, "Editar Norte de A");
        await expect(page.getByRole("dialog", { name: "Editar Norte de A" })).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `editar valor: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `picklists editar valor ${width}px (${theme})`);
          await captureFullPage(page, capture("editar-valor", width, theme));
        }
        await page.keyboard.press("Escape");
        await expect(page.getByRole("button", { name: "Editar Norte de A", exact: true })).toBeFocused();
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la empleada no llega a la pantalla", async ({ browser }) => {
    const employee = await signedIn(browser, "empleada");
    try {
      // The Admin Center's layout stops her first (D63 PR 2c); the page's own 404 is __tests__/admin-center/tools.test.ts.
      await employee.page.goto(LIST);
      await expect(employee.page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
      await expect(employee.page.getByRole("heading", { level: 1, name: "Picklist Center" })).toHaveCount(0);
      await expect(employee.page.getByRole("table", { name: "Picklists" })).toHaveCount(0);
      await employee.page.goto(COUNTRY);
      await expect(employee.page.getByRole("heading", { level: 1, name: "País de prueba" })).toHaveCount(0);
    } finally {
      await employee.done();
    }
  });
});

// D62, D18 (Phase 11): support/nested-links.ts says why.
test.describe("Picklist Center: de la lista a una picklist y de vuelta", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("adminPicklists")), viewport: { width: 1280, height: 800 } });

  test("lista y picklist: los enlaces llegan siempre, ida y vuelta, en una computadora lenta", async ({ browser, storageState }) => {
    await expectLinksArrive(browser, storageState, { list: LIST, detail: STATE });
  });

  test("lista y picklist: la pantalla de carga, con axe a 360 y 1280 px, en claro y oscuro", async ({ page }) => {
    await expectAccessibleLoading(page, { list: LIST, detail: STATE }, "picklists");
  });
});
