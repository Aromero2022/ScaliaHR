// D59 (Phase 10, PR 5): ⌘K over «Mis pendientes», end to end. The setup
// (scripts/e2e-accounts.mjs) starts two requests for it as the employee
// account: E, which the approver (Laura Díaz) finds and approves from the
// palette with the keyboard, and F, which she brings to the approval's
// confirmation while, in another tab, she delegates it: the palette then
// shows the engine's error («Esta solicitud no espera una acción tuya.»,
// workflow.not_your_step) and no toast. The employee, who started them, only
// comments from the palette. The screenshots are of D, which nobody acts on
// here (inbox.spec.ts keeps it pending too), at 360, 768 and 1280 px in both
// themes, with reduced motion. E and F are used up by a run: the setup starts
// them again on every run.
import path from "node:path";
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

const TITLE = "Buscar secciones, herramientas, pendientes y personas";

async function signedIn(browser: Browser, person: "empleada" | "aprobador"): Promise<{ context: BrowserContext; page: Page; done: () => Promise<void>; problems: () => string[] }> {
  const context = await browser.newContext({ storageState: storageStatePath(person) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { context, page, problems, done: () => context.close() };
}

/** Opens ⌘K from the header's button with the keyboard and types the search. */
async function openPalette(page: Page, search: string): Promise<{ dialog: Locator; input: Locator; opener: Locator }> {
  const opener = page.getByRole("banner").getByRole("button", { name: "Buscar" });
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: TITLE });
  await expect(dialog).toBeVisible();
  const input = dialog.getByRole("combobox", { name: TITLE });
  await expect(input).toBeFocused();
  await page.keyboard.type(search);
  return { dialog, input, opener };
}

/** The request about a person in the «Mis pendientes» group. */
function pendingOption(dialog: Locator, person: string): Locator {
  return dialog.getByRole("group", { name: "Mis pendientes" }).getByRole("option", { name: new RegExp(person) });
}

/** From the search, Enter opens the request's view (the active option is it) with the focus on its heading. */
async function openRequestView(page: Page, dialog: Locator, input: Locator, person: string) {
  const option = pendingOption(dialog, person);
  await expect(option).toBeVisible();
  await expect(input).toHaveAttribute("aria-activedescendant", (await option.getAttribute("id")) ?? "missing id");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("heading", { level: 3, name: "[E2E] Revisión de prueba" })).toBeFocused();
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
}

/** From the request's heading, Tab reaches «Aprobar» and Enter opens its confirmation, with the focus on the comment. */
async function openApproval(page: Page, dialog: Locator) {
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "Aprobar", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("heading", { level: 3, name: "Aprobar la solicitud" })).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Comentario (opcional)" })).toBeFocused();
}

/** In the search box, the first Esc empties it (a search field's own behaviour, as before PR 5) and the second closes the palette. */
async function closeFromSearch(page: Page, dialog: Locator) {
  const input = dialog.getByRole("combobox", { name: TITLE });
  await page.keyboard.press("Escape");
  await expect(input).toHaveValue("");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
}

/** No animation runs while reduced motion is asked for. */
async function runningAnimations(page: Page): Promise<number> {
  return page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length);
}

test.describe("⌘K sobre Mis pendientes (D59, PR 5)", () => {
  test("buscar, abrir y aprobar con confirmación, con el teclado", async ({ browser }) => {
    test.setTimeout(60_000);
    const { inbox } = e2eAccounts();
    const aprobador = await signedIn(browser, "aprobador");
    try {
      const { page } = aprobador;
      await openProtected(page, "/dashboard");
      const { dialog, input, opener } = await openPalette(page, "carmen");
      await expect(dialog.locator("[aria-live=polite]")).toHaveText(/^\d+ resultados?$/);
      await expect(pendingOption(dialog, "Carmen Reyes")).toContainText("Te toca aprobar");
      await expectNoWcagViolations(page, "cmdk pendientes lista (light)");

      await openRequestView(page, dialog, input, "Carmen Reyes");
      await expect(dialog).toContainText("Sobre Carmen Reyes");
      // The palette runs four actions; delegating stays on the request's page.
      for (const name of ["Aprobar", "Devolver", "Rechazar", "Comentar"]) await expect(dialog.getByRole("button", { name, exact: true })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Delegar" })).toHaveCount(0);
      await expect(dialog).toContainText("Delegar, reenviar y cancelar están en la página de la solicitud.");
      await expectNoWcagViolations(page, "cmdk pendientes solicitud (light)");

      await openApproval(page, dialog);
      await expectNoWcagViolations(page, "cmdk pendientes confirmar (light)");
      // Esc steps back to the request, to the button that opened the confirmation; the palette stays open.
      await page.keyboard.press("Escape");
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Aprobar", exact: true })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(dialog.getByRole("textbox", { name: "Comentario (opcional)" })).toBeFocused();
      await page.keyboard.type("Todo en orden.");
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("button", { name: "Aprobar", exact: true })).toBeFocused();
      await page.keyboard.press("Enter");

      // The result is announced (the toast's polite region), the palette closes and the focus is back on its button.
      await expect(page.locator("[data-toast]").filter({ hasText: "Aprobaste la solicitud." })).toBeVisible({ timeout: 15_000 });
      await expect(dialog).toBeHidden();
      await expect(opener).toBeFocused();

      // E left the approver's pending list, and its page says it was approved, with the comment.
      await page.keyboard.press("Control+k");
      await expect(dialog).toBeVisible();
      await page.keyboard.type("carmen");
      await expect(dialog.getByRole("group", { name: "Mis pendientes" })).toContainText("Ninguna solicitud coincide.");
      await closeFromSearch(page, dialog);
      await openProtected(page, `/inbox/${inbox.e}`);
      await expect(page.getByRole("main")).toContainText("Aprobada");
      await expect(page.getByRole("region", { name: "Historial" })).toContainText("Todo en orden.");
      expect(aprobador.problems()).toEqual([]);
    } finally {
      await aprobador.done();
    }
  });

  test("si el paso dejó de ser suyo, la confirmación muestra el error del motor y no cierra", async ({ browser }) => {
    test.setTimeout(120_000);
    const { inbox } = e2eAccounts();
    const aprobador = await signedIn(browser, "aprobador");
    try {
      const { page, context } = aprobador;
      await openProtected(page, "/dashboard");
      const { dialog, input } = await openPalette(page, "natalia");
      await openRequestView(page, dialog, input, "Natalia Jiménez");
      await openApproval(page, dialog);

      // Meanwhile, in another tab, she delegates F to Sofía Méndez from the request's page.
      const other = await context.newPage();
      await openProtected(other, `/inbox/${inbox.f}`);
      await other.getByRole("main").getByRole("button", { name: "Delegar", exact: true }).focus();
      await other.keyboard.press("Enter");
      const delegate = other.getByRole("dialog");
      await delegate.getByRole("combobox").focus();
      await other.keyboard.type("Sofía");
      await expect(delegate.getByRole("option").first()).toHaveText(/Sofía Méndez/);
      await other.keyboard.press("ArrowDown");
      await other.keyboard.press("Enter");
      await delegate.getByRole("button", { name: "Delegar", exact: true }).focus();
      await other.keyboard.press("Enter");
      await expect(other.locator("[data-toast]").filter({ hasText: "Delegaste tu paso." })).toBeVisible({ timeout: 15_000 });
      await other.close();

      // Back in the palette, the approval is refused by the engine: an alert with the request id, no toast, still open.
      await page.bringToFront();
      const submit = dialog.getByRole("button", { name: "Aprobar", exact: true });
      await submit.focus();
      await expect(submit).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(dialog.getByRole("alert")).toHaveText(/^Esta solicitud no espera una acción tuya\. Código: \S+$/, { timeout: 15_000 });
      await expect(dialog).toBeVisible();
      await expect(submit).toBeFocused();
      // Checked once the action is over (the focus is back on the button): no toast was shown.
      await expect(page.locator("[data-toast]")).toHaveCount(0);
      await expectNoWcagViolations(page, "cmdk pendientes error (light)");
      await setTheme(page, "dark");
      await expectNoWcagViolations(page, "cmdk pendientes error (dark)");
      await page.screenshot({ path: path.join(artifactsDir(), "captures", "paleta", "paleta-error-1280-oscuro.png") });
      await setTheme(page, "light");

      // Going back shows what holds now: the list was read again and F offers her nothing.
      await page.keyboard.press("Escape");
      await expect(dialog).toContainText("Esta solicitud no espera una acción tuya.");
      await expect(dialog.getByRole("button", { name: "Aprobar", exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("heading", { level: 3, name: "[E2E] Revisión de prueba" })).toBeFocused();
      expect(aprobador.problems()).toEqual([]);
    } finally {
      await aprobador.done();
    }
  });

  test("quien inició la solicitud solo comenta desde ⌘K; lo demás, en su página", async ({ browser }) => {
    test.setTimeout(60_000);
    const { inbox } = e2eAccounts();
    const empleada = await signedIn(browser, "empleada");
    try {
      const { page } = empleada;
      await openProtected(page, "/dashboard");
      const { dialog, input } = await openPalette(page, "ricardo");
      await expect(pendingOption(dialog, "Ricardo Flores")).toContainText("La iniciaste");
      await openRequestView(page, dialog, input, "Ricardo Flores");
      await expect(dialog.getByRole("button", { name: "Comentar", exact: true })).toBeVisible();
      for (const name of ["Aprobar", "Devolver", "Rechazar", "Delegar", "Reenviar", "Cancelar la solicitud"]) {
        await expect(dialog.getByRole("button", { name, exact: true })).toHaveCount(0);
      }
      await expect(dialog).toContainText("Delegar, reenviar y cancelar están en la página de la solicitud.");
      // An empty comment is not sent: the field says so and keeps the focus.
      await dialog.getByRole("button", { name: "Comentar", exact: true }).focus();
      await page.keyboard.press("Enter");
      await expect(dialog.getByRole("textbox", { name: /Comentario/ })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("button", { name: "Comentar", exact: true })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(dialog.getByRole("alert")).toHaveText("Escribe un comentario.");
      await expect(dialog.getByRole("textbox", { name: /Comentario/ })).toBeFocused();
      // Back to the request, then its page: the link closes the palette and opens it.
      await page.keyboard.press("Escape");
      const link = dialog.getByRole("link", { name: "Abrir la solicitud" });
      await link.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(new RegExp(`/inbox/${inbox.d}$`));
      await expect(dialog).toBeHidden();
      expect(empleada.problems()).toEqual([]);
    } finally {
      await empleada.done();
    }
  });

  test("capturas de la paleta a 360, 768 y 1280 px, en claro y oscuro, con movimiento reducido", async ({ browser }) => {
    test.setTimeout(180_000);
    const aprobador = await signedIn(browser, "aprobador");
    try {
      const { page } = aprobador;
      await page.emulateMedia({ reducedMotion: "reduce" });
      const shot = (name: string, width: number, theme: (typeof THEMES)[number]) =>
        page.screenshot({ path: path.join(artifactsDir(), "captures", "paleta", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`) });
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await setTheme(page, "light");
        await openProtected(page, "/dashboard");
        const { dialog, input } = await openPalette(page, "ricardo");
        await expect(pendingOption(dialog, "Ricardo Flores")).toBeVisible();
        const views: [string, () => Promise<void>][] = [
          ["paleta-lista", async () => {}],
          ["paleta-solicitud", () => openRequestView(page, dialog, input, "Ricardo Flores")],
          ["paleta-confirmar", () => openApproval(page, dialog)],
        ];
        for (const [name, enter] of views) {
          await enter();
          const layout = await layoutProblems(page);
          expect(layout.horizontalScroll, `${name}: horizontal scroll at ${width} px`).toBe(0);
          // 9c: every control of the view is at least 44 px tall.
          for (const control of await dialog.getByRole("button").all()) {
            expect((await control.boundingBox())?.height ?? 0, `${name}: a button under 44 px at ${width} px`).toBeGreaterThanOrEqual(44);
          }
          await expect.poll(() => runningAnimations(page), { message: `${name}: animations with reduced motion` }).toBe(0);
          for (const theme of THEMES) {
            await setTheme(page, theme);
            await expectNoWcagViolations(page, `${name} ${width}px (${theme})`);
            await shot(name, width, theme);
          }
          await setTheme(page, "light");
        }
        // Esc steps back through the views; the last one closes the palette. Nothing was confirmed: D stays pending.
        await page.keyboard.press("Escape");
        await expect(dialog.getByRole("button", { name: "Aprobar", exact: true })).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(input).toBeFocused();
        await expect(input).toHaveValue("ricardo");
        await closeFromSearch(page, dialog);
      }
      expect(aprobador.problems()).toEqual([]);
    } finally {
      await aprobador.done();
    }
  });
});
