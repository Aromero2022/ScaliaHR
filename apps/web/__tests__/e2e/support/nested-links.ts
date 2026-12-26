// D62, D18 (Phase 11): a link between a page and one that hangs from it. Without a loading.tsx in the segment they share,
// the page asked for sometimes never comes, more on a slow processor (measured on `main` on 2026-12-26: docs/ARCHITECTURE.md,
// D18). Each suite calls these with its own pages and its own account. That no segment is left without the file is
// __tests__/admin-center/tools.test.ts's to say.
import { expect, test, type Browser, type BrowserContextOptions, type Locator, type Page } from "@playwright/test";
import { messages } from "../../../src/lib/i18n/es-MX";
import { expectNoWcagViolations } from "./axe";
import { expectNoSideScroll } from "./glass";
import { withDb } from "./local-stack";
import { HEIGHTS, THEMES, openProtected, setTheme, watchPage } from "./pages";

type NestedPages = {
  list: string;
  detail: string;
  /** Where the link back is, when it is not in the page itself (/employees/[id] has only the menu's). */
  back?: (page: Page) => Locator;
};

const main = (page: Page) => page.getByRole("main");
/** The link to `to` that is on screen: a table draws its rows' links once per width. */
const linkTo = (scope: Locator, to: string) => scope.locator(`a[href="${to}"]`).filter({ visible: true }).first();
const skeleton = (page: Page) => page.locator(".skeleton-region");
/** As postgres: these open more pages in a minute than the reads' limit allows a person (D66). The limit has tests of its own. */
const withReadsToSpare = () => withDb((db) => db.query("DELETE FROM public.rate_limits WHERE action = 'api'"));

/** The page asked for is on screen: its address, a heading that is not the one left behind, and no loading screen over it. */
async function expectArrived(page: Page, to: string, left: string, how: string): Promise<void> {
  await expect.poll(() => new URL(page.url()).pathname, { message: how, timeout: 5_000 }).toBe(to);
  await expect(skeleton(page), `${how}: the loading screen gives way`).toHaveCount(0);
  await expect(main(page).locator("h1").first(), how).not.toHaveText(left);
  await expect(main(page).locator("h1").first(), `${how}: not Next.js's page for a missing address`).not.toHaveText("404");
}

/**
 * There and back, twice with the mouse and twice with Enter, on a processor 4 times slower. Each time in a new context, with
 * nothing of the app in its cache, as when this was measured (D18).
 */
export async function expectLinksArrive(
  browser: Browser,
  storageState: BrowserContextOptions["storageState"],
  { list, detail, back = main }: NestedPages,
): Promise<void> {
  test.setTimeout(120_000);
  await withReadsToSpare();
  for (const round of [1, 2])
    for (const by of ["click", "Enter"] as const)
      for (const [from, to, scope] of [
        [list, detail, main],
        [detail, list, back],
      ] as const) {
        const context = await browser.newContext({ storageState, viewport: { width: 1280, height: HEIGHTS[1280] } });
        const page = await context.newPage();
        const problems = watchPage(page);
        await openProtected(page, from);
        const left = (await main(page).locator("h1").first().textContent()) ?? "";
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        const link = linkTo(scope(page), to);
        if (by === "click") await link.click();
        else await link.press("Enter");
        await expectArrived(page, to, left, `${from} to ${to}, ${by}, round ${round}`);
        expect(problems()).toEqual([]);
        await context.close();
      }
}

/** The loading screen on display: its announcement, shown in full, and axe in light and dark, with no side scroll. */
export async function expectAccessibleSkeleton(page: Page, name: string): Promise<void> {
  // On a full load a second one waits for a moment in the hidden <div id="S:0"> of what React has not revealed yet (D51's
  // amendment of Phase 11), and then takes the first one's place: only the one on screen counts.
  const shown = skeleton(page).filter({ visible: true });
  await expect(shown).toHaveRole("status");
  await expect(shown).toHaveText(messages.common.loading);
  await expect(shown).toHaveCSS("opacity", "1");
  for (const theme of THEMES) {
    await setTheme(page, theme);
    await expectNoWcagViolations(page, `${name} (${theme})`);
  }
  await expectNoSideScroll(page, name);
  // It does not come back once it leaves: it was there for both scans.
  await expect(shown, `${name}: still there after axe`).toHaveCount(1);
}

/** Runs `whileHeld` with a table locked, as postgres: a page that reads it waits, as it would with a slow database. */
export async function withTableLocked(table: string, whileHeld: () => Promise<void>): Promise<void> {
  await withDb(async (db) => {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout = '5s'");
    await db.query(`LOCK TABLE public.${db.escapeIdentifier(table)} IN ACCESS EXCLUSIVE MODE`);
    await whileHeld();
    await db.query("ROLLBACK");
  });
}

/** The loading screen between the two pages, at 360 and 1280 px, while `reads` (a table the second page reads) is locked. */
export async function expectAccessibleLoading(page: Page, { list, detail }: NestedPages, reads: string): Promise<void> {
  test.setTimeout(60_000);
  await withReadsToSpare();
  for (const width of [360, 1280] as const) {
    await page.setViewportSize({ width, height: HEIGHTS[width] });
    await openProtected(page, list);
    const left = (await main(page).locator("h1").first().textContent()) ?? "";
    await withTableLocked(reads, async () => {
      await linkTo(main(page), detail).click();
      await expectAccessibleSkeleton(page, `${list}: pantalla de carga ${width}px`);
    });
    await expectArrived(page, detail, left, `${list} to ${detail}, ${width} px`);
  }
}
