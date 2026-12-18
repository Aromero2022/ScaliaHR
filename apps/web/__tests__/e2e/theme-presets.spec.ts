// D18, PR 7b: the six presets on real pages of the production image, at 360,
// 768 and 1280 px. Each preset passes axe in light, dark and both
// high-contrast variants, and changes only the skin: the same page, the same
// navigation, no horizontal scroll and nothing out of the window's reach.
// Each test loads its page once; the presets are swapped in place
// (support/theme.ts), so 24 scans cost one render of the page.
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { PRESETS } from "../../src/lib/theme/presets";
import { PRESET_IDS } from "../../src/lib/theme/tokens";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { HEIGHTS, WIDTHS, captureFullPage, layoutProblems, openProtected, watchPage } from "./support/pages";
import { MODES, applyPreset, setMode } from "./support/theme";

const TARGETS = [
  { name: "login", path: "/login", session: false },
  { name: "inicio", path: "/dashboard", session: true },
  { name: "empleados", path: "/employees", session: true },
] as const;

/**
 * What a preset must leave alone: the landmarks and the links of every
 * navigation, in order, and where each landmark is: shown or hidden, its
 * position, and its side of <main> (a sidebar stays a sidebar, a bar stays a
 * bar). Sides, not pixels: a preset's font may change heights.
 */
const structure = (page: Page) =>
  page.evaluate(() => {
    const main = document.querySelector("main")?.getBoundingClientRect();
    const place = (el: Element) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (s.display === "none" || s.visibility === "hidden" || r.width === 0 || r.height === 0) return "hidden";
      const side = !main || el.tagName === "MAIN" ? "" : r.right <= main.left + 1 ? " left" : r.left >= main.right - 1 ? " right" : " across";
      return `${s.position}${side}`;
    };
    return {
      landmarks: [...document.querySelectorAll("header, nav, main, aside, footer")].map(
        (el) => `${el.tagName}:${el.getAttribute("aria-label") ?? ""}:${place(el)}`,
      ),
      links: [...document.querySelectorAll("nav a")].map((a) => `${a.getAttribute("href")}|${a.textContent?.trim()}`),
    };
  });

for (const target of TARGETS) {
  test.describe(`presets en ${target.name} (D18)`, () => {
    if (target.session) test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

    for (const width of WIDTHS) {
      test(`${target.name} a ${width} px: los 6 presets con axe en claro, oscuro y alto contraste`, async ({ page }) => {
        // 6 presets × 4 modes = 24 axe scans on one load, and 12 full-page
        // captures: under 30 s locally.
        test.setTimeout(120_000);
        const problems = watchPage(page);
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        if (target.session) await openProtected(page, target.path);
        else {
          await page.goto(target.path);
          await expect(page.getByRole("heading", { name: "Inicia sesión en tu cuenta" })).toBeVisible();
          await page.waitForLoadState("networkidle");
        }
        const before = await structure(page);

        for (const id of PRESET_IDS) {
          const preset = PRESETS[id];
          await applyPreset(page, preset);
          for (const mode of MODES) {
            await setMode(page, preset, mode);
            if (mode.contrast === "no-preference") {
              const layout = await layoutProblems(page);
              expect(layout.horizontalScroll, `${id} ${mode.name}: horizontal scroll at ${width} px`).toBe(0);
              expect(layout.unreachable, `${id} ${mode.name}: navigation outside the window at ${width} px`).toEqual([]);
            }
            await expectNoWcagViolations(page, `preset ${id}/${target.name} ${width}px (${mode.name})`);
            if (mode.contrast === "no-preference") {
              await captureFullPage(page, path.join(artifactsDir(), "captures", "presets", id, `${target.name}-${width}-${mode.name}.png`));
            }
          }
          expect(await structure(page), `${id} keeps the page's landmarks and navigation`).toEqual(before);
        }
        expect(problems()).toEqual([]);
      });
    }
  });
}
