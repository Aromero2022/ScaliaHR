// D63 (Phase 11, PR 2b): «Gestionar grupos» and «Ver permisos de usuario» end
// to end, with the keyboard. The administrator creates a static group by
// picking people with the people search, a dynamic one by its criteria (the
// preview says only how many people match, «menos de 5» under 5), copies the
// dynamic one and deactivates the copy; «Todos los empleados» has no actions.
// Then they look up a person's permissions. Every group the run writes carries
// "[e2e]" in its name, and scripts/e2e-accounts.mjs removes them before and
// after the run. axe runs on the list, the editor, each dialog and the
// permissions table; the screenshots go to captures/grupos and
// captures/permisos-usuario at 360, 768 and 1280 px, light and dark. The
// employee reaches neither. The tests are serial and build on each other.
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

const GROUPS = "/admin-center/manage-groups";
const PERMISSIONS = "/admin-center/user-permissions";
const STATIC = "[e2e] Comité";
const DYNAMIC = "[e2e] Ventas";
const COPY = "[e2e] Ventas (copia)";

async function signedIn(browser: Browser, account: "admin" | "empleada" = "admin") {
  const context = await browser.newContext({ storageState: storageStatePath(account) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

async function toast(page: Page, text: string) {
  await expect(page.getByRole("status").filter({ hasText: text })).toBeVisible({ timeout: 15_000 });
}

async function press(page: Page, role: "button" | "checkbox" | "radio", name: string | RegExp, key = "Enter") {
  const control = page.getByRole("main").getByRole(role, { name, exact: typeof name === "string" });
  await control.focus();
  await page.keyboard.press(key);
}

/** A group's row: its name, then its kind (not a longer name that starts the same, as its copy's). */
const rowButton = (page: Page, name: string) =>
  page.getByRole("main").getByRole("button", { name: new RegExp(`^${name.replace(/[[\]()]/g, "\\$&")} (Estático|Dinámico)`) });

/** A person picked with the keyboard: type, Down to the first match, Enter. */
async function pick(page: Page, label: string, query: string, name: RegExp) {
  const search = page.getByRole("main").getByRole("combobox", { name: label });
  await search.focus();
  await page.keyboard.type(query);
  await expect(page.getByRole("main").getByRole("option", { name })).toBeVisible({ timeout: 10_000 });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
}

const capture = (folder: string, name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", folder, `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

/** The editor of a new dynamic group on Sales, with its preview. */
async function dynamicDraft(page: Page) {
  await press(page, "button", "Nuevo grupo");
  await expect(page.getByRole("heading", { level: 2, name: "Nuevo grupo" })).toBeFocused();
  await page.getByLabel("Nombre del grupo").fill(DYNAMIC);
  // The kind is a radio group: the arrows move to «Dinámico».
  await page.getByRole("radio", { name: /^Estático/ }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("radio", { name: /^Dinámico/ })).toBeChecked();
  await press(page, "checkbox", "Sales", "Space");
  await press(page, "button", "Calcular miembros");
  await expect(page.getByRole("main")).toContainText("5 personas cumplen los criterios.");
}

test.describe.serial("Gestionar grupos y Ver permisos de usuario (D63, PR 2b)", () => {
  test("el admin crea un grupo estático y uno dinámico, copia y desactiva, con el teclado", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, GROUPS);
      await expect(page.getByRole("heading", { level: 1, name: "Grupos de permiso" })).toBeVisible();
      await expectNoWcagViolations(page, "grupos lista (light)");

      // «Todos los empleados» is kept by the system: no actions.
      await rowButton(page, "All Employees").focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("main")).toContainText("lo mantiene el sistema");
      await expect(page.getByRole("main").getByRole("button", { name: "Editar: All Employees" })).toHaveCount(0);

      // A static group: two people picked one after the other, the field ready for the next.
      await press(page, "button", "Nuevo grupo");
      await expect(page.getByRole("heading", { level: 2, name: "Nuevo grupo" })).toBeFocused();
      await page.getByLabel("Nombre del grupo").fill(STATIC);
      await pick(page, "Agregar persona", "Carmen", /^Carmen Reyes/);
      await expect(page.getByRole("main").getByRole("combobox", { name: "Agregar persona" })).toBeFocused();
      await pick(page, "Agregar persona", "Diego", /^Diego Herrera/);
      await expect(page.getByRole("main").getByRole("list", { name: "Personas" })).toContainText("Carmen Reyes");
      await expect(page.getByRole("main").getByRole("list", { name: "Personas" })).toContainText("Diego Herrera");
      await expectNoWcagViolations(page, "grupos editor estático (light)");
      await press(page, "button", "Guardar grupo");
      await toast(page, `Grupo «${STATIC}» creado.`);
      await expect(rowButton(page, STATIC)).toBeFocused();
      await expect(rowButton(page, STATIC)).toContainText("2 miembros");

      // A dynamic group: the preview gives a count, «menos de 5» under 5, and says when it no longer applies.
      await dynamicDraft(page);
      await press(page, "checkbox", "Engineering", "Space");
      await expect(page.getByRole("main")).toContainText("Los criterios cambiaron: vuelve a calcular.");
      await press(page, "checkbox", "Sales", "Space");
      await press(page, "button", "Calcular miembros");
      await expect(page.getByRole("main")).toContainText("Menos de 5 personas cumplen los criterios.");
      await press(page, "checkbox", "Engineering", "Space");
      await press(page, "checkbox", "Sales", "Space");
      await expectNoWcagViolations(page, "grupos editor dinámico (light)");
      await press(page, "button", "Guardar grupo");
      await toast(page, `Grupo «${DYNAMIC}» creado.`);
      await expect(rowButton(page, DYNAMIC)).toBeFocused();
      // The members come from the database's refresh.
      await expect(rowButton(page, DYNAMIC)).toContainText("5 miembros");
      await expect(page.getByRole("main")).toContainText("Departamento: Sales");

      // Copy: the criteria, not the grants.
      await press(page, "button", `Copiar: ${DYNAMIC}`);
      let dialog = page.getByRole("dialog", { name: `Copiar grupo: ${DYNAMIC}` });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel("Nombre de la copia")).toHaveValue(`Copia de ${DYNAMIC}`);
      await expectNoWcagViolations(page, "grupos copiar (light)");
      await dialog.getByLabel("Nombre de la copia").fill(COPY);
      await dialog.getByLabel("Nombre de la copia").press("Enter");
      await toast(page, `Grupo «${COPY}» creado como copia.`);
      await expect(rowButton(page, COPY)).toBeFocused();
      await expect(rowButton(page, COPY)).toContainText("5 miembros");

      // Deactivate the copy: it leaves the list and the focus goes to «Nuevo grupo».
      await press(page, "button", `Desactivar: ${COPY}`);
      dialog = page.getByRole("dialog", { name: `Desactivar grupo: ${COPY}` });
      await expectNoWcagViolations(page, "grupos desactivar (light)");
      await dialog.getByRole("button", { name: "Desactivar grupo" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `Grupo «${COPY}» desactivado.`);
      await expect(rowButton(page, COPY)).toHaveCount(0);
      await expect(page.getByRole("main").getByRole("button", { name: "Nuevo grupo", exact: true })).toBeFocused();
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("el admin consulta los permisos de una persona con el teclado", async ({ browser }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, PERMISSIONS);
      await expect(page.getByRole("heading", { level: 1, name: "Permisos de usuario" })).toBeVisible();
      await expectNoWcagViolations(page, "permisos de usuario vacío (light)");
      await pick(page, "Persona", "Gabriela", /^Gabriela Morales/);
      await press(page, "button", "Ver permisos");
      const heading = page.getByRole("heading", { level: 2, name: /^Permisos de Gabriela Morales/ });
      await expect(heading).toBeFocused({ timeout: 15_000 });
      const table = page.getByRole("table", { name: /^Permisos de Gabriela Morales/ });
      await expect(table).toContainText("Ver el perfil propio");
      await expect(table).toContainText("All Employees");
      await expect(table).toContainText("Uno mismo");
      await expectNoWcagViolations(page, "permisos de usuario tabla (light)");
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("las dos pantallas a 360, 768 y 1280 px, claro y oscuro: axe, sin scroll horizontal y capturas", async ({ browser }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await setTheme(page, "light");
        await openProtected(page, GROUPS);
        await rowButton(page, STATIC).click();
        await expect(rowButton(page, STATIC)).toHaveAttribute("aria-expanded", "true");
        expect((await layoutProblems(page)).horizontalScroll, `grupos: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `grupos lista ${width}px (${theme})`);
          await captureFullPage(page, capture("grupos", "lista", width, theme));
        }
        await setTheme(page, "light");
        await dynamicDraft(page);
        expect((await layoutProblems(page)).horizontalScroll, `editor: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `grupos editor ${width}px (${theme})`);
          await captureFullPage(page, capture("grupos", "editor-dinamico", width, theme));
        }
        await press(page, "button", "Cancelar");

        await setTheme(page, "light");
        await openProtected(page, PERMISSIONS);
        await pick(page, "Persona", "Gabriela", /^Gabriela Morales/);
        await press(page, "button", "Ver permisos");
        await expect(page.getByRole("heading", { level: 2, name: /^Permisos de Gabriela Morales/ })).toBeFocused({ timeout: 15_000 });
        expect((await layoutProblems(page)).horizontalScroll, `permisos: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `permisos de usuario ${width}px (${theme})`);
          await captureFullPage(page, capture("permisos-usuario", "tabla", width, theme));
        }
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la empleada no llega a ninguna de las dos pantallas", async ({ browser }) => {
    const employee = await signedIn(browser, "empleada");
    try {
      for (const target of [GROUPS, PERMISSIONS]) {
        // Without a second factor the Admin Center's layout stops her first (D63 PR 2c); the pages' own 404
        // without the permission is __tests__/admin-center/tools.test.ts and admin-tool-favorites.test.ts.
        await employee.page.goto(target);
        await expect(employee.page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
        await expect(employee.page.getByRole("heading", { level: 1, name: /^(Grupos de permiso|Permisos de usuario)$/ }), target).toHaveCount(0);
        await expect(employee.page.getByRole("button", { name: "Nuevo grupo", exact: true })).toHaveCount(0);
      }
    } finally {
      await employee.done();
    }
  });
});
