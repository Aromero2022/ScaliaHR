// D59 (Phase 10, PR 4): notices end to end. The administrator turns a notice
// off by email for the company; the employee sees it as the company's choice
// on her own page and makes one of her own; both pages are used with the
// keyboard only. Then the employee's emailed unsubscribe link, opened without
// a session: the page asks to confirm, the confirmation turns the notice off,
// and the same link a second time does nothing. The setup
// (scripts/e2e-accounts.mjs) writes that sent notice and signs its link with
// the stack's secret; the token is a secret of the run, so it never goes into
// a step title (the navigation is an evaluate) and the artifact scan looks
// for it. The unsubscribe pages are checked here at 360, 768 and 1280 px in
// both themes; the two preferences pages' axe, layout and screenshots at those
// widths come from pages.spec.ts (PROTECTED_PAGES).
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { artifactsDir, e2eAccounts, storageStatePath } from "./support/env";
import { HEIGHTS, THEMES, WIDTHS, captureFullPage, openProtected, setTheme, watchPage } from "./support/pages";

async function signedIn(browser: Browser, person: "empleada" | "admin"): Promise<{ page: Page; done: () => Promise<void>; problems: () => string[] }> {
  const context = await browser.newContext({ storageState: storageStatePath(person) });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** The select of one channel inside one notice's group, by the group's legend and the channel's label. */
function channel(page: Page, notice: string, label: "Correo" | "Push") {
  return page.getByRole("group", { name: notice }).getByLabel(label);
}

/** Moves a focused select to the option with the keyboard, the way a person does without a mouse. */
async function chooseWithKeyboard(page: Page, notice: string, label: "Correo" | "Push", option: string) {
  const select = channel(page, notice, label);
  await select.focus();
  for (let i = 0; i < 4; i += 1) {
    if ((await select.evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent?.trim())) === option) return;
    await page.keyboard.press("ArrowDown");
  }
  await expect(select.locator("option:checked")).toHaveText(option);
}

/** From the last select, Tab reaches «Guardar cambios»; Enter saves, the toast is announced and the focus comes back to the button. */
async function saveWithKeyboard(page: Page, toast: string) {
  await channel(page, "Comentarios en tus solicitudes", "Push").focus();
  await page.keyboard.press("Tab");
  const save = page.getByRole("button", { name: "Guardar cambios" });
  await expect(save).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: toast })).toBeVisible({ timeout: 15_000 });
  await expect(save).toBeFocused();
}

/** axe and a screenshot of the page as it is, at 360 and 1280 px, in both themes; back to 1280 px light. */
async function checkWidthsAndThemes(page: Page, name: string) {
  for (const width of [360, 1280] as const) {
    await page.setViewportSize({ width, height: HEIGHTS[width] });
    for (const theme of THEMES) {
      await setTheme(page, theme);
      await expectNoWcagViolations(page, `${name} ${width}px (${theme})`);
      await captureFullPage(page, path.join(artifactsDir(), "captures", "avisos", `${name}-${width}-${theme === "light" ? "claro" : "oscuro"}.png`));
    }
  }
  await page.setViewportSize({ width: 1280, height: HEIGHTS[1280] });
  await setTheme(page, "light");
}

/** Opens a URL that carries a secret: an evaluate, so the URL is not a step title of the report. */
async function openSecretUrl(page: Page, url: string) {
  await page.goto("/login");
  await Promise.all([page.waitForURL((u) => u.pathname === "/unsubscribe"), page.evaluate((target) => window.location.assign(target), url)]);
}

test.describe("Avisos (D59, PR 4)", () => {
  test("la empresa apaga un aviso, la persona elige el suyo, con el teclado", async ({ browser }) => {
    test.setTimeout(90_000);
    const admin = await signedIn(browser, "admin");
    const empleada = await signedIn(browser, "empleada");
    try {
      await openProtected(admin.page, "/admin-center/notifications");
      await expect(admin.page.getByRole("heading", { level: 1, name: "Avisos de la empresa" })).toBeVisible();
      // The critical notice has no control: it is always on.
      await expect(admin.page.getByText("Siempre activo")).toBeVisible();
      await expect(admin.page.getByRole("group", { name: "Solicitudes por aprobar" })).toHaveCount(0);
      await chooseWithKeyboard(admin.page, "Comentarios en tus solicitudes", "Correo", "Desactivado");
      await expectNoWcagViolations(admin.page, "avisos-empresa (light)");
      await saveWithKeyboard(admin.page, "Guardamos los avisos de la empresa.");

      await openProtected(empleada.page, "/profile");
      await empleada.page.getByRole("link", { name: "Elegir qué avisos recibir" }).focus();
      await empleada.page.keyboard.press("Enter");
      // The route's first render on a fresh server can take a few seconds.
      await empleada.page.waitForURL((u) => u.pathname === "/profile/notifications", { timeout: 15_000 });
      await expect(empleada.page.getByRole("heading", { level: 1, name: "Avisos" })).toBeVisible({ timeout: 15_000 });
      // What the company chose shows as such until she chooses.
      await expect(channel(empleada.page, "Comentarios en tus solicitudes", "Correo").locator("option:checked")).toHaveText("Como la empresa (Desactivado)");
      await expect(channel(empleada.page, "Comentarios en tus solicitudes", "Push").locator("option:checked")).toHaveText("Como la empresa (Activado)");
      await chooseWithKeyboard(empleada.page, "Solicitudes aprobadas", "Push", "Desactivado");
      await saveWithKeyboard(empleada.page, "Guardamos tus avisos.");
      await empleada.page.reload();
      await expect(channel(empleada.page, "Solicitudes aprobadas", "Push").locator("option:checked")).toHaveText("Desactivado");
      await expectNoWcagViolations(empleada.page, "avisos (light)");

      expect(admin.problems()).toEqual([]);
      expect(empleada.problems()).toEqual([]);
    } finally {
      await Promise.all([admin.done(), empleada.done()]);
    }
  });

  test("desuscripción desde el correo, sin sesión: confirmar una vez, y el enlace deja de servir", async ({ browser }) => {
    const { unsubscribe } = e2eAccounts();
    const context = await browser.newContext();
    const page = await context.newPage();
    const problems = watchPage(page);
    // The link points to the tenant's subdomain, like every link of an email (D21).
    const link = `http://acme-corp.localhost:3000/unsubscribe?t=${encodeURIComponent(unsubscribe.token)}`;
    try {
      await openSecretUrl(page, link);
      await expect(page.getByRole("heading", { level: 1, name: "Dejar de recibir este aviso por correo" })).toBeVisible();
      await expect(page.getByRole("main")).toContainText("«Comentarios en tus solicitudes»");
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: HEIGHTS[width] });
        for (const theme of THEMES) {
          await setTheme(page, theme);
          await expectNoWcagViolations(page, `desuscripcion ${width}px (${theme})`);
          await captureFullPage(page, path.join(artifactsDir(), "captures", "avisos", `desuscripcion-${width}-${theme === "light" ? "claro" : "oscuro"}.png`));
        }
      }
      await setTheme(page, "light");
      await page.getByRole("button", { name: "Confirmar" }).focus();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === "/unsubscribe/done");
      // The token left the address bar.
      expect(new URL(page.url()).search).toBe("?e=workflow.commented");
      await expect(page.getByRole("heading", { level: 1, name: "Listo" })).toBeVisible();
      await checkWidthsAndThemes(page, "desuscripcion-listo");

      // The same link again: still well signed, so the page asks, but the confirmation does nothing.
      await openSecretUrl(page, link);
      await page.getByRole("button", { name: "Confirmar" }).focus();
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === "/unsubscribe/done");
      await expect(page.getByRole("heading", { level: 1, name: "Este enlace ya no es válido" })).toBeVisible();
      await checkWidthsAndThemes(page, "desuscripcion-invalido");
      expect(problems()).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
