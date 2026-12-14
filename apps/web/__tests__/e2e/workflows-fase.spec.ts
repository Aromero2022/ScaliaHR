// D59 (Phase 10, PR 7): the phase end to end, on the local stack with its
// worker. The administrator configures a workflow in Admin Center (one step:
// the direct manager) and publishes it. The employee (Gabriela Morales)
// starts a request about themself: no screen starts one yet (the first
// change flow brings it), so it starts the way that flow will,
// workflow_start() with the employee's session claims
// (support/local-stack.ts, as the setup does). The employee's manager (Pedro
// Sánchez) gets the critical notice by email and push, and approves from the
// Home's «Tomar acción». The worker's relay hands each outbox row to the
// local adapters: email through Mailpit (each email found by its Message-ID,
// the row's id) and push through the local adapter (the row closes as sent).
// The employee's choice is kept: with «Solicitudes aprobadas» off by email
// and on by push, the approval's email closes as suppressed and its push is
// sent. A second request is sent back: that email carries its unsubscribe
// link, which the employee opens without a session and confirms; the next
// sent-back email is suppressed and the preferences page shows the choice.
// Resubmitted again, the manager rejects it from the Home, and that email
// does reach the employee. Every step with the keyboard, reduced motion on,
// axe on each screen, and reflow at 640 px plus text at 200 % at 1280 px on
// the screens people act on. The tests run in order and build on each other;
// the setup (scripts/e2e-accounts.mjs) removes the workflow, its requests and
// notices, and the accounts' choices, before and after the run.
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { registerSecret, storageStatePath } from "./support/env";
import { closedNotice, emailOf, outcome, startRequestAs, userEmail } from "./support/local-stack";
import { layoutProblems, openProtected, textAt200, watchPage, type LayoutReport } from "./support/pages";

const CODE = "e2e-fase";
const NAME = "Ajuste de horario (e2e)";
// D66 (PR 5f): a type of the closed list; no other e2e starts requests of it.
const TYPE = "ec_compensation";
/** The type's name in the registry (messages.workflowRequestTypes), which names its group in «Tomar acción». */
const TYPE_LABEL = "Cambios de compensación";
const ABOUT = "Sobre Gabriela Morales";
const EMPLEADA = "e0000000-0000-0000-0000-000000000011";
const JEFE = "e0000000-0000-0000-0000-000000000005";
/** The relay runs every 5 s and a delivery retries on its own: the worker gets this long per notice. */
const DELIVERY = { timeout: 45_000, intervals: [500, 1_000, 2_000] };

type Person = "admin" | "empleada" | "jefe";
async function signedIn(browser: Browser, person: Person) {
  const context = await browser.newContext({ storageState: storageStatePath(person), reducedMotion: "reduce" });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** Moves the focus with Tab until `target` has it (at most `limit` presses), as a person without a mouse does. */
async function tabTo(page: Page, target: Locator, limit = 12) {
  for (let i = 0; i < limit; i += 1) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

/** Focuses a control and presses Enter. */
async function press(page: Page, target: Locator) {
  await target.focus();
  await page.keyboard.press("Enter");
}

const toast = (page: Page, text: string) => expect(page.getByRole("status").filter({ hasText: text })).toBeVisible({ timeout: 15_000 });

/** No animation runs while reduced motion is asked for. */
async function expectNoAnimations(page: Page, where: string) {
  await expect
    .poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length), { message: `${where}: animations with reduced motion` })
    .toBe(0);
}

function expectWhole(report: LayoutReport, where: string, before?: LayoutReport) {
  expect(report.horizontalScroll, `${where}: horizontal scroll`).toBe(0);
  expect(report.overlaps, `${where}: overlapping text or controls`).toEqual([]);
  expect(report.offscreen, `${where}: text off the left edge`).toEqual([]);
  expect(report.unreachable, `${where}: text of a fixed or sticky bar outside the window`).toEqual([]);
  expect(report.clipped.filter((c) => !before?.clipped.includes(c)), `${where}: text cut only at 200 %`).toEqual([]);
  expect(report.spilled.filter((c) => !before?.spilled.includes(c)), `${where}: text wider than its box`).toEqual([]);
}

/** Reflow at 640 px (the CSS width of a 1280 px window at 200 % zoom) and text at 200 % (the root's font size, as zoom.spec.ts) at 1280 px, on the page as `open` leaves it. */
async function checkZoom(page: Page, where: string, open: () => Promise<void>) {
  await page.setViewportSize({ width: 640, height: 800 });
  await open();
  expectWhole(await layoutProblems(page), `${where} at 640 px`);
  await page.setViewportSize({ width: 1280, height: 800 });
  await open();
  const before = await layoutProblems(page);
  await textAt200(page);
  expectWhole(await layoutProblems(page), `${where} at 1280 px with text at 200 %`, before);
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "";
  });
}

/** The newest notice of a kind once the worker closed both rows; `count` is how many of that kind there must be by then. */
async function delivered(requestId: string, event: string, recipient: string, count: number) {
  let notice: Awaited<ReturnType<typeof closedNotice>> | null = null;
  await expect
    .poll(
      async () => {
        notice = await closedNotice(requestId, event, recipient).catch((error: unknown) => {
          // Only "not closed yet" means wait; any other error (the database, the query) fails the test as it is.
          if (error instanceof Error && error.message === "not closed yet") return null;
          throw error;
        });
        return notice?.count ?? 0;
      },
      { ...DELIVERY, message: `${event}: the worker closes the notice's email and push rows` },
    )
    .toBe(count);
  return notice!;
}

/** «Tomar acción» on the manager's Home: this workflow's group, named by the registry after its type. */
const card = (page: Page) => page.getByRole("region", { name: "Tomar acción" });
// Phase 11, PR 0: the group's name says what it counts.
const group = (page: Page, n: number) => card(page).getByRole("button", { name: `${TYPE_LABEL}, ${n === 1 ? "1 solicitud" : `${n} solicitudes`}`, exact: true });
const item = (page: Page) => card(page).locator("li li").filter({ hasText: ABOUT });

async function openHomeGroup(page: Page) {
  await openProtected(page, "/dashboard");
  const button = group(page, 1);
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await press(page, button);
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(item(page)).toBeVisible();
}

/** From the card, with the keyboard: the item's button, the dialog's comment, Tab to its submit, Enter. */
async function actFromHome(page: Page, action: "Aprobar" | "Rechazar", comment: string) {
  await press(page, item(page).getByRole("button", { name: new RegExp(`^${action}: `) }));
  const dialog = page.getByRole("dialog", { name: `${action} la solicitud` });
  await expect(dialog.getByRole("textbox", { name: "Comentario (opcional)" })).toBeFocused();
  await expectNoWcagViolations(page, `fase ${action.toLowerCase()} en el inicio (light)`);
  await page.keyboard.type(comment);
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: action, exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await toast(page, action === "Aprobar" ? "Aprobaste la solicitud." : "Rechazaste la solicitud.");
  await expect(dialog).toBeHidden();
  await expect(item(page)).toHaveCount(0);
}

/** On a request's page, with the keyboard: the action's button, the dialog's comment, Tab to its submit, Enter. */
async function actOnPage(page: Page, requestId: string, action: "Devolver" | "Reenviar", comment: string, done: string) {
  await openProtected(page, `/inbox/${requestId}`);
  await press(page, page.getByRole("main").getByRole("button", { name: action, exact: true }));
  const dialog = page.getByRole("dialog", { name: `${action} la solicitud` });
  await expect(dialog.getByRole("textbox", { name: "Comentario (opcional)" })).toBeFocused();
  await expectNoWcagViolations(page, `fase ${action.toLowerCase()} (light)`);
  await page.keyboard.type(comment);
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: action, exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await toast(page, done);
  await expect(dialog).toBeHidden();
  // The page took the answer in. Phase 11, PR 0: sent back, nothing is left to the approver and the focus is on the
  // request's title, described by its new status; resubmitted, the initiator can still cancel, so on «Acciones».
  if (action === "Devolver") {
    await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
    await expect(page.getByRole("heading", { level: 1 })).toHaveAccessibleDescription("Estado: Devuelta");
  } else {
    await expect(page.getByRole("heading", { level: 2, name: "Acciones" })).toBeFocused();
  }
}

/** A select of one notice's group on the preferences page, moved to `option` with the arrow keys. */
async function chooseWithKeyboard(page: Page, notice: string, label: "Correo" | "Push", option: string) {
  const select = page.getByRole("group", { name: notice }).getByLabel(label);
  await select.focus();
  const current = () => select.evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent?.trim());
  for (const key of ["ArrowUp", "ArrowDown"]) {
    for (let i = 0; i < 4 && (await current()) !== option; i += 1) await page.keyboard.press(key);
  }
  await expect(select.locator("option:checked")).toHaveText(option);
}

let first = "";
let second = "";

test.describe.serial("Fase 10 de punta a punta, en local con el worker (D59, PR 7)", () => {
  test("el admin configura y publica el workflow, con el teclado", async ({ browser }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser, "admin");
    const { page } = admin;
    try {
      await openProtected(page, "/admin-center/workflows");
      await press(page, page.getByRole("main").getByRole("button", { name: "Nuevo workflow", exact: true }));
      let dialog = page.getByRole("dialog", { name: "Nuevo workflow" });
      await expect(dialog.getByLabel("Nombre")).toBeFocused();
      await page.keyboard.type(NAME);
      await page.keyboard.press("Tab");
      await expect(dialog.getByLabel("Código")).toBeFocused();
      await page.keyboard.type(CODE);
      await page.keyboard.press("Tab");
      await expect(dialog.getByLabel("Tipo de objeto")).toBeFocused();
      // A choice from the closed list, by typing the start of its name. Only its unaccented start: Playwright sends a
      // character off the US keyboard («ó») as inserted text, which a select does not take and the code field did.
      await page.keyboard.type(TYPE_LABEL.slice(0, TYPE_LABEL.indexOf("ó")));
      await expect(dialog.getByLabel("Tipo de objeto")).toHaveValue(TYPE);
      await expect(dialog.getByLabel("Código")).toHaveValue(CODE);
      await expectNoWcagViolations(page, "fase nuevo workflow (light)");
      await tabTo(page, dialog.getByRole("button", { name: "Crear borrador" }));
      await page.keyboard.press("Enter");
      await page.waitForURL(/\/admin-center\/workflows\/[0-9a-f-]{36}$/, { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name: NAME })).toBeVisible({ timeout: 15_000 });
      // D70: the new workflow's own page says it was created.
      await toast(page, "Creamos el borrador.");

      // One step: the direct manager, the dialog's first choice.
      await press(page, page.getByRole("main").getByRole("button", { name: "Agregar paso", exact: true }));
      dialog = page.getByRole("dialog", { name: "Agregar paso" });
      await expect(dialog.getByLabel("Quién aprueba")).toBeFocused();
      await expect(dialog.getByLabel("Quién aprueba").locator("option:checked")).toHaveText("Jefe directo");
      await tabTo(page, dialog.getByRole("button", { name: "Guardar paso" }));
      await page.keyboard.press("Enter");
      await toast(page, "Guardamos el cambio.");
      await expect(page.getByRole("main").getByRole("list").first().locator(":scope > li")).toHaveCount(1);
      await expectNoWcagViolations(page, "fase borrador (light)");

      await press(page, page.getByRole("main").getByRole("button", { name: "Publicar", exact: true }));
      dialog = page.getByRole("dialog", { name: "Publicar la versión 1" });
      await expect(dialog).toBeVisible();
      await tabTo(page, dialog.getByRole("button", { name: "Publicar", exact: true }));
      await page.keyboard.press("Enter");
      await toast(page, "Publicamos la versión 1.");
      await expect(page.getByRole("heading", { level: 2, name: "Ruta de aprobación" })).toBeFocused();
      await expect(page.getByRole("main")).toContainText("Esta versión está publicada y no se modifica.");
      await expectNoAnimations(page, "workflow publicado");
      await expectNoWcagViolations(page, "fase publicado (light)");
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la empleada elige sus avisos con el teclado: aprobadas, sin correo y con push", async ({ browser }) => {
    const empleada = await signedIn(browser, "empleada");
    const { page } = empleada;
    try {
      await openProtected(page, "/profile/notifications");
      await chooseWithKeyboard(page, "Solicitudes aprobadas", "Correo", "Desactivado");
      await chooseWithKeyboard(page, "Solicitudes aprobadas", "Push", "Activado");
      await tabTo(page, page.getByRole("button", { name: "Guardar cambios" }), 30);
      await page.keyboard.press("Enter");
      await toast(page, "Guardamos tus avisos.");
      await expect(page.getByRole("button", { name: "Guardar cambios" })).toBeFocused();
      await expectNoWcagViolations(page, "fase avisos (light)");
      await checkZoom(page, "Avisos", () => openProtected(page, "/profile/notifications"));
      expect(empleada.problems()).toEqual([]);
    } finally {
      await empleada.done();
    }
  });

  test("la empleada inicia una solicitud; el jefe recibe el aviso crítico por correo y push, y la aprueba desde «Tomar acción»", async ({ browser }) => {
    test.setTimeout(150_000);
    first = await startRequestAs(EMPLEADA, CODE, EMPLEADA);

    // The critical notice reaches the manager on both channels; it has no unsubscribe link.
    const assigned = await delivered(first, "workflow.assigned", JEFE, 1);
    expect([outcome(assigned.email), outcome(assigned.push)]).toEqual(["sent", "sent"]);
    const email = await emailOf(assigned.email.id);
    expect(email?.to).toEqual([await userEmail(JEFE)]);
    expect(email?.listUnsubscribe).toBeNull();
    expect(email?.text).not.toContain("/unsubscribe?t=");

    const jefe = await signedIn(browser, "jefe");
    const { page } = jefe;
    try {
      await openHomeGroup(page);
      await expectNoAnimations(page, "Tomar acción");
      await expectNoWcagViolations(page, "fase inicio del jefe (light)");
      await checkZoom(page, "Tomar acción", () => openHomeGroup(page));
      await actFromHome(page, "Aprobar", "Adelante con el horario.");
      await expectNoWcagViolations(page, "fase inicio tras aprobar (light)");
      expect(jefe.problems()).toEqual([]);
    } finally {
      await jefe.done();
    }

    // Her choice is kept: the approval's email is suppressed, its push sent; no email reached Mailpit.
    const approved = await delivered(first, "workflow.approved", EMPLEADA, 1);
    expect([outcome(approved.email), outcome(approved.push)]).toEqual(["suppressed(preference.off)", "sent"]);
    expect(await emailOf(approved.email.id)).toBeNull();
  });

  test("devolución, desuscripción desde el correo, reenvío y rechazo desde «Tomar acción»", async ({ browser }) => {
    test.setTimeout(240_000);
    second = await startRequestAs(EMPLEADA, CODE, EMPLEADA);
    expect(second).not.toBe(first);
    await delivered(second, "workflow.assigned", JEFE, 1);

    const jefe = await signedIn(browser, "jefe");
    const empleada = await signedIn(browser, "empleada");
    try {
      // The manager sends it back from its page.
      await actOnPage(jefe.page, second, "Devolver", "Falta el horario propuesto.", "Devolviste la solicitud a quien la inició.");
      await checkZoom(jefe.page, "Solicitud devuelta", () => openProtected(jefe.page, `/inbox/${second}`));

      // Her email carries the unsubscribe link (and the one-click header); the link is a secret of the run.
      const sentBack = await delivered(second, "workflow.sent_back", EMPLEADA, 1);
      expect([outcome(sentBack.email), outcome(sentBack.push)]).toEqual(["sent", "sent"]);
      const email = await emailOf(sentBack.email.id);
      // The token is registered before any assertion could print it; the assertions compare booleans.
      const link = email?.text.match(/http:\/\/acme-corp\.localhost:3000\/unsubscribe\?t=[^\s\])>]+/)?.[0];
      const token = link ? new URL(link).searchParams.get("t") : null;
      if (token) registerSecret(token);
      expect(Boolean(token), "the email's unsubscribe link").toBe(true);
      expect(email?.to).toEqual([await userEmail(EMPLEADA)]);
      expect(email?.listUnsubscribe?.startsWith("<http://acme-corp.localhost:3000/unsubscribe/one-click?t="), "List-Unsubscribe, one click").toBe(true);

      // Without a session: the page asks, the keyboard confirms, and the token leaves the address bar.
      const outside = await browser.newContext({ reducedMotion: "reduce" });
      try {
        const page = await outside.newPage();
        const problems = watchPage(page);
        await page.goto("/login");
        await Promise.all([page.waitForURL((u) => u.pathname === "/unsubscribe"), page.evaluate((target) => window.location.assign(target), link!)]);
        await expect(page.getByRole("main")).toContainText("«Solicitudes devueltas»");
        await expectNoWcagViolations(page, "fase desuscripcion (light)");
        await press(page, page.getByRole("button", { name: "Confirmar" }));
        await page.waitForURL((u) => u.pathname === "/unsubscribe/done");
        expect(new URL(page.url()).search).toBe("?e=workflow.sent_back");
        await expect(page.getByRole("heading", { level: 1, name: "Listo" })).toBeVisible();
        expect(problems()).toEqual([]);
      } finally {
        await outside.close();
      }

      // Her page shows the choice the link made.
      await openProtected(empleada.page, "/profile/notifications");
      await expect(empleada.page.getByRole("group", { name: "Solicitudes devueltas" }).getByLabel("Correo").locator("option:checked")).toHaveText("Desactivado");

      // She resubmits; the manager sends it back once more: now that email is suppressed, its push still sent.
      await actOnPage(empleada.page, second, "Reenviar", "Agregué el horario.", "Reenviaste la solicitud.");
      await delivered(second, "workflow.assigned", JEFE, 2);
      await actOnPage(jefe.page, second, "Devolver", "Falta la firma.", "Devolviste la solicitud a quien la inició.");
      const sentBackAgain = await delivered(second, "workflow.sent_back", EMPLEADA, 2);
      expect([outcome(sentBackAgain.email), outcome(sentBackAgain.push)]).toEqual(["suppressed(preference.off)", "sent"]);
      expect(await emailOf(sentBackAgain.email.id)).toBeNull();

      // Resubmitted, the manager rejects it from the Home; that email reaches the employee.
      await actOnPage(empleada.page, second, "Reenviar", "Ya está firmada.", "Reenviaste la solicitud.");
      await checkZoom(empleada.page, "Solicitud reenviada", () => openProtected(empleada.page, `/inbox/${second}`));
      await delivered(second, "workflow.assigned", JEFE, 3);
      await openHomeGroup(jefe.page);
      await actFromHome(jefe.page, "Rechazar", "No aplica este periodo.");
      const rejected = await delivered(second, "workflow.rejected", EMPLEADA, 1);
      expect([outcome(rejected.email), outcome(rejected.push)]).toEqual(["sent", "sent"]);
      expect((await emailOf(rejected.email.id))?.to).toEqual([await userEmail(EMPLEADA)]);

      // Her request's page: rejected, with the whole history, and nothing left to do.
      await openProtected(empleada.page, `/inbox/${second}`);
      await expect(empleada.page.getByRole("main")).toContainText("Rechazada");
      const history = empleada.page.getByRole("region", { name: "Historial" });
      for (const comment of ["Falta el horario propuesto.", "Agregué el horario.", "Falta la firma.", "Ya está firmada.", "No aplica este periodo."]) {
        await expect(history).toContainText(comment);
      }
      await expectNoAnimations(empleada.page, "solicitud rechazada");
      await expectNoWcagViolations(empleada.page, "fase solicitud rechazada (light)");
      expect(jefe.problems()).toEqual([]);
      expect(empleada.problems()).toEqual([]);
    } finally {
      await Promise.all([jefe.done(), empleada.done()]);
    }
  });
});
