// D66 (Phase 11, PR 5c): «Motivo del evento», end to end, with the keyboard.
// The administrator opens the object in «Gestionar datos», sees the system's
// reasons (one in use cannot be deactivated: the Dialog says why and its
// button is off), creates a reason of the event «Cambio de sueldo», and the
// employee's forms offer it where its event belongs: the pay change, never the
// job change nor the personal data. The export is the object's CSV. The
// employee, who has no key, does not reach the page. axe on every state;
// screenshots in captures/motivos-del-evento at 360, 768 and 1280 px, light
// and dark. What the test creates carries the run's code «E2E-…», which
// scripts/e2e-accounts.mjs removes.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

const HUB = "/admin-center/manage-data";
const REASONS = "/admin-center/manage-data/event_reason";
// Carmen Reyes (e17): her forms are opened and closed, nothing is saved.
const PROFILE = "/employees/e0000000-0000-0000-0000-000000000017";
const RUN = Date.now().toString(36).toUpperCase();
const CODE = `E2E-${RUN}`;
const NAME = `Motivo e2e ${RUN}`;

async function signedIn(browser: Browser, account: "admin" | "empleada" = "admin") {
  const context = await browser.newContext({ storageState: storageStatePath(account) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

async function press(page: Page, name: string) {
  const control = page.getByRole("button", { name, exact: true });
  await control.focus();
  await page.keyboard.press("Enter");
}

const table = (page: Page) => page.getByRole("table", { name: "Motivos del evento" });
const row = (page: Page, name: string) => table(page).getByRole("row").filter({ has: page.getByRole("link", { name: `Abrir ${name}`, exact: true }) });
const options = (select: Locator) => select.locator("option").evaluateAll((all) => all.map((o) => (o as HTMLOptionElement).label));

/** Opens a «Tomar Acción» form with the keyboard and returns the Motivo list's options; the form is closed with Esc. */
async function reasonsOffered(page: Page, item: string, dialogName: RegExp): Promise<string[]> {
  const trigger = page.getByRole("button", { name: "Tomar Acción" });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const menuItem = page.getByRole("menuitem", { name: item });
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  while (!(await menuItem.evaluate((el) => el === document.activeElement))) await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: dialogName });
  await expect(dialog).toBeVisible();
  const offered = await options(dialog.getByRole("combobox", { name: "Motivo" }));
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  return offered;
}

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "motivos-del-evento", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

test.describe.serial("Motivo del evento (D66, PR 5c)", () => {
  test("el admin abre los motivos, uno en uso no se desactiva y crea uno de «Cambio de sueldo», con el teclado", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, HUB);
      const object = page.getByRole("list", { name: "Objetos" }).getByRole("link", { name: /^Motivos del evento/ });
      await expect(object).toContainText(/\d+ registros?/);
      await object.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: "Motivos del evento" })).toBeVisible({ timeout: 15_000 });
      await expectNoWcagViolations(page, "motivos del evento: lista");

      // The system's reasons; the seed's legacy texts were absorbed inactive (decision 9).
      for (const name of ["Contratación", "Promoción", "Transferencia", "Ajuste salarial", "Revisión anual", "Cambio de datos"]) {
        await expect(row(page, name)).toContainText("Activo");
      }
      // Contratación is in use by current records: the list says so, and so does its deactivation.
      await expect(row(page, "Contratación")).toContainText("En uso");
      await row(page, "Contratación").getByRole("link").focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { level: 1, name: "Contratación" })).toBeVisible({ timeout: 15_000 });
      const details = page.getByRole("region", { name: "Datos del registro" });
      await expect(details).toContainText("HIRE");
      await press(page, "Desactivar");
      const inUse = page.getByRole("dialog", { name: "Desactivar Contratación" });
      await expect(inUse).toContainText("así que no se puede desactivar");
      await expect(inUse.getByRole("button", { name: "Desactivar registro" })).toBeDisabled();
      await expectNoWcagViolations(page, "motivos del evento: en uso");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("button", { name: "Desactivar", exact: true })).toBeFocused();

      // Create a reason of «Cambio de sueldo»: the event is a list of the closed picklist ec_event.
      await openProtected(page, REASONS);
      await press(page, "Crear motivo del evento");
      const create = page.getByRole("dialog", { name: "Nuevo registro: Motivo del evento" });
      await expect(create).toBeVisible();
      const event = create.getByLabel("Evento");
      expect(await options(event)).toEqual(
        expect.arrayContaining(["Contratación", "Recontratación", "Cambio de puesto", "Promoción", "Transferencia", "Cambio de datos", "Cambio de sueldo", "Baja"]),
      );
      await expectNoWcagViolations(page, "motivos del evento: crear");
      await create.getByLabel("Código").focus();
      await create.getByLabel("Código").fill(CODE);
      await create.getByLabel("Nombre en español", { exact: false }).first().fill(NAME);
      await event.focus();
      await event.selectOption({ label: "Cambio de sueldo" });
      await create.getByRole("button", { name: "Crear registro" }).focus();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname.startsWith(`${REASONS}/`), { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name: NAME })).toBeVisible();
      await expect(page.getByRole("status").filter({ hasText: `Creamos ${NAME}.` })).toBeVisible({ timeout: 15_000 });
      await expect(details).toContainText(CODE);
      await expect(details).toContainText("Cambio de sueldo");

      // The forms offer it by its event: the pay change, not the job change nor the personal data.
      await openProtected(page, PROFILE);
      expect(await reasonsOffered(page, "Cambio de compensación", /^Cambio de compensación — /)).toContain(NAME);
      const job = await reasonsOffered(page, "Cambio de puesto", /^Cambio de puesto — /);
      expect(job).not.toContain(NAME);
      expect(job).not.toContain("Ajuste salarial");
      expect(job).toEqual(expect.arrayContaining(["Promoción", "Transferencia", "Cambio de datos"]));

      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("exporta los motivos a CSV con el teclado: el código, el evento por código", async ({ browser }) => {
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await openProtected(page, REASONS);
      const csv = page.getByRole("region", { name: "Importar y exportar en CSV" });
      await csv.getByRole("link", { name: "Exportar motivos del evento a CSV" }).focus();
      const [file] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
      expect(file.suggestedFilename()).toBe("event_reasons.csv");
      const text = await readFile(await file.path(), "utf-8");
      const [header] = text.replace(/^﻿/, "").split("\r\n");
      expect(header.split(",")).toEqual(expect.arrayContaining(["code", "label_es-MX", "status", "event"]));
      expect(text).toMatch(/\r\nANNUAL_REVIEW,Revisión anual,[^\r\n]*PAY_CHANGE/);
      expect(text).toContain(`${CODE},${NAME}`);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la empleada, sin la clave, no llega a los motivos ni a su exportación", async ({ browser }) => {
    const employee = await signedIn(browser, "empleada");
    const { page } = employee;
    try {
      // The Admin Center's layout stops her first (D63 PR 2c); the page's own 404 is __tests__/admin-center/tools.test.ts.
      await page.goto(REASONS);
      await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
      await expect(page.getByRole("heading", { level: 1, name: "Motivos del evento" })).toHaveCount(0);
      await expect(table(page)).toHaveCount(0);
      const exported = await page.request.get("/api/mdf/export?object=event_reason");
      expect(exported.status()).toBe(404);
    } finally {
      await employee.done();
    }
  });

  test("las pantallas a 360, 768 y 1280 px, claro y oscuro: axe, sin scroll horizontal y capturas", async ({ browser }) => {
    test.setTimeout(180_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await openProtected(page, REASONS);
        await expect(table(page)).toBeVisible();
        expect((await layoutProblems(page)).horizontalScroll, `motivos: horizontal scroll at ${width} px`).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `motivos del evento ${width}px (${theme})`);
          await captureFullPage(page, capture("lista", width, theme));
        }
        await setTheme(page, "light");
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });
});
