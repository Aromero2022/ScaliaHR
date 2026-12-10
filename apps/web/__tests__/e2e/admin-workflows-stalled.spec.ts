// D66 (Phase 11, PR 5f): the stalled requests in Admin Center, end to end.
// The setup (scripts/e2e-accounts.mjs, E2E_STALLED) starts, as this suite's
// own administrator, a request whose only step is José Ramírez's, who has no
// account. The administrator finds it from Workflows, sees whom it waited on,
// and gives the step to Mónica Salazar with the keyboard; the row leaves the
// list and the focus goes to the page's heading. Mónica then finds the request
// in her inbox, with the reassignment in its history and «Aprobar» to act on.
// The employee, without a second factor, is sent to enroll one and sees
// nothing of it. axe runs on the page and on the dialog; the screenshots go to
// captures/workflows at 360, 768 and 1280 px, light and dark, while the row is
// still there. The tests build on each other (the reassignment empties the
// list the captures show), so they run as a whole: --grep of one alone or
// --repeat-each does not apply.
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

const LIST = "/admin-center/workflows";
const STALLED = "/admin-center/workflows/stalled";
const NAME = "[e2e] Solicitud detenida";
const SUBJECT = "Andrea Silva";
const APPROVER = "José Ramírez";
const TARGET = "Mónica Salazar";
const REASSIGN = `Reasignar ${NAME} de ${SUBJECT}`;
const COMMENT = "José no tiene cuenta: aprueba Mónica.";

type Person = "adminDetenidas" | "reasignada" | "empleada";

async function signedIn(browser: Browser, person: Person): Promise<{ page: Page; done: () => Promise<void>; problems: () => string[] }> {
  const context = await browser.newContext({ storageState: storageStatePath(person) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** The stalled request's row in the list. */
function stalledRow(page: Page) {
  return page.getByRole("main").getByRole("row").filter({ hasText: NAME });
}

/** Opens the reassignment's dialog with Enter on the row's button; the focus starts on the person's search. */
async function openReassign(page: Page, scan: string) {
  await page.getByRole("main").getByRole("button", { name: REASSIGN, exact: true }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Reasignar el paso" });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((d) => d.matches(":modal")), "the dialog is modal").toBe(true);
  await expect(dialog.getByRole("combobox", { name: "Quién aprueba ahora" })).toBeFocused();
  await expectNoWcagViolations(page, scan);
  return dialog;
}

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "workflows", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

test.describe("Solicitudes detenidas (D66, PR 5f)", () => {
  test("capturas: lista y diálogo a 360, 768 y 1280 px, claro y oscuro", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser, "adminDetenidas");
    const { page } = admin;
    try {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await setTheme(page, "light");
        await openProtected(page, STALLED);
        await expect(stalledRow(page)).toHaveCount(1);
        const layout = await layoutProblems(page);
        expect(layout.horizontalScroll, `detenidas: horizontal scroll at ${width} px`).toBe(0);
        expect(layout.unreachable, `detenidas: navigation outside the window at ${width} px`).toEqual([]);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `workflows/detenidas ${width}px (${theme})`);
          await captureFullPage(page, capture("detenidas", width, theme));
          // The dialog; Esc closes it and the focus goes back to the row's button.
          await openReassign(page, `workflows/dialogo-reasignar ${width}px (${theme})`);
          await page.screenshot({ path: capture("dialogo-reasignar", width, theme) });
          await page.keyboard.press("Escape");
          await expect(page.getByRole("dialog")).toBeHidden();
          await expect(page.getByRole("main").getByRole("button", { name: REASSIGN, exact: true })).toBeFocused();
        }
      }
      await setTheme(page, "light");
      await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("reasignar con el teclado: la fila sale de la lista y la persona elegida la encuentra en su bandeja", async ({ browser }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser, "adminDetenidas");
    const reasignada = await signedIn(browser, "reasignada");
    const { page } = admin;
    try {
      // From Workflows, by its link.
      await openProtected(page, LIST);
      await page.getByRole("main").getByRole("link", { name: "Ver solicitudes detenidas" }).focus();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === STALLED, { timeout: 15_000 });
      const heading = page.getByRole("heading", { level: 1, name: "Solicitudes detenidas" });
      await expect(heading).toBeVisible();

      // The row says whose request it is, its place in the route and whom it waited on.
      const row = stalledRow(page);
      await expect(row).toHaveCount(1);
      await expect(row).toContainText(SUBJECT);
      await expect(row).toContainText("Paso 1");
      await expect(row).toContainText(APPROVER);

      const dialog = await openReassign(page, "workflows/reasignar (light)");
      await expect(dialog).toContainText(`${NAME} de ${SUBJECT}`);

      // Without a person the dialog says so and the focus goes back to the search.
      const submit = dialog.getByRole("button", { name: "Reasignar", exact: true });
      await submit.focus();
      await page.keyboard.press("Enter");
      await expect(dialog.getByRole("alert")).toHaveText("Elige a quién reasignar el paso.");
      const search = dialog.getByRole("combobox", { name: "Quién aprueba ahora" });
      await expect(search).toBeFocused();
      // The search is named by its visible label, says it is required, and is described by the refusal.
      await expect(search).toHaveAttribute("aria-required", "true");
      await expect(search).toHaveAttribute("aria-invalid", "true");
      await expect(search).toHaveAccessibleDescription("Elige a quién reasignar el paso.");

      // The person, with the arrows: the settled results, with her first.
      await page.keyboard.type("Mónica");
      await expect(dialog.getByRole("option").first()).toHaveText(new RegExp(TARGET));
      await page.keyboard.press("ArrowDown");
      await expect(search).toHaveAttribute("aria-activedescendant", /option-0$/);
      await page.keyboard.press("Enter");
      await expect(dialog.getByRole("button", { name: new RegExp(TARGET) })).toBeFocused();
      await expectNoWcagViolations(page, "workflows/reasignar persona elegida (light)");

      await dialog.getByRole("textbox", { name: /Comentario/ }).focus();
      await page.keyboard.type(COMMENT);
      await submit.focus();
      await page.keyboard.press("Enter");

      // The toast comes once the page took the action's answer in; the row is gone and the focus is on the heading.
      await expect(page.locator("[data-toast]").filter({ hasText: "Reasignamos el paso." })).toBeVisible({ timeout: 15_000 });
      await expect(dialog).toBeHidden();
      await expect(stalledRow(page)).toHaveCount(0);
      await expect(heading).toBeFocused();
      await expect(page.getByRole("main").getByRole("button", { name: REASSIGN, exact: true })).toHaveCount(0);
      expect(admin.problems()).toEqual([]);

      // Mónica finds it in her inbox: the history says who gave her the step, with the comment, and she can act.
      await openProtected(reasignada.page, `/inbox/${e2eAccounts().stalled}`);
      const main = reasignada.page.getByRole("main");
      await expect(main.getByRole("heading", { level: 1 })).toContainText(NAME);
      await expect(main).toContainText(`Reasignó a ${TARGET}`);
      await expect(main).toContainText(COMMENT);
      await expect(main.getByRole("button", { name: "Aprobar", exact: true })).toBeEnabled();
      await expectNoWcagViolations(reasignada.page, "inbox/reasignada (light)");
      expect(reasignada.problems()).toEqual([]);
    } finally {
      await Promise.all([admin.done(), reasignada.done()]);
    }
  });

  // Admin Center asks for AAL2 before anything (its layout): without a second factor the employee is sent to enroll
  // one and sees nothing of the request. With AAL2 and without admin.manage_workflows the page is a 404 and the
  // reassignment is refused: workflow-reassign.test.ts.
  test("la empleada no ve las solicitudes detenidas: Administración le pide MFA antes de mostrar nada", async ({ browser }) => {
    const empleada = await signedIn(browser, "empleada");
    try {
      await empleada.page.goto(STALLED);
      await empleada.page.waitForURL((u) => u.pathname === "/mfa/enroll");
      expect(new URL(empleada.page.url()).searchParams.get("next")).toMatch(/^\/admin-center/);
      await expect(empleada.page.getByText(NAME)).toHaveCount(0);
      expect(empleada.problems()).toEqual([]);
    } finally {
      await empleada.done();
    }
  });
});
