// D43, each row rendered once (D36, the user's decision of 2026-11-28): on the
// production image, /employees lays out the one markup of Table as a table
// from 768 px and as cards under it. In Chromium, at 1280, 768, 360 and 320 px:
// - each employee once in the whole page, hidden copies included, with one
//   profile link (the seeded admin can view every profile);
// - the six column headers in the accessibility tree at every width, visible
//   from 768 px and visually hidden under it;
// - table display from 768 px and blocks under it, where each card shows the
//   labels of its fields;
// - no horizontal scroll, no console errors, and Tab from the search box goes
//   straight to the first profile link, which shows its focus ring.
// At 320 px it also checks what a reader would lose (layoutProblems); pages.spec.ts
// does that, axe and the captures on the same page at 360, 768 and 1280 px.
import { expect, test, type Locator, type Page } from "@playwright/test";
import { storageStatePath } from "./support/env";
import { layoutProblems, openProtected, watchPage } from "./support/pages";

const HEADERS = ["Empleado", "Puesto", "Departamento", "Número de empleado", "Estado", "Acciones"];
const LABELS = HEADERS.slice(0, 5); // the action column has no card label
const PROFILE = /^Ver perfil de /;
const display = (target: Locator) => target.evaluate((el) => getComputedStyle(el).display);

async function rendered(page: Page) {
  const table = page.getByRole("table", { name: "Empleados" });
  const [head, body] = [table.getByRole("rowgroup").first(), table.getByRole("rowgroup").nth(1)];
  const rows = body.getByRole("row");
  const count = await rows.count();
  expect(count, "employees on the page").toBeGreaterThan(0);
  await expect(head.getByRole("row"), "one header row").toHaveCount(1);
  await expect(head.getByRole("columnheader")).toHaveText(HEADERS);
  for (let i = 0; i < count; i++) {
    await expect(rows.nth(i).getByRole("link", { name: PROFILE }), `one profile link in row ${i + 1}`).toHaveCount(1);
  }
  // Hidden copies included: the earlier markup drew every row twice, once
  // under display:none at each width.
  const everywhere = page.getByRole("link", { name: PROFILE, includeHidden: true });
  await expect(everywhere, "each profile link once in the page").toHaveCount(count);
  const hrefs = await everywhere.evaluateAll((all) => all.map((a) => a.getAttribute("href")));
  expect(new Set(hrefs).size, "each employee once").toBe(count);
  return { table, head, row: rows.first(), first: rows.first().getByRole("link", { name: PROFILE }) };
}

async function labels(row: Locator, visible: boolean) {
  for (const label of LABELS) {
    const text = row.getByText(label, { exact: true });
    await expect(text, `the "${label}" label`).toHaveCount(1);
    if (visible) await expect(text).toBeVisible();
    else await expect(text).toBeHidden();
  }
}

async function tabFromSearch(page: Page, first: Locator) {
  await page.getByRole("main").getByRole("searchbox").focus();
  await page.keyboard.press("Tab");
  await expect(first, "Tab from the search box reaches the first profile link").toBeFocused();
  expect(await first.evaluate((el) => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none")).toBe(true);
}

async function horizontalScroll(page: Page) {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

test.describe("empleados: una sola vez cada fila (D43)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });

  for (const width of [1280, 768]) {
    test(`tabla a ${width} px`, async ({ page }) => {
      const problems = watchPage(page);
      await page.setViewportSize({ width, height: 900 });
      await openProtected(page, "/employees");
      const { table, head, row, first } = await rendered(page);
      expect(await display(table)).toBe("table");
      expect(await display(row)).toBe("table-row");
      expect(await display(row.getByRole("cell").first())).toBe("table-cell");
      const headHeight = await head.evaluate((el) => el.getBoundingClientRect().height);
      expect(headHeight, "the header row is visible").toBeGreaterThan(10);
      await labels(row, false);
      expect(await horizontalScroll(page)).toBeLessThanOrEqual(0);
      await tabFromSearch(page, first);
      expect(problems()).toEqual([]);
    });
  }

  for (const width of [360, 320]) {
    test(`tarjetas a ${width} px`, async ({ page }) => {
      const problems = watchPage(page);
      await page.setViewportSize({ width, height: 800 });
      await openProtected(page, "/employees");
      const { table, head, row, first } = await rendered(page);
      expect(await display(table)).toBe("block");
      expect(await display(row)).toBe("block");
      expect(await display(row.getByRole("cell").first())).toBe("block");
      const hidden = await head.evaluate((el) => {
        const style = getComputedStyle(el);
        const box = el.getBoundingClientRect();
        return style.position === "absolute" && style.overflow === "hidden" && box.width <= 1 && box.height <= 1;
      });
      expect(hidden, "the header row is visually hidden, still in the accessibility tree").toBe(true);
      await labels(row, true);
      expect(await horizontalScroll(page)).toBeLessThanOrEqual(0);
      if (width === 320) {
        const layout = await layoutProblems(page);
        expect(layout, "what a reader would lose at 320 px").toEqual({
          horizontalScroll: 0,
          clipped: [],
          spilled: [],
          overlaps: [],
          offscreen: [],
          unreachable: [],
        });
      }
      await tabFromSearch(page, first);
      expect(problems()).toEqual([]);
    });
  }
});
