// D44, rewritten with the user's approval of 2026-11-29 (with this scope only)
// when D36's pull request moved the page skeleton from a server loading.tsx to
// the client: a slow in-app navigation shows the skeleton in the shape of the
// destination after SKELETON_DELAY_MS, announces "Cargando…" and removes it
// when the page arrives; a fast one shows nothing. Here the test, and only the
// test, holds the server's answer to the navigation to /employees for 2 s
// (Playwright delays that RSC response; the app is not changed). A sampler
// records, every frame for 5 s from the click, the skeleton (its shape,
// opacity and shimmer), the live region's text, the content's aria-busy and
// the visible heading. Evidence: skeleton/<label>-linea-de-tiempo.json and two
// screenshots per run (about 150 and 850 ms after the click; the file names
// keep D44's -antes-400ms and -despues-400ms), and the skeleton at 360, 768
// and 1280 px in light and dark (captures/esqueleto/).
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { SKELETON_DELAY_MS } from "../../src/lib/navigation/skeleton-delay";
import { artifactsDir, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, openProtected, setTheme, watchPage } from "./support/pages";

const HOLD_MS = 2000;
type Sample = {
  t: number;
  skeleton: boolean;
  shape: string | null;
  opacity: number | null;
  shimmer: string | null;
  live: string;
  busy: boolean;
  heading: string | null;
};

/** Holds the navigation's RSC answer for /employees; the router's prefetches go through untouched. */
async function holdEmployees(page: Page) {
  await page.route(
    (url) => url.pathname === "/employees",
    async (route) => {
      const headers = route.request().headers();
      if (headers.rsc === "1" && !headers["next-router-prefetch"]) await new Promise((r) => setTimeout(r, HOLD_MS));
      await route.continue();
    },
  );
}

/** The first visible in-app link to a page, whatever navigation the width shows. */
const linkTo = (page: Page, href: string) => page.locator(`a[href="${href}"]:visible`).first();

async function sampledClick(page: Page, link: Locator, label: string) {
  const dir = path.join(artifactsDir(), "skeleton");
  mkdirSync(dir, { recursive: true });
  const before = (await page.locator("main h1").first().textContent())?.trim() ?? null;
  await link.evaluate((a) => {
    const w = window as unknown as { __samples: Sample[]; __sampled: boolean };
    w.__samples = [];
    w.__sampled = false;
    a.addEventListener(
      "click",
      () => {
        const start = performance.now();
        const tick = () => {
          const main = document.querySelector("main");
          const region = main?.querySelector(".skeleton-region") ?? null;
          const block = region?.querySelector(".skeleton-block") ?? null;
          const heading = [...document.querySelectorAll("main h1")].find((h) => h.getClientRects().length > 0);
          w.__samples.push({
            t: Math.round(performance.now() - start),
            skeleton: !!region,
            shape: region?.getAttribute("data-shape") ?? null,
            opacity: region ? Number(getComputedStyle(region).opacity) : null,
            shimmer: block ? getComputedStyle(block).animationName : null,
            live: main?.querySelector("[aria-live='polite']")?.textContent?.trim() ?? "",
            busy: main?.querySelector("[data-navigation-content]")?.getAttribute("aria-busy") === "true",
            heading: heading?.textContent?.trim() ?? null,
          });
          if (performance.now() - start < 5000) requestAnimationFrame(tick);
          else w.__sampled = true;
        };
        requestAnimationFrame(tick);
      },
      { capture: true, once: true },
    );
  });
  await link.click();
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(dir, `${label}-antes-400ms.png`) });
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(dir, `${label}-despues-400ms.png`) });
  await page.waitForFunction(() => (window as unknown as { __sampled: boolean }).__sampled);
  const samples = await page.evaluate(() => (window as unknown as { __samples: Sample[] }).__samples);
  const appeared = samples.find((s) => s.skeleton);
  const removed = appeared && samples.find((s) => s.t > appeared.t && !s.skeleton);
  const replaced = samples.find((s) => s.heading !== null && s.heading !== before);
  const timeline = {
    skeletonDelayMs: SKELETON_DELAY_MS,
    frames: samples.length,
    headingBefore: before,
    appearedAtMs: appeared?.t ?? null,
    removedAtMs: removed?.t ?? null,
    replacedAtMs: replaced?.t ?? null,
    headingAfter: replaced?.heading ?? null,
    samples,
  };
  writeFileSync(path.join(dir, `${label}-linea-de-tiempo.json`), JSON.stringify(timeline, null, 2));
  return timeline;
}

test.describe("esqueleto de cliente en la navegación", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")), viewport: { width: 1280, height: 800 } });

  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    const motion = reducedMotion === "reduce" ? "movimiento reducido" : "movimiento";

    test(`navegación lenta: aparece después del umbral con la forma de /employees, se anuncia y se va al llegar la página (${motion})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion });
      const problems = watchPage(page);
      await openProtected(page, "/dashboard");
      await holdEmployees(page);
      const t = await sampledClick(page, linkTo(page, "/employees"), reducedMotion === "reduce" ? "movimiento-reducido" : "movimiento");

      // Nothing before the threshold: the page the user is on stays (a server loading.tsx drew it at once).
      const early = t.samples.filter((s) => s.t < SKELETON_DELAY_MS);
      expect(early.length, "frames sampled before the threshold").toBeGreaterThan(5);
      for (const s of early) {
        expect(s.skeleton, `no skeleton at ${s.t} ms`).toBe(false);
        expect(s.heading).toBe(t.headingBefore);
      }
      expect(t.appearedAtMs, "the skeleton appears").not.toBeNull();
      expect(t.appearedAtMs!).toBeGreaterThanOrEqual(SKELETON_DELAY_MS);
      expect(t.appearedAtMs!).toBeLessThan(SKELETON_DELAY_MS + 400);
      const shown = t.samples.filter((s) => s.skeleton);
      expect(shown.length, "frames with the skeleton").toBeGreaterThan(10);
      for (const s of shown) {
        expect(s.shape, "the shape of /employees").toBe("list");
        expect(s.opacity, "visible as soon as it is drawn").toBe(1);
        expect(s.live, "announced in the live region").toBe("Cargando…");
        expect(s.busy, "the content is aria-busy").toBe(true);
        expect(s.heading, "the previous page is hidden").toBeNull();
        expect(s.shimmer).toBe(reducedMotion === "reduce" ? "none" : "skeleton-shimmer");
      }
      // It goes when the page arrives, not before.
      expect(t.removedAtMs, "the page replaces it").not.toBeNull();
      expect(t.removedAtMs!).toBeGreaterThanOrEqual(HOLD_MS - 100);
      for (const s of t.samples.filter((s) => s.t >= t.removedAtMs!)) {
        expect(s.skeleton).toBe(false);
        expect(s.live).toBe("");
        expect(s.busy).toBe(false);
      }
      expect(t.headingAfter).toBe("Empleados");
      await expect(page).toHaveURL(/\/employees$/);
      await expect(page.getByRole("table", { name: "Empleados" })).toBeVisible();
      await expect(page.locator("main .skeleton-region")).toHaveCount(0);
      expect(problems()).toEqual([]);
    });

    test(`navegación rápida: no lo muestra (${motion})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion });
      const problems = watchPage(page);
      // Warm the destination once, then go back and navigate to it without holding anything.
      await openProtected(page, "/profile");
      await openProtected(page, "/dashboard");
      const t = await sampledClick(page, linkTo(page, "/profile"), reducedMotion === "reduce" ? "rapida-movimiento-reducido" : "rapida-movimiento");
      expect(t.samples.filter((s) => s.skeleton), "no skeleton in any frame").toEqual([]);
      expect(t.samples.filter((s) => s.live !== ""), "nothing announced").toEqual([]);
      expect(t.replacedAtMs, "the profile arrived").not.toBeNull();
      expect(t.replacedAtMs!, "a fast navigation: it arrived before the threshold").toBeLessThan(SKELETON_DELAY_MS);
      await expect(page).toHaveURL(/\/profile$/);
      expect(problems()).toEqual([]);
    });
  }

  test("capturas del esqueleto a 360, 768 y 1280 px, claro y oscuro", async ({ page }) => {
    const problems = watchPage(page);
    const dir = path.join(artifactsDir(), "captures", "esqueleto");
    mkdirSync(dir, { recursive: true });
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      for (const theme of THEMES) {
        await openProtected(page, "/dashboard");
        await setTheme(page, theme);
        await holdEmployees(page);
        await linkTo(page, "/employees").click();
        // Whatever draws it, the capture waits for a fully visible skeleton.
        await page.waitForFunction(() => {
          const region = document.querySelector("main .skeleton-region");
          return !!region && getComputedStyle(region).opacity === "1";
        });
        await page.screenshot({ path: path.join(dir, `esqueleto-${width}-${theme === "light" ? "claro" : "oscuro"}.png`) });
        // Soft, so that against main (whose skeleton has no shape) every capture is still taken.
        expect.soft(await page.locator("main .skeleton-region").getAttribute("data-shape")).toBe("list");
        await expect(page.getByRole("table", { name: "Empleados" })).toBeVisible();
        await page.unrouteAll({ behavior: "wait" });
      }
    }
    expect(problems()).toEqual([]);
  });
});
