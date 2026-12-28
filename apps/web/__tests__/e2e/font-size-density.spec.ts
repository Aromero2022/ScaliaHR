// D18, D40 (PR 7h-2): the font size and the density each person chooses, on
// the production image, stored in the database and rendered by the server.
// 1. «Muy grande» (125 %) at 360 px, on every page of the e2e list and in the
//    6 presets: no horizontal scroll, nothing cut, on top of something else or
//    out of reach; at 768 and 1280 px too, in Clean.
// 2. No control loses height: with «Compacta» and with each font size, one of
//    44 px or more stays at 44 or more, and none under it gets smaller.
// 3. axe with «Muy grande» and with «Compacta» at 360, 768 and 1280 px, light
//    and dark, in the 6 presets, and the page keeps its landmarks and its
//    navigation where they were (D41).
// 4. The measures: the root at 16, 18 and 20 px; rows from 16 to 8 px, cards
//    and sections from 24 to 16; and the phone's tables, the same in both
//    densities.
// 5. The card of a goal with a long title and description, which the demo data
//    does not have: at 360 px with «Muy grande» it is read whole.
// The form, the first paint and «Restablecer» are display-preferences.spec.ts's.
import { expect, test, type Page } from "@playwright/test";
import type { DisplayPreferences } from "../../src/lib/preferences/display";
import { PRESETS } from "../../src/lib/theme/presets";
import { PRESET_IDS } from "../../src/lib/theme/tokens";
import { expectNoWcagViolations } from "./support/axe";
import { setStoredPreferences } from "./support/display-preferences";
import { e2eAccounts, storageStatePath } from "./support/env";
import { withDb } from "./support/local-stack";
import { HEIGHTS, PROTECTED_PAGES, WIDTHS, expectWhole, layoutProblems, openProtected, structure, watchPage, type Role } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";
import { MODES, applyPreset, setMode, settle } from "./support/theme";

const userId = (role: Role) => e2eAccounts().accounts[role].userId;

/** What the server named on <html>, and the size it gives the root. */
const root = (page: Page) =>
  page.evaluate(() => {
    const { fontSize, density } = document.documentElement.dataset;
    return { fontSize: fontSize ?? null, density: density ?? null, px: getComputedStyle(document.documentElement).fontSize };
  });

type Look = Partial<Pick<DisplayPreferences, "fontSize" | "density">>;

/** Every control on screen with its height under each look, put on <html> as the server would (the stylesheet is the shipped one). */
const controlHeights = (page: Page, looks: Look[]) =>
  page.evaluate((all) => {
    const html = document.documentElement;
    const stored = { fontSize: html.dataset.fontSize, density: html.dataset.density };
    const put = (key: "fontSize" | "density", value: string | undefined) => {
      if (value === undefined) delete html.dataset[key];
      else html.dataset[key] = value;
    };
    const controls = [...document.querySelectorAll("a[href], button, input:not([type=hidden]), select, textarea, summary, label:has(input)")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && getComputedStyle(el).visibility === "visible";
    });
    const heights = all.map((look) => {
      put("fontSize", look.fontSize);
      put("density", look.density);
      return controls.map((el) => el.getBoundingClientRect().height);
    });
    put("fontSize", stored.fontSize);
    put("density", stored.density);
    return controls.map((el, i) => ({
      control: `${el.tagName.toLowerCase()} «${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30)}»`,
      heights: heights.map((h) => h[i]),
    }));
  }, looks);

const LOOKS: Look[] = [{}, { density: "compact" }, { fontSize: "large" }, { fontSize: "extra_large" }, { fontSize: "extra_large", density: "compact" }];

for (const role of ["empleada", "admin"] as const satisfies readonly Role[]) {
  test.describe(`«Muy grande» en cada página (${role}, D18)`, () => {
    test.use({ storageState: async ({}, provide) => provide(storageStatePath(role)) });
    test.beforeAll(() => setStoredPreferences(userId(role), { fontSize: "extra_large" }));
    test.afterAll(() => setStoredPreferences(userId(role), null));

    for (const target of PROTECTED_PAGES.filter((p) => p.roles.includes(role))) {
      test(`${target.name}: a 360 px nada se sale ni se corta en los 6 estilos, y ningún control queda bajo 44 px`, async ({ page }) => {
        const problems = watchPage(page);
        await page.setViewportSize({ width: 360, height: HEIGHTS[360] });
        await openProtected(page, target.path);
        expect(await root(page)).toEqual({ fontSize: "extra_large", density: null, px: "20px" });

        const whole = async (where: string) => {
          const larger = await layoutProblems(page);
          await page.evaluate(() => (document.documentElement.style.fontSize = "100%"));
          expect((await root(page)).px).toBe("16px");
          const before = await layoutProblems(page);
          await page.evaluate(() => (document.documentElement.style.fontSize = ""));
          expectWhole(larger, `${target.name} ${where} at 125 %`, before);
        };
        for (const id of PRESET_IDS) {
          await applyPreset(page, PRESETS[id]);
          await whole(`${id} 360px`);
        }
        await applyPreset(page, PRESETS.clean);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: HEIGHTS[width] });
          await settle(page);
          if (width !== 360) await whole(`clean ${width}px`);
          const controls = await controlHeights(page, LOOKS);
          expect(controls.length, "controls measured").toBeGreaterThan(4);
          const shrunk = controls.filter(({ heights: [today, ...others] }) => others.some((h) => h < Math.min(44, today) - 0.5));
          expect(shrunk, `controls under 44 px, or smaller than today's, at ${width} px`).toEqual([]);
        }
        expect(problems()).toEqual([]);
      });
    }
  });
}

test.describe("«Muy grande» y «Compacta» con axe en los 6 estilos (D18, D41)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });
  test.beforeEach(() => setStoredPreferences(userId("empleada"), null));
  test.afterAll(() => setStoredPreferences(userId("empleada"), null));

  for (const [name, look] of [
    ["Muy grande", { fontSize: "extra_large" }],
    ["Compacta", { density: "compact" }],
  ] as const) {
    for (const width of WIDTHS) {
      test(`«${name}» en Empleados a ${width} px: axe en claro y oscuro, y todo sigue en su lugar`, async ({ page }) => {
        test.setTimeout(90_000);
        const problems = watchPage(page);
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await openProtected(page, "/employees");
        const before = await structure(page);
        await setStoredPreferences(userId("empleada"), look);
        await openProtected(page, "/employees");
        expect(await root(page)).toEqual("fontSize" in look ? { ...look, density: null, px: "20px" } : { ...look, fontSize: null, px: "16px" });
        for (const id of PRESET_IDS) {
          await applyPreset(page, PRESETS[id]);
          for (const mode of MODES.filter((m) => m.contrast === "no-preference")) {
            await setMode(page, PRESETS[id], mode);
            await expectNoWcagViolations(page, `${name} ${id}/empleados ${width}px (${mode.name})`);
          }
          const layout = await layoutProblems(page);
          expect(layout.horizontalScroll, `${id}: horizontal scroll at ${width} px`).toBe(0);
          expect(layout.unreachable, `${id}: navigation outside the window at ${width} px`).toEqual([]);
          expect(await structure(page), `${id} with «${name}» keeps the page's landmarks and navigation`).toEqual(before);
        }
        expect(problems()).toEqual([]);
      });
    }
  }
});

test.describe("las medidas de cada tamaño y densidad (D18, D40)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });
  test.beforeEach(() => setStoredPreferences(userId("empleada"), null));
  test.afterAll(() => setStoredPreferences(userId("empleada"), null));

  /** On «Empleados»: a cell, the table's head and the gap between the page's sections; on «Inicio»: a card and the gap between two. */
  async function measures(page: Page) {
    await openProtected(page, "/employees");
    const table = await page.evaluate(() => {
      const padding = (selector: string) => {
        const s = getComputedStyle(document.querySelector(selector)!);
        return [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft].map(Number.parseFloat);
      };
      const first = document.querySelector("main h1")!.closest(".space-y-section")!.firstElementChild!;
      return { cell: padding("[role=cell]"), head: padding("[role=columnheader]"), section: Number.parseFloat(getComputedStyle(first).marginBottom) };
    });
    await openProtected(page, "/dashboard");
    const cards = await page.evaluate(() => {
      const grid = document.querySelector("[data-dashboard-grid]")!;
      return { card: Number.parseFloat(getComputedStyle(grid.querySelector("section[data-glass-card]")!).padding), between: Number.parseFloat(getComputedStyle(grid).rowGap) };
    });
    return { ...table, ...cards };
  }

  test("la letra a 16, 18 y 20 px con todo en proporción; «Compacta» baja filas de 16 a 8 px, y tarjetas y secciones de 24 a 16", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
    const comfortable = { cell: [16, 24, 16, 24], head: [12, 24, 12, 24], section: 24, card: 24, between: 24 };
    const compact = { cell: [8, 16, 8, 16], head: [8, 16, 8, 16], section: 16, card: 16, between: 16 };
    const times = (m: typeof compact, k: number) => Object.fromEntries(Object.entries(m).map(([key, v]) => [key, Array.isArray(v) ? v.map((n) => n * k) : v * k]));
    for (const [look, px, expected] of [
      [{} as Look, "16px", comfortable],
      [{ density: "compact" }, "16px", compact],
      [{ fontSize: "large" }, "18px", times(comfortable, 1.125)],
      [{ fontSize: "extra_large", density: "compact" }, "20px", times(compact, 1.25)],
    ] as const) {
      await setStoredPreferences(userId("empleada"), look);
      expect(await measures(page), JSON.stringify(look)).toEqual(expected);
      expect(await root(page)).toEqual({ fontSize: null, density: null, ...look, px });
    }
  });

  test("en el teléfono las tablas son iguales en las dos densidades; desde 768 px cambian", async ({ page }) => {
    const rows = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("[role=table] [role=row], [role=table] [role=cell]")].map((el) => {
          const s = getComputedStyle(el);
          return [el.getAttribute("role"), s.padding, el.getBoundingClientRect().height, el.getBoundingClientRect().width];
        }),
      );
    for (const width of [360, 768] as const) {
      await page.setViewportSize({ width, height: HEIGHTS[width] });
      await setStoredPreferences(userId("empleada"), null);
      await openProtected(page, "/employees");
      const comfortable = await rows();
      expect(comfortable.length).toBeGreaterThan(10);
      await setStoredPreferences(userId("empleada"), { density: "compact" });
      await openProtected(page, "/employees");
      expect((await root(page)).density).toBe("compact");
      if (width === 360) expect(await rows()).toEqual(comfortable);
      else expect(await rows()).not.toEqual(comfortable);
      // The breakpoints do not move with the letter: a table from 768 px, a list of cards under it.
      await setStoredPreferences(userId("empleada"), { fontSize: "extra_large" });
      await openProtected(page, "/employees");
      expect(await page.locator("[role=cell]").first().evaluate((el) => getComputedStyle(el).display === "table-cell")).toBe(width === 768);
    }
  });
});

test.describe("una meta con título y descripción largos (D18, WCAG 1.4.4)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });
  const TITLE = "Reducir a la mitad el tiempo de respuesta del portal de nómina antes del cierre del ejercicio";
  const DESCRIPTION =
    "Medir cada pantalla, corregir las tres más lentas de cada mes y dejar escrito cómo se midió, para que el equipo de operaciones pueda repetir la medición sin ayuda el año que viene.";
  const remove = () =>
    withDb((db) =>
      db.query("DELETE FROM public.performance_goals WHERE tenant_id = $1 AND user_id = $2 AND title = $3", [DEMO_TENANT, userId("empleada"), TITLE]),
    );

  test.beforeEach(async () => {
    await remove();
    await withDb((db) =>
      db.query(
        `INSERT INTO public.performance_goals (tenant_id, user_id, title, description, period_start, period_end)
         VALUES ($1, $2, $3, $4, now() - interval '30 days', now() + interval '300 days')`,
        [DEMO_TENANT, userId("empleada"), TITLE, DESCRIPTION],
      ),
    );
    await setStoredPreferences(userId("empleada"), { fontSize: "extra_large" });
  });
  test.afterEach(async () => {
    await remove();
    await setStoredPreferences(userId("empleada"), null);
  });

  test("a 360 px con «Muy grande» se lee completa", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: HEIGHTS[360] });
    await openProtected(page, "/performance");
    const card = page.locator("[data-glass-card]").filter({ has: page.getByRole("heading", { name: TITLE }) });
    await expect(card).toBeVisible();
    await expect(card.getByText(DESCRIPTION)).toBeVisible();
    // Nothing of it is cut, whatever was cut before at 100 %: no line clamp, no ellipsis.
    const cut = await card.evaluate((el) =>
      [...el.querySelectorAll("h3, p")].filter((n) => n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1).map((n) => n.textContent),
    );
    expect(cut).toEqual([]);
    // Not expectWhole: the ring's percentage is drawn on top of the ring on purpose.
    const { horizontalScroll, offscreen, spilled } = await layoutProblems(page);
    expect({ horizontalScroll, offscreen, spilled }).toEqual({ horizontalScroll: 0, offscreen: [], spilled: [] });
  });
});
