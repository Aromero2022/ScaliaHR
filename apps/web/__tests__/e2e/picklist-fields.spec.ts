// D65 (Phase 11, PR 4b): the first fields with picklists, end to end. The
// profile shows each code's label (Femenino, Mexicana as D65 writes the legacy
// text, México, Peso mexicano), the EC dialogs offer only the active values as
// lists reached with the keyboard, and the Picklist Center says before saving
// that a value in use is not deactivated. axe on each screen; screenshots at
// 360, 768 and 1280 px, light and dark, in captures/picklist-fields. Nothing is
// saved: the profile is read and the dialogs are closed.
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

// Carmen Reyes (e17): read only.
const PROFILE = "/employees/e0000000-0000-0000-0000-000000000017";
const GENDER = "/admin-center/picklists/gender";

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "picklist-fields", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

/** The value next to a label in a section's first list (the current record). */
const fieldValue = (section: Locator, label: string) =>
  section.locator("dl").first().locator(":scope > div").filter({ has: section.page().locator("dt", { hasText: new RegExp(`^${label}$`) }) }).locator("dd");

const section = (page: Page, heading: string) => page.locator("section", { has: page.getByRole("heading", { level: 2, name: heading }) });

const options = (select: Locator) => select.locator("option").evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).label));

/** Opens a «Tomar Acción» form with the keyboard: the menu, then the item. */
async function openAction(page: Page, item: string) {
  const trigger = page.getByRole("button", { name: "Tomar Acción" });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const menuItem = page.getByRole("menuitem", { name: item });
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  while (!(await menuItem.evaluate((el) => el === document.activeElement))) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
}

test.describe("campos con picklists (D65, PR 4b)", () => {
  // D66 (PR 5c): this suite's own administrator (E2E_SUITE_ADMINS in scripts/e2e-accounts.mjs), so its reads of
  // the Picklist Center never spend another suite's «api» bucket.
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("adminCamposPicklist")) });

  test("la ficha muestra las etiquetas, nunca los códigos", async ({ page }) => {
    const problems = watchPage(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await openProtected(page, PROFILE);
    const personal = section(page, "Información Personal");
    await expect(fieldValue(personal, "Género")).toHaveText("Femenino");
    // D65: the legacy text, as stored, from nationality_legacy.
    await expect(fieldValue(personal, "Nacionalidad")).toHaveText("Mexicana");
    // País shows with an address only, and the seed's people have none: no code shows as is.
    await expect(personal.locator("dd").filter({ hasText: /^(MX|F|MXN)$/ })).toHaveCount(0);
    const job = section(page, "Información Laboral");
    await expect(fieldValue(job, "Motivo")).toHaveText("Contratación");
    const pay = section(page, "Compensación");
    await expect(fieldValue(pay, "Moneda")).toHaveText("Peso mexicano");
    await expect(fieldValue(pay, "Moneda")).not.toHaveText("MXN");
    expect(problems()).toEqual([]);
  });

  test("Cambio de compensación: solo los valores activos, con el teclado", async ({ page }) => {
    const problems = watchPage(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await openProtected(page, PROFILE);
    await openAction(page, "Cambio de compensación");
    const dialog = page.getByRole("dialog", { name: /^Cambio de compensación — / });
    await expect(dialog).toBeVisible();

    // Moneda: required, MXN chosen, and only the two active currencies after the placeholder.
    const currency = dialog.getByRole("combobox", { name: "Moneda" });
    await expect(currency).toHaveJSProperty("required", true);
    await expect(currency).toHaveValue("MXN");
    expect(await options(currency)).toEqual(["— Seleccionar —", "Peso mexicano", "Dólar estadounidense"]);
    // Motivo: required, empty until chosen; the seed's legacy texts (inactive) are not offered.
    // D66 (PR 5c): the reasons of the pay form's events only (PAY_CHANGE, PROMOTION, JOB_CHANGE, DATA_CHANGE):
    // «Revisión anual» (ANNUAL_REVIEW → PAY_CHANGE) is offered; «Contratación» and «Transferencia» are not.
    const reason = dialog.getByRole("combobox", { name: "Motivo" });
    await expect(reason).toHaveJSProperty("required", true);
    await expect(reason).toHaveValue("");
    const reasons = await options(reason);
    expect(reasons).toEqual(expect.arrayContaining(["Promoción", "Ajuste salarial", "Revisión anual", "Cambio de datos"]));
    expect(reasons).not.toContain("Contratación");
    expect(reasons).not.toContain("Transferencia");
    expect(reasons).not.toContain("Hire");
    expect(reasons).not.toContain("Annual Review");
    // Grupo de pago: optional, the three seeds.
    expect(await options(dialog.getByRole("combobox", { name: "Grupo de pago" }))).toEqual([
      "— Seleccionar —",
      "Nómina semanal",
      "Nómina quincenal",
      "Nómina mensual",
    ]);

    // Chosen with the keyboard.
    await currency.focus();
    await page.keyboard.press("ArrowDown");
    await expect(currency).toHaveValue("USD");
    await reason.focus();
    await reason.selectOption({ label: "Ajuste salarial" });
    await expect(reason).toHaveValue("PAY_CHANGE");
    await expectNoWcagViolations(page, "cambio de compensación");

    // Closed without saving: the focus goes back to «Tomar Acción».
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Tomar Acción" })).toBeFocused();
    expect(problems()).toEqual([]);
  });

  test("Picklist Center: un valor en uso avisa antes de guardar y no se desactiva", async ({ page }) => {
    const problems = watchPage(page);
    await page.setViewportSize({ width: 1280, height: 800 });
    await openProtected(page, GENDER);
    const off = page.getByRole("button", { name: "Desactivar Femenino", exact: true });
    await off.focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Desactivar Femenino" });
    await expect(dialog).toContainText("Un registro vigente usa este valor, así que no se puede desactivar.");
    const confirm = dialog.getByRole("button", { name: "Desactivar valor" });
    await expect(confirm).toBeDisabled();
    await expect(confirm).toHaveAccessibleDescription(/Un registro vigente usa este valor/);
    await expectNoWcagViolations(page, "picklist en uso");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(off).toBeFocused();
    expect(problems()).toEqual([]);
  });

  test("las pantallas a 360, 768 y 1280 px, claro y oscuro: axe, sin scroll horizontal y capturas", async ({ page }) => {
    test.setTimeout(300_000);
    const problems = watchPage(page);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await setTheme(page, "light");

      await openProtected(page, PROFILE);
      expect((await layoutProblems(page)).horizontalScroll, `ficha: horizontal scroll at ${width} px`).toBe(0);
      for (const theme of THEMES) {
        await setTheme(page, theme);
        await expectNoWcagViolations(page, `ficha ${width}px (${theme})`);
        await captureFullPage(page, capture("ficha", width, theme));
      }

      for (const [item, name] of [
        ["Cambio de compensación", "compensacion"],
        ["Cambio de puesto", "puesto"],
      ] as const) {
        await setTheme(page, "light");
        await openAction(page, item);
        const dialog = page.getByRole("dialog", { name: new RegExp(`^${item} — `) });
        await expect(dialog.getByRole("combobox", { name: "Motivo" })).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `${name}: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `${name} ${width}px (${theme})`);
          await captureFullPage(page, capture(name, width, theme));
        }
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
      }

      await setTheme(page, "light");
      await openProtected(page, GENDER);
      await page.getByRole("button", { name: "Desactivar Femenino", exact: true }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("dialog", { name: "Desactivar Femenino" })).toBeVisible();
      for (const theme of THEMES) {
        await setTheme(page, theme);
        await expectNoWcagViolations(page, `en uso ${width}px (${theme})`);
        await captureFullPage(page, capture("valor-en-uso", width, theme));
      }
      await page.keyboard.press("Escape");
    }
    expect(problems()).toEqual([]);
  });
});
