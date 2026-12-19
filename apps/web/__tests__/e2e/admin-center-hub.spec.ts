// D62 (Phase 11, PR 1): Administración as a hub, as SuccessFactors' Admin
// Center. The admin finds a tool with «Buscar herramientas» using only the
// keyboard (an ARIA 1.2 combobox: the count said by its status, Down, Up,
// Home, End, Enter, Esc), marks and unmarks a favorite (a toggle button whose
// state survives a reload), all with reduced motion on; the hub reflows at
// 320 px with the list open and keeps its text whole at 200 %; ⌘K lists the
// tools the person may use; the old ARCO route redirects; the employee
// reaches no tool, from the hub, ⌘K or a direct URL. axe runs on each state;
// pages.spec.ts covers the hub and each tool's page at 360, 768 and 1280 px in
// light and dark, and zoom.spec.ts their reflow at 640 px.
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, layoutProblems, openProtected, setTheme, textAt200, watchPage } from "./support/pages";

const HUB = "/admin-center";
const capture = (name: string) => path.join(artifactsDir(), "captures", "administracion", `${name}.png`);

async function signedIn(browser: Browser, person: "empleada" | "admin"): Promise<{ page: Page; done: () => Promise<void>; problems: () => string[] }> {
  const context = await browser.newContext({ storageState: storageStatePath(person), reducedMotion: "reduce" });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** No animation runs while reduced motion is asked for. */
async function expectStill(page: Page, where: string) {
  await expect
    .poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running").length), { message: `${where}: animations with reduced motion` })
    .toBe(0);
}

const search = (page: Page) => page.getByRole("main").getByRole("combobox", { name: "Buscar herramientas" });
const listbox = (page: Page) => page.getByRole("main").getByRole("listbox", { name: "Buscar herramientas" });
const status = (page: Page) => page.getByRole("main").getByRole("status");
const star = (page: Page, tool: string) => page.getByRole("main").getByRole("button", { name: `Favorito: ${tool}`, exact: true });
const favorites = (page: Page) => page.getByRole("region", { name: "Mis favoritos" });

/** Leaves a tool out of the favorites, so each run starts from the same place. */
async function unmark(page: Page, tool: string) {
  const button = star(page, tool);
  if ((await button.getAttribute("aria-pressed")) === "true") {
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "false", { timeout: 15_000 });
  }
}

test.describe("Administración como hub (D62)", () => {
  test("el admin busca una herramienta solo con el teclado y la abre", async ({ browser }) => {
    const admin = await signedIn(browser, "admin");
    const { page } = admin;
    try {
      await openProtected(page, HUB);
      await expect(page.getByRole("heading", { level: 1, name: "Administración" })).toBeVisible();
      // The tools by section, each a heading of its own; only the sections with a tool.
      for (const section of ["Plataforma", "Seguridad", "Protección de datos", "Workflows", "Notificaciones"]) {
        await expect(page.getByRole("heading", { level: 3, name: section })).toBeVisible();
      }
      await expect(page.getByText(/próximamente/i)).toHaveCount(0);
      await expectNoWcagViolations(page, "hub (light)");

      // From the skip link to the search, with Tab only.
      await page.keyboard.press("Tab");
      await expect(page.getByRole("link", { name: "Saltar al contenido" })).toBeFocused();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");
      await expect(search(page)).toBeFocused();
      await expect(search(page)).toHaveAttribute("aria-expanded", "false");

      // Down opens the list with every tool; Home and End reach both ends; Esc closes it and a second Esc empties the field.
      await page.keyboard.press("ArrowDown");
      await expect(search(page)).toHaveAttribute("aria-expanded", "true");
      const options = listbox(page).getByRole("option");
      // D18 (PR 7c): «Tema» joined Plataforma, so the list has 16.
      await expect(options).toHaveCount(16);
      await expect(options.filter({ hasText: /^Tema/ })).toHaveCount(1);
      const active = async () => page.locator(`#${await search(page).getAttribute("aria-activedescendant")}`).innerText();
      expect(await active()).toContain("Límites de solicitudes");
      await page.keyboard.press("End");
      expect(await active()).toContain("Avisos de la empresa");
      await page.keyboard.press("Home");
      expect(await active()).toContain("Límites de solicitudes");
      await page.keyboard.press("ArrowUp");
      expect(await active()).toContain("Avisos de la empresa");
      await page.keyboard.press("Escape");
      await expect(search(page)).toHaveAttribute("aria-expanded", "false");
      await expect(search(page)).not.toHaveAttribute("aria-activedescendant");

      // By a synonym, without accents or capitals: the status says the count once the typing settled.
      await page.keyboard.type("BITACORA");
      await expect(status(page)).toHaveText("1 herramienta encontrada.");
      await expect(options).toHaveText([/Registro de auditoría/]);
      await expectNoWcagViolations(page, "hub con la lista abierta (light)");
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await expect(search(page)).toHaveValue("");

      await page.keyboard.type("nómina");
      await expect(status(page)).toHaveText("Ninguna herramienta coincide.");
      await expect(search(page)).toHaveAttribute("aria-expanded", "false");
      await search(page).fill("");

      await page.keyboard.type("privacidad");
      await expect(status(page)).toHaveText("1 herramienta encontrada.");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === "/admin-center/arco", { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name: "Derechos ARCO" })).toBeVisible();
      await expectStill(page, "hub → ARCO");
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("el admin marca y desmarca un favorito, que sigue tras recargar", async ({ browser }) => {
    const admin = await signedIn(browser, "admin");
    const { page } = admin;
    const tool = "Registro de auditoría";
    try {
      await openProtected(page, HUB);
      await unmark(page, tool);
      await expect(favorites(page)).toContainText("Aún no tienes favoritos.");

      // With the keyboard: Space on the toggle; the focus stays on it, its state changes, then the toast.
      await star(page, tool).focus();
      await page.keyboard.press("Space");
      await expect(star(page, tool)).toHaveAttribute("aria-pressed", "true", { timeout: 15_000 });
      await expect(star(page, tool)).toBeFocused();
      await expect(page.locator("[data-toast]").filter({ hasText: `Agregamos ${tool} a tus favoritos.` })).toBeVisible();
      await expect(favorites(page).getByRole("link", { name: tool })).toBeVisible();
      await expectStill(page, "favorito marcado");
      await expectNoWcagViolations(page, "hub con un favorito (light)");

      await page.reload();
      await expect(star(page, tool)).toHaveAttribute("aria-pressed", "true");
      await expect(favorites(page).getByRole("link", { name: tool })).toBeVisible();

      await favorites(page).getByRole("link", { name: tool }).click();
      await page.waitForURL((u) => u.pathname === "/admin-center/audit-log", { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name: tool })).toBeVisible();
      await page.getByRole("link", { name: "Volver a Administración" }).click();
      await page.waitForURL((u) => u.pathname === HUB, { timeout: 15_000 });

      await star(page, tool).focus();
      await page.keyboard.press("Enter");
      await expect(star(page, tool)).toHaveAttribute("aria-pressed", "false", { timeout: 15_000 });
      await expect(star(page, tool)).toBeFocused();
      await expect(page.locator("[data-toast]").filter({ hasText: `Quitamos ${tool} de tus favoritos.` })).toBeVisible();
      await expect(favorites(page)).toContainText("Aún no tienes favoritos.");
      await page.reload();
      await expect(star(page, tool)).toHaveAttribute("aria-pressed", "false");
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("el hub hace reflow a 320 px con la lista abierta y su texto se mantiene al 200 %", async ({ browser }) => {
    const admin = await signedIn(browser, "admin");
    const { page } = admin;
    try {
      await page.setViewportSize({ width: 320, height: 800 });
      await openProtected(page, HUB);
      await search(page).fill("roles");
      await expect(listbox(page)).toBeVisible();
      const narrow = await layoutProblems(page);
      expect(narrow.horizontalScroll, "horizontal scroll at 320 px").toBe(0);
      expect(narrow.offscreen, "text off the left edge at 320 px").toEqual([]);
      expect(narrow.unreachable, "navigation outside the window at 320 px").toEqual([]);
      await expectNoWcagViolations(page, "hub 320 px con la lista abierta");
      await captureFullPage(page, capture("hub-320-lista"));

      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, HUB);
      const before = await layoutProblems(page);
      await textAt200(page);
      const zoomed = await layoutProblems(page);
      expect(zoomed.horizontalScroll, "horizontal scroll with text at 200 %").toBe(0);
      expect(zoomed.overlaps, "overlapping text or controls at 200 %").toEqual([]);
      expect(zoomed.clipped.filter((c) => !before.clipped.includes(c)), "text cut only at 200 %").toEqual([]);
      expect(zoomed.spilled.filter((c) => !before.spilled.includes(c)), "text wider than its box at 200 %").toEqual([]);
      await captureFullPage(page, capture("hub-1280-texto-200"));
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("capturas del hub con el buscador a 360, 768 y 1280 px en claro y oscuro", async ({ browser }) => {
    const admin = await signedIn(browser, "admin");
    const { page } = admin;
    try {
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        await openProtected(page, HUB);
        await search(page).fill("permisos");
        await expect(status(page)).toHaveText("2 herramientas encontradas.");
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `hub buscando ${width}px (${theme})`);
          await page.screenshot({ path: capture(`hub-buscar-${width}-${theme === "light" ? "claro" : "oscuro"}`) });
        }
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("⌘K lista las herramientas que la persona puede usar", async ({ browser }) => {
    const admin = await signedIn(browser, "admin");
    const empleada = await signedIn(browser, "empleada");
    try {
      await openProtected(admin.page, "/dashboard");
      await admin.page.keyboard.press("Control+k");
      const dialog = admin.page.getByRole("dialog", { name: "Buscar secciones, herramientas, pendientes y personas" });
      await expect(dialog).toBeVisible();
      await admin.page.keyboard.type("bitácora");
      const group = dialog.getByRole("group", { name: "Herramientas de Administración" });
      await expect(group.getByRole("option", { name: /Registro de auditoría/ })).toBeVisible();
      await expectNoWcagViolations(admin.page, "⌘K con herramientas (light)");
      await admin.page.keyboard.press("Enter");
      await admin.page.waitForURL((u) => u.pathname === "/admin-center/audit-log", { timeout: 15_000 });

      await openProtected(empleada.page, "/dashboard");
      await empleada.page.keyboard.press("Control+k");
      const own = empleada.page.getByRole("dialog", { name: "Buscar secciones, herramientas, pendientes y personas" });
      await expect(own).toBeVisible();
      await empleada.page.keyboard.type("bitácora");
      // The palette took the query in (the sections say so, in the same render as the tools would), then no tool.
      await expect(own).toContainText("Ninguna sección coincide.");
      await expect(own.getByRole("group", { name: "Herramientas de Administración" })).toHaveCount(0);
      await expect(own.getByRole("option", { name: /Registro de auditoría/ })).toHaveCount(0);
      expect(admin.problems()).toEqual([]);
      expect(empleada.problems()).toEqual([]);
    } finally {
      await admin.done();
      await empleada.done();
    }
  });

  // A regression: before admin-center/loading.tsx, going back to the hub from a tool sometimes did nothing
  // (measured: 2 to 9 of 12 tries held for 75 s and more; D62). Each tool's page, freshly loaded, and back to the
  // hub with a link, twice per tool: every try reaches the hub.
  test("«Volver a Administración» llega al hub desde cada herramienta, cada vez", async ({ browser }) => {
    // Two rounds through every tool and back (24 page loads with 12 tools): the default 30 s is a
    // budget for one flow, not for this. Each step keeps its own wait (5 s back to the hub).
    test.setTimeout(120_000);
    const admin = await signedIn(browser, "admin");
    const { page } = admin;
    try {
      await openProtected(page, HUB);
      const tools = await page.getByRole("region", { name: "Herramientas" }).getByRole("link").evaluateAll((links) => links.map((a) => a.getAttribute("href") ?? ""));
      expect(tools.length).toBeGreaterThan(1);
      for (const round of [1, 2]) {
        for (const tool of tools) {
          await openProtected(page, tool);
          // Its own link where the page has one, otherwise the menu's «Administración».
          const back = page.getByRole("main").getByRole("link", { name: "Volver a Administración" });
          await ((await back.count()) > 0 ? back : page.getByRole("navigation").getByRole("link", { name: "Administración", exact: true }).first()).click();
          await page.waitForURL((u) => u.pathname === HUB, { timeout: 5_000 });
          await expect(page.getByRole("heading", { level: 1, name: "Administración" }), `${tool}, vuelta ${round}`).toBeVisible();
        }
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la ruta anterior de ARCO redirige, y la empleada no entra a ninguna herramienta", async ({ browser }) => {
    const admin = await signedIn(browser, "admin");
    const empleada = await signedIn(browser, "empleada");
    try {
      const old = await admin.page.request.get("/admin/arco?page=2", { maxRedirects: 0 });
      expect(old.status()).toBe(308);
      expect(new URL(old.headers().location, "http://x").pathname + new URL(old.headers().location, "http://x").search).toBe("/admin-center/arco?page=2");
      await admin.page.goto("/admin/arco");
      await admin.page.waitForURL((u) => u.pathname === "/admin-center/arco", { timeout: 15_000 });
      await expect(admin.page.getByRole("heading", { level: 1, name: "Derechos ARCO" })).toBeVisible();

      // Without a second factor the employee is sent to enroll one, from the hub, a tool's page and the old route;
      // no tool's content reaches her.
      for (const target of [HUB, "/admin-center/audit-log", "/admin-center/rate-limits", "/admin-center/arco", "/admin/arco"]) {
        const response = await empleada.page.goto(target);
        expect(response?.status(), target).toBe(200);
        await expect(empleada.page, target).toHaveURL(/\/mfa\/enroll\?next=%2Fadmin-center/);
        await expect(empleada.page.getByRole("main")).not.toContainText("Registro de auditoría");
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
      await empleada.done();
    }
  });
});
