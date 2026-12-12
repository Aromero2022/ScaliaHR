// D68 (Phase 11, PR 6a): «Configuración de la empresa» end to end. This
// suite's own administrator (E2E_SUITE_ADMINS: Daniel Herrera, adminEmpresa),
// since the page spends the reader's «api» bucket on every render; its axe,
// screenshots and zoom are this suite's. With the keyboard only, the
// administrator filters the zones, moves the zone to Asia/Tokyo and saves; the
// page loads in full and says so (fullReload, D59). The audit entry of that
// change shows on another page, «Registro de auditoría», at its Tokyo time: the
// process that saved revalidated its cached zone, and the other one does
// within 60 s (D68 decision 4; two-processes.spec.ts measures it). Then the
// zone goes back to America/Mexico_City, and the suite waits until both web
// processes show it before the next suite runs. The virtual screen reader
// walks the form and a save with nothing to change; nothing is written. The
// rate-limits form (item 3) is checked for its 44 px targets, its keyboard
// order and axe; nothing is saved there. scripts/e2e-accounts.mjs puts the
// zone and the language back after the run in any case.
import path from "node:path";
import { expect, test, type Browser, type Page, type Request } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { withDb } from "./support/local-stack";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, textAt200, watchPage, type LayoutReport } from "./support/pages";
import { DEMO_TENANT, DEMO_TIME_ZONE, instantIn, newestAuditInstant, storedTimeZone, untilBothShow, writeTimeZone } from "./support/tenant-zone";
import { installVirtualReader, VirtualReader } from "./support/virtual-reader";

const PAGE = "/admin-center/company-settings";
const AUDIT = "/admin-center/audit-log";
const RATE_LIMITS = "/admin-center/rate-limits";
const NEW_ZONE = "Asia/Tokyo";
const ACTION = "COMPANY_SETTINGS_UPDATED";
/** How long to wait for the other process: the 60 s of D68 decision 4 plus 15 s of margin. two-processes.spec.ts enforces the 60 s. */
const BOTH_PROCESSES_MS = 75_000;

async function signedIn(browser: Browser) {
  const context = await browser.newContext({ storageState: storageStatePath("adminEmpresa") });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

const main = (page: Page) => page.getByRole("main");
const filterBox = (page: Page) => main(page).getByRole("searchbox", { name: "Buscar zona horaria" });
const zoneSelect = (page: Page) => main(page).getByRole("combobox", { name: "Zona horaria", exact: true });
const localeSelect = (page: Page) => main(page).getByRole("combobox", { name: "Idioma de la empresa" });
const saveButton = (page: Page) => main(page).getByRole("button", { name: "Guardar cambios" });
const toast = (page: Page, text: string) => page.locator("[data-toast]").filter({ hasText: text });

/** The newest entry of the action on «Registro de auditoría»: its action code and its time, in one row. */
const auditRow = (page: Page) =>
  page.getByRole("region", { name: "Registro de Auditoría (Reciente)" }).getByText(ACTION, { exact: true }).first().locator("xpath=..");

async function newestDiff(): Promise<unknown> {
  const { rows } = await withDb((db) =>
    db.query<{ diff: unknown }>(`SELECT diff FROM public.audit_logs WHERE tenant_id = $1 AND action = $2 ORDER BY created_at DESC LIMIT 1`, [DEMO_TENANT, ACTION]),
  );
  return rows[0]?.diff;
}

function expectWhole(report: LayoutReport, where: string, before?: LayoutReport) {
  expect(report.horizontalScroll, `${where}: horizontal scroll`).toBe(0);
  expect(report.overlaps, `${where}: overlapping text or controls`).toEqual([]);
  expect(report.offscreen, `${where}: text off the left edge`).toEqual([]);
  expect(report.unreachable, `${where}: text of a fixed or sticky bar outside the window`).toEqual([]);
  expect(report.clipped.filter((c) => !before?.clipped.includes(c)), `${where}: text cut only at 200 %`).toEqual([]);
  expect(report.spilled.filter((c) => !before?.spilled.includes(c)), `${where}: text wider than its box`).toEqual([]);
}

const capture = (file: string) => path.join(artifactsDir(), "captures", "configuracion-empresa", `${file}.png`);

test.describe.serial("Configuración de la empresa (D68, PR 6a)", () => {
  test("con el teclado, la zona pasa a Asia/Tokyo, otra página muestra un instante en esa zona y regresa", async ({ browser }) => {
    test.setTimeout(300_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      expect(await storedTimeZone(), "the suite starts from the demo zone").toBe(DEMO_TIME_ZONE);
      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, PAGE);
      await expect(page.getByRole("heading", { level: 1, name: "Configuración de la empresa" })).toBeVisible();
      await expect(zoneSelect(page)).toHaveValue(DEMO_TIME_ZONE);
      await expect(localeSelect(page)).toHaveValue("es");
      await expectNoWcagViolations(page, "configuración de la empresa");

      // The skip link, the way back to the hub, then the form in its order.
      await page.keyboard.press("Tab");
      await expect(page.getByRole("link", { name: "Saltar al contenido" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator("main#contenido")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(main(page).getByRole("link", { name: "Volver a Administración" })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(filterBox(page)).toBeFocused();
      await page.keyboard.type("tokyo");
      await expect(main(page).getByRole("status").filter({ hasText: "1 zona coincide. La zona elegida sigue al inicio de la lista." })).toBeVisible();
      // The chosen zone stays first, whatever the filter says: the value saved is always the one shown.
      await expect(zoneSelect(page).locator("option")).toHaveText(["America/Mexico City", "Asia/Tokyo"]);
      // Enter in the filter only filters (WCAG 3.2.2): no Server Action (a POST with Next-Action) before «Guardar cambios».
      const posted: string[] = [];
      const onRequest = (request: Request) => {
        if (request.method() === "POST" && request.headers()["next-action"]) posted.push(request.url());
      };
      page.on("request", onRequest);
      await page.keyboard.press("Enter");
      await expect(filterBox(page)).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(zoneSelect(page)).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(zoneSelect(page)).toHaveValue(NEW_ZONE);
      await page.keyboard.press("Tab");
      await expect(localeSelect(page)).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(saveButton(page)).toBeFocused();
      await expectNoWcagViolations(page, "configuración de la empresa con el filtro");
      page.off("request", onRequest);
      expect(posted, "Enter in the filter posted the form").toEqual([]);
      await page.keyboard.press("Enter");

      // A saved zone loads the page in full, which says so once it is back.
      await expect(toast(page, "Guardamos la configuración de la empresa.")).toBeVisible({ timeout: 15_000 });
      await expect(zoneSelect(page)).toHaveValue(NEW_ZONE);
      await expect(filterBox(page)).toHaveValue("");
      expect(await storedTimeZone()).toBe(NEW_ZONE);
      expect(await newestDiff()).toEqual({ "platform.timezone": { before: DEMO_TIME_ZONE, after: NEW_ZONE } });

      // Another page: the entry of that change at its Tokyo time. The process that saved shows it at once;
      // the other one within 60 s.
      const changedAt = await newestAuditInstant(ACTION);
      await expect(async () => {
        await openProtected(page, AUDIT);
        await expect(auditRow(page)).toContainText(instantIn(changedAt, NEW_ZONE), { timeout: 1_000 });
      }).toPass({ timeout: BOTH_PROCESSES_MS, intervals: [1_000] });
      await expect(auditRow(page)).not.toContainText(instantIn(changedAt, DEMO_TIME_ZONE));
      await captureFullPage(page, capture("auditoria-asia-tokyo"));

      // Back to the demo zone.
      await openProtected(page, PAGE);
      await zoneSelect(page).selectOption(DEMO_TIME_ZONE);
      await saveButton(page).focus();
      await page.keyboard.press("Enter");
      await expect(toast(page, "Guardamos la configuración de la empresa.")).toBeVisible({ timeout: 15_000 });
      await expect(zoneSelect(page)).toHaveValue(DEMO_TIME_ZONE);
      expect(await storedTimeZone()).toBe(DEMO_TIME_ZONE);
      expect(await newestDiff()).toEqual({ "platform.timezone": { before: NEW_ZONE, after: DEMO_TIME_ZONE } });

      // Both processes show the demo zone again before the next suite: the change's entry at its Mexico City time.
      const since = Date.now();
      const back = await untilBothShow(page.request, AUDIT, instantIn(changedAt, DEMO_TIME_ZONE), { since, timeoutMs: BOTH_PROCESSES_MS });
      test.info().annotations.push({ type: "D68", description: `zona de regreso en los 2 procesos: ${[...back.values()].map((ms) => `${ms} ms`).join(" y ")}` });
      await openProtected(page, AUDIT);
      await expect(auditRow(page)).toContainText(instantIn(await newestAuditInstant(ACTION), DEMO_TIME_ZONE));
      expect(admin.problems()).toEqual([]);
    } finally {
      try {
        if ((await storedTimeZone()) !== DEMO_TIME_ZONE) await writeTimeZone(DEMO_TIME_ZONE);
      } finally {
        await admin.done();
      }
    }
  });

  test("lector virtual: el formulario, el filtro y guardar sin cambios", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    await installVirtualReader(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await openProtected(page, PAGE);
    const reader = new VirtualReader(page, "configuracion-empresa");
    let passed = false;
    try {
      await reader.start(PAGE);
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Configuración de la empresa, level 1"]);
      expect(await reader.nextUntil(/^La zona horaria y el idioma/)).toBe("La zona horaria y el idioma de tu empresa.");
      expect(await reader.nextUntil(/^searchbox, Buscar zona horaria/)).toBe(
        "searchbox, Buscar zona horaria, Escribe parte del nombre, por ejemplo «Mexico» o «Madrid». La lista muestra solo las zonas que coinciden.",
      );
      const zone = await reader.nextUntil(/^combobox, Zona horaria/);
      expect(zone).toMatch(/^combobox, Zona horaria, /);
      expect(zone).toContain("Con ella se muestran las fechas y horas y se calcula «hoy» en los formularios. Las fechas guardadas no cambian.");
      // In browse mode NVDA reads a collapsed select as one line; the virtual reader walks each zone option (about
      // 400, by the runtime's ICU) one by one. From the zone on, the walk goes as a person fills a form: Tab, with
      // the reader following the focus.
      await reader.focusMode(zoneSelect(page));
      const locale = (await reader.press("Tab")).find((p) => /^combobox, Idioma de la empresa/.test(p));
      expect(locale).toContain("El idioma de los correos de la empresa a partir del siguiente envío. Las pantallas siguen en español.");
      expect(await reader.press("Tab")).toContain("button, Guardar cambios");

      // Typing in the filter: its status says how many zones the list shows, once.
      const typed = reader.mark();
      await reader.focusMode(filterBox(page));
      await reader.type("tokyo", () =>
        expect(main(page).getByRole("status").filter({ hasText: "1 zona coincide. La zona elegida sigue al inicio de la lista." })).toBeVisible(),
      );
      expect(reader.saidSince(typed).filter((p) => /^(polite|assertive):/.test(p))).toEqual(["polite: 1 zona coincide. La zona elegida sigue al inicio de la lista."]);

      // A save with nothing to change: said in place, nothing written.
      await saveButton(page).focus();
      await reader.take("foco en Guardar cambios");
      const saved = reader.mark();
      await reader.press("Enter");
      await expect(main(page).getByRole("status").filter({ hasText: "No hay cambios que guardar." })).toBeVisible({ timeout: 15_000 });
      await reader.take("el estado ya se ve");
      expect(reader.saidSince(saved).filter((p) => /^(polite|assertive):/.test(p))).toEqual(["polite: No hay cambios que guardar."]);
      expect(await storedTimeZone()).toBe(DEMO_TIME_ZONE);

      reader.expectClean();
      const said = reader.phrases();
      expect(said.filter((p) => p.includes(" :")), "a space before a colon").toEqual([]);
      expect(said.filter((p) => p.includes("­")), "a soft hyphen in what is said").toEqual([]);
      expect(admin.problems()).toEqual([]);
      passed = true;
    } finally {
      try {
        reader.save(passed);
      } finally {
        await admin.done();
      }
    }
  });

  test("la pantalla a 360, 768 y 1280 px, claro y oscuro, y con zoom: axe, sin scroll horizontal y capturas", async ({ browser }) => {
    test.setTimeout(240_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await setTheme(page, "light");
        await openProtected(page, PAGE);
        expectWhole(await layoutProblems(page), `configuración de la empresa at ${width} px`);
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `configuración de la empresa ${width}px (${theme})`);
          await captureFullPage(page, capture(`pantalla-${width}-${theme === "light" ? "claro" : "oscuro"}`));
        }
        // The controls are 44 px high at every width (the 9c rule; WCAG 2.5.8 asks 24 px).
        const controls = [
          ["Buscar zona horaria", filterBox(page)],
          ["Zona horaria", zoneSelect(page)],
          ["Idioma de la empresa", localeSelect(page)],
          ["Guardar cambios", saveButton(page)],
        ] as const;
        for (const [name, control] of controls) {
          const box = await control.boundingBox();
          expect(box?.height ?? 0, `${name} at ${width} px`).toBeGreaterThanOrEqual(44);
        }
      }
      await setTheme(page, "light");
      // As zoom.spec.ts: reflow at 640 px and text at 200 % at 1280 px.
      await page.setViewportSize({ width: 640, height: 800 });
      await openProtected(page, PAGE);
      expectWhole(await layoutProblems(page), "configuración de la empresa at 640 px");
      await captureFullPage(page, capture("zoom-640"));
      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, PAGE);
      const before = await layoutProblems(page);
      await textAt200(page);
      expectWhole(await layoutProblems(page), "configuración de la empresa at 1280 px with text at 200 %", before);
      await captureFullPage(page, capture("zoom-1280-texto-200"));
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("límites de solicitudes (item 3): 44 px, orden del teclado y axe, sin guardar", async ({ browser }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      for (const width of [360, 1280] as const) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await openProtected(page, RATE_LIMITS);
        const groups = main(page).getByRole("group");
        const count = await groups.count();
        expect(count, "one group per limit").toBeGreaterThanOrEqual(2);
        for (let i = 0; i < count; i++) {
          const group = groups.nth(i);
          const requests = group.getByRole("spinbutton", { name: "Solicitudes" });
          const seconds = group.getByRole("spinbutton", { name: "Cada cuántos segundos" });
          const save = group.getByRole("button", { name: "Guardar" });
          for (const [name, control] of [["Solicitudes", requests], ["Cada cuántos segundos", seconds], ["Guardar", save]] as const) {
            const box = await control.boundingBox();
            expect(box?.height ?? 0, `${name} of group ${i + 1} at ${width} px`).toBeGreaterThanOrEqual(44);
            expect(box?.width ?? 0, `${name} of group ${i + 1} at ${width} px`).toBeGreaterThanOrEqual(44);
          }
          // Each group in its order: the requests, the seconds, then its own button.
          await requests.focus();
          await page.keyboard.press("Tab");
          await expect(seconds).toBeFocused();
          await page.keyboard.press("Tab");
          await expect(save).toBeFocused();
        }
        await expectNoWcagViolations(page, `límites de solicitudes ${width}px`);
        await captureFullPage(page, capture(`limites-${width}`));
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });
});
