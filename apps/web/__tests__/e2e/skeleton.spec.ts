// D44, rewritten with the user's approval of 2026-11-29 when D36's
// loading.tsx pull request (9c) took out the protected pages' global loading
// state: a slow navigation now keeps the page the user is on until the next
// one arrives, and no skeleton is drawn. Here the test, and only the test,
// holds the server's answer to one navigation for 2 s (Playwright delays that
// RSC response; the app is not changed). A sampler records, every frame for
// 3.2 s from the click, whether a skeleton is in the page and which heading
// main shows. Evidence, per run (with and without reduced motion):
// skeleton/<label>-linea-de-tiempo.json and two screenshots, at about 150 and
// 850 ms after the click (the file names keep D44's -antes-400ms and
// -despues-400ms, from when the skeleton showed after 400 ms).
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { artifactsDir, storageStatePath } from "./support/env";
import { openProtected, watchPage } from "./support/pages";

const HOLD_MS = 2000;
type Sample = { t: number; skeleton: boolean; heading: string | null };

async function slowNavigation(page: Page, label: string) {
  const dir = path.join(artifactsDir(), "skeleton");
  mkdirSync(dir, { recursive: true });
  await openProtected(page, "/dashboard");
  const before = (await page.locator("main h1").first().textContent())?.trim() ?? null;
  // Hold the navigation's RSC answer for /employees; the router's prefetches go through untouched.
  await page.route(
    (url) => url.pathname === "/employees",
    async (route) => {
      const headers = route.request().headers();
      if (headers.rsc === "1" && !headers["next-router-prefetch"]) await new Promise((r) => setTimeout(r, HOLD_MS));
      await route.continue();
    },
  );
  const link = page.locator("nav[data-collapsed]").getByRole("link", { name: "Empleados" });
  await link.evaluate((a) => {
    const w = window as unknown as { __samples: Sample[]; __sampled: boolean };
    w.__samples = [];
    w.__sampled = false;
    a.addEventListener(
      "click",
      () => {
        const start = performance.now();
        const tick = () => {
          w.__samples.push({
            t: Math.round(performance.now() - start),
            skeleton: !!document.querySelector(".skeleton-region, .skeleton-block"),
            heading: document.querySelector("main h1")?.textContent?.trim() ?? null,
          });
          if (performance.now() - start < 3200) requestAnimationFrame(tick);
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
  await expect(page).toHaveURL(/\/employees$/);
  // The employees page itself, not an error page with the same heading.
  await expect(page.getByRole("table", { name: "Empleados" })).toBeVisible();
  await page.waitForFunction(() => (window as unknown as { __sampled: boolean }).__sampled);
  const samples = await page.evaluate(() => (window as unknown as { __samples: Sample[] }).__samples);
  const replaced = samples.find((s) => s.heading !== before);
  const timeline = {
    holdMs: HOLD_MS,
    frames: samples.length,
    headingBefore: before,
    skeletonFrames: samples.filter((s) => s.skeleton).length,
    replacedAtMs: replaced?.t ?? null,
    headingAfter: replaced?.heading ?? null,
    samples,
  };
  writeFileSync(path.join(dir, `${label}-linea-de-tiempo.json`), JSON.stringify(timeline, null, 2));
  return timeline;
}

test.describe("navegación lenta sin estado de carga global", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")), viewport: { width: 1280, height: 800 } });

  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    test(`la página anterior se queda hasta que llega la nueva, sin esqueleto (${reducedMotion === "reduce" ? "movimiento reducido" : "movimiento"})`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion });
      const problems = watchPage(page);
      const t = await slowNavigation(page, reducedMotion === "reduce" ? "movimiento-reducido" : "movimiento");
      expect(t.headingBefore, "the dashboard's heading before the click").toBeTruthy();
      expect(t.skeletonFrames, "no skeleton in any frame").toBe(0);
      // While the answer is held, the page the user is on stays, heading included.
      const held = t.samples.filter((s) => s.t < HOLD_MS - 100);
      expect(held.length, "frames sampled while the answer is held").toBeGreaterThan(10);
      for (const s of held) expect(s.heading).toBe(t.headingBefore);
      expect(t.replacedAtMs, "the new page replaces it").not.toBeNull();
      expect(t.replacedAtMs!).toBeGreaterThanOrEqual(HOLD_MS - 100);
      expect(t.headingAfter).toBe("Empleados");
      await expect(page.locator(".skeleton-region, .skeleton-block")).toHaveCount(0);
      expect(problems()).toEqual([]);
    });
  }
});
