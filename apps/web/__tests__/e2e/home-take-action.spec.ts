// D59 (Phase 10, PR 6b): the Home's «Tomar acción», end to end, grouped by
// request type (the user's decision of 2026-12-01). The setup
// (scripts/e2e-accounts.mjs, E2E_HOME) starts seven requests of two workflows
// as the employee account, each reaching the manager (Pedro Sánchez) an hour
// after the one before: four of `ec_job_information`, which the registry
// names «Cambios de puesto», and three of a type it does not know, named by
// its workflow. The employee, who started them, sees no action of anyone
// else's on her Home. The manager sees the two groups closed, in the order of
// their oldest request; he opens them with the keyboard, approves the oldest
// with the keyboard (the count goes down, the focus goes to the next one, and
// only then the toast), rejects with the mouse and a comment, empties the
// first group (it is gone and the focus goes to the next group), and gets the
// engine's error, with its code, on one the employee cancelled in another
// tab. «Ver todas» of a group opens the inbox filtered by its type. axe,
// reduced motion, 44 px controls and the screenshots at 360, 768 and 1280 px
// in both themes; reflow at 640 px and text at 200 % at 1280 px. The tests
// run in order and use up the requests: the setup starts them again on every
// run.
import path from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, textAt200, watchPage, type LayoutReport } from "./support/pages";

const CHANGE = "[e2e] Cambio de puesto";
const TIME_OFF = "[e2e] Solicitud de ausencia";
const JOBS = "Cambios de puesto";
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
/** Phase 11, PR 0: a request's heading in the card, with its person. */
const heading = (n: number) => `${REQUESTS[n][0]}, sobre ${REQUESTS[n][1]}`;
/** Phase 11, PR 0: a group's name says what it counts. */
const counted = (label: string, n: number) => `${label}, ${n === 1 ? "1 solicitud" : `${n} solicitudes`}`;

async function signedIn(browser: Browser, person: "empleada" | "jefe") {
  const context = await browser.newContext({ storageState: storageStatePath(person) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

const card = (page: Page) => page.getByRole("region", { name: "Tomar acción" });
/** A group's button: its label and count. */
const group = (page: Page, label: string) => card(page).getByRole("button", { name: new RegExp(`^${label.replace(/[[\]]/g, "\\$&")}, (1 solicitud|([02-9]|\\d{2,}) solicitudes)$`) });
/** The requests the card shows (those of the open groups), each one's heading, in order. */
const shown = (page: Page) => card(page).locator("li li:visible h4");
const item = (page: Page, n: number) => card(page).locator("li li").filter({ hasText: about(n) });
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

/** Opens a group with the keyboard: its button takes the focus and Enter expands it. */
async function openGroup(page: Page, label: string) {
  const button = group(page, label);
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(`#${await button.getAttribute("aria-controls")}`)).toBeVisible();
}

async function openDialog(page: Page, action: "Aprobar" | "Rechazar", n: number): Promise<Locator> {
  // Phase 11, PR 0: the visible word, then the request, in the button's name: «Aprobar: [e2e] …, sobre …», as in the inbox.
  await item(page, n).getByRole("button", { name: new RegExp(`^${action}: `) }).click();
  const dialog = page.getByRole("dialog", { name: `${action} la solicitud` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Comentario (opcional)" })).toBeFocused();
  return dialog;
}

async function approve(page: Page, n: number) {
  const dialog = await openDialog(page, "Aprobar", n);
  await dialog.getByRole("button", { name: "Aprobar", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(item(page, n)).toHaveCount(0);
}

test.describe.serial("Tomar acción en el Home, por tipo de solicitud (D59, PR 6b)", () => {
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

  test("el jefe ve un grupo por tipo, cerrado y en orden, y los abre con el teclado: axe, movimiento reducido, 44 px y capturas", async ({ browser }) => {
    test.setTimeout(240_000);
    const jefe = await signedIn(browser, "jefe");
    try {
      const { page } = jefe;
      await page.emulateMedia({ reducedMotion: "reduce" });
      const shot = (name: string, width: number, theme: (typeof THEMES)[number]) =>
        captureFullPage(page, path.join(artifactsDir(), "captures", "tomar-accion", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`));
      const scan = async (name: string, width: number) => {
        expect((await layoutProblems(page)).horizontalScroll, `${name}: horizontal scroll at ${width} px`).toBe(0);
        for (const control of await card(page).getByRole("button").all()) {
          if (!(await control.isVisible())) continue;
          expect((await control.boundingBox())?.height ?? 0, `${name}: a button under 44 px at ${width} px`).toBeGreaterThanOrEqual(44);
        }
        await expect.poll(() => runningAnimations(page), { message: `${name}: animations with reduced motion` }).toBe(0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `inicio tomar-accion ${name} ${width}px (${theme})`);
          await shot(name, width, theme);
        }
        await setTheme(page, "light");
      };
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await setTheme(page, "light");
        await openProtected(page, "/dashboard");
        await expect(card(page)).toContainText("7 solicitudes por aprobar");
        // One group per type, in the order of its oldest request; the registry names one, the other keeps its workflow's name.
        await expect(card(page).getByRole("button", { expanded: false })).toHaveText([counted(JOBS, 4), counted(TIME_OFF, 3)]);
        await expect(card(page)).toContainText("Empleados");
        await expect(shown(page)).toHaveCount(0);
        await scan("cerrada", width);

        await openGroup(page, JOBS);
        await openGroup(page, TIME_OFF);
        await expect(shown(page)).toHaveText([0, 2, 4, 6, 1, 3, 5].map(heading));
        await expect(item(page, 0)).toContainText(CHANGE);
        await expect(item(page, 1)).toContainText(TIME_OFF);
        await expect(item(page, 0)).toContainText(/Solicitó Gabriela Morales · Paso 1 · Recibida el \d{1,2} \S+ \d{4}, /);
        await scan("abierta", width);

        // The confirmation, which nobody sends here: «Volver» closes it and the focus goes back to its button.
        const dialog = await openDialog(page, "Aprobar", 0);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `inicio tomar-accion confirmar ${width}px (${theme})`);
          await shot("confirmar", width, theme);
        }
        await setTheme(page, "light");
        await dialog.getByRole("button", { name: "Volver" }).click();
        await expect(dialog).toBeHidden();
        await expect(item(page, 0).getByRole("button", { name: /^Aprobar ?:/ })).toBeFocused();
        // Enter on a group's button closes it again.
        await group(page, JOBS).focus();
        await page.keyboard.press("Enter");
        await expect(group(page, JOBS)).toHaveAttribute("aria-expanded", "false");
        await expect(item(page, 0)).toBeHidden();
      }
      expect(jefe.problems()).toEqual([]);
    } finally {
      await jefe.done();
    }
  });

  test("reflow a 640 px y texto al 200 % a 1280 px, con los grupos abiertos", async ({ browser }) => {
    const jefe = await signedIn(browser, "jefe");
    try {
      const { page } = jefe;
      await page.setViewportSize({ width: 640, height: 800 });
      await openProtected(page, "/dashboard");
      await openGroup(page, JOBS);
      await openGroup(page, TIME_OFF);
      expectWhole(await layoutProblems(page), "Tomar acción at 640 px");
      await captureFullPage(page, path.join(artifactsDir(), "captures", "zoom", "jefe-inicio-640.png"));

      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, "/dashboard");
      await openGroup(page, JOBS);
      await openGroup(page, TIME_OFF);
      const before = await layoutProblems(page);
      await textAt200(page);
      expectWhole(await layoutProblems(page), "Tomar acción at 1280 px with text at 200 %", before);
      await captureFullPage(page, path.join(artifactsDir(), "captures", "zoom", "jefe-inicio-1280-texto-200.png"));
      expect(jefe.problems()).toEqual([]);
    } finally {
      await jefe.done();
    }
  });

  test("aprueba con el teclado: el conteo del grupo baja, el foco pasa a la siguiente y después el aviso", async ({ browser }) => {
    const { home } = e2eAccounts();
    const jefe = await signedIn(browser, "jefe");
    try {
      const { page } = jefe;
      await openProtected(page, "/dashboard");
      await openGroup(page, JOBS);
      const approveButton = item(page, 0).getByRole("button", { name: /^Aprobar ?:/ });
      await approveButton.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Aprobar la solicitud" });
      await expect(dialog.getByRole("textbox", { name: "Comentario (opcional)" })).toBeFocused();
      await page.keyboard.type("Todo en orden.");
      await page.keyboard.press("Tab");
      await expect(dialog.getByRole("button", { name: "Aprobar", exact: true })).toBeFocused();
      await page.keyboard.press("Enter");

      await expect(toast(page, "Aprobaste la solicitud.")).toBeVisible();
      await expect(dialog).toBeHidden();
      // The list had already changed: the oldest left, the group counts one fewer, and the focus is on the next one.
      await expect(group(page, JOBS)).toHaveText(counted(JOBS, 3));
      await expect(card(page)).toContainText("6 solicitudes por aprobar");
      await expect(shown(page)).toHaveText([2, 4, 6].map(heading));
      await expect(item(page, 2).getByRole("heading", { level: 4 })).toBeFocused();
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
      await group(page, TIME_OFF).click();
      const dialog = await openDialog(page, "Rechazar", 1);
      await expect(dialog).toContainText(`${TIME_OFF} · ${about(1)}`);
      await dialog.getByRole("textbox", { name: "Comentario (opcional)" }).fill("Falta el soporte.");
      await dialog.getByRole("button", { name: "Rechazar", exact: true }).click();

      await expect(toast(page, "Rechazaste la solicitud.")).toBeVisible();
      await expect(group(page, TIME_OFF)).toHaveText(counted(TIME_OFF, 2));
      await expect(card(page)).toContainText("5 solicitudes por aprobar");
      await expect(item(page, 3).getByRole("heading", { level: 4 })).toBeFocused();

      await openProtected(page, `/inbox/${home[1]}`);
      await expect(page.getByRole("main")).toContainText("Rechazada");
      await expect(page.getByRole("region", { name: "Historial" })).toContainText("Falta el soporte.");
      expect(jefe.problems()).toEqual([]);
    } finally {
      await jefe.done();
    }
  });

  test("al vaciarse un grupo desaparece y el foco pasa al siguiente grupo", async ({ browser }) => {
    const jefe = await signedIn(browser, "jefe");
    try {
      const { page } = jefe;
      await openProtected(page, "/dashboard");
      await openGroup(page, JOBS);
      await approve(page, 2);
      await approve(page, 4);
      await expect(group(page, JOBS)).toHaveText(counted(JOBS, 1));
      await approve(page, 6);
      await expect(group(page, JOBS)).toHaveCount(0);
      await expect(card(page).getByRole("button", { expanded: false })).toHaveText([counted(TIME_OFF, 2)]);
      await expect(group(page, TIME_OFF)).toBeFocused();
      await expect(card(page)).toContainText("2 solicitudes por aprobar");
      await expectNoWcagViolations(page, "inicio tomar-accion grupo vacio (light)");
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
      await openGroup(page, TIME_OFF);
      const dialog = await openDialog(page, "Aprobar", 3);

      // Meanwhile, in her own session, the employee cancels it.
      await openProtected(empleada.page, `/inbox/${home[3]}`);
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
      await expect(shown(page)).toHaveText([3, 5].map(heading));
      await expect(group(page, TIME_OFF)).toHaveText(counted(TIME_OFF, 2));
      expect(jefe.problems()).toEqual([]);
      expect(empleada.problems()).toEqual([]);
    } finally {
      await Promise.all([jefe.done(), empleada.done()]);
    }
  });

  test("«Ver detalle» abre la solicitud; «Ver todas» de un grupo, Mis pendientes filtrado por su tipo; el filtro inválido no muestra nada", async ({ browser }) => {
    const { home } = e2eAccounts();
    const jefe = await signedIn(browser, "jefe");
    try {
      const { page } = jefe;
      await openProtected(page, "/dashboard");
      await openGroup(page, TIME_OFF);
      await item(page, 5).getByRole("link", { name: new RegExp(`^Ver detalle: \\[e2e\\] Solicitud de ausencia, sobre ${REQUESTS[5][1]}$`) }).click();
      await page.waitForURL((url) => url.pathname === `/inbox/${home[5]}`);
      await expect(page.getByRole("main")).toContainText(about(5));

      await openProtected(page, "/dashboard");
      await openGroup(page, TIME_OFF);
      await card(page).getByRole("link", { name: `Ver todas las solicitudes de ${TIME_OFF} en Mis pendientes` }).click();
      await page.waitForURL((url) => url.pathname === "/inbox" && url.searchParams.get("type") === "e2e_time_off");
      const main = page.getByRole("main");
      await expect(main).toContainText(`Filtrado por tipo: ${TIME_OFF}`);
      await expect(main.getByRole("row").filter({ hasText: about(5) })).toContainText("Te toca aprobar");
      await expect(main.getByRole("row").filter({ hasText: CHANGE })).toHaveCount(0);
      await expectNoWcagViolations(page, "mis-pendientes filtrado (light)");
      // «Quitar filtro» is a full load (D59: the client router hangs on this move): a mark left in the window is gone after it.
      await page.evaluate(() => Object.assign(window, { sinRecarga: true }));
      await main.getByRole("link", { name: "Quitar filtro" }).click();
      await page.waitForURL((url) => url.pathname === "/inbox" && !url.searchParams.has("type"));
      await expect(page.getByRole("table", { name: "Solicitudes pendientes", exact: true })).toBeVisible();
      await expect(main.getByRole("row").filter({ hasText: about(5) })).toContainText("Te toca aprobar");
      await expect(main).not.toContainText("Filtrado por tipo");
      expect(await page.evaluate(() => "sinRecarga" in window)).toBe(false);

      await page.goto(`/inbox?type=${encodeURIComponent("<script>")}`);
      await expect(page.locator("main h1")).toBeVisible();
      await expect(page.getByRole("main")).toContainText("Ese tipo de solicitud no es válido.");
      await expect(page.getByRole("main")).toContainText("No tienes solicitudes pendientes de ese tipo.");
      expect(jefe.problems()).toEqual([]);
    } finally {
      await jefe.done();
    }
  });
});
