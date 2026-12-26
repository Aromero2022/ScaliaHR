// D59 (Phase 10, PR 3): the inbox «Mis pendientes» end to end, as three
// people. The setup (scripts/e2e-accounts.mjs) starts four requests as the
// employee account, the way the first change flow will: no screen starts one
// yet. Here the employee finds them in her inbox; the approver (Laura Díaz)
// comments on A and approves it, and sends B back; the employee resubmits B;
// the approver delegates B to Sofía Méndez, who rejects it; the employee
// cancels C. D stays pending for the screenshots. Every action is opened and
// confirmed with the keyboard, and axe runs with each dialog open.
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { expectAccessibleLoading, expectLinksArrive } from "./support/nested-links";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

type Person = "empleada" | "aprobador" | "delegada";

async function signedIn(browser: Browser, person: Person): Promise<{ page: Page; done: () => Promise<void>; problems: () => string[] }> {
  const context = await browser.newContext({ storageState: storageStatePath(person) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/**
 * Opens an action's dialog with Enter on its button, writes the comment,
 * picks the delegate with the arrow keys, confirms with Enter, and waits for
 * the toast. Checks axe with the dialog open, and where the focus lands
 * afterwards (the opener may be gone from the new state): on the actions'
 * heading when some are left (`left`), and on the request's title, described by
 * its status, when none are (Phase 11, PR 0).
 */
async function act(page: Page, label: string, done: string, options: { comment?: string; delegateTo?: string; axe?: string; left?: boolean } = {}) {
  const opener = page.getByRole("main").getByRole("button", { name: label, exact: true });
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((d) => d.matches(":modal")), "the dialog is modal").toBe(true);
  if (options.axe) await expectNoWcagViolations(page, options.axe);
  if (options.delegateTo) {
    const search = dialog.getByRole("combobox");
    await search.focus();
    await page.keyboard.type(options.delegateTo.split(" ")[0]);
    // The settled results, with the person first: the arrow then picks exactly them.
    await expect(dialog.getByRole("option").first()).toHaveText(new RegExp(options.delegateTo));
    await page.keyboard.press("ArrowDown");
    await expect(search).toHaveAttribute("aria-activedescendant", /option-0$/);
    await page.keyboard.press("Enter");
    await expect(dialog.getByRole("button", { name: new RegExp(options.delegateTo) })).toBeFocused();
  }
  if (options.comment) {
    await dialog.getByRole("textbox").last().focus();
    await page.keyboard.type(options.comment);
  }
  await dialog.getByRole("button", { name: label, exact: true }).focus();
  await page.keyboard.press("Enter");
  // The toast comes once the page took the action's answer in (D59, PR 7: no action renders the page again); the first
  // action on a fresh server can still take more than 5 s in CI's containers.
  await expect(page.locator("[data-toast]").filter({ hasText: done })).toBeVisible({ timeout: 15_000 });
  await expect(dialog).toBeHidden();
  if (options.left) {
    await expect(page.getByRole("heading", { name: "Acciones" })).toBeFocused();
  } else {
    const title = page.getByRole("heading", { level: 1 });
    await expect(title).toBeFocused();
    await expect(title).toHaveAccessibleDescription(/^Estado: \S/);
  }
}

async function openRequest(page: Page, id: string) {
  await openProtected(page, `/inbox/${id}`);
}

test.describe("Mis pendientes (D59): flujo", () => {
  test("flujo completo: iniciar, comentar y aprobar, devolver y reenviar, delegar y rechazar, cancelar", async ({ browser }) => {
    const { inbox } = e2eAccounts();
    test.setTimeout(120_000);
    const empleada = await signedIn(browser, "empleada");
    const aprobador = await signedIn(browser, "aprobador");
    const delegada = await signedIn(browser, "delegada");
    try {
      // Iniciar: the four requests the employee started are in her inbox, as hers.
      await openProtected(empleada.page, "/inbox");
      const mine = empleada.page.getByRole("table", { name: "Solicitudes pendientes" });
      for (const name of ["Gabriela Morales", "Isabel Torres", "Miguel Vargas", "Ricardo Flores"]) {
        await expect(mine.getByRole("row").filter({ hasText: `Sobre ${name}` })).toContainText("La iniciaste");
      }

      // The approver sees them as theirs to approve; A: a comment, then the approval.
      await openProtected(aprobador.page, "/inbox");
      await expect(aprobador.page.getByRole("row").filter({ hasText: "Sobre Gabriela Morales" })).toContainText("Te toca aprobar");
      await openRequest(aprobador.page, inbox.a);
      await act(aprobador.page, "Comentar", "Tu comentario quedó en el historial.", { comment: "Revisé el comprobante.", axe: "inbox comentar (light)", left: true });
      await expect(aprobador.page.getByRole("region", { name: "Historial" })).toContainText("Revisé el comprobante.");
      await act(aprobador.page, "Aprobar", "Aprobaste la solicitud.", { axe: "inbox aprobar (light)" });
      await expect(aprobador.page.getByRole("main")).toContainText("Aprobada");
      await expect(aprobador.page.getByRole("heading", { level: 1 })).toHaveAccessibleDescription("Estado: Aprobada");
      await expect(aprobador.page.getByRole("main")).toContainText("Esta solicitud no espera una acción tuya.");

      // B: sent back to the employee, who resubmits it.
      await openRequest(aprobador.page, inbox.b);
      await act(aprobador.page, "Devolver", "Devolviste la solicitud a quien la inició.", { comment: "Falta un dato.", axe: "inbox devolver (light)" });
      await openRequest(empleada.page, inbox.b);
      await expect(empleada.page.getByRole("main")).toContainText("Devuelta");
      await act(empleada.page, "Reenviar", "Reenviaste la solicitud.", { comment: "Ya va el dato.", axe: "inbox reenviar (light)", left: true });
      await expect(empleada.page.getByRole("main")).toContainText("Pendiente");

      // B: delegated to Sofía Méndez, who rejects it.
      await openRequest(aprobador.page, inbox.b);
      await act(aprobador.page, "Delegar", "Delegaste tu paso.", { delegateTo: "Sofía Méndez", axe: "inbox delegar (light)" });
      await expect(aprobador.page.getByRole("main")).toContainText("Esta solicitud no espera una acción tuya.");
      await openProtected(delegada.page, "/inbox");
      await expect(delegada.page.getByRole("row").filter({ hasText: "Sobre Isabel Torres" })).toContainText("Te toca aprobar");
      await openRequest(delegada.page, inbox.b);
      await act(delegada.page, "Rechazar", "Rechazaste la solicitud.", { comment: "No procede.", axe: "inbox rechazar (light)" });
      await expect(delegada.page.getByRole("main")).toContainText("Rechazada");

      // C: cancelled by the employee; it leaves everyone's inbox.
      await openRequest(empleada.page, inbox.c);
      await act(empleada.page, "Cancelar la solicitud", "Cancelaste la solicitud.", { axe: "inbox cancelar (light)" });
      await expect(empleada.page.getByRole("main")).toContainText("Cancelada");
      await openProtected(aprobador.page, "/inbox");
      await expect(aprobador.page.getByRole("row").filter({ hasText: "Sobre Miguel Vargas" })).toHaveCount(0);
      await expect(aprobador.page.getByRole("row").filter({ hasText: "Sobre Ricardo Flores" })).toContainText("Te toca aprobar");

      // Someone the request is not about and who is not on it does not find it: the not-found page,
      // streamed after the shared loading.tsx (so with status 200), and nothing of the request.
      await delegada.page.goto(`/inbox/${inbox.d}`);
      expect(new URL(delegada.page.url()).pathname).toBe(`/inbox/${inbox.d}`);
      await expect(delegada.page.getByRole("heading", { name: "404" })).toBeVisible();
      await expect(delegada.page.getByText("Sobre Ricardo Flores")).toHaveCount(0);

      expect(empleada.problems()).toEqual([]);
      expect(aprobador.problems()).toEqual([]);
      expect(delegada.problems()).toEqual([]);
    } finally {
      await Promise.all([empleada.done(), aprobador.done(), delegada.done()]);
    }
  });
});

// Independent of the flow: D stays pending whatever happens to A, B and C.
test.describe("Mis pendientes (D59): capturas", () => {
  test("bandeja y detalle del aprobador: axe y capturas a 360, 768 y 1280 px", async ({ browser }) => {
    const { inbox } = e2eAccounts();
    const aprobador = await signedIn(browser, "aprobador");
    try {
      const { page } = aprobador;
      for (const [target, name] of [["/inbox", "mis-pendientes"], [`/inbox/${inbox.d}`, "solicitud"]] as const) {
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: HEIGHTS[width] });
          await setTheme(page, "light");
          await openProtected(page, target);
          const layout = await layoutProblems(page);
          expect(layout.horizontalScroll, `${name}: horizontal scroll at ${width} px`).toBe(0);
          expect(layout.unreachable, `${name}: navigation outside the window at ${width} px`).toEqual([]);
          for (const theme of THEMES) {
            await setTheme(page, theme);
            await expectNoWcagViolations(page, `aprobador/${name} ${width}px (${theme})`);
            await captureFullPage(page, path.join(artifactsDir(), "captures", "aprobador", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`));
          }
        }
      }
      // The approve dialog in dark mode, for the screenshots too.
      await setTheme(page, "dark");
      await page.getByRole("main").getByRole("button", { name: "Aprobar", exact: true }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("dialog")).toBeVisible();
      await expectNoWcagViolations(page, "aprobador/solicitud dialogo (dark)");
      await captureFullPage(page, path.join(artifactsDir(), "captures", "aprobador", "solicitud-dialogo-1280-oscuro.png"));
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toBeHidden();
      // The same dialog at 360 px in light, where it is most likely to overflow.
      await page.setViewportSize({ width: 360, height: HEIGHTS[360] });
      await setTheme(page, "light");
      await page.getByRole("main").getByRole("button", { name: "Aprobar", exact: true }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("dialog")).toBeVisible();
      await expectNoWcagViolations(page, "aprobador/solicitud dialogo 360px (light)");
      await captureFullPage(page, path.join(artifactsDir(), "captures", "aprobador", "solicitud-dialogo-360-claro.png"));
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toBeHidden();
      await expect(page.getByRole("main").getByRole("button", { name: "Aprobar", exact: true })).toBeFocused();
      expect(aprobador.problems()).toEqual([]);
    } finally {
      await aprobador.done();
    }
  });
});

// D62, D18 (Phase 11): support/nested-links.ts says why.
test.describe("Mis pendientes: de la bandeja a una solicitud y de vuelta", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("aprobador")), viewport: { width: 1280, height: 800 } });

  test("bandeja y solicitud: los enlaces llegan siempre, ida y vuelta, en una computadora lenta", async ({ browser, storageState }) => {
    await expectLinksArrive(browser, storageState, { list: "/inbox", detail: `/inbox/${e2eAccounts().inbox.d}` });
  });

  test("bandeja y solicitud: la pantalla de carga, con axe a 360 y 1280 px, en claro y oscuro", async ({ page }) => {
    await expectAccessibleLoading(page, { list: "/inbox", detail: `/inbox/${e2eAccounts().inbox.d}` }, "workflow_requests");
  });
});
