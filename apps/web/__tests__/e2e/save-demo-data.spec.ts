// D46: saving on the seed's data. The Server Actions validated ids with
// z.uuid(), which refuses the seed's ids (e0000000-…, 5c000000-…): on demo data
// "Tomar Acción" and "Evaluar" answered "Invalid UUID" and saved nothing. Both
// now save. What they save is marked, and scripts/e2e-accounts.mjs undoes it
// after the run; the job change keeps the title and department, so no other
// screen of the run changes. #127: the dialog starts from the open record and
// the server carries every field the form leaves out, so the change keeps
// her manager and she stays on Pedro Sánchez's team (skills-hub.spec.ts).
import { expect, test, type Locator } from "@playwright/test";
import { e2eAccounts, storageStatePath } from "./support/env";
import { openProtected, watchPage } from "./support/pages";

/** The value next to a label in a section's first list (the current record, not its history). */
const fieldValue = (section: Locator, label: string) =>
  section.locator("dl").first().locator(":scope > div").filter({ has: section.page().locator("dt", { hasText: new RegExp(`^${label}$`) }) }).locator("dd");

test.describe("guardar con datos demo (admin)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });

  test("Tomar Acción registra un cambio de puesto de una empleada del seed", async ({ page }) => {
    const { demo } = e2eAccounts();
    const problems = watchPage(page);
    const detail = `/employees/${demo.jobChangeEmployeeId}`;
    await openProtected(page, detail);
    const job = page.locator("section", { has: page.getByRole("heading", { level: 2, name: "Información Laboral" }) });
    const title = (await fieldValue(job, "Puesto").textContent())?.trim() ?? "";
    const department = (await fieldValue(job, "Departamento").textContent())?.trim() ?? "";
    expect(title, "the employee has a current title").not.toBe("—");
    await expect(fieldValue(job, "Jefe directo")).toHaveText("Pedro Sánchez");

    await page.getByRole("button", { name: "Tomar Acción" }).click();
    await page.getByRole("menuitem", { name: "Cambio de puesto" }).click();
    // 9c PR 6a: the menu opens the dialog on the chosen form.
    const dialog = page.getByRole("dialog", { name: /^Cambio de puesto — / });
    // #127: the form starts from the open record, its manager included.
    await expect(dialog.getByLabel("Título del Puesto")).toHaveValue(title);
    await expect(dialog.getByRole("combobox", { name: "Manager" }).locator("option:checked")).toHaveText("Pedro Sánchez");
    await dialog.getByLabel("Título del Puesto").fill(title);
    await dialog.getByLabel("Departamento").selectOption({ label: department });
    // D65 (PR 4b): «Motivo» is a list of the tenant's event reasons now, its options the es-MX labels.
    const reason = dialog.getByRole("combobox", { name: "Motivo" });
    await expect(reason).toHaveJSProperty("required", true);
    await expect(reason.getByRole("option", { name: demo.reason, exact: true })).toHaveAttribute("value", demo.reasonCode);
    await reason.selectOption({ label: demo.reason });
    // D59 (PR 7): once saved, the profile loads in full at once; after the load the focus is on the page's content and
    // the toast says what was saved (fullReload, ReloadNotice).
    await Promise.all([page.waitForEvent("load"), dialog.getByRole("button", { name: "Registrar Cambio" }).click()]);
    await expect(page.getByRole("status").filter({ hasText: "Cambio de puesto registrado" })).toBeVisible();
    await expect(page.locator("#contenido")).toBeFocused();

    await openProtected(page, detail);
    // The profile shows the value's label, never its code.
    await expect(fieldValue(job, "Motivo")).toHaveText(demo.reason);
    await expect(fieldValue(job, "Motivo")).not.toContainText(demo.reasonCode);
    await expect(fieldValue(job, "Puesto")).toHaveText(title);
    await expect(fieldValue(job, "Departamento")).toHaveText(department);
    await expect(fieldValue(job, "Jefe directo")).toHaveText("Pedro Sánchez");
    expect(problems()).toEqual([]);
  });
});

test.describe("guardar con datos demo (empleada)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

  test("Evaluar guarda la autoevaluación de una habilidad con id del seed", async ({ page }) => {
    const { demo } = e2eAccounts();
    const problems = watchPage(page);
    const card = () =>
      page.getByRole("heading", { level: 3, name: demo.skillName }).locator("xpath=ancestor::div[contains(@class, 'rounded-xl')][1]");

    await openProtected(page, "/skills-hub");
    await page.getByRole("button", { name: "Catálogo de Habilidades" }).click();
    await expect(card()).toContainText("Sin evaluar");
    await card().getByRole("button", { name: "Evaluar" }).click();
    await card().getByRole("button", { name: "3", exact: true }).click();
    await expect(card()).toContainText("Tu nivel: 3/5");

    await openProtected(page, "/skills-hub");
    await page.getByRole("button", { name: "Catálogo de Habilidades" }).click();
    await expect(card()).toContainText("Tu nivel: 3/5");
    expect(problems()).toEqual([]);
  });
});
