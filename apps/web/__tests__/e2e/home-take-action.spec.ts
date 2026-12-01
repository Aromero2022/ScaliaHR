// D59 (Phase 10, PR 6b): the Home's «Tomar acción», end to end. The setup
// (scripts/e2e-accounts.mjs, E2E_HOME) starts seven requests of two workflows
// as the employee account, each reaching the manager (Pedro Sánchez) an hour
// after the one before. The employee, who started them, sees no action of
// anyone else's on her Home. The manager sees the five waiting longest with
// the total; he approves the oldest with the keyboard (the focus goes to the
// next one, and only then the toast), rejects the next with the mouse and a
// comment, and gets the engine's error, with its code, on one the employee
// cancelled in another tab: it stays in the dialog and the request stays.
// axe, reduced motion, 44 px controls and the screenshots at 360, 768 and
// 1280 px in both themes; reflow at 640 px and text at 200 % at 1280 px. The
// tests run in order and use up the requests: the setup starts them again on
// every run.
import path from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, watchPage, type LayoutReport } from "./support/pages";

const CHANGE = "[e2e] Cambio de puesto";
const TIME_OFF = "[e2e] Solicitud de ausencia";
/** The manager's requests, the one waiting longest first: [workflow, the person it is about]. */
const REQUESTS = [
  [CHANGE, "Elena Martínez"],
  [TIME_OFF, "Carlos Ruiz"],
  [CHANGE, "María López"],
  [TIME_OFF, "Diego Herrera"],
  [CHANGE, "Lucía Flores"],
  [TIME_OFF, "Fernando Ruiz"],
  [CHANGE, "Alejandro Méndez"],
] as const;
const about = (n: number) => `Sobre ${REQUESTS[n][1]}`;

async function signedIn(browser: Browser, person: "empleada" | "jefe") {
  const context = await browser.newContext({ storageState: storageStatePath(person) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

const card = (page: Page) => page.getByRole("region", { name: "Tomar acción" });
/** The card's requests, each one's «Sobre …» line, in the order shown. */
const shown = (page: Page) => card(page).locator("li").getByText(/^Sobre /);
const item = (page: Page, n: number) => card(page).locator("li").filter({ hasText: about(n) });
const toast = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });

/** No animation runs while reduced motion is asked for. */
async function runningAnimations(page: Page): Promise<number> {
  return page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length);
}

function expectWhole(report: LayoutReport, where: string, before?: LayoutReport) {
  expect(report.horizontalScroll, `${where}: horizontal scroll`).toBe(0);
  expect(report.overlaps, `${where}: overlapping text or controls`).toEqual([]);
  expect(report.offscreen, `${where}: text off the left edge`).toEqual([]);
  expect(report.unreachable, `${where}: text of a fixed or sticky bar outside the window`).toEqual([]);
  expect(report.clipped.filter((c) => !before?.clipped.includes(c)), `${where}: text cut only at 200 %`).toEqual([]);
  expect(report.spilled.filter((c) => !before?.spilled.includes(c)), `${where}: text wider than its box`).toEqual([]);
}

async function openDialog(page: Page, action: "Aprobar" | "Rechazar", n: number): Promise<Locator> {
  // The visible word, then the request (visually hidden): «Aprobar : [e2e] …, sobre …», as in the inbox.
  await item(page, n).getByRole("button", { name: new RegExp(`^${action} ?:`) }).click();
  const dialog = page.getByRole("dialog", { name: `${action} la solicitud` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Comentario (opcional)" })).toBeFocused();
  return dialog;
}

test.describe.serial("Tomar acción en el Home (D59, PR 6b)", () => {
  test("la empleada no ve acciones ajenas: su tarjeta está vacía aunque inició todas", async ({ browser }) => {
    const empleada = await signedIn(browser, "empleada");
    try {
      const { page } = empleada;
      await openProtected(page, "/dashboard");
      await expect(card(page)).toContainText("No tienes solicitudes por aprobar.");
      await expect(card(page).getByRole("button")).toHaveCount(0);
      await expect(card(page).getByRole("link")).toHaveCount(0);
      await expectNoWcagViolations(page, "inicio tomar-accion vacia (light)");
      expect(empleada.problems()).toEqual([]);
    } finally {
      await empleada.done();
    }
  });

  test("el jefe ve las cinco que esperan más, con el total: axe, movimiento reducido, 44 px y capturas", async ({ browser }) => {
    test.setTimeout(240_000);
    const jefe = await signedIn(browser, "jefe");
    try {
      const { page } = jefe;
      await page.emulateMedia({ reducedMotion: "reduce" });
      const shot = (name: string, width: number, theme: (typeof THEMES)[number]) =>
        captureFullPage(page, path.join(artifactsDir(), "captures", "tomar-accion", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`));
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await setTheme(page, "light");
        await openProtected(page, "/dashboard");
        await expect(card(page)).toContainText("7 solicitudes por aprobar");
        await expect(shown(page)).toHaveText([0, 1, 2, 3, 4].map(about));
        await expect(item(page, 0)).toContainText(CHANGE);
        await expect(item(page, 1)).toContainText(TIME_OFF);
        await expect(item(page, 0)).toContainText(/Solicitó Gabriela Morales · Paso 1 · Recibida el \d{1,2} \w+ \d{4}, /);
        expect((await layoutProblems(page)).horizontalScroll, `horizontal scroll at ${width} px`).toBe(0);
        for (const control of await card(page).getByRole("button").all()) {
          expect((await control.boundingBox())?.height ?? 0, `a button under 44 px at ${width} px`).toBeGreaterThanOrEqual(44);
        }
        await expect.poll(() => runningAnimations(page), { message: "animations with reduced motion" }).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `inicio tomar-accion ${width}px (${theme})`);
          await shot("inicio", width, theme);
        }
        // The confirmation, which nobody sends here: «Volver» closes it and the focus goes back to its button.
        await setTheme(page, "light");
        const dialog = await openDialog(page, "Aprobar", 0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `inicio tomar-accion confirmar ${width}px (${theme})`);
          await shot("confirmar", width, theme);
        }
        await dialog.getByRole("button", { name: "Volver" }).click();
        await expect(dialog).toBeHidden();
        await expect(item(page, 0).getByRole("button", { name: /^Aprobar ?:/ })).toBeFocused();
      }
      expect(jefe.problems()).toEqual([]);
    } finally {
      await jefe.done();
    }
  });

  test("reflow a 640 px y texto al 200 % a 1280 px", async ({ browser }) => {
    const jefe = await signedIn(browser, "jefe");
    try {
      const { page } = jefe;
      await page.setViewportSize({ width: 640, height: 800 });
      await openProtected(page, "/dashboard");
      await expect(shown(page)).toHaveCount(5);
      expectWhole(await layoutProblems(page), "Tomar acción at 640 px");
      await captureFullPage(page, path.join(artifactsDir(), "captures", "zoom", "jefe-inicio-640.png"));

      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, "/dashboard");
      await expect(shown(page)).toHaveCount(5);
      const before = await layoutProblems(page);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "200%";
      });
      expect(await page.evaluate(() => getComputedStyle(document.body).fontSize), "body text doubles").toBe("32px");
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expectWhole(await layoutProblems(page), "Tomar acción at 1280 px with text at 200 %", before);
      await captureFullPage(page, path.join(artifactsDir(), "captures", "zoom", "jefe-inicio-1280-texto-200.png"));
      expect(jefe.problems()).toEqual([]);
    } finally {
      await jefe.done();
    }
  });

  test("aprueba con el teclado: la solicitud sale, la sexta entra, el foco pasa a la siguiente y después el aviso", async ({ browser }) => {
    const { home } = e2eAccounts();
    const jefe = await signedIn(browser, "jefe");
    try {
      const { page } = jefe;
      await openProtected(page, "/dashboard");
      const approve = item(page, 0).getByRole("button", { name: /^Aprobar ?:/ });
      await approve.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Aprobar la solicitud" });
      await expect(dialog.getByRole("textbox", { name: "Comentario (opcional)" })).toBeFocused();
      await page.keyboard.type("Todo en orden.");
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("button", { name: "Aprobar", exact: true })).toBeFocused();
      await page.keyboard.press("Enter");

      await expect(toast(page, "Aprobaste la solicitud.")).toBeVisible();
      await expect(dialog).toBeHidden();
      // The list had already changed: the oldest left, the sixth took a place, and the focus is on the next one.
      await expect(shown(page)).toHaveText([1, 2, 3, 4, 5].map(about));
      await expect(card(page)).toContainText("6 solicitudes por aprobar");
      await expect(item(page, 1).getByRole("heading", { level: 3 })).toBeFocused();
      await expectNoWcagViolations(page, "inicio tomar-accion tras aprobar (light)");

      await openProtected(page, `/inbox/${home[0]}`);
      await expect(page.getByRole("main")).toContainText("Aprobada");
      await expect(page.getByRole("region", { name: "Historial" })).toContainText("Todo en orden.");
      expect(jefe.problems()).toEqual([]);
    } finally {
      await jefe.done();
    }
  });

  test("rechaza con el ratón y un comentario: la solicitud queda rechazada con él", async ({ browser }) => {
    const { home } = e2eAccounts();
    const jefe = await signedIn(browser, "jefe");
    try {
      const { page } = jefe;
      await openProtected(page, "/dashboard");
      const dialog = await openDialog(page, "Rechazar", 1);
      await expect(dialog).toContainText(`${TIME_OFF} · ${about(1)}`);
      await dialog.getByRole("textbox", { name: "Comentario (opcional)" }).fill("Falta el soporte.");
      await dialog.getByRole("button", { name: "Rechazar", exact: true }).click();

      await expect(toast(page, "Rechazaste la solicitud.")).toBeVisible();
      await expect(shown(page)).toHaveText([2, 3, 4, 5, 6].map(about));
      await expect(card(page)).toContainText("5 solicitudes por aprobar");
      await expect(item(page, 2).getByRole("heading", { level: 3 })).toBeFocused();

      await openProtected(page, `/inbox/${home[1]}`);
      await expect(page.getByRole("main")).toContainText("Rechazada");
      await expect(page.getByRole("region", { name: "Historial" })).toContainText("Falta el soporte.");
      expect(jefe.problems()).toEqual([]);
    } finally {
      await jefe.done();
    }
  });

  test("si la solicitud ya no espera su acción, el error del motor queda en el diálogo con su código y la solicitud se queda", async ({ browser }) => {
    const { home } = e2eAccounts();
    const jefe = await signedIn(browser, "jefe");
    const empleada = await signedIn(browser, "empleada");
    try {
      const { page } = jefe;
      await openProtected(page, "/dashboard");
      const dialog = await openDialog(page, "Aprobar", 2);

      // Meanwhile, in her own session, the employee cancels it.
      await openProtected(empleada.page, `/inbox/${home[2]}`);
      await empleada.page.getByRole("button", { name: "Cancelar la solicitud" }).click();
      const cancel = empleada.page.getByRole("dialog", { name: "Cancelar la solicitud" });
      await cancel.getByRole("button", { name: "Cancelar la solicitud" }).click();
      await expect(toast(empleada.page, "Cancelaste la solicitud.")).toBeVisible();

      await dialog.getByRole("button", { name: "Aprobar", exact: true }).click();
      await expect(dialog.getByRole("alert")).toContainText(/Código: \S+/);
      await expect(dialog.getByRole("button", { name: "Aprobar", exact: true })).toBeFocused();
      await expect(dialog).toBeVisible();
      await expect(toast(page, "Aprobaste la solicitud.")).toHaveCount(0);
      await expectNoWcagViolations(page, "inicio tomar-accion error (light)");
      await dialog.getByRole("button", { name: "Volver" }).click();
      await expect(shown(page)).toHaveText([2, 3, 4, 5, 6].map(about));
      expect(jefe.problems()).toEqual([]);
      expect(empleada.problems()).toEqual([]);
    } finally {
      await Promise.all([jefe.done(), empleada.done()]);
    }
  });

  test("«Ver detalle» abre la solicitud y «Ver todas», Mis pendientes", async ({ browser }) => {
    const { home } = e2eAccounts();
    const jefe = await signedIn(browser, "jefe");
    try {
      const { page } = jefe;
      await openProtected(page, "/dashboard");
      await item(page, 3).getByRole("link", { name: new RegExp(`^Ver detalle ?: \\[e2e\\] Solicitud de ausencia, sobre ${REQUESTS[3][1]}$`) }).click();
      await page.waitForURL((url) => url.pathname === `/inbox/${home[3]}`);
      await expect(page.getByRole("main")).toContainText(about(3));
      await openProtected(page, "/dashboard");
      await card(page).getByRole("link", { name: "Ver todas tus solicitudes en Mis pendientes" }).click();
      await page.waitForURL((url) => url.pathname === "/inbox");
      await expect(page.getByRole("row").filter({ hasText: about(3) })).toContainText("Te toca aprobar");
      expect(jefe.problems()).toEqual([]);
    } finally {
      await jefe.done();
    }
  });
});
