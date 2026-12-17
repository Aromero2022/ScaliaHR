// D73 (Phase 11, PR 127, PR A): the fields a writer may see but not edit are
// shown read-only and carried to the new record, as SuccessFactors' Job
// Information carries them. The setup (scripts/e2e-accounts.mjs, E2E_ARRASTRE)
// gives Hugo Benítez (escritorCampos) a role over Silvia Arce alone: he sees her
// job title, department and manager and edits only the title. In «Cambio de
// puesto» the title is a field he types in; the department and the manager are
// read-only, each with its value in force and a description that says why,
// reached with Tab and never sent; her position, job classification and
// location are not in the dialog at all. He changes the title with the
// keyboard, and her file then shows the new title with the department and the
// manager she had. His personal data and pay forms for her say he may not
// register them. axe, layout and screenshots: the dialog at 360 and 1280 px in
// both themes. The record he writes carries the reason the cleanup removes it
// by (E2E_DEMO), and the cleanup checks that her record in force is the seed's
// again.
//
// PR B of PR 127: a change in the middle of her history. The dialog reads the
// values in force on the date in its field each time it changes: the second
// test (after the first, whose record starts today) moves the date before
// today, sees the seed's title come back with «Aplica hasta …», keeps what he
// typed when the date moves again, is stopped before her first record, and
// writes a record that ends where today's starts, which keeps its values.
// The title he types is made at run time. axe at 360 and 1280 px in both
// themes, on the reloaded dialog and on the date before her first record.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { withDb } from "./support/local-stack";
import { HEIGHTS, THEMES, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

const HINT = "Solo lectura: no tienes permiso para editarlo. El registro nuevo conserva el valor vigente.";
const NOT_PERMITTED = "No tienes permiso para registrar este cambio para esta persona.";
/** Her record in force in the seed: what the dialog starts from and what the new record carries. */
const SEED = { title: "Field Technician", department: "Executive", manager: "Elena Martínez" };

/** Her first record's start in the seed (seed.sql, e36). */
const FIRST_START = "2025-03-03";
/**
 * A calendar date as the server's formatDateOnly() shows it («3 mar 2025»): the day and the year pinned, the
 * month and the spaces left to the server's ICU, as support/tenant-zone.ts does for instants.
 */
const shownDate = (iso: string) => {
  const [year, , day] = iso.split("-");
  return `${Number(day)}\\s\\S+\\s${year}`;
};
const dayBefore = (iso: string) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

const jobSection = (page: Page) => page.locator("section", { has: page.getByRole("heading", { level: 2, name: "Información Laboral" }) });

/** The value next to a label in a section's first list (the current record, not its history). */
const fieldValue = (section: Locator, label: string) =>
  section.locator("dl").first().locator(":scope > div").filter({ has: section.page().locator("dt", { hasText: new RegExp(`^${label}$`) }) }).locator("dd");

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "arrastre-de-campos", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

/** Opens «Tomar Acción» and one of its forms with the keyboard. */
async function openAction(page: Page, item: string) {
  const trigger = page.getByRole("button", { name: "Tomar Acción" });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const menuItem = page.getByRole("menuitem", { name: item });
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  while (!(await menuItem.evaluate((el) => el === document.activeElement))) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
}

/** axe, a screenshot and no horizontal scroll, at 360 and 1280 px in both themes; back to 1280 px light. */
async function checkWidthsAndThemes(page: Page, name: string) {
  for (const width of [360, 1280] as const) {
    await page.setViewportSize({ width, height: HEIGHTS[width] });
    const layout = await layoutProblems(page);
    expect(layout.horizontalScroll, `${name}: horizontal scroll at ${width} px`).toBe(0);
    expect(layout.clipped, `${name}: clipped text at ${width} px`).toEqual([]);
    for (const theme of THEMES) {
      await setTheme(page, theme);
      await expectNoWcagViolations(page, `arrastre-de-campos/${name} ${width}px (${theme})`);
      await captureFullPage(page, capture(name, width, theme));
    }
  }
  await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
  await setTheme(page, "light");
}

test.describe.serial("Arrastre de campos sin permiso de edición (D73, PR 127)", () => {
  test("lo que ve y no edita está en solo lectura, accesible y no se envía; lo oculto no aparece; el registro nuevo lo arrastra", async ({ browser }) => {
    test.setTimeout(180_000);
    const { arrastre, demo } = e2eAccounts();
    const context = await browser.newContext({ storageState: storageStatePath("escritorCampos") });
    const page = await context.newPage();
    const problems = watchPage(page);
    try {
      const file = `/employees/${arrastre.subjectId}`;
      await openProtected(page, file);
      await expect(fieldValue(jobSection(page), "Puesto")).toHaveText(SEED.title);

      await openAction(page, "Cambio de puesto");
      const dialog = page.getByRole("dialog", { name: /^Cambio de puesto — / });
      await expect(dialog).toBeVisible();
      const title = dialog.getByRole("textbox", { name: "Título del Puesto" });
      await expect(title).toHaveValue(SEED.title);
      await expect(title).toBeEditable();
      const department = dialog.getByRole("textbox", { name: "Departamento" });
      const manager = dialog.getByRole("textbox", { name: "Manager" });
      for (const [field, value] of [
        [department, SEED.department],
        [manager, SEED.manager],
      ] as const) {
        await expect(field).toHaveValue(value);
        await expect(field).not.toBeEditable();
        // Read only, not disabled: it stays in the Tab order and its value is read out.
        await expect(field).toHaveAttribute("readonly", "");
        await expect(field).not.toBeDisabled();
        await expect(field).toHaveAccessibleDescription(HINT);
        // No name: the form never sends it, so the server reads nothing from it.
        await expect(field).not.toHaveAttribute("name");
      }
      // Neither a list he could change nor a field he may not see.
      await expect(dialog.getByRole("combobox", { name: /^(Departamento|Manager)$/ })).toHaveCount(0);
      for (const label of ["Posición", "Clasificación", "Ubicación"]) await expect(dialog.getByLabel(label, { exact: true })).toHaveCount(0);

      // The keyboard reaches the read-only fields in the form's order: the title, the department, the manager, the reason.
      await title.focus();
      await page.keyboard.press("Tab");
      await expect(department).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(manager).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("combobox", { name: "Motivo" })).toBeFocused();

      await checkWidthsAndThemes(page, "cambio-de-puesto");

      await title.focus();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.type(`${SEED.title} Senior`);
      const reason = dialog.getByRole("combobox", { name: "Motivo" });
      await expect(reason.getByRole("option", { name: demo.reason, exact: true })).toHaveAttribute("value", demo.reasonCode);
      await reason.focus();
      await reason.selectOption({ label: demo.reason });
      await dialog.getByRole("button", { name: "Registrar Cambio" }).focus();
      await Promise.all([page.waitForEvent("load"), page.keyboard.press("Enter")]);
      await expect(page.getByRole("status").filter({ hasText: "Cambio de puesto registrado" })).toBeVisible({ timeout: 15_000 });
      await expect(page.locator("#contenido")).toBeFocused();

      // The new record: the title he typed, and the department and manager it carried.
      await openProtected(page, file);
      const job = jobSection(page);
      await expect(fieldValue(job, "Puesto")).toHaveText(`${SEED.title} Senior`);
      await expect(fieldValue(job, "Departamento")).toHaveText(SEED.department);
      await expect(fieldValue(job, "Jefe directo")).toHaveText(SEED.manager);
      await expect(fieldValue(job, "Motivo")).toHaveText(demo.reason);

      // His role writes no field of her personal data or pay: those forms say so and offer nothing to send.
      for (const item of ["Actualizar información personal", "Cambio de compensación"]) {
        await openAction(page, item);
        const form = page.getByRole("dialog");
        await expect(form.getByRole("alert").filter({ hasText: NOT_PERMITTED })).toBeVisible();
        await expect(form.getByRole("button", { name: /^(Registrar Cambio|Guardar|Siguiente)$/ })).toHaveCount(0);
        await expectNoWcagViolations(page, `arrastre-de-campos/${item} sin permiso`);
        await page.keyboard.press("Escape");
        await expect(form).toBeHidden();
      }
    } finally {
      await context.close();
    }
    expect(problems()).toEqual([]);
  });

  test("el diálogo se recarga al cambiar la fecha: valores vigentes en esa fecha, «Aplica hasta», lo escrito se conserva y antes del primer registro no se envía", async ({ browser }) => {
    test.setTimeout(180_000);
    const { arrastre, demo } = e2eAccounts();
    const typed = `Técnica de campo ${randomUUID().slice(0, 8)}`;
    const context = await browser.newContext({ storageState: storageStatePath("escritorCampos") });
    const page = await context.newPage();
    const problems = watchPage(page);
    try {
      const file = `/employees/${arrastre.subjectId}`;
      await openProtected(page, file);
      // The record the first test wrote is in force today.
      await expect(fieldValue(jobSection(page), "Puesto")).toHaveText(`${SEED.title} Senior`);

      await openAction(page, "Cambio de puesto");
      const dialog = page.getByRole("dialog", { name: /^Cambio de puesto — / });
      const date = dialog.getByLabel(/^Fecha Efectiva/);
      const title = dialog.getByRole("textbox", { name: "Título del Puesto" });
      const submit = dialog.getByRole("button", { name: "Registrar Cambio" });
      const status = dialog.getByRole("status").filter({ hasText: /vigentes en la fecha efectiva/ });
      const today = await date.inputValue();
      expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      await expect(title).toHaveValue(`${SEED.title} Senior`);
      // Nothing after today's record: no «Aplica hasta».
      await expect(date).not.toHaveAttribute("aria-describedby");

      // A date between her first record and today's: the seed's title comes back, until the day before today.
      const middle = "2025-06-02";
      await date.fill(middle);
      await expect(date).toBeFocused();
      await expect(title).toHaveValue(SEED.title);
      const appliesUntil = new RegExp(
        `^Aplica hasta el ${shownDate(dayBefore(today))}; el ${shownDate(today)} empieza el registro siguiente, que conserva sus valores\\.$`,
      );
      await expect(date).toHaveAccessibleDescription(appliesUntil);
      await expect(status).toHaveText(new RegExp(`^Se cargaron los valores vigentes en la fecha efectiva\\. ${appliesUntil.source.slice(1)}`));
      await expect(dialog.getByRole("textbox", { name: "Departamento" })).toHaveValue(SEED.department);
      await expect(dialog.getByRole("textbox", { name: "Manager" })).toHaveValue(SEED.manager);
      await expect(submit).toBeEnabled();
      await checkWidthsAndThemes(page, "recarga-por-fecha");

      // What he types stays when the date moves again.
      await title.focus();
      await page.keyboard.press("ControlOrMeta+A");
      await page.keyboard.type(typed);
      const later = "2025-09-01";
      await date.fill(later);
      await expect(date).toHaveAccessibleDescription(appliesUntil);
      await expect(title).toHaveValue(typed);

      // Before her first record: an error on the date, and nothing can be sent.
      await date.fill("2025-01-06");
      const beforeFirst = new RegExp(
        `^La fecha es anterior al primer registro de la persona, que empieza el ${shownDate(FIRST_START)}\\. Elige esa fecha o una posterior\\.$`,
      );
      await expect(date).toHaveAccessibleDescription(beforeFirst);
      await expect(date).toHaveAttribute("aria-invalid", "true");
      await expect(submit).toBeDisabled();
      await expect(title).toHaveValue(typed);
      await expectNoWcagViolations(page, "arrastre-de-campos/antes del primer registro");

      // Back in the middle: sent, and written there.
      await date.fill(later);
      await expect(date).toHaveAccessibleDescription(appliesUntil);
      await expect(submit).toBeEnabled();
      const reason = dialog.getByRole("combobox", { name: "Motivo" });
      await reason.focus();
      await reason.selectOption({ label: demo.reason });
      await submit.focus();
      await Promise.all([page.waitForEvent("load"), page.keyboard.press("Enter")]);
      await expect(page.getByRole("status").filter({ hasText: "Cambio de puesto registrado" })).toBeVisible({ timeout: 15_000 });

      // Her records: the new one ends where today's starts, and today's keeps its title and stays open.
      const { rows } = await withDb((db) =>
        db.query<{ start: string; end: string | null; typed: boolean; senior: boolean }>(
          `SELECT start_date::text AS start, end_date::text AS "end", job_title = $2 AS typed, job_title = $3 AS senior
           FROM public.ec_job_information WHERE user_id = $1 ORDER BY start_date, created_at`,
          [arrastre.subjectId, typed, `${SEED.title} Senior`],
        ),
      );
      expect(rows).toEqual([
        { start: FIRST_START, end: later, typed: false, senior: false },
        { start: later, end: today, typed: true, senior: false },
        { start: today, end: null, typed: false, senior: true },
      ]);
      await openProtected(page, file);
      await expect(fieldValue(jobSection(page), "Puesto")).toHaveText(`${SEED.title} Senior`);
    } finally {
      await context.close();
    }
    expect(problems()).toEqual([]);
  });
});
