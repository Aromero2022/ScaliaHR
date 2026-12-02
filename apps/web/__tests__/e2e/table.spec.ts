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
import { expectNoWcagViolations } from "./support/axe";
import { storageStatePath } from "./support/env";
import { withDb } from "./support/local-stack";
import { layoutProblems, openProtected, watchPage } from "./support/pages";

const HEADERS = ["Empleado", "Puesto", "Departamento", "Número de empleado", "Estado", "Acciones"];
const LABELS = HEADERS.slice(0, 5); // the action column has no card label
const PROFILE = /^Ver perfil de /;
const DEMO_TENANT = "a0000000-0000-0000-0000-000000000001";
/** «All Employees» of the demo seed: every active person is in it. */
const ALL_EMPLOYEES = "cc100000-0000-0000-0000-000000000002";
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

// D59 (Phase 10, PR 7), pending from 9c: the rest of Table on /employees. The
// border of the layout (767 and 769 px around the md breakpoint of 768), an
// account that is not an admin, the second page, the search (?q=) and the
// empty state, each with axe and no horizontal scroll.
const showing = (text: string | null) => {
  const m = /Mostrando (\d+)–(\d+) de (\d+)/.exec(text ?? "");
  if (!m) throw new Error(`no "Mostrando" in ${text}`);
  return { from: Number(m[1]), to: Number(m[2]), total: Number(m[3]) };
};
const names = (page: Page) =>
  page.getByRole("table", { name: "Empleados" }).getByRole("rowgroup").nth(1).getByRole("row").evaluateAll((rows) =>
    rows.map((r) => r.querySelector("p.font-medium")?.textContent ?? ""),
  );

test.describe("empleados: el resto de Table (D59, PR 7; pendiente de la 9c)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });

  test("el borde: tarjetas a 767 px, tabla a 769 px", async ({ page }) => {
    const problems = watchPage(page);
    for (const [width, layout] of [
      [767, "block"],
      [769, "table"],
    ] as const) {
      await page.setViewportSize({ width, height: 900 });
      await openProtected(page, "/employees");
      const { table, row } = await rendered(page);
      expect(await display(table), `${width} px`).toBe(layout);
      expect(await display(row), `${width} px`).toBe(layout === "table" ? "table-row" : "block");
      await labels(row, layout === "block");
      expect(await horizontalScroll(page), `${width} px`).toBeLessThanOrEqual(0);
    }
    expect(problems()).toEqual([]);
  });

  test("?page=2: la segunda página, sin repetir a nadie de la primera, con Anterior y teclado", async ({ page }) => {
    const problems = watchPage(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await openProtected(page, "/employees");
    // In main: a full load streams the page, and for a moment a hidden copy of it sits outside main.
    const shown = () => page.getByRole("main").getByText(/^Mostrando /);
    const first = showing(await shown().textContent());
    expect(first.total, "the demo seed has more than one page of active employees").toBeGreaterThan(20);
    const firstNames = await names(page);
    // «Siguiente» by keyboard.
    await page.getByRole("link", { name: "Siguiente →" }).focus();
    await page.keyboard.press("Enter");
    await page.waitForURL((u) => u.pathname === "/employees" && u.searchParams.get("page") === "2");
    await expect(shown()).toHaveText(/^Mostrando 21–/);
    const second = showing(await shown().textContent());
    expect(second).toEqual({ from: 21, to: Math.min(40, first.total), total: first.total });
    const secondNames = await names(page);
    expect(secondNames).toHaveLength(second.to - second.from + 1);
    expect(secondNames.filter((n) => firstNames.includes(n))).toEqual([]);
    await expect(page.getByRole("link", { name: "← Anterior" })).toHaveAttribute("href", "/employees");
    await expect(page.getByRole("main").getByText(`2 / ${Math.ceil(first.total / 20)}`)).toBeVisible();
    await rendered(page);
    expect(await horizontalScroll(page)).toBeLessThanOrEqual(0);
    await expectNoWcagViolations(page, "empleados página 2 (light)");
    expect(problems()).toEqual([]);
  });

  test("?q=: solo quien coincide, en las dos disposiciones", async ({ page }) => {
    const problems = watchPage(page);
    for (const width of [1280, 360]) {
      await page.setViewportSize({ width, height: 900 });
      await openProtected(page, "/employees?q=Laura");
      await expect(page.getByRole("main").getByRole("searchbox")).toHaveValue("Laura");
      const found = await names(page);
      expect(found.length, `${width} px`).toBeGreaterThan(0);
      for (const name of found) expect(name).toMatch(/Laura/);
      await rendered(page);
      expect(await horizontalScroll(page)).toBeLessThanOrEqual(0);
    }
    await expectNoWcagViolations(page, "empleados búsqueda (light)");
    expect(problems()).toEqual([]);
  });

  test("el estado vacío: lo dice, sin tabla ni paginación", async ({ page }) => {
    const problems = watchPage(page);
    for (const width of [1280, 360]) {
      await page.setViewportSize({ width, height: 900 });
      await openProtected(page, "/employees?q=zzzznadie");
      await expect(page.getByRole("main")).toContainText('No se encontraron empleados para "zzzznadie".');
      await expect(page.getByRole("table", { name: "Empleados" })).toHaveCount(0);
      await expect(page.getByRole("main").getByText(/^Mostrando /)).toHaveCount(0);
      expect(await horizontalScroll(page)).toBeLessThanOrEqual(0);
    }
    await expectNoWcagViolations(page, "empleados vacío (light)");
    expect(problems()).toEqual([]);
  });
});

test.describe("empleados: una cuenta que no es admin (D47; pendiente de la 9c)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

  for (const width of [1280, 360]) {
    test(`cada fila una vez, y «Ver perfil» solo donde puede abrirlo, a ${width} px`, async ({ page }) => {
      const problems = watchPage(page);
      await page.setViewportSize({ width, height: 900 });
      await openProtected(page, "/employees");
      const table = page.getByRole("table", { name: "Empleados" });
      const rows = table.getByRole("rowgroup").nth(1).getByRole("row");
      const count = await rows.count();
      expect(count).toBeGreaterThan(0);
      const rowNames = await names(page);
      expect(new Set(rowNames).size, "each employee once").toBe(count);
      // An employee opens only the profiles of their population (D47): fewer links than rows, each one at most once.
      const links = page.getByRole("link", { name: PROFILE, includeHidden: true });
      const linkCount = await links.count();
      expect(linkCount).toBeLessThan(count);
      for (let i = 0; i < count; i++) expect(await rows.nth(i).getByRole("link", { name: PROFILE }).count()).toBeLessThanOrEqual(1);
      expect(await display(table)).toBe(width >= 768 ? "table" : "block");
      expect(await horizontalScroll(page)).toBeLessThanOrEqual(0);
      await expectNoWcagViolations(page, `empleados sin ser admin ${width} (light)`);
      expect(problems()).toEqual([]);
    });
  }
});


// D59 (Phase 10, PR 7; observation of PR 6): a long address at 768 px. The
// test adds one active person of the demo tenant (in «All Employees», so the
// employee account sees that person) whose address has no break, opens
// /employees on that person at the narrowest table width, and removes the
// row; the setup removes it too if a run died here. Rows of the integration tests once did the same on local
// databases (link-owner.test.ts now cleans its own).
const LONG = {
  id: "e2e07680-0000-4000-8000-000000000768",
  email: "gabriela.fernanda.de.la.o.muylargo.para.probar.la.tabla@e2e-tabla.scaliahr.test",
};

test.describe("empleados: un correo largo a 768 px (D59, PR 7)", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("empleada")) });

  test("el correo se parte dentro de su celda; la caja de la tabla, si desborda, recibe el foco y se desplaza con el teclado; axe limpio", async ({ page }) => {
    const problems = watchPage(page);
    await withDb((db) =>
      db.query(
        `WITH u AS (
           INSERT INTO public.users (id, tenant_id, email, first_name, last_name, status, hire_date, employee_id, department_id)
           SELECT $1, $2, $3, 'Fernanda', 'Muylargo (e2e)', 'ACTIVE', now(), 'E2E-0768',
                  (SELECT id FROM public.departments WHERE tenant_id = $2 ORDER BY created_at LIMIT 1)
           RETURNING id, tenant_id)
         INSERT INTO public.group_members (tenant_id, group_id, user_id) SELECT tenant_id, $4, id FROM u`,
        [LONG.id, DEMO_TENANT, LONG.email, ALL_EMPLOYEES],
      ),
    );
    try {
      await page.setViewportSize({ width: 768, height: 1024 });
      await openProtected(page, "/employees?q=muylargo");
      const table = page.getByRole("table", { name: "Empleados" });
      await expect(table).toContainText(LONG.email);
      expect(await display(table)).toBe("table");
      expect(await horizontalScroll(page)).toBeLessThanOrEqual(0);
      // The address breaks inside its cell: it is no wider than the first column.
      const fits = await table.evaluate((el, email) => {
        const line = [...el.querySelectorAll("p")].find((p) => p.textContent === email)!;
        return line.scrollWidth <= (line.closest("[role='cell']") as HTMLElement).clientWidth;
      }, LONG.email);
      expect(fits, "the address is wider than its cell").toBe(true);
      // At 768 px the six columns do not fit beside the menu and the table scrolls in its own box (D43, measured with the
      // seed alone too): that box is a region the keyboard reaches and scrolls, though no cell here holds a link.
      expect(await table.evaluate((el) => el.parentElement!.scrollWidth - el.parentElement!.clientWidth)).toBeGreaterThan(0);
      await expect(table.getByRole("link")).toHaveCount(0);
      const box = page.getByRole("region", { name: "Empleados" });
      await expect(box).toHaveAttribute("tabindex", "0");
      await box.focus();
      await page.keyboard.press("ArrowRight");
      await expect.poll(() => box.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
      await expectNoWcagViolations(page, "empleados correo largo 768 (light)");
      // Where everything fits, the box is no region and no tab stop.
      await page.setViewportSize({ width: 1280, height: 900 });
      await expect(box).toHaveCount(0);
      expect(await table.evaluate((el) => el.parentElement!.getAttribute("tabindex"))).toBeNull();
      expect(problems()).toEqual([]);
    } finally {
      await withDb((db) => removeLong(db));
    }
  });
});

/** Removes the long-address person and their group membership (also from scripts/e2e-accounts.mjs, by the same id). */
async function removeLong(db: import("pg").Client) {
  await db.query("DELETE FROM public.group_members WHERE tenant_id = $1 AND user_id = $2", [DEMO_TENANT, LONG.id]);
  await db.query("DELETE FROM public.users WHERE tenant_id = $1 AND id = $2", [DEMO_TENANT, LONG.id]);
}
