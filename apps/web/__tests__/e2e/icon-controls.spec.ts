// D18, D40, D44 (PR 7i-1): the controls that show an icon and no text. The user's answer 6 of 2026-12-28 keeps them to
// the 11 of the app: collapse or expand the menu; close «Más»; sign out in the header, and at the menu's foot; the
// menu's links on the rail or collapsed; ⌘K's button under 640 px; a tool's star; close a dialog; close a toast; and the
// two crosses of ARCO's dialogs. Each view here finds its own by what it paints, so one more fails the list; each keeps
// its whole accessible name, hides its icon from a screen reader, passes axe and draws the focus ring in Clean's 4 modes
// and, with the navy header, in light and dark (support/focus-ring.ts). As the shared administrator: none of these pages
// spends the «api» bucket (D66).
import { expect, test, type Locator, type Page } from "@playwright/test";
import { messages } from "../../src/lib/i18n/es-MX";
import { PRESETS } from "../../src/lib/theme/presets";
import { expectNoWcagViolations } from "./support/axe";
import { e2eAccounts, storageStatePath } from "./support/env";
import { CLEAN_VARIANTS, keepStops, sweep } from "./support/focus-ring";
import { withDb } from "./support/local-stack";
import { HEIGHTS, openProtected, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";
import { MODES, applyPreset, setMode } from "./support/theme";

const MARK = "[E2E] Controles de solo ícono";
const LINKS = ["Inicio", "Mis pendientes", "Empleados", "Mi perfil", "Organigrama", "Desempeño", "Habilidades", "Administración"].map((name) => `link "${name}"`);
const STARS = /^button "Favorito: .+"/;

/** Marks each control under `scope` that shows an icon and no text, and gives its role and accessible name, in order. */
async function iconOnly(page: Page, scope: Locator): Promise<{ controls: Locator; names: string[] }> {
  await scope.evaluate((root) => {
    for (const old of document.querySelectorAll("[data-e2e-icon-only]")) old.removeAttribute("data-e2e-icon-only");
    const painted = (el: Element) => {
      const r = el.getBoundingClientRect();
      return el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && r.width > 1 && r.height > 1;
    };
    for (const control of root.querySelectorAll("a[href], button, summary, [role='button'], [role='menuitem'], [role='tab']")) {
      if (!painted(control) || ![...control.querySelectorAll("svg")].some(painted)) continue;
      const texts = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
      let shows = false;
      while (!shows && texts.nextNode()) {
        // A text for a screen reader alone lies in a box of 1 px (sr-only), its own or one around it.
        let box: Element | null = texts.currentNode.parentElement;
        while (box && box !== control && painted(box)) box = box.parentElement;
        shows = Boolean(texts.currentNode.textContent?.trim()) && box === control;
      }
      if (!shows) control.setAttribute("data-e2e-icon-only", "");
    }
  });
  const controls = page.locator("[data-e2e-icon-only]");
  const names = (await Promise.all((await controls.all()).map((control) => control.ariaSnapshot()))).map((snapshot) =>
    snapshot.split("\n")[0].replace(/^- /, "").replace(/^'(.*)'$/, "$1").replace(/:$/, "").replace(/ \[(expanded|pressed)\]/, ""),
  );
  return { controls, names };
}

/** The controls of a view are the expected ones, whole; axe finds nothing there, in light; and each one's ring shows in every mode. */
async function check(page: Page, where: string, scope: Locator, expected: readonly string[], stars = false): Promise<void> {
  const { controls, names } = await iconOnly(page, scope);
  expect(names.filter((name) => !STARS.test(name)), `${where}: the controls with an icon and no text`).toEqual(expected);
  const tools = stars ? await scope.getByRole("button", { name: /^Favorito: / }).count() : 0;
  if (stars) expect(tools, `${where}: the tools`).toBeGreaterThan(0);
  expect(names.filter((name) => STARS.test(name)), `${where}: the stars of the tools`).toHaveLength(tools);
  const icons = await controls.locator("svg").evaluateAll((all) => all.map((svg) => [svg.getAttribute("aria-hidden"), svg.getAttribute("focusable")]));
  expect(icons, `${where}: one icon each, hidden from a screen reader`).toEqual(names.map(() => ["true", "false"]));
  // The sweep of the view before left its last preset and mode on the page.
  await applyPreset(page, PRESETS.clean);
  await setMode(page, PRESETS.clean, MODES[0]);
  await expectNoWcagViolations(page, `${where}, solo íconos (light)`);
  // The ring shows for the focus of the keyboard: the last key pressed says so to the browser.
  await page.keyboard.press("Shift");
  await keepStops(controls, "dialog");
  expect(await sweep(page, where, CLEAN_VARIANTS, "dialog"), `${where}: the focus ring`).toEqual([]);
}

test.describe("Los controles de solo ícono (D18, D40, PR 7i-1)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });
  test.beforeEach(({ page }) => page.emulateMedia({ reducedMotion: "reduce" }));

  test("el menú, en el riel a 768 px y abierto y contraído a 1280 px", async ({ page }) => {
    const problems = watchPage(page);
    await page.setViewportSize({ width: 768, height: HEIGHTS[768] });
    await openProtected(page, "/dashboard");
    await check(page, "riel a 768 px", page.locator("body"), [...LINKS, 'button "Cerrar sesión"']);
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    await check(page, "menú abierto a 1280 px", page.locator("body"), ['button "Contraer menú"']);
    await page.getByRole("button", { name: "Contraer menú", exact: true }).press("Enter");
    await expect(page.getByRole("button", { name: "Expandir menú", exact: true })).toBeFocused();
    await check(page, "menú contraído a 1280 px", page.locator("body"), ['button "Expandir menú"', ...LINKS, 'button "Cerrar sesión"']);
    await page.getByRole("button", { name: "Expandir menú", exact: true }).press("Enter");
    await expect(page.getByRole("button", { name: "Contraer menú", exact: true })).toBeFocused();
    expect(problems()).toEqual([]);
  });

  test("el encabezado, «Más», un diálogo, la estrella y el aviso a 360 px", async ({ page }) => {
    const problems = watchPage(page);
    await page.setViewportSize({ width: 360, height: HEIGHTS[360] });
    await openProtected(page, "/admin-center");
    const header = ['button "Buscar"', 'button "Cerrar sesión"'];
    await check(page, "Administración a 360 px", page.locator("body"), header, true);

    await page.getByRole("button", { name: "Más", exact: true }).press("Enter");
    await check(page, "«Más»", page.getByRole("dialog"), ['button "Cerrar"']);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Buscar", exact: true }).press("Enter");
    await expect(page.getByRole("dialog").locator(":focus")).toHaveCount(1);
    await check(page, "el diálogo de ⌘K", page.getByRole("dialog"), ['button "Cerrar"']);
    await page.keyboard.press("Escape");

    // The star's own toast. It waits while the focus is on its cross, so the sweep keeps it there.
    const star = page.getByRole("button", { name: "Favorito: Registro de auditoría", exact: true });
    await expect(star).toHaveAttribute("aria-pressed", "false");
    await expect(star.locator("svg")).toHaveCSS("fill", "none");
    try {
      await star.press("Space");
      await expect(star).toHaveAttribute("aria-pressed", "true");
      await expect(star.locator("svg")).not.toHaveCSS("fill", "none");
      const toast = page.locator("[data-toast]");
      await toast.getByRole("button", { name: messages.common.closeMessage, exact: true }).focus();
      await check(page, "el aviso", toast, [`button "${messages.common.closeMessage}"`]);
    } finally {
      if ((await star.getAttribute("aria-pressed")) === "true") await star.press("Space");
      await expect(star).toHaveAttribute("aria-pressed", "false");
    }
    expect(problems()).toEqual([]);
  });

  test("los dos diálogos de ARCO a 360 px", async ({ page }) => {
    const { admin, empleada } = e2eAccounts().accounts;
    const remove = () => withDb((db) => db.query("DELETE FROM public.arco_requests WHERE description = $1", [MARK]));
    await remove();
    try {
      await withDb((db) =>
        db.query("INSERT INTO public.arco_requests (tenant_id, requester_id, subject_id, request_type, description, due_date) VALUES ($1, $2, $3, 'acceso', $4, current_date + 20)", [
          DEMO_TENANT,
          admin.userId,
          empleada.userId,
          MARK,
        ]),
      );
      const problems = watchPage(page);
      await page.setViewportSize({ width: 360, height: HEIGHTS[360] });
      await openProtected(page, "/admin-center/arco");
      await page.getByRole("button", { name: messages.arco.newRequest }).press("Enter");
      const dialog = page.locator("dialog[open]");
      await expect(dialog.getByRole("heading", { name: messages.arco.newRequest })).toBeVisible();
      await check(page, "la solicitud nueva", dialog, ['button "Cerrar"']);
      await page.keyboard.press("Escape");
      await page.getByRole("button").filter({ hasText: MARK }).press("Enter");
      await expect(dialog.getByRole("heading", { name: messages.arco.detail.heading })).toBeVisible();
      await check(page, "el detalle de una solicitud", dialog, ['button "Cerrar"']);
      expect(problems()).toEqual([]);
    } finally {
      await remove();
    }
  });
});
