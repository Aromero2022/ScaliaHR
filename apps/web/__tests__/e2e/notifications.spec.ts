// D59 (Phase 10, PR 4): notices end to end. The administrator turns a notice
// off by email for the company; the employee sees it as the company's choice
// on her own page and makes one of her own; both pages are used with the
// keyboard only. Then the employee's emailed unsubscribe link, opened without
// a session: the page asks to confirm, the confirmation turns the notice off,
// and the same link a second time does nothing. The setup
// (scripts/e2e-accounts.mjs) writes that sent notice and signs its link with
// the stack's secret; the token is a secret of the run, so it never goes into
// a step title (the navigation is an evaluate) and the artifact scan looks
// for it. The unsubscribe pages are checked here at 360, 768 and 1280 px in
// both themes; the person's preferences page's axe, layout and screenshots at
// those widths come from pages.spec.ts (PROTECTED_PAGES).
//
// D66 (Phase 11, PR 5g): the notices' texts. This suite's own administrator
// (E2E_SUITE_ADMINS: Ricardo Flores, adminAvisos), since «Avisos de la
// empresa» and its editor spend the reader's «api» bucket on every render;
// both pages' axe, screenshots and zoom are this suite's. With the keyboard,
// the administrator opens the critical notice's Spanish text; the preview
// refuses an unknown placeholder and saving refuses HTML (each alert names the
// field and moves the focus to it; the refused save writes nothing); previews
// a valid text with the sample data, saves it
// as a draft, publishes it, and saves a second draft that is not published.
// A request of E2E_PLANTILLA's workflow then reaches Elena Martínez (the
// `avisada` account, which never signs in), and the email Mailpit receives
// carries the published text (not the draft's) with the platform's link to
// the request and nothing of the change. After «Volver
// al texto de la plataforma», the next request's email carries the
// platform's text. The D66 tests share no state with each other or with the
// D59 test: each leaves the notice texts as the platform's, and afterAll
// removes them in any case.
import path from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { closedNotice, emailOf, outcome, removeNoticeTexts, startRequestAs, userEmail, withDb } from "./support/local-stack";
import { expectAccessibleLoading, expectAccessibleSkeleton, expectLinksArrive } from "./support/nested-links";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, textAt200, watchPage, type LayoutReport } from "./support/pages";

async function signedIn(browser: Browser, person: "empleada" | "adminAvisos"): Promise<{ page: Page; done: () => Promise<void>; problems: () => string[] }> {
  const context = await browser.newContext({ storageState: storageStatePath(person) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** The select of one channel inside one notice's group, by the group's legend and the channel's label. */
function channel(page: Page, notice: string, label: "Correo" | "Push") {
  return page.getByRole("group", { name: notice }).getByLabel(label);
}

/** Moves a focused select to the option with the keyboard, the way a person does without a mouse. */
async function chooseWithKeyboard(page: Page, notice: string, label: "Correo" | "Push", option: string) {
  const select = channel(page, notice, label);
  await select.focus();
  for (let i = 0; i < 4; i += 1) {
    if ((await select.evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent?.trim())) === option) return;
    await page.keyboard.press("ArrowDown");
  }
  await expect(select.locator("option:checked")).toHaveText(option);
}

/** From the last select, Tab reaches «Guardar cambios»; Enter saves, the toast is announced and the focus comes back to the button. */
async function saveWithKeyboard(page: Page, toast: string) {
  await channel(page, "Comentarios en tus solicitudes", "Push").focus();
  await page.keyboard.press("Tab");
  const save = page.getByRole("button", { name: "Guardar cambios" });
  await expect(save).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: toast })).toBeVisible({ timeout: 15_000 });
  await expect(save).toBeFocused();
}

/** axe and a screenshot of the page as it is, at 360 and 1280 px, in both themes; back to 1280 px light. */
async function checkWidthsAndThemes(page: Page, name: string) {
  for (const width of [360, 1280] as const) {
    await page.setViewportSize({ width, height: HEIGHTS[width] });
    for (const theme of THEMES) {
      await setTheme(page, theme);
      await expectNoWcagViolations(page, `${name} ${width}px (${theme})`);
      await captureFullPage(page, path.join(artifactsDir(), "captures", "avisos", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`));
    }
  }
  await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
  await setTheme(page, "light");
}

/** Opens a URL that carries a secret: an evaluate, so the URL is not a step title of the report. */
async function openSecretUrl(page: Page, url: string) {
  await page.goto("/login");
  await Promise.all([page.waitForURL((u) => u.pathname === "/unsubscribe"), page.evaluate((target) => window.location.assign(target), url)]);
}

test.describe("Avisos (D59, PR 4)", () => {
  test("la empresa apaga un aviso, la persona elige el suyo, con el teclado", async ({ browser }) => {
    test.setTimeout(90_000);
    const admin = await signedIn(browser, "adminAvisos");
    const empleada = await signedIn(browser, "empleada");
    try {
      await openProtected(admin.page, "/admin-center/notifications");
      await expect(admin.page.getByRole("heading", { level: 1, name: "Avisos de la empresa" })).toBeVisible();
      // The critical notice has no control: it is always on.
      await expect(admin.page.getByText("Siempre activo")).toBeVisible();
      await expect(admin.page.getByRole("group", { name: "Solicitudes por aprobar" })).toHaveCount(0);
      await chooseWithKeyboard(admin.page, "Comentarios en tus solicitudes", "Correo", "Desactivado");
      await expectNoWcagViolations(admin.page, "avisos-empresa (light)");
      await saveWithKeyboard(admin.page, "Guardamos los avisos de la empresa.");

      await openProtected(empleada.page, "/profile");
      await empleada.page.getByRole("link", { name: "Elegir qué avisos recibir" }).focus();
      await empleada.page.keyboard.press("Enter");
      // The route's first render on a fresh server can take a few seconds.
      await empleada.page.waitForURL((u) => u.pathname === "/profile/notifications", { timeout: 15_000 });
      await expect(empleada.page.getByRole("heading", { level: 1, name: "Avisos" })).toBeVisible({ timeout: 15_000 });
      // What the company chose shows as such until she chooses.
      await expect(channel(empleada.page, "Comentarios en tus solicitudes", "Correo").locator("option:checked")).toHaveText("Como la empresa (Desactivado)");
      await expect(channel(empleada.page, "Comentarios en tus solicitudes", "Push").locator("option:checked")).toHaveText("Como la empresa (Activado)");
      await chooseWithKeyboard(empleada.page, "Solicitudes aprobadas", "Push", "Desactivado");
      await saveWithKeyboard(empleada.page, "Guardamos tus avisos.");
      await empleada.page.reload();
      await expect(channel(empleada.page, "Solicitudes aprobadas", "Push").locator("option:checked")).toHaveText("Desactivado");
      await expectNoWcagViolations(empleada.page, "avisos (light)");

      expect(admin.problems()).toEqual([]);
      expect(empleada.problems()).toEqual([]);
    } finally {
      await Promise.all([admin.done(), empleada.done()]);
    }
  });

  test("desuscripción desde el correo, sin sesión: confirmar una vez, y el enlace deja de servir", async ({ browser }) => {
    const { unsubscribe } = e2eAccounts();
    const context = await browser.newContext();
    const page = await context.newPage();
    const problems = watchPage(page);
    // The link points to the tenant's subdomain, like every link of an email (D21).
    const link = `http://acme-corp.localhost:3000/unsubscribe?t=${encodeURIComponent(unsubscribe.token)}`;
    try {
      await openSecretUrl(page, link);
      await expect(page.getByRole("heading", { level: 1, name: "Dejar de recibir este aviso por correo" })).toBeVisible();
      await expect(page.getByRole("main")).toContainText("«Comentarios en tus solicitudes»");
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `desuscripcion ${width}px (${theme})`);
          await captureFullPage(page, path.join(artifactsDir(), "captures", "avisos", `desuscripcion-${width}-${theme === "light" ? "claro" : "oscuro"}.png`));
        }
      }
      await setTheme(page, "light");
      await page.getByRole("button", { name: "Confirmar" }).focus();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === "/unsubscribe/done");
      // The token left the address bar.
      expect(new URL(page.url()).search).toBe("?e=workflow.commented");
      await expect(page.getByRole("heading", { level: 1, name: "Listo" })).toBeVisible();
      await checkWidthsAndThemes(page, "desuscripcion-listo");

      // The same link again: still well signed, so the page asks, but the confirmation does nothing.
      await openSecretUrl(page, link);
      await page.getByRole("button", { name: "Confirmar" }).focus();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === "/unsubscribe/done");
      await expect(page.getByRole("heading", { level: 1, name: "Este enlace ya no es válido" })).toBeVisible();
      await checkWidthsAndThemes(page, "desuscripcion-invalido");
      expect(problems()).toEqual([]);
    } finally {
      await context.close();
    }
  });
});

const LIST = "/admin-center/notifications";
const EDITOR = "/admin-center/notifications/workflow.assigned/es-MX";
const EVENT_NAME = "Solicitudes por aprobar";
const LANGUAGE = "español (México)";
const HEADING = `Texto de «${EVENT_NAME}» en ${LANGUAGE}`;
/** E2E_PLANTILLA (scripts/e2e-accounts.mjs): its code and name, who starts its requests and who approves them. */
const CODE = "e2e-plantilla";
const WORKFLOW = "[e2e] Aviso con texto propio";
const AVISOS = "e0000000-0000-0000-0000-000000000014";
/** The second request's subject: a person has one open request of a workflow at a time. */
const ALEJANDRO = "e0000000-0000-0000-0000-000000000018";
const APROBADORA = "e0000000-0000-0000-0000-000000000001";
const PLATFORM = { subject: "Tienes una solicitud por aprobar", body: "Una solicitud de workflow espera tu aprobación." };
const TEXT = { subject: "{{workflow}} espera tu aprobación en {{empresa}}", body: "Hola. {{workflow}} espera tu aprobación en {{empresa}}.\nÁbrela aquí: {{liga}}" };
const DRAFT_SUBJECT = "Borrador sin publicar de {{empresa}}";
/** The relay runs every 5 s and a delivery retries on its own: the worker gets this long per notice. */
const DELIVERY = { timeout: 45_000, intervals: [500, 1_000, 2_000] };

const subjectField = (page: Page) => page.getByRole("textbox", { name: "Asunto" });
const bodyField = (page: Page) => page.getByRole("textbox", { name: "Cuerpo" });
const button = (page: Page, name: string) => page.getByRole("main").getByRole("button", { name, exact: true });
const announced = (page: Page, role: "status" | "alert", text: string | RegExp) =>
  expect(page.getByRole(role).filter({ hasText: text })).toBeVisible({ timeout: 15_000 });

/** Focuses a control and presses Enter. */
async function press(page: Page, target: Locator) {
  await target.focus();
  await page.keyboard.press("Enter");
}

/** Replaces a field's text with the keyboard: select all, then type (Enter is a new line in the body). */
async function typeInto(page: Page, field: Locator, text: string) {
  await field.focus();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Delete");
  await page.keyboard.type(text);
  await expect(field).toHaveValue(text);
}

/** Opens the confirmation of `trigger` with Enter, checks it with axe and confirms it with `submit`. */
async function confirm(page: Page, trigger: string, title: string, submit: string, scan: string) {
  await press(page, button(page, trigger));
  const dialog = page.getByRole("dialog", { name: title });
  await expect(dialog).toBeVisible();
  await expectNoWcagViolations(page, scan);
  await press(page, dialog.getByRole("button", { name: submit, exact: true }));
  await expect(dialog).toBeHidden();
}

function expectWhole(report: LayoutReport, where: string, before?: LayoutReport) {
  expect(report.horizontalScroll, `${where}: horizontal scroll`).toBe(0);
  expect(report.overlaps, `${where}: overlapping text or controls`).toEqual([]);
  expect(report.offscreen, `${where}: text off the left edge`).toEqual([]);
  expect(report.unreachable, `${where}: text of a fixed or sticky bar outside the window`).toEqual([]);
  expect(report.clipped.filter((c) => !before?.clipped.includes(c)), `${where}: text cut only at 200 %`).toEqual([]);
  expect(report.spilled.filter((c) => !before?.spilled.includes(c)), `${where}: text wider than its box`).toEqual([]);
}

/** As zoom.spec.ts: reflow at 640 px and text at 200 % at 1280 px, with their screenshots in captures/zoom. */
async function checkZoom(page: Page, name: string, open: () => Promise<void>) {
  const shot = (file: string) => captureFullPage(page, path.join(artifactsDir(), "captures", "zoom", `${file}.png`));
  await page.setViewportSize({ width: 640, height: 800 });
  await open();
  expectWhole(await layoutProblems(page), `${name} at 640 px`);
  await shot(`${name}-640`);
  await page.setViewportSize({ width: 1280, height: 800 });
  await open();
  const before = await layoutProblems(page);
  await textAt200(page);
  expectWhole(await layoutProblems(page), `${name} at 1280 px with text at 200 %`, before);
  await shot(`${name}-1280-texto-200`);
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "";
  });
}

/** The newest critical notice of a request once the worker closed both rows; `count` is how many there must be by then. */
async function delivered(requestId: string) {
  let notice: Awaited<ReturnType<typeof closedNotice>> | null = null;
  await expect
    .poll(
      async () => {
        notice = await closedNotice(requestId, "workflow.assigned", APROBADORA).catch((error: unknown) => {
          // Only "not closed yet" means wait; any other error (the database, the query) fails the test as it is.
          if (error instanceof Error && error.message === "not closed yet") return null;
          throw error;
        });
        return notice?.count ?? 0;
      },
      { ...DELIVERY, message: "workflow.assigned: the worker closes the notice's email and push rows" },
    )
    .toBe(1);
  expect([outcome(notice!.email), outcome(notice!.push)]).toEqual(["sent", "sent"]);
  const email = await emailOf(notice!.email.id);
  expect(email?.to).toEqual([await userEmail(APROBADORA)]);
  // The text part is wrapped by the renderer: compared with its whitespace collapsed.
  return { subject: email!.subject, text: email!.text.replace(/\s+/g, " ") };
}

test.describe("Textos de los avisos (D66, PR 5g)", () => {
  // Whatever happens, the next suites get the platform's texts.
  test.afterAll(async () => {
    await removeNoticeTexts();
  });

  test("capturas y zoom: los avisos de la empresa y el editor a 360, 768 y 1280 px, claro y oscuro", async ({ browser }) => {
    test.setTimeout(180_000);
    const admin = await signedIn(browser, "adminAvisos");
    const { page } = admin;
    try {
      for (const [name, url, heading] of [
        ["avisos-empresa", LIST, "Avisos de la empresa"],
        ["avisos-texto", EDITOR, HEADING],
      ] as const) {
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: HEIGHTS[width] });
          await setTheme(page, "light");
          await openProtected(page, url);
          await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
          const layout = await layoutProblems(page);
          expect(layout.horizontalScroll, `${name}: horizontal scroll at ${width} px`).toBe(0);
          expect(layout.unreachable, `${name}: navigation outside the window at ${width} px`).toEqual([]);
          for (const theme of THEMES) {
            await setTheme(page, theme);
            await expectNoWcagViolations(page, `avisos/${name} ${width}px (${theme})`);
            await captureFullPage(page, path.join(artifactsDir(), "captures", "avisos", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`));
          }
        }
        await setTheme(page, "light");
        await checkZoom(page, `adminAvisos-${name}`, () => openProtected(page, url));
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("el texto del aviso crítico: rechazos, vista previa, borrador, publicar, el correo con la versión publicada y volver al de la plataforma", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser, "adminAvisos");
    const { page } = admin;
    try {
      // From the list, with the keyboard: the language the emails go out in, and the link to the text.
      await openProtected(page, LIST);
      await expect(page.getByRole("main")).toContainText(`Tu empresa envía los avisos en ${LANGUAGE}`);
      await press(page, page.getByRole("link", { name: `Editar «${EVENT_NAME}» en ${LANGUAGE}` }));
      await page.waitForURL((u) => u.pathname === EDITOR, { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name: HEADING })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText("Se envía el texto de la plataforma: aún no hay una versión publicada.")).toBeVisible();
      await expect(subjectField(page)).toHaveValue(PLATFORM.subject);
      await expect(bodyField(page)).toHaveValue(PLATFORM.body);
      await expect(button(page, "Volver al texto de la plataforma")).toHaveCount(0);

      // An unknown placeholder: the preview refuses it, names the field and sends the focus there.
      await typeInto(page, subjectField(page), "Aviso para {{nombre}}");
      await press(page, button(page, "Vista previa"));
      await announced(page, "alert", "Asunto: {{nombre}} no es un marcador del asunto. Usa {{empresa}} o {{workflow}}.");
      await expect(subjectField(page)).toBeFocused();
      await expect(subjectField(page)).toHaveAttribute("aria-invalid", "true");
      await expectNoWcagViolations(page, "avisos/texto con un marcador desconocido (light)");

      // HTML: saving refuses it, and nothing is saved.
      await typeInto(page, subjectField(page), TEXT.subject);
      await typeInto(page, bodyField(page), "<b>Hola</b> {{liga}}");
      await press(page, button(page, "Guardar borrador"));
      await announced(page, "alert", "Cuerpo: El cuerpo es texto simple: sin los signos < y > ni caracteres de control o invisibles.");
      await expect(bodyField(page)).toBeFocused();
      await expect(bodyField(page)).toHaveAttribute("aria-invalid", "true");
      await expect(page.getByText(/^Borrador \d+: aún no se envía/)).toHaveCount(0);

      // A valid text: the preview fills it with the sample data and the platform's link; its heading takes the focus.
      await typeInto(page, bodyField(page), TEXT.body);
      await expect(bodyField(page)).not.toHaveAttribute("aria-invalid", "true");
      // No draft yet: nothing to publish.
      await expect(button(page, "Publicar")).toHaveCount(0);
      await press(page, button(page, "Vista previa"));
      const preview = page.getByRole("region", { name: "Vista previa con datos de ejemplo" });
      await expect(page.getByRole("heading", { level: 2, name: "Vista previa con datos de ejemplo" })).toBeFocused({ timeout: 15_000 });
      await expect(preview).toContainText("Alta de puesto espera tu aprobación en Acme Corp");
      await expect(preview).toContainText("Ábrela aquí: http://acme-corp.localhost:3000/inbox/00000000-0000-4000-8000-000000000000");
      await expectNoWcagViolations(page, "avisos/texto con su vista previa (light)");

      // Saved as a draft: announced, and the focus stays on the button.
      await press(page, button(page, "Guardar borrador"));
      await announced(page, "status", /^Guardamos el borrador \d+\.$/);
      await expect(button(page, "Guardar borrador")).toBeFocused();
      await expect(page.getByText(/^Borrador \d+: aún no se envía\. Publícalo para que se envíe\.$/)).toBeVisible();
      await expect(button(page, "Publicar")).not.toHaveAttribute("aria-disabled", "true");

      // Published from its confirmation; the status takes the focus.
      await confirm(page, "Publicar", `Publicar el texto de «${EVENT_NAME}»`, "Publicar versión", "avisos/publicar (light)");
      await announced(page, "status", /^Publicamos la versión \d+\. Ya se envía\.$/);
      await expect(page.getByText(/^Se envía la versión \d+\.$/)).toBeVisible();
      await expect(page.getByText(/^Borrador \d+: aún no se envía/)).toHaveCount(0);

      // A second draft, not published: what goes out is still the published version.
      await typeInto(page, subjectField(page), DRAFT_SUBJECT);
      await press(page, button(page, "Guardar borrador"));
      await announced(page, "status", /^Guardamos el borrador \d+\.$/);
      // Changed again and not saved: «Publicar» is still reached, says why it waits, and opens nothing.
      await typeInto(page, subjectField(page), `${DRAFT_SUBJECT} y más`);
      const publish = button(page, "Publicar");
      await expect(publish).toHaveAttribute("aria-disabled", "true");
      await expect(publish).toHaveAccessibleDescription("Guarda el borrador antes de publicarlo.");
      await press(page, publish);
      await expect(page.getByRole("dialog")).toHaveCount(0);

      const first = await startRequestAs(AVISOS, CODE, AVISOS);
      const custom = await delivered(first);
      expect(custom.subject).toBe(`${WORKFLOW} espera tu aprobación en Acme Corp`);
      expect(custom.text).toContain(`Hola. ${WORKFLOW} espera tu aprobación en Acme Corp.`);
      expect(custom.text).toContain(`Ábrela aquí: http://acme-corp.localhost:3000/inbox/${first}`);
      // The event and a link, never the draft nor the change's data (D59): not even whom the request is about.
      expect(`${custom.subject}\n${custom.text}`).not.toContain("Borrador sin publicar");
      expect(custom.text).not.toContain("Ricardo");
      expect(custom.text).not.toContain("Flores");

      // The draft discarded (the unsaved change with it), then back to the platform's text: the next request's email carries it.
      await confirm(page, "Descartar borrador", `Descartar el borrador de «${EVENT_NAME}»`, "Descartar borrador", "avisos/descartar (light)");
      await announced(page, "status", "Descartamos el borrador.");
      await confirm(
        page,
        "Volver al texto de la plataforma",
        `Volver al texto de la plataforma en «${EVENT_NAME}»`,
        "Volver al texto de la plataforma",
        "avisos/volver al texto de la plataforma (light)",
      );
      await announced(page, "status", /^Retiramos la versión \d+\. Ya se envía el texto de la plataforma\.$/);
      await expect(page.getByText("Se envía el texto de la plataforma: aún no hay una versión publicada.")).toBeVisible();
      await expect(subjectField(page)).toHaveValue(PLATFORM.subject);
      await expect(bodyField(page)).toHaveValue(PLATFORM.body);

      const second = await startRequestAs(AVISOS, CODE, ALEJANDRO);
      const platform = await delivered(second);
      expect(platform.subject).toBe(PLATFORM.subject);
      expect(platform.text).toContain(PLATFORM.body);
      expect(platform.text).toContain(`http://acme-corp.localhost:3000/inbox/${second}`);
      expect(platform.text).not.toContain("Alejandro");

      // After a reload the page reads the same from the database.
      await openProtected(page, EDITOR);
      await expect(page.getByText("Se envía el texto de la plataforma: aún no hay una versión publicada.")).toBeVisible();
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });
});

// D62, D18 (Phase 11): support/nested-links.ts says why.
test.describe("Avisos de la empresa: de la lista al texto de un aviso y de vuelta", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("adminAvisos")), viewport: { width: 1280, height: 800 } });

  test("lista y texto: los enlaces llegan siempre, ida y vuelta, en una computadora lenta", async ({ browser, storageState }) => {
    await expectLinksArrive(browser, storageState, { list: LIST, detail: EDITOR });
  });

  test("lista y texto: la pantalla de carga, con axe a 360 y 1280 px, en claro y oscuro", async ({ page }) => {
    await expectAccessibleLoading(page, { list: LIST, detail: EDITOR });
  });

  // No link goes from a text to the same one in another language: the text's own loading screen is seen on a full load,
  // while a lock on the table it reads (taken by the test, as postgres) keeps the page from answering.
  test("un texto que tarda: su pantalla de carga, con axe a 360 y 1280 px, en claro y oscuro", async ({ page }) => {
    for (const width of [360, 1280] as const) {
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await withDb(async (db) => {
        await db.query("BEGIN");
        await db.query("LOCK TABLE public.notification_templates IN ACCESS EXCLUSIVE MODE");
        await page.goto(EDITOR, { waitUntil: "commit" });
        await expectAccessibleSkeleton(page, `${EDITOR}: pantalla de carga ${width}px`);
        await db.query("ROLLBACK");
      });
      await expect(page.getByRole("heading", { level: 1, name: HEADING })).toBeVisible();
    }
  });
});

test.describe("Mi perfil: a sus dos páginas y de vuelta", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")), viewport: { width: 1280, height: 800 } });

  test("perfil y avisos: los enlaces llegan siempre, ida y vuelta, en una computadora lenta", async ({ browser, storageState }) => {
    await expectLinksArrive(browser, storageState, { list: "/profile", detail: "/profile/notifications" });
  });

  // «Cambiar contraseña» and its way back are full loads (D68); the menu's «Mi perfil» is not.
  test("perfil y contraseña: el menú «Mi perfil» llega siempre, en una computadora lenta", async ({ browser, storageState }) => {
    await expectLinksArrive(browser, storageState, { list: "/profile", detail: "/profile/password", back: (p) => p.locator("nav[data-collapsed]") });
  });

  test("perfil y avisos: la pantalla de carga, con axe a 360 y 1280 px, en claro y oscuro", async ({ page }) => {
    await expectAccessibleLoading(page, { list: "/profile", detail: "/profile/notifications" });
  });
});
