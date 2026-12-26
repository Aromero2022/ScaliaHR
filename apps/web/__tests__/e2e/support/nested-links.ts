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
}

/**
 * There and back, twice with the mouse and twice with Enter, on a processor 4 times slower. Each time in a browser that has
 * nothing of the app: with its files already in the cache, the same links failed much less on `main`.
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
  await expect(skeleton(page)).toHaveRole("status");
  await expect(skeleton(page)).toHaveText(messages.common.loading);
  await expect(skeleton(page)).toHaveCSS("opacity", "1");
  for (const theme of THEMES) {
    await setTheme(page, theme);
    await expectNoWcagViolations(page, `${name} (${theme})`);
  }
  await expectNoSideScroll(page, name);
}

/**
 * The loading screen between the two pages, at 360 and 1280 px. The test, and only the test, holds the router's answer
 * (its prefetches go through) until axe has read it.
 */
export async function expectAccessibleLoading(page: Page, { list, detail }: NestedPages): Promise<void> {
  test.setTimeout(60_000);
  await withReadsToSpare();
  for (const width of [360, 1280] as const) {
    await page.setViewportSize({ width, height: HEIGHTS[width] });
    await openProtected(page, list);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const match = (url: URL) => url.pathname === detail;
    await page.route(match, async (route) => {
      const headers = route.request().headers();
      if (headers["rsc"] === "1" && !headers["next-router-prefetch"]) await held;
      await route.continue();
    });
    await linkTo(main(page), detail).click();
    await expectAccessibleSkeleton(page, `${list}: pantalla de carga ${width}px`);
    release();
    await expect(skeleton(page)).toHaveCount(0);
    await expect(main(page).locator("h1").first()).toBeVisible();
    await page.unroute(match);
  }
}
