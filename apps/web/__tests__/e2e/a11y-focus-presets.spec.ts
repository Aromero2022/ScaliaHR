// D18, PR 7d-2 (the user's answer 10 of 2026-12-19), widened in PR 7e-2a (the
// focus sweep, the user's answer 8 of PR 7e-2): the focus ring, measured in
// the browser (support/focus-ring.ts says how), on /dashboard, /employees and
// /profile, at 360, 768 and 1280 px and at 1280 px with the browser at 200 %
// (a 640 × 400 window), with each stop also focused from the page's end.
// «Tema» (/admin-center/theme) is measured in admin-theme.spec.ts, with that
// suite's own administrator (D66: one per suite whose pages spend the «api»
// bucket), and /password-change in password-change.spec.ts, the only suite
// that reaches it. Each page is loaded
// once per width and the presets are swapped in place (support/theme.ts); its
// focus order, collected once in Clean light, is the expected list, stop by
// stop. /dashboard runs every preset in its 4 modes and with a navy brand
// header, and the ⌘K dialog the same way; the other pages run Clean in its 4
// modes and with the navy header. In high contrast the header gives way to
// the surface (high-contrast.ts), so the brand changes nothing there. The ⌘K
// dialog is opened once per width: each opening spends a read token
// (listMyPending). Motion is reduced, so the color read is the final one and
// no transition runs (D40's durations drop to 0). The suite is the first of
// its shard (D72), so each page shows the seed of scripts/e2e-accounts.mjs. A
// stop a later preset or mode hid would no longer match :focus-visible, which
// is a miss.
import { expect, test, type Page } from "@playwright/test";
import { storageStatePath, type AccountKey } from "./support/env";
import { CLEAN_VARIANTS, FOCUS_WINDOWS, MAX_STOPS, VARIANTS, collectStops, measureStops, shellStops, sweep, type FocusWindow, type Variant } from "./support/focus-ring";
import { openProtected, watchPage } from "./support/pages";

interface Target {
  path: string;
  account: Exclude<AccountKey, "adminSinFactor">;
  variants: readonly Variant[];
  /** The page's focus order in a window: each stop's role and accessible name. */
  stops: (view: FocusWindow) => readonly string[];
}

const TARGETS: readonly Target[] = [
  // The employee's Home has nothing of its own to focus in the seed: its widgets show, they take no action.
  { path: "/dashboard", account: "empleada", variants: VARIANTS, stops: (view) => shellStops(view, false) },
  // At 768 px the table is wider than its box, so the box takes the focus to scroll it (D43); one page follows.
  {
    path: "/employees",
    account: "empleada",
    variants: CLEAN_VARIANTS,
    stops: (view) => [...shellStops(view, false), 'searchbox "Buscar empleados"', ...(view.width === 768 ? ['region "Empleados"'] : []), 'link "Siguiente →"'],
  },
  { path: "/profile", account: "empleada", variants: CLEAN_VARIANTS, stops: (view) => [...shellStops(view, false), 'link "Elegir qué avisos recibir"', 'link "Apariencia"', 'link "Cambiar contraseña"'] },
];

/** Opens ⌘K with the keyboard, so focus stays keyboard focus, and measures its stops in every variant. */
async function sweepPalette(page: Page, where: string, variants: readonly Variant[]): Promise<string[]> {
  const trigger = page.locator("[data-app-header] button[aria-keyshortcuts]");
  await trigger.focus();
  await page.keyboard.press("Enter");
  const palette = page.getByRole("dialog");
  await expect(palette).toBeVisible();
  await expect(palette.locator(":focus")).toHaveCount(1);
  const inDialog = await collectStops(page, "dialog", true);
  expect(inDialog.closed, `the ⌘K dialog's focus order closes within ${MAX_STOPS} Tab presses`).toBe(true);
  expect(inDialog.names.length, "the ⌘K dialog's focus order").toBeGreaterThan(1);
  const misses = await sweep(page, `${where} ⌘K`, variants, "dialog", (m, at) => (m.zone === "dialog" ? [] : [`${at}: ${m.label}: Tab left the ⌘K dialog`]));
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  return misses;
}

for (const target of TARGETS) {
  test.describe(`el anillo de foco en ${target.path}, medido en el navegador (D18, PR 7d-2 y PR 7e-2a)`, () => {
    test.use({ storageState: async ({}, provide) => provide(storageStatePath(target.account)) });

    for (const view of FOCUS_WINDOWS) {
      const presets = target.variants === VARIANTS ? "los 6 presets" : "Clean";
      test(`a ${view.name} px: las paradas esperadas; el anillo es el token del preset (on-header en la barra), llega a 3:1 y se ve desde el final de la página, en ${presets}, claro, oscuro y alto contraste, también con encabezado de marca`, async ({ page }) => {
        // /dashboard: 6 presets × (4 + 2) modes, about 30 stops each, plus ⌘K's; the others, Clean's 6.
        test.setTimeout(180_000);
        const problems = watchPage(page);
        await page.setViewportSize({ width: view.width, height: view.height });
        await page.emulateMedia({ reducedMotion: "reduce" });
        await openProtected(page, target.path);

        // The focus order as served (Clean, light): whole, starting at the skip link, stop by stop.
        const stops = await collectStops(page, "page", false);
        expect(stops.closed, `the focus order closes within ${MAX_STOPS} Tab presses`).toBe(true);
        // Soft: a different order is reported with the misses of the same run.
        expect.soft(stops.names, "the focus order").toEqual(target.stops(view));
        // Under 768 px «Buscar» and «Cerrar sesión» are on the bar, judged against on-header; from 768 px «Cerrar
        // sesión» goes with the navigation and «Buscar» is the bar's only stop. The rest are not on the bar.
        const zones = (await measureStops(page, "page")).map((m) => m.zone);
        expect.soft(zones.filter((z) => z === "header").length, "stops on the header bar").toBe(view.width < 768 ? 2 : 1);
        expect.soft(zones.filter((z) => z === "dialog"), "stops in a dialog").toEqual([]);
        const misses = await sweep(page, `${target.path} ${view.name}px`, target.variants, "page");
        if (target.path === "/dashboard") misses.push(...(await sweepPalette(page, `${view.name}px`, target.variants)));

        // One line per miss: the points of one ring that fail together say it once.
        expect([...new Set(misses)]).toEqual([]);
        expect(problems()).toEqual([]);
      });
    }
  });
}
