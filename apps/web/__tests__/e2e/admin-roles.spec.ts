// D63 (Phase 11, PR 2a): «Gestionar roles» end to end, with the keyboard.
// The administrator creates a role (the editor warns and blocks a sensitive
// permission to «Todos los empleados» with «Todos», before saving), edits it,
// copies it and deactivates the copy; the role with a grant cannot be
// deactivated until its grants go. Every role the run writes carries "[e2e]"
// in its name, and scripts/e2e-accounts.mjs removes them before and after the
// run. axe runs on the list, the editor (with its warning) and each dialog;
// the screenshots go to captures/roles at 360, 768 and 1280 px, light and
// dark. The tests are serial and build on each other.
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

const LIST = "/admin-center/manage-roles";
const ROLE = "[e2e] Reclutamiento";
const COPY = "[e2e] Reclutamiento (copia)";
const SYSTEM_GROUP = "All Employees (todos los empleados)";
const SENSITIVE = "«Todos los empleados» no puede recibir «Ver la compensación» con «Todos».";

async function signedIn(browser: Browser): Promise<{ page: Page; done: () => Promise<void>; problems: () => string[] }> {
  const context = await browser.newContext({ storageState: storageStatePath("admin") });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** The toast after an action: the action returns the roles as saved, nothing renders the page again. */
async function toast(page: Page, text: string) {
  await expect(page.getByRole("status").filter({ hasText: text })).toBeVisible({ timeout: 15_000 });
}

/** A control of the main region, focused and pressed with Enter. */
async function press(page: Page, role: "button" | "checkbox", name: string | RegExp, key = "Enter") {
  const control = page.getByRole("main").getByRole(role, { name, exact: typeof name === "string" });
  await control.focus();
  await page.keyboard.press(key);
}

/** A role's row: its name, then its description (not a longer name that starts the same, as its copy's). */
const rowButton = (page: Page, name: string) =>
  page.getByRole("main").getByRole("button", { name: new RegExp(`^${name.replace(/[[\]()]/g, "\\$&")} (?!\\()`) });

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "roles", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

/** The editor of a new role, with a sensitive permission granted to «Todos los empleados» with «Todos»: warned, not saved. */
async function draftWithWarning(page: Page) {
  await press(page, "button", "Nuevo Rol");
  await expect(page.getByRole("heading", { level: 2, name: "Nuevo rol" })).toBeFocused();
  await page.getByLabel("Nombre del rol").fill(ROLE);
  await press(page, "checkbox", /^Ver el perfil propio/, "Space");
  await press(page, "checkbox", /^Ver la compensación/, "Space");
  await page.getByLabel("Grupo", { exact: true }).selectOption({ label: SYSTEM_GROUP });
  await page.getByLabel("Población objetivo", { exact: true }).selectOption({ label: "Todos" });
  await press(page, "button", "Agregar asignación");
  await expect(page.getByRole("main")).toContainText(SENSITIVE);
  await expect(page.getByRole("button", { name: "Guardar rol" })).toBeDisabled();
}

test.describe.serial("Gestionar roles (D63, PR 2a)", () => {
  test("el admin crea, edita, copia y desactiva un rol con el teclado; el editor avisa y bloquea", async ({ browser }) => {
    test.setTimeout(180_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, LIST);
      await expect(page.getByRole("heading", { level: 1, name: "Permisos por rol" })).toBeVisible();
      await expectNoWcagViolations(page, "roles lista (light)");

      // A new role: what a safeguard would refuse is named, and saving is blocked, before the round trip.
      await draftWithWarning(page);
      const save = page.getByRole("button", { name: "Guardar rol" });
      await expect(save).toHaveAttribute("aria-describedby", /.+/);
      await expectNoWcagViolations(page, "roles editor con aviso (light)");

      // Fixed by choosing «Uno mismo» instead: the warning goes and the save is allowed.
      await press(page, "button", "Quitar: All Employees, Todos");
      await page.getByLabel("Grupo", { exact: true }).selectOption({ label: SYSTEM_GROUP });
      await page.getByLabel("Población objetivo", { exact: true }).selectOption({ label: "Uno mismo" });
      await press(page, "button", "Agregar asignación");
      await expect(page.getByRole("main")).not.toContainText("Antes de guardar");
      await expect(save).toBeEnabled();
      await save.focus();
      await page.keyboard.press("Enter");
      await toast(page, `Rol «${ROLE}» creado.`);
      // Back on the list, the new role open and focused.
      const row = rowButton(page, ROLE);
      await expect(row).toBeFocused();
      await expect(row).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByRole("main")).toContainText("2 permisos");

      // Edit: the description, and one permission less.
      await press(page, "button", `Editar: ${ROLE}`);
      await expect(page.getByRole("heading", { level: 2, name: `Editar rol: ${ROLE}` })).toBeFocused();
      await page.getByLabel("Descripción").fill("Rol de prueba del e2e");
      await press(page, "checkbox", /^Ver la compensación/, "Space");
      await press(page, "button", "Guardar rol");
      await toast(page, `Rol «${ROLE}» guardado.`);
      await expect(rowButton(page, ROLE)).toBeFocused();
      await expect(page.getByRole("main")).toContainText("Rol de prueba del e2e");

      // Copy: its permissions, none of its grants.
      await press(page, "button", `Copiar: ${ROLE}`);
      let dialog = page.getByRole("dialog", { name: `Copiar rol: ${ROLE}` });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel("Nombre de la copia")).toHaveValue(`Copia de ${ROLE}`);
      await expectNoWcagViolations(page, "roles copiar (light)");
      await dialog.getByLabel("Nombre de la copia").fill(COPY);
      await dialog.getByLabel("Nombre de la copia").press("Enter");
      await toast(page, `Rol «${COPY}» creado como copia.`);
      await expect(rowButton(page, COPY)).toBeFocused();
      await expect(rowButton(page, COPY)).toContainText("0 asignaciones");

      // The role with a grant is not deactivated: the dialog says why and its button is off.
      await rowButton(page, ROLE).focus();
      await page.keyboard.press("Enter");
      await press(page, "button", `Desactivar: ${ROLE}`);
      dialog = page.getByRole("dialog", { name: `Desactivar rol: ${ROLE}` });
      await expect(dialog).toContainText("Tiene 1 asignación activa");
      await expect(dialog.getByRole("button", { name: "Desactivar rol" })).toBeDisabled();
      await expectNoWcagViolations(page, "roles desactivar en uso (light)");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      // The copy has none: deactivated, it leaves the list and the focus goes to «Nuevo Rol».
      await rowButton(page, COPY).focus();
      await page.keyboard.press("Enter");
      await press(page, "button", `Desactivar: ${COPY}`);
      dialog = page.getByRole("dialog", { name: `Desactivar rol: ${COPY}` });
      await dialog.getByRole("button", { name: "Desactivar rol" }).focus();
      await page.keyboard.press("Enter");
      await toast(page, `Rol «${COPY}» desactivado.`);
      await expect(rowButton(page, COPY)).toHaveCount(0);
      await expect(page.getByRole("main").getByRole("button", { name: "Nuevo Rol", exact: true })).toBeFocused();
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la lista y el editor con su aviso a 360, 768 y 1280 px, claro y oscuro: axe, sin scroll horizontal y capturas", async ({ browser }) => {
    test.setTimeout(180_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await setTheme(page, "light");
        await openProtected(page, LIST);
        await rowButton(page, ROLE).click();
        await expect(rowButton(page, ROLE)).toHaveAttribute("aria-expanded", "true");
        let layout = await layoutProblems(page);
        expect(layout.horizontalScroll, `lista: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `roles lista ${width}px (${theme})`);
          await captureFullPage(page, capture("lista", width, theme));
        }

        await setTheme(page, "light");
        await draftWithWarning(page);
        layout = await layoutProblems(page);
        expect(layout.horizontalScroll, `editor: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `roles editor ${width}px (${theme})`);
          await captureFullPage(page, capture("editor-aviso", width, theme));
        }
        // Nothing was saved.
        await press(page, "button", "Cancelar");
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });
});
