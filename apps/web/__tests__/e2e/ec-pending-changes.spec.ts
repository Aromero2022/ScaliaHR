// D66 (Phase 11, PR 5h, decision 12): a change of Employee Central that waits
// for approval, end to end. The setup (scripts/e2e-accounts.mjs,
// E2E_APROBACION) publishes a workflow of Job Information whose only step is
// Natalia Jiménez's (aprobadoraCambios) and an event reason of JOB_CHANGE that
// names it. This suite's own administrator (E2E_SUITE_ADMINS: Miguel Vargas,
// adminPendientes) sends Isabel Torres's job change with that reason, with the
// keyboard: nothing is written, the employee file marks «Información Laboral»
// «Pendiente de aprobación» with the change's date and a link to the request,
// and the record in force stays. Her manager, Laura Díaz (aprobador), who takes
// no part in the request, sees the mark without the link and without the
// proposed title. The administrator reads «Cambio propuesto» on the request
// and cannot approve it; the approver reads it too and rejects it, and nothing
// is applied. Sent again and approved, the change is written with the proposed
// title and its reason, and the mark goes. A reason without a workflow still
// writes at once: save-demo-data.spec.ts. axe, layout and screenshots: the
// file with the mark and the request with its change, at 360 and 1280 px in
// both themes.
import path from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, captureFullPage, layoutProblems, openProtected, setTheme, watchPage } from "./support/pages";

type Person = "adminPendientes" | "aprobadoraCambios" | "aprobador";

/** Marked like the rest of the e2e's demo writes; the cleanup removes the record by its reason in any case. */
const PROPOSED_TITLE = "[e2e] Backend Developer Senior";

async function signedIn(browser: Browser, person: Person): Promise<{ page: Page; done: () => Promise<void>; problems: () => string[] }> {
  const context = await browser.newContext({ storageState: storageStatePath(person) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

const jobSection = (page: Page) => page.locator("section", { has: page.getByRole("heading", { level: 2, name: "Información Laboral" }) });

/** The value next to a label in a section's first list (the current record, not its history). */
const fieldValue = (section: Locator, label: string) =>
  section.locator("dl").first().locator(":scope > div").filter({ has: section.page().locator("dt", { hasText: new RegExp(`^${label}$`) }) }).locator("dd");

/** The mark of a block whose change waits for approval. */
const pendingNotice = (section: Locator) => section.locator("p").filter({ hasText: "Pendiente de aprobación" });

/** The request's «Cambio propuesto» and the value of one of its fields. */
const proposed = (page: Page) => page.getByRole("region", { name: "Cambio propuesto" });
const proposedValue = (page: Page, field: string) =>
  proposed(page).locator("dl > div").filter({ has: page.locator("dt", { hasText: new RegExp(`^${field}$`) }) }).locator("dd");

const capture = (name: string, width: number, theme: string) =>
  path.join(artifactsDir(), "captures", "cambios-pendientes", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`);

/** axe, a screenshot and no horizontal scroll, at 360 and 1280 px in both themes; back to 1280 px light. */
async function checkWidthsAndThemes(page: Page, name: string) {
  for (const width of [360, 1280] as const) {
    await page.setViewportSize({ width, height: HEIGHTS[width] });
    const layout = await layoutProblems(page);
    expect(layout.horizontalScroll, `${name}: horizontal scroll at ${width} px`).toBe(0);
    expect(layout.clipped, `${name}: clipped text at ${width} px`).toEqual([]);
    for (const theme of THEMES) {
      await setTheme(page, theme);
      await expectNoWcagViolations(page, `cambios-pendientes/${name} ${width}px (${theme})`);
      await captureFullPage(page, capture(name, width, theme));
    }
  }
  await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
  await setTheme(page, "light");
}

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

/**
 * The administrator sends the job change with the reason that has a workflow, with the keyboard: the dialog starts
 * from the record in force, the title is typed and the reason chosen; once sent the file loads in full and the
 * toast says it went to approval (not that it was written). Returns the request's id, from the mark's link.
 */
async function sendJobChange(page: Page, subjectId: string, reason: string, reasonCode: string): Promise<string> {
  await openProtected(page, `/employees/${subjectId}`);
  const job = jobSection(page);
  await expect(pendingNotice(job)).toHaveCount(0);
  await openAction(page, "Cambio de puesto");
  const dialog = page.getByRole("dialog", { name: /^Cambio de puesto — / });
  const title = dialog.getByLabel("Título del Puesto");
  await title.focus();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.type(PROPOSED_TITLE);
  const motivo = dialog.getByRole("combobox", { name: "Motivo" });
  await expect(motivo.getByRole("option", { name: reason, exact: true })).toHaveAttribute("value", reasonCode);
  await motivo.focus();
  await motivo.selectOption({ label: reason });
  await dialog.getByRole("button", { name: "Registrar Cambio" }).focus();
  await Promise.all([page.waitForEvent("load"), page.keyboard.press("Enter")]);
  await expect(page.getByRole("status").filter({ hasText: "Cambio de puesto enviado a aprobación" })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("#contenido")).toBeFocused();

  const notice = pendingNotice(jobSection(page));
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(/Fecha efectiva del cambio: \S/);
  const link = notice.getByRole("link", { name: "Ver solicitud" });
  const href = await link.getAttribute("href");
  const id = href?.match(/^\/inbox\/([0-9a-f-]{36})$/)?.[1];
  if (!id) throw new Error(`the mark links to ${href}, not to a request`);
  return id;
}

/**
 * Opens an action's dialog with Enter on its button, writes the comment, confirms with Enter and waits for the
 * toast, as inbox.spec.ts does; axe runs with the dialog open.
 */
async function act(page: Page, label: string, done: string, options: { comment?: string; axe: string }) {
  const opener = page.getByRole("main").getByRole("button", { name: label, exact: true });
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expectNoWcagViolations(page, options.axe);
  if (options.comment) {
    await dialog.getByRole("textbox").last().focus();
    await page.keyboard.type(options.comment);
  }
  await dialog.getByRole("button", { name: label, exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-toast]").filter({ hasText: done })).toBeVisible({ timeout: 15_000 });
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
}

test.describe.serial("Cambios que esperan aprobación (D66, PR 5h)", () => {
  test("enviado con un motivo con workflow, el cambio queda pendiente; su jefa ve la marca sin los valores; un rechazo no aplica nada", async ({ browser }) => {
    test.setTimeout(240_000);
    const { pending } = e2eAccounts();
    const admin = await signedIn(browser, "adminPendientes");
    const approver = await signedIn(browser, "aprobadoraCambios");
    const manager = await signedIn(browser, "aprobador");
    try {
      await openProtected(admin.page, `/employees/${pending.subjectId}`);
      const inForce = (await fieldValue(jobSection(admin.page), "Puesto").textContent())?.trim() ?? "";
      expect(inForce, "she has a title in force").not.toBe("—");
      expect(inForce).not.toBe(PROPOSED_TITLE);

      const requestId = await sendJobChange(admin.page, pending.subjectId, pending.reason, pending.reasonCode);
      // Nothing was written: the record in force is the same.
      await expect(fieldValue(jobSection(admin.page), "Puesto")).toHaveText(inForce);
      await checkWidthsAndThemes(admin.page, "ficha-con-cambio-pendiente");

      // Her manager can read the file, takes no part in the request: the mark, its date, no link, no proposed value.
      await openProtected(manager.page, `/employees/${pending.subjectId}`);
      const managerNotice = pendingNotice(jobSection(manager.page));
      await expect(managerNotice).toBeVisible();
      await expect(managerNotice).toContainText(/Fecha efectiva del cambio: \S/);
      await expect(managerNotice.getByRole("link")).toHaveCount(0);
      await expect(manager.page.getByText(PROPOSED_TITLE)).toHaveCount(0);
      await expect(fieldValue(jobSection(manager.page), "Puesto")).toHaveText(inForce);

      // The administrator follows the link with the keyboard: the change he sent, which he does not approve.
      const link = pendingNotice(jobSection(admin.page)).getByRole("link", { name: "Ver solicitud" });
      await link.focus();
      await Promise.all([admin.page.waitForURL(`**/inbox/${requestId}`), admin.page.keyboard.press("Enter")]);
      await expect(proposed(admin.page)).toBeVisible();
      await expect(proposedValue(admin.page, "Puesto")).toHaveText(PROPOSED_TITLE);
      await expect(proposedValue(admin.page, "Motivo")).toHaveText(pending.reason);
      await expect(proposed(admin.page)).toContainText("Se aplicará cuando se apruebe el último paso.");
      await expect(admin.page.getByRole("main").getByRole("button", { name: "Aprobar", exact: true })).toHaveCount(0);

      // The approver finds it in her inbox, reads the change and rejects it.
      await openProtected(approver.page, "/inbox");
      await expect(approver.page.getByRole("row").filter({ hasText: "Sobre Isabel Torres" })).toContainText("Te toca aprobar");
      await openProtected(approver.page, `/inbox/${requestId}`);
      await expect(proposedValue(approver.page, "Puesto")).toHaveText(PROPOSED_TITLE);
      await expect(proposedValue(approver.page, "Motivo")).toHaveText(pending.reason);
      await checkWidthsAndThemes(approver.page, "solicitud-con-cambio-propuesto");
      await act(approver.page, "Rechazar", "Rechazaste la solicitud.", { comment: "No corresponde.", axe: "cambios-pendientes/rechazar (light)" });
      await expect(proposed(approver.page)).toContainText("La solicitud se rechazó: el cambio no se aplicó.");

      // Nothing applied: no mark, the same record.
      await openProtected(admin.page, `/employees/${pending.subjectId}`);
      await expect(pendingNotice(jobSection(admin.page))).toHaveCount(0);
      await expect(fieldValue(jobSection(admin.page), "Puesto")).toHaveText(inForce);
      await expect(fieldValue(jobSection(admin.page), "Motivo")).not.toHaveText(pending.reason);

      expect(admin.problems()).toEqual([]);
      expect(approver.problems()).toEqual([]);
      expect(manager.problems()).toEqual([]);
    } finally {
      await admin.done();
      await approver.done();
      await manager.done();
    }
  });

  test("enviado otra vez y aprobado, el cambio se aplica con el título propuesto y su motivo, y la marca se va", async ({ browser }) => {
    test.setTimeout(120_000);
    const { pending } = e2eAccounts();
    const admin = await signedIn(browser, "adminPendientes");
    const approver = await signedIn(browser, "aprobadoraCambios");
    try {
      const requestId = await sendJobChange(admin.page, pending.subjectId, pending.reason, pending.reasonCode);
      await expect(fieldValue(jobSection(admin.page), "Puesto")).not.toHaveText(PROPOSED_TITLE);

      await openProtected(approver.page, `/inbox/${requestId}`);
      await expect(proposedValue(approver.page, "Puesto")).toHaveText(PROPOSED_TITLE);
      await act(approver.page, "Aprobar", "Aprobaste la solicitud.", { axe: "cambios-pendientes/aprobar (light)" });
      await expect(proposed(approver.page)).toContainText("Se aplicó al aprobarse la solicitud.");

      await openProtected(admin.page, `/employees/${pending.subjectId}`);
      const job = jobSection(admin.page);
      await expect(pendingNotice(job)).toHaveCount(0);
      await expect(fieldValue(job, "Puesto")).toHaveText(PROPOSED_TITLE);
      // The file shows the reason's label, never its code.
      await expect(fieldValue(job, "Motivo")).toHaveText(pending.reason);

      expect(admin.problems()).toEqual([]);
      expect(approver.problems()).toEqual([]);
    } finally {
      await admin.done();
      await approver.done();
    }
  });
});
