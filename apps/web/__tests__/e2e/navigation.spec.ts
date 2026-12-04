// D44: the D41 navigation in the production image. One <nav> in the page, laid
// out by CSS: under 768 px the dock has at most 5 entries and "Más" opens the
// rest in a modal dialog that works with the keyboard alone; from 768 px the
// rail, and from 1280 px the sidebar.
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, storageStatePath } from "./support/env";
import { THEMES, setTheme, openProtected, watchPage, type Role } from "./support/pages";

/** The layout of each "Principal" navigation in the page (there is one): fixed to the bottom, the dock; with its collapse button shown, the sidebar. */
const visibleNavs = async (page: Page) => {
  await expect(page.locator('nav[aria-label="Principal"]'), "one navigation in the DOM, shown or not").toHaveCount(1);
  return page.getByRole("navigation", { name: "Principal" }).evaluateAll((navs) =>
    navs
      .filter((n) => getComputedStyle(n).display !== "none")
      .map((n) => (getComputedStyle(n).position === "fixed" ? "dock" : n.querySelector("button[aria-controls]")?.checkVisibility() ? "sidebar" : "rail")),
  );
};

for (const role of ["empleada", "admin"] as const satisfies readonly Role[]) {
  test.describe(`navegación (${role})`, () => {
    test.use({ storageState: async ({}, provide) => provide(storageStatePath(role)) });

    test("dock y diálogo Más con el teclado a 360 px", async ({ page }) => {
      const problems = watchPage(page);
      await page.setViewportSize({ width: 360, height: 800 });
      await openProtected(page, "/dashboard");
      expect(await visibleNavs(page)).toEqual(["dock"]);

      const dock = page.getByRole("navigation", { name: "Principal" }).filter({ has: page.getByRole("button", { name: "Más" }) });
      const entries = dock.locator(":scope > ul > li > :is(a, button):visible");
      expect(await entries.count()).toBe(5);
      for (const box of await entries.evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ w: r.width, h: r.height })))) {
        expect(box.w).toBeGreaterThanOrEqual(44);
        expect(box.h).toBeGreaterThanOrEqual(44);
      }
      await expect(dock.getByRole("link", { name: "Inicio" })).toHaveAttribute("aria-current", "page");
      // Under md each entry is named by its short label; the full one is display:none.
      await expect(dock.getByRole("link", { name: "Perfil", exact: true })).toBeVisible();
      await expect(dock.getByRole("link", { name: "Mi perfil", exact: true })).toHaveCount(0);
      // The skip link is still the first stop and takes the focus past the dock to the content (D41, WCAG 2.4.1).
      await page.keyboard.press("Tab");
      await expect(page.getByRole("link", { name: "Saltar al contenido" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator("main#contenido")).toBeFocused();

      const more = dock.getByRole("button", { name: "Más" });
      await more.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Más secciones" });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAttribute("aria-modal", "true");
      await expect(more).toHaveAttribute("aria-expanded", "true");
      // axe cannot confirm an aria-controls target next to aria-haspopup ("incomplete"); this does.
      await expect(more).toHaveAttribute("aria-controls", (await dialog.getAttribute("id")) ?? "missing id");
      const inside = () => dialog.evaluate((d) => d.contains(document.activeElement));
      expect(await inside()).toBe(true);
      for (const key of ["Tab", "Shift+Tab"]) {
        for (let i = 0; i < 25; i++) {
          await page.keyboard.press(key);
          expect(await inside(), `${key} #${i + 1} stays in "Más"`).toBe(true);
        }
      }
      for (const theme of THEMES) {
        await setTheme(page, theme);
        await expectNoWcagViolations(page, `${role}/dialogo Más 360px (${theme})`);
        await page.screenshot({ path: path.join(artifactsDir(), "captures", "dialogos", `mas-${role}-360-${theme === "light" ? "claro" : "oscuro"}.png`) });
      }
      await setTheme(page, "light");

      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(more).toBeFocused();
      await expect(more).toHaveAttribute("aria-expanded", "false");

      // A link inside "Más" navigates and closes the dialog.
      await page.keyboard.press("Enter");
      const performance = dialog.getByRole("link", { name: "Desempeño" });
      await performance.focus();
      await page.keyboard.press("Enter");
      await expect(page).toHaveURL(/\/performance$/);
      await expect(dialog).toBeHidden();
      await expect(dock.getByRole("button", { name: "Más" })).toBeVisible();
      expect(problems()).toEqual([]);
    });

    test("rail a 768 px y sidebar a 1280 px", async ({ page }) => {
      const problems = watchPage(page);
      await page.setViewportSize({ width: 768, height: 1024 });
      await openProtected(page, "/dashboard");
      expect(await visibleNavs(page)).toEqual(["rail"]);
      // From md the full label names each entry (visually hidden on the rail).
      const principal = page.getByRole("navigation", { name: "Principal" });
      await expect(principal.getByRole("link", { name: "Mi perfil", exact: true })).toHaveCount(1);

      await page.setViewportSize({ width: 1280, height: 800 });
      await openProtected(page, "/dashboard");
      expect(await visibleNavs(page)).toEqual(["sidebar"]);
      await expect(principal.getByRole("link", { name: "Mi perfil", exact: true })).toBeVisible();
      const sidebar = page.locator("nav[data-collapsed]");
      const toggle = sidebar.getByRole("button", { name: "Contraer menú" });
      await toggle.focus();
      await page.keyboard.press("Enter");
      await expect(sidebar).toHaveAttribute("data-collapsed", "1");
      // The server renders it collapsed after a reload (cookie, D41).
      await page.reload();
      await expect(page.locator("nav[data-collapsed]")).toHaveAttribute("data-collapsed", "1");
      await page.getByRole("button", { name: "Expandir menú" }).click();
      await expect(page.locator("nav[data-collapsed]")).toHaveAttribute("data-collapsed", "0");
      expect(problems()).toEqual([]);
    });
  });
}

/**
 * D60 (#107, option a): the one navigation follows the width without a reload.
 * Its tooltips are added after hydration where an entry shows its icon only
 * (the rail and the collapsed sidebar) and dropped where it shows text (the dock, the expanded sidebar);
 * the "Más" dialog belongs to the dock, so widening the window closes it and
 * the page scrolls again.
 */
test.describe("navegación al cambiar de ancho sin recargar", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });

  test("tooltips solo en el rail y «Más» se cierra al pasar a 768 px", async ({ page }) => {
    const problems = watchPage(page);
    await page.setViewportSize({ width: 768, height: 1024 });
    await openProtected(page, "/dashboard");
    const principal = page.getByRole("navigation", { name: "Principal" });
    const profile = principal.locator('a[href="/profile"]');
    await expect(profile).toHaveAttribute("aria-describedby", /.+/);

    await page.setViewportSize({ width: 360, height: 800 });
    await expect(profile).not.toHaveAttribute("aria-describedby");
    await expect(principal.locator('[role="tooltip"]')).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.locator("nav[data-collapsed]")).toHaveAttribute("data-collapsed", "0");
    await expect(profile).not.toHaveAttribute("aria-describedby");

    await page.setViewportSize({ width: 360, height: 800 });
    await principal.getByRole("button", { name: "Más" }).click();
    const dialog = page.getByRole("dialog", { name: "Más secciones" });
    await expect(dialog).toBeVisible();
    // The dialog locks and unlocks the scroll in an effect, which React runs after
    // the DOM change when a width change (not a click) closes it: wait for it.
    const overflow = () => page.evaluate(() => document.body.style.overflow);
    await expect.poll(overflow).toBe("hidden");
    await page.setViewportSize({ width: 768, height: 1024 });
    await expect(dialog).toHaveCount(0);
    await expect.poll(overflow).toBe("");
    await expect(profile).toHaveAttribute("aria-describedby", /.+/);
    expect(problems()).toEqual([]);
  });
});

/**
 * 9c PR 6b: icon-only navigation (the collapsed sidebar at 1280 px and the
 * rail at 768 px) with the root font size at 200 %. Every entry can be reached
 * with Tab and is inside the window once focused (the list scrolls in its own
 * box), and its tooltip, in the top layer, follows WCAG 1.4.13: it shows on
 * keyboard focus and on hover, stays while the pointer moves onto it, Esc hides
 * it without moving the focus, and it describes the control (aria-describedby).
 */
test.describe("navegación de solo íconos con el texto al 200 %", () => {
  test.use({ storageState: async ({}, provide) => provide(storageStatePath("admin")) });

  for (const layout of [
    { name: "sidebar contraído", width: 1280, height: 800, nav: "nav[data-collapsed]" },
    { name: "rail", width: 768, height: 1024, nav: 'nav[aria-label="Principal"]' },
  ] as const) {
    test(`${layout.name} a ${layout.width} px`, async ({ page }) => {
      const problems = watchPage(page);
      await page.setViewportSize({ width: layout.width, height: layout.height });
      await openProtected(page, "/dashboard");
      await page.evaluate(() => {
        document.documentElement.style.fontSize = "200%";
      });
      const nav = page.locator(layout.nav);
      await expect(nav).toBeVisible();
      // What this width shows: not the dock's "Más" nor, on the rail, the collapse button.
      const controls = nav.locator("a:visible, button:visible:not([aria-controls])");

      // Tab reaches every entry, each one inside the window once focused, with its tooltip shown.
      // The tooltip follows keyboard focus (:focus-visible), so the first entry is reached with the keyboard.
      if (layout.width === 1280) {
        const toggle = page.getByRole("button", { name: "Contraer menú" });
        await toggle.focus();
        await page.keyboard.press("Enter");
        await expect(page.locator("nav[data-collapsed]")).toHaveAttribute("data-collapsed", "1");
        await page.keyboard.press("Tab");
      } else {
        await controls.first().focus();
      }
      const count = await controls.count();
      expect(count, "the menu has entries and Cerrar sesión").toBeGreaterThan(3);
      for (let i = 0; i < count; i++) {
        const control = controls.nth(i);
        if (i > 0) await page.keyboard.press("Tab");
        await expect(control).toBeFocused();
        const box = await control.boundingBox();
        expect(box, `entry ${i + 1} has a box`).not.toBeNull();
        expect(box!.y, `entry ${i + 1} below the top`).toBeGreaterThanOrEqual(0);
        expect(box!.y + box!.height, `entry ${i + 1} above the bottom`).toBeLessThanOrEqual(layout.height + 1);
        const tipId = await control.getAttribute("aria-describedby");
        expect(tipId, `entry ${i + 1} is described by its tooltip`).toBeTruthy();
        const tip = page.locator(`[id="${tipId}"]`);
        await expect(tip).toHaveAttribute("role", "tooltip");
        await expect.poll(() => tip.evaluate((el) => el.matches(":popover-open")), { message: `tooltip ${i + 1} open on focus` }).toBe(true);
        const tipBox = await tip.boundingBox();
        expect(tipBox!.x + tipBox!.width, `tooltip ${i + 1} inside the window`).toBeLessThanOrEqual(layout.width + 1);
        expect(tipBox!.y + tipBox!.height).toBeLessThanOrEqual(layout.height + 1);
        expect(tipBox!.y).toBeGreaterThanOrEqual(0);
      }

      // Esc hides it and the focus stays.
      const last = controls.nth(count - 1);
      const lastTip = page.locator(`[id="${await last.getAttribute("aria-describedby")}"]`);
      await page.keyboard.press("Escape");
      await expect.poll(() => lastTip.evaluate((el) => el.matches(":popover-open"))).toBe(false);
      await expect(last).toBeFocused();

      // Hover shows it; the pointer can move onto it; leaving both hides it.
      const first = controls.first();
      await first.scrollIntoViewIfNeeded();
      const firstTip = page.locator(`[id="${await first.getAttribute("aria-describedby")}"]`);
      await first.hover();
      await expect.poll(() => firstTip.evaluate((el) => el.matches(":popover-open"))).toBe(true);
      const tb = (await firstTip.boundingBox())!;
      await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2, { steps: 5 });
      await page.waitForTimeout(400);
      expect(await firstTip.evaluate((el) => el.matches(":popover-open")), "stays while the pointer is on it").toBe(true);
      // Esc hides it without moving the pointer.
      await page.keyboard.press("Escape");
      await expect.poll(() => firstTip.evaluate((el) => el.matches(":popover-open"))).toBe(false);
      await page.mouse.move(layout.width - 10, layout.height - 10);
      await first.hover();
      await expect.poll(() => firstTip.evaluate((el) => el.matches(":popover-open"))).toBe(true);
      await page.mouse.move(layout.width - 10, layout.height - 10);
      await expect.poll(() => firstTip.evaluate((el) => el.matches(":popover-open"))).toBe(false);
      expect(problems()).toEqual([]);
    });
  }
});
