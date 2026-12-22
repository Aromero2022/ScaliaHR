// D68 (Phase 11 PR 6b-2, item 4, decisions 7 and 8): the password change end to end, with this suite's own
// administrator (Alejandro Méndez, cambioContrasena, in E2E_SUITE_ADMINS, with TOTP), whose password it changes.
// First the required change: the demo tenant's minimum goes above the run's password, so the sign-in marks the
// account (reason policy); the MFA step comes first (Auth asks AAL2 to change the password of an account with a
// factor), then /password-change, outside (protected), and every other page sends the token back there. There a password the
// platform's floor rejects is refused under its field, and a valid one lands on the dashboard. Then «Cambiar
// contraseña» from «Mi perfil» with the keyboard: a wrong current password, then the change, which closes the
// person's other session. Last, the virtual screen reader on the form and its error. axe on each screen, both
// themes on the required one. The minimum goes back in a finally, and scripts/e2e-accounts.mjs puts it back and
// clears the account's state after the run in any case.
//
// The password_change limiter lets 5 attempts through in 300 s per account (lib/rate-limit.ts): this suite sends
// exactly 5 (two, two and one), in order, with one worker.
import { randomBytes } from "node:crypto";
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { generateSync } from "otplib";
import { expectNoWcagViolations } from "./support/axe";
import { e2eAccounts, fillSecret, registerSecret, signIn } from "./support/env";
import { CLEAN_VARIANTS, FOCUS_WINDOWS, collectStops, sweep } from "./support/focus-ring";
import { authRenewal, authSession, withDb } from "./support/local-stack";
import { THEMES, openProtected, setTheme, watchPage } from "./support/pages";
import { slowNavigation } from "./support/slow-navigation";
import { DEMO_TENANT } from "./support/tenant-zone";
import { installVirtualReader, VirtualReader } from "./support/virtual-reader";

const REQUIRED = "/password-change";
/** The required change's focus order (PR 7e-2a), the same in every window: the page has no navigation. */
const REQUIRED_STOPS: readonly string[] = [
  'link "Saltar al contenido"',
  'button "Cerrar sesión"',
  'textbox "Contraseña actual" [required]',
  'textbox "Contraseña nueva" [required]',
  'textbox "Confirma la contraseña nueva" [required]',
  'button "Guardar contraseña"',
];
const OWN = "/profile/password";
/** Above the run's password (36 characters, scripts/e2e-accounts.mjs), within the policy's 8 to 64. */
const RAISED_MIN = 40;
/** 41 characters, all lowercase: long enough for the raised minimum, short of the platform's upper case and digit. */
const FLOOR_REJECTS = "solominusculasperoconcuarentaynuevelargas";
const HINT_AT_FLOOR =
  "Debe tener al menos 8 caracteres, una letra minúscula (a-z), una letra mayúscula (A-Z), un número (0-9) y como máximo 72 caracteres (menos si usas acentos o emojis).";
const SAVED = "Tu contraseña se cambió y se cerraron tus otras sesiones.";

/** A password every policy here accepts: 44 characters with a lowercase and an uppercase letter and a digit. */
function newPassword(): string {
  const value = `Pw1-${randomBytes(30).toString("base64url")}`;
  registerSecret(value);
  return value;
}

const account = () => e2eAccounts().accounts.cambioContrasena;

/**
 * PR 7e-2a (the focus sweep, the user's answer 8 of PR 7e-2): the required change measured as a11y-focus-presets.spec.ts
 * measures the protected pages (support/focus-ring.ts), the only suite that reaches it: in each window, its focus
 * order stop by stop, and every ring in Clean's 4 modes and with the navy header, also focused from the page's end.
 * Nothing is sent. The page is loaded again after each window, so the theme and the window go back to what they were.
 */
async function sweepRequiredFocus(page: Page) {
  const window = page.viewportSize();
  await page.emulateMedia({ reducedMotion: "reduce" });
  const misses: string[] = [];
  try {
    for (const view of FOCUS_WINDOWS) {
      await page.setViewportSize({ width: view.width, height: view.height });
      await page.reload();
      await expect(fresh(page)).toBeVisible();
      const stops = await collectStops(page, "page", false);
      expect.soft(stops, `${view.name} px: the focus order`).toEqual({ closed: true, names: REQUIRED_STOPS });
      misses.push(...(await sweep(page, `${REQUIRED} ${view.name}px`, CLEAN_VARIANTS, "page")));
    }
  } finally {
    if (window) await page.setViewportSize(window);
    await page.emulateMedia({ reducedMotion: null, colorScheme: "light", contrast: null });
    await page.reload();
  }
  expect([...new Set(misses)]).toEqual([]);
}
const main = (page: Page) => page.getByRole("main");
const field = (page: Page, name: string) => main(page).getByRole("textbox", { name, exact: true });
const current = (page: Page) => field(page, "Contraseña actual");
const fresh = (page: Page) => field(page, "Contraseña nueva");
const confirmation = (page: Page) => field(page, "Confirma la contraseña nueva");
const toast = (page: Page, text: string) => page.locator("[data-toast]").filter({ hasText: text });

/** A field's error, as the field reads it: aria-invalid and the description it points to. */
async function expectFieldError(target: Locator, text: string) {
  await expect(target).toHaveAttribute("aria-invalid", "true");
  await expect(target).toHaveAccessibleDescription(new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
}

/** Fills the three fields with the keyboard's moves (Tab) and sends the form with Enter from the last one. */
async function fillAndSend(page: Page, values: { current: string; next: string; confirm: string }) {
  await current(page).focus();
  await fillSecret(current(page), values.current);
  await page.keyboard.press("Tab");
  await expect(fresh(page)).toBeFocused();
  await fillSecret(fresh(page), values.next);
  await page.keyboard.press("Tab");
  await expect(confirmation(page)).toBeFocused();
  await fillSecret(confirmation(page), values.confirm);
  await page.keyboard.press("Enter");
}

async function minLength(): Promise<number> {
  const { rows } = await withDb((db) =>
    db.query<{ n: number }>("SELECT password_min_length AS n FROM public.tenant_login_policies WHERE tenant_id = $1", [DEMO_TENANT]),
  );
  if (rows.length !== 1) throw new Error("the demo tenant has no login policy row");
  return rows[0].n;
}

const setMinLength = (n: number) =>
  withDb((db) => db.query("UPDATE public.tenant_login_policies SET password_min_length = $2 WHERE tenant_id = $1", [DEMO_TENANT, n]));

async function securityState(): Promise<{ must: boolean; reason: string | null; changed: boolean } | null> {
  const { rows } = await withDb((db) =>
    db.query<{ must: boolean; reason: string | null; changed: boolean }>(
      `SELECT must_change_password AS must, must_change_reason AS reason, password_changed_at IS NOT NULL AS changed
         FROM public.account_security_states WHERE tenant_id = $1 AND user_id = $2`,
      [DEMO_TENANT, account().userId],
    ),
  );
  return rows[0] ?? null;
}

async function auditsSince(since: Date): Promise<{ action: string; diff: unknown }[]> {
  const { rows } = await withDb((db) =>
    db.query<{ action: string; diff: unknown }>(
      `SELECT action, diff FROM public.audit_logs
        WHERE tenant_id = $1 AND user_id = $2 AND action IN ('PASSWORD_CHANGE_REQUIRED', 'PASSWORD_CHANGED') AND created_at >= $3
        ORDER BY created_at`,
      [DEMO_TENANT, account().userId, since],
    ),
  );
  return rows;
}

async function openSessions(): Promise<number> {
  const { rows } = await withDb((db) =>
    db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM auth.sessions s JOIN public.users u ON u.auth_uid = s.user_id
        WHERE u.tenant_id = $1 AND u.id = $2`,
      [DEMO_TENANT, account().userId],
    ),
  );
  return rows[0].n;
}

test.describe.serial("Cambio de contraseña (D68, PR 6b-2)", () => {
  /**
   * One browser for the suite, signed in once through the login form (decision 8 happens there): the login setup
   * spends the 20 sign-ins a minute an IP gets (login_ip, this account's among them), so the person's other device signs in on
   * local Auth itself (authSession). Each test goes on from the page the one before left.
   */
  let context: BrowserContext;
  let page: Page;
  let problems: () => string[];
  /** The password after each test, for the next one. */
  let password = "";

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    problems = watchPage(page);
    // The reader's script, for every page this one opens; it says nothing until a test starts it.
    await installVirtualReader(page);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("cambio obligatorio: la política sube, el inicio de sesión lleva a cambiarla y nada más abre", async () => {
    test.setTimeout(180_000);
    const since = new Date();
    const before = await minLength();
    expect(before, "the suite starts from the platform's floor").toBe(8);
    expect(await securityState(), "the account starts with no security state").toBeNull();
    await setMinLength(RAISED_MIN);
    try {
      await page.goto("/login");
      // The sign-in goes to the change, which waits behind the MFA step: a token below AAL2 reaches only the step.
      await signIn(page, account().email, /\/mfa\/verify\?next=%2Fpassword-change$/);
      const secret = account().totp?.secret;
      if (!secret) throw new Error("the cambioContrasena account has no TOTP factor");
      await fillSecret(page.getByLabel("Código TOTP"), generateSync({ secret }));
      await page.getByRole("button", { name: "Continuar" }).click();
      await page.waitForURL(/\/password-change$/, { timeout: 20_000 });
      await expect(page.getByRole("heading", { level: 1, name: "Cambia tu contraseña para continuar" })).toBeVisible();
      // The skip link first, past the header's «Cerrar sesión», then the form.
      await page.keyboard.press("Tab");
      await expect(page.getByRole("link", { name: "Saltar al contenido" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(page.locator("main#contenido")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(current(page)).toBeFocused();
      expect(await securityState()).toEqual({ must: true, reason: "policy", changed: false });
      expect(await auditsSince(since)).toEqual([{ action: "PASSWORD_CHANGE_REQUIRED", diff: { reason: "policy" } }]);

      // While the change is pending no page of the app opens: each one is the required change.
      for (const path of ["/dashboard", OWN, "/employees", "/admin-center"]) {
        const response = await page.request.get(path, { maxRedirects: 0 });
        expect(response.status(), path).toBe(307);
        expect(new URL(response.headers().location ?? "", page.url()).pathname, path).toBe(REQUIRED);
      }
      await expect(fresh(page)).toHaveAccessibleDescription(
        `Debe tener al menos ${RAISED_MIN} caracteres, una letra minúscula (a-z), una letra mayúscula (A-Z), un número (0-9) y como máximo 72 caracteres (menos si usas acentos o emojis).`,
      );
      for (const theme of THEMES) {
        await setTheme(page, theme);
        await expectNoWcagViolations(page, `cambio obligatorio de contraseña (${theme})`);
      }
      await setTheme(page, "light");
      await sweepRequiredFocus(page);

      // A password the platform's floor rejects: long enough for the tenant, with no upper case and no digit.
      await fillAndSend(page, { current: e2eAccounts().password, next: FLOOR_REJECTS, confirm: FLOOR_REJECTS });
      await expect(fresh(page)).toBeFocused();
      await expectFieldError(
        fresh(page),
        "La contraseña nueva no cumple los requisitos. Le falta una letra mayúscula (A-Z). Le falta un número (0-9).",
      );
      await expectNoWcagViolations(page, "cambio obligatorio con la contraseña rechazada");
      expect(await securityState()).toEqual({ must: true, reason: "policy", changed: false });

      // D70: the full load of /dashboard answers slowly. Meanwhile the page that is leaving renders /dashboard itself
      // (the action's answer renders /password-change again, and its guard redirects there): the notice is said by
      // the page that loads, not by the one that leaves.
      const next = newPassword();
      const leaving = await page.evaluate(() => performance.timeOrigin);
      const release = await slowNavigation(page, (pathname) => pathname === "/dashboard", { router: false });
      try {
        await Promise.all([
          page.waitForResponse((r) => r.request().resourceType() === "document" && new URL(r.url()).pathname === "/dashboard", {
            timeout: 20_000,
          }),
          fillAndSend(page, { current: e2eAccounts().password, next, confirm: next }),
        ]);
      } finally {
        await release();
      }
      await page.waitForURL(/\/dashboard$/, { timeout: 20_000 });
      password = next;
      await expect(toast(page, SAVED)).toBeVisible();
      expect(await page.evaluate(() => performance.timeOrigin), "the page that loaded says the notice").not.toBe(leaving);
      expect(await securityState()).toEqual({ must: false, reason: null, changed: true });
      expect(await auditsSince(since)).toEqual([
        { action: "PASSWORD_CHANGE_REQUIRED", diff: { reason: "policy" } },
        { action: "PASSWORD_CHANGED", diff: { required: true, others_signed_out: true } },
      ]);
      // With the change done the required page has nothing to ask: it sends the person on.
      const after = await page.request.get(REQUIRED, { maxRedirects: 0 });
      expect(after.status()).toBe(307);
      expect(new URL(after.headers().location ?? "", page.url()).pathname).toBe("/dashboard");
      expect(problems()).toEqual([]);
    } finally {
      await setMinLength(before);
    }
  });

  test("«Cambiar contraseña» desde Mi perfil con el teclado: la actual equivocada, el cambio y la otra sesión cerrada", async () => {
    test.setTimeout(180_000);
    expect(password, "the required change ran first").not.toBe("");
    const since = new Date();
    const elsewhere = await authSession(account().email, password);
    expect(await openSessions()).toBe(2);

    await openProtected(page, "/profile");
    // From the top of the page, Tab until the link has the focus; Enter follows it.
    const link = main(page).getByRole("link", { name: "Cambiar contraseña" });
    for (let i = 0; i < 40 && !(await link.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
    await expect(link).toBeFocused();
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/profile\/password$/);
    await expect(page.getByRole("heading", { level: 1, name: "Cambiar contraseña" })).toBeVisible();
    await expect(fresh(page)).toHaveAccessibleDescription(HINT_AT_FLOOR);
    await expectNoWcagViolations(page, "cambiar contraseña");

    // The link loads the page in full: the skip link first, the way back, then the form in its order.
    await page.keyboard.press("Tab");
    await expect(page.getByRole("link", { name: "Saltar al contenido" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("main#contenido")).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(main(page).getByRole("link", { name: "Volver a Mi perfil" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(current(page)).toBeFocused();

    const next = newPassword();
    await fillAndSend(page, { current: `${password}-no`, next, confirm: next });
    await expect(current(page)).toBeFocused();
    await expectFieldError(current(page), "La contraseña actual no es correcta.");
    await expectNoWcagViolations(page, "cambiar contraseña con la actual equivocada");
    expect(await openSessions()).toBe(2);

    await fillAndSend(page, { current: password, next, confirm: next });
    await page.waitForURL(/\/profile$/, { timeout: 20_000 });
    password = next;
    await expect(toast(page, SAVED)).toBeVisible();
    // Only this browser's session is left (signOut scope 'others'): the other device cannot renew its own.
    expect(await openSessions()).toBe(1);
    expect(await authRenewal(elsewhere)).toEqual({ status: 400, code: "refresh_token_not_found" });
    expect(await auditsSince(since)).toEqual([{ action: "PASSWORD_CHANGED", diff: { required: false, others_signed_out: true } }]);
    expect(await securityState()).toEqual({ must: false, reason: null, changed: true });
    expect(problems()).toEqual([]);
  });

  test("lector virtual: el formulario de «Cambiar contraseña» y un error en su campo", async () => {
    test.setTimeout(180_000);
    expect(password, "the earlier tests ran first").not.toBe("");
    await page.setViewportSize({ width: 1280, height: 900 });
    await openProtected(page, OWN);
    const reader = new VirtualReader(page, "cambiar-contrasena");
    let passed = false;
    try {
      await reader.start(OWN);
      expect(await reader.perform("moveToNextMain", "siguiente región: principal")).toEqual(["main"]);
      expect(await reader.nextUntil(/^link, Volver a Mi perfil/)).toBe("link, Volver a Mi perfil");
      expect(await reader.perform("moveToNextHeading", "siguiente título")).toEqual(["heading, Cambiar contraseña, level 1"]);
      expect(await reader.nextUntil(/^Elige una contraseña nueva/)).toBe(
        "Elige una contraseña nueva. Al guardarla se cierran tus otras sesiones abiertas.",
      );
      // A password field has no ARIA role (HTML-AAM), so the virtual reader says its name and description alone (NVDA
      // adds «protegido»); its label comes first, as its own item.
      expect(await reader.nextUntil(/^Contraseña actual$/)).toBe("Contraseña actual");
      expect(await reader.next()).toEqual(["Contraseña actual"]);
      expect(await reader.nextUntil(/^Contraseña nueva, /)).toBe(`Contraseña nueva, ${HINT_AT_FLOOR}`);
      expect(await reader.nextUntil(/^Confirma la contraseña nueva$/)).toBe("Confirma la contraseña nueva");
      expect(await reader.next()).toEqual(["Confirma la contraseña nueva"]);
      expect(await reader.nextUntil(/^button, Guardar contraseña/)).toBe("button, Guardar contraseña");

      // The two new ones differ: the error goes under the confirmation, which takes the focus and reads it.
      const next = newPassword();
      await reader.focusMode(current(page));
      await fillSecret(current(page), password);
      await reader.press("Tab");
      await fillSecret(fresh(page), next);
      await reader.press("Tab");
      await fillSecret(confirmation(page), `${next}x`);
      const sent = reader.mark();
      await reader.press("Enter");
      await expect(confirmation(page)).toHaveAttribute("aria-invalid", "true", { timeout: 15_000 });
      await expect(confirmation(page)).toBeFocused();
      await reader.take("el error ya se ve");
      const said = reader.saidSince(sent);
      expect(said.find((p) => /^Confirma la contraseña nueva, /.test(p))).toBe(
        "Confirma la contraseña nueva, protegido, Las contraseñas nuevas no coinciden.",
      );
      // Nothing changed: the state is the one the last change left.
      expect(await securityState()).toEqual({ must: false, reason: null, changed: true });

      reader.expectClean();
      const phrases = reader.phrases();
      expect(phrases.filter((p) => p.includes(" :")), "a space before a colon").toEqual([]);
      expect(phrases.filter((p) => p.includes("­")), "a soft hyphen in what is said").toEqual([]);
      expect(problems()).toEqual([]);
      passed = true;
    } finally {
      reader.save(passed);
    }
  });
});
