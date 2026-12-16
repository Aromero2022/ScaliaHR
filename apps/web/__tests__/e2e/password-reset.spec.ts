// D68 (Phase 11 PR 6d-2, decision 16 as amended): «Olvidé mi contraseña» end to end on the local stack, with this
// suite's own administrator (Renata Campos, olvideContrasena, in E2E_SUITE_ADMINS, with TOTP), whose password it
// resets. The account starts locked (6d-1), as failed sign-ins would leave it, here written in the database. From
// the login, with the keyboard, «¿Olvidaste tu contraseña?» opens the request: an address with no account and the
// account's own get the same answer, and only the account gets an email, from the worker through Mailpit, with the
// link on the tenant's subdomain. The link's session takes the MFA step (Auth asks AAL2 to set the password of an
// account with a factor), then the step of the required change asks no current password; the new one lands on the
// dashboard, unlocks the account, ends the other sessions and is audited. The same link then says it is not valid,
// with the way to ask for another. axe on each screen, both themes on the request and the new password.
//
// The link is a secret of the run (scripts/e2e-accounts.mjs scans the artifacts for it), and so is its token alone:
// it is opened with window.location.assign() and never put in a step title, the wait for the token to leave the
// address bar records no value, and the email's text is only searched, never printed.
// The limiters (lib/rate-limit.ts): this suite asks two links from one IP (password_reset_ip, 10 in 15 minutes),
// one for each identifier typed (password_reset, 3 in 15 minutes, keyed as the sign-in's loginBucket), and presses
// «Continuar» on the link twice (password_reset_confirm, 10 in 5 minutes, spent by the press and not by the page
// load, so the scanner's load spends nothing).
//
// First, the switch of «¿Olvidaste tu contraseña?» in «Contraseña e inicio de sesión», with the same administrator's
// stored session (the reset below ends it): on by default, named and described by what the link does, turned off and
// back on with the keyboard, each save audited with the rest of the policy as it was, and axe in both themes with it
// off and on. It is here and not in admin-login-policy.spec.ts because that page's load and its count action spend
// the reader's «api» bucket (limitRead: 30 in a fixed 60 s window that the first read opens), and that suite's series
// spends 28 of adminAcceso's 30 in one window: this test's 3 made the 31st, the page load that starts «con una cuenta
// activa sin número…», answer «Demasiados intentos». What a request answers with the switch off is
// integration/password-reset.test.ts's.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { generateSync } from "otplib";
import { expectNoWcagViolations } from "./support/axe";
import { e2eAccounts, fillSecret, registerSecret, storageStatePath } from "./support/env";
import { authRenewal, authSession, emailsTo, withDb } from "./support/local-stack";
import { THEMES, openProtected, setTheme, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";

const SUBJECT = "Restablece tu contraseña de Acme Corp";
const SENT =
  "Si la cuenta existe, te enviamos un enlace para restablecer tu contraseña. Revisa tu correo: el enlace vence en 15 minutos y sirve una sola vez.";
const RESET_SAVED = "Tu contraseña se restableció y se cerraron tus otras sesiones.";
const LINK_INVALID = "El enlace no es válido o ya venció. Pide uno nuevo.";
const CONFIRM_INTRO = "Usa este enlace para elegir una contraseña nueva. Sirve una sola vez.";
/** The link the worker sends: the tenant's subdomain of the app, the token in the fragment (packages/email recoveryLink). */
const LINK = /http:\/\/acme-corp\.localhost:3000\/auth\/confirm#([0-9a-f]{56})/;

const account = () => e2eAccounts().accounts.olvideContrasena;
const main = (page: Page) => page.getByRole("main");
const field = (page: Page, name: string) => main(page).getByRole("textbox", { name, exact: true });
const toast = (page: Page, text: string) => page.locator("[data-toast]").filter({ hasText: text });

/** A password every policy here accepts: 44 characters with a lowercase and an uppercase letter and a digit. */
function newPassword(): string {
  const value = `Pw1-${randomBytes(30).toString("base64url")}`;
  registerSecret(value);
  return value;
}

/** The database's clock: Mailpit's emails are compared with it (emailsTo). */
async function dbNow(): Promise<Date> {
  const { rows } = await withDb((db) => db.query<{ now: Date }>("SELECT now() AS now"));
  return rows[0].now;
}

/** Locks the account as 6d-1 does after failed sign-ins: the whole account and one address. */
async function lock(): Promise<void> {
  const ipHash = createHash("sha256").update(JSON.stringify(["account_lockout", "192.0.2.10"])).digest("base64url");
  await withDb(async (db) => {
    await db.query(
      `INSERT INTO public.account_security_states (user_id, tenant_id, locked_until, login_failures)
       VALUES ($1, $2, now() + interval '15 minutes', 15)
       ON CONFLICT (user_id) DO UPDATE SET locked_until = EXCLUDED.locked_until, login_failures = EXCLUDED.login_failures`,
      [account().userId, DEMO_TENANT],
    );
    await db.query(
      `INSERT INTO public.account_login_failures (tenant_id, user_id, ip_hash, failures, last_failure_at, lock_step, locked_until)
       VALUES ($1, $2, $3, 5, now(), 1, now() + interval '5 minutes')`,
      [DEMO_TENANT, account().userId, ipHash],
    );
  });
}

async function securityState(): Promise<Record<string, unknown> | null> {
  const { rows } = await withDb((db) =>
    db.query(
      `SELECT must_change_password AS must, locked_until IS NOT NULL AS locked, login_failures AS failures,
              password_changed_at IS NOT NULL AS changed, recovery_requested_until IS NULL AND recovery_accepted_at IS NULL AS marks_cleared
         FROM public.account_security_states WHERE tenant_id = $1 AND user_id = $2`,
      [DEMO_TENANT, account().userId],
    ),
  );
  return rows[0] ?? null;
}

async function addressLocks(): Promise<{ failures: number; locked: boolean }[]> {
  const { rows } = await withDb((db) =>
    db.query<{ failures: number; locked: boolean }>(
      "SELECT failures, locked_until IS NOT NULL AS locked FROM public.account_login_failures WHERE tenant_id = $1 AND user_id = $2",
      [DEMO_TENANT, account().userId],
    ),
  );
  return rows;
}

async function resetAudits(since: Date): Promise<unknown[]> {
  const { rows } = await withDb((db) =>
    db.query<{ diff: unknown }>(
      `SELECT diff FROM public.audit_logs
        WHERE tenant_id = $1 AND user_id = $2 AND action = 'PASSWORD_RESET_COMPLETED' AND created_at >= $3 ORDER BY created_at`,
      [DEMO_TENANT, account().userId, since],
    ),
  );
  return rows.map((r) => r.diff);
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

/** The emails Mailpit received for an address since a moment, waiting up to 30 s for at least `count`. */
async function emailsFor(address: string, since: Date, count: number) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = await emailsTo(address, SUBJECT, since);
    if (found.length >= count || Date.now() > deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** Sends the request form: the company code, then the identifier, and Enter. */
async function ask(page: Page, identifier: string): Promise<void> {
  await page.getByLabel("Código de empresa (opcional)").fill("acme-corp");
  await page.getByLabel("Correo o número de empleado").fill(identifier);
  await page.keyboard.press("Enter");
  const sent = page.getByRole("status").filter({ hasText: SENT });
  await expect(sent).toBeVisible({ timeout: 15_000 });
  await expect(sent).toBeFocused();
}

/**
 * Opens the link as the person's browser would, without putting it in a step title; it lands on /auth/confirm.
 * The wait for the token to leave the address bar is waitForFunction(), which records no value, as in
 * admin-reset-link.spec.ts: an expect.poll() keeps each failed try in the report, and its first try can still see
 * the fragment (it left the spent token in the HTML report).
 */
async function openLink(page: Page, link: string): Promise<void> {
  const onConfirm = (url: URL) => url.hostname === "acme-corp.localhost" && url.pathname === "/auth/confirm";
  await Promise.all([page.waitForURL(onConfirm, { timeout: 30_000 }), page.evaluate((target) => window.location.assign(target), link)]);
  // The token left the address bar at once.
  await page.waitForFunction(() => window.location.hash === "", undefined, { timeout: 10_000 });
}

// ─── The switch of «¿Olvidaste tu contraseña?», by this suite's administrator ───────────

const POLICY_PAGE = "/admin-center/login-policy";
const POLICY_SAVED = "Guardamos la política de contraseña e inicio de sesión.";
const resetSwitch = (page: Page) =>
  main(page).getByRole("checkbox", { name: "Permitir que cada persona restablezca la contraseña con «¿Olvidaste tu contraseña?»" });
const saveButton = (page: Page) => main(page).getByRole("button", { name: "Guardar cambios" });

async function press(page: Page, control: Locator, key = "Enter"): Promise<void> {
  await control.focus();
  await page.keyboard.press(key);
}

/** The demo tenant's policy: the switch, and every other column but the bookkeeping, which a save must leave as it was. */
const DEMO_POLICY = {
  enabled: true,
  rest: {
    tenant_id: DEMO_TENANT,
    password_min_length: 8,
    password_require_symbol: false,
    password_max_age_days: null,
    policy_started_at: null,
    mfa_required_for: "admins",
    login_identifier: "email",
    lockout_threshold: 5,
    lockout_steps_minutes: [1, 5, 15],
  },
};

async function storedPolicy(): Promise<{ enabled: boolean; rest: unknown }> {
  const { rows } = await withDb((db) =>
    db.query<{ enabled: boolean; rest: unknown }>(
      `SELECT self_service_reset_enabled AS enabled, to_jsonb(p) - 'self_service_reset_enabled' - 'updated_at' - 'updated_by' AS rest
         FROM public.tenant_login_policies p WHERE tenant_id = $1`,
      [DEMO_TENANT],
    ),
  );
  return rows[0];
}

/** The login policy's audit entries since a moment, oldest first. */
async function policyAudits(since: Date): Promise<{ action: string; diff: unknown }[]> {
  const { rows } = await withDb((db) =>
    db.query<{ action: string; diff: unknown }>(
      `SELECT action, diff FROM public.audit_logs
        WHERE tenant_id = $1 AND action = 'LOGIN_POLICY_UPDATED' AND created_at >= $2 ORDER BY created_at`,
      [DEMO_TENANT, since],
    ),
  );
  return rows;
}

/** Presses «Guardar cambios», whose save reloads the page (D70), and waits for that load and its toast. */
async function saveAndReload(page: Page): Promise<void> {
  await Promise.all([page.waitForEvent("load", { timeout: 15_000 }), press(page, saveButton(page))]);
  await expect(toast(page, POLICY_SAVED)).toBeVisible();
}

/** Axe on the page as it is, in both themes; it ends in the light one. */
async function axeBothThemes(page: Page, scan: string): Promise<void> {
  for (const theme of THEMES) {
    await setTheme(page, theme);
    await expectNoWcagViolations(page, `${scan} (${theme})`);
  }
  await setTheme(page, "light");
}

// Before the serial describe below: its reset ends this account's other sessions, the stored one included.
test.describe("«¿Olvidaste tu contraseña?» en «Contraseña e inicio de sesión» (D68, PR 6d-2)", () => {
  test("encendido por omisión, con el teclado se apaga y se vuelve a encender, y cada cambio se audita", async ({ browser }) => {
    const admin = await browser.newContext({ storageState: storageStatePath("olvideContrasena") });
    const adminPage = await admin.newPage();
    const adminProblems = watchPage(adminPage);
    try {
      // The suite starts from the demo's policy, as admin-login-policy.spec.ts and scripts/e2e-accounts.mjs leave it.
      expect(await storedPolicy()).toEqual(DEMO_POLICY);
      const since = await dbNow();
      await openProtected(adminPage, POLICY_PAGE);
      await expect(main(adminPage).getByRole("heading", { level: 2, name: "Restablecer la contraseña" })).toBeVisible();
      await expect(resetSwitch(adminPage)).toBeChecked();
      await expect(resetSwitch(adminPage)).toHaveAccessibleDescription(
        /^El enlace llega al correo de la propia cuenta, vence en 15 minutos y sirve una sola vez\. Apagado, no se envía ningún enlace/,
      );

      await press(adminPage, resetSwitch(adminPage), "Space");
      await expect(resetSwitch(adminPage)).not.toBeChecked();
      await saveAndReload(adminPage);
      await expect(resetSwitch(adminPage)).not.toBeChecked();
      await axeBothThemes(adminPage, "contraseña e inicio de sesión con «¿Olvidaste tu contraseña?» apagado");
      expect(await storedPolicy()).toEqual({ ...DEMO_POLICY, enabled: false });

      // Back on, from the screen.
      await press(adminPage, resetSwitch(adminPage), "Space");
      await expect(resetSwitch(adminPage)).toBeChecked();
      await saveAndReload(adminPage);
      await expect(resetSwitch(adminPage)).toBeChecked();
      await axeBothThemes(adminPage, "contraseña e inicio de sesión con «¿Olvidaste tu contraseña?» encendido");
      expect(await storedPolicy()).toEqual(DEMO_POLICY);
      expect(await policyAudits(since)).toEqual([
        { action: "LOGIN_POLICY_UPDATED", diff: { self_service_reset_enabled: { before: true, after: false } } },
        { action: "LOGIN_POLICY_UPDATED", diff: { self_service_reset_enabled: { before: false, after: true } } },
      ]);
      expect(adminProblems()).toEqual([]);
    } finally {
      // The switch back on whatever closing the browser does: the reset below needs it.
      try {
        await admin.close();
      } finally {
        await withDb((db) =>
          db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = true WHERE tenant_id = $1", [DEMO_TENANT]),
        );
      }
    }
  });
});

test.describe.serial("Olvidé mi contraseña (D68, PR 6d-2)", () => {
  let context: BrowserContext;
  let page: Page;
  let problems: () => string[];
  let since: Date;
  let link = "";

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    page = await context.newPage();
    problems = watchPage(page);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("desde el login con el teclado: la misma respuesta exista o no la cuenta, y el correo solo a la cuenta", async () => {
    test.setTimeout(180_000);
    since = await dbNow();
    await lock();
    expect(await securityState()).toMatchObject({ locked: true, failures: 15, changed: false });

    await page.goto("/login");
    // From the top of the page, Tab until the link has the focus; Enter follows it.
    const forgot = page.getByRole("link", { name: "¿Olvidaste tu contraseña?" });
    for (let i = 0; i < 20 && !(await forgot.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
    await expect(forgot).toBeFocused();
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/login\/forgot$/);
    await expect(page.getByRole("heading", { level: 1, name: "Restablece tu contraseña" })).toBeVisible();
    for (const theme of THEMES) {
      await setTheme(page, theme);
      await expectNoWcagViolations(page, `olvidé mi contraseña (${theme})`);
    }
    await setTheme(page, "light");

    // An address with no account first, then the account's own: the same answer, with the focus on it.
    const nobody = `nadie-${randomUUID()}@e2e.scaliahr.test`;
    await ask(page, nobody);
    for (const theme of THEMES) {
      await setTheme(page, theme);
      await expectNoWcagViolations(page, `olvidé mi contraseña, enviado (${theme})`);
    }
    await setTheme(page, "light");
    await page.goto("/login/forgot");
    await ask(page, account().email);

    // The worker sends one email, to the account's own address, with the link on the tenant's subdomain.
    const emails = await emailsFor(account().email, since, 1);
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toEqual([account().email]);
    const found = LINK.exec(emails[0].text);
    expect(found !== null, "the email carries a link on acme-corp's subdomain").toBe(true);
    link = found![0];
    registerSecret(link);
    // The token alone too: the artifact scan then fails if it shows up without the rest of the link.
    registerSecret(found![1]);
    expect(emails[0].text.includes("El enlace vence en 15 minutos."), "the email says how long the link lasts").toBe(true);
    // Nothing went to the address with no account.
    expect(await emailsTo(nobody, SUBJECT, since)).toEqual([]);
    // The request changed nothing of the account: still locked, no password set.
    expect(await securityState()).toMatchObject({ locked: true, changed: false });
    expect(problems()).toEqual([]);
  });

  test("el enlace: sin gastarse al cargarse, el paso MFA, la contraseña nueva sin la actual, el desbloqueo y las otras sesiones cerradas", async ({ browser }) => {
    test.setTimeout(180_000);
    expect(link, "the request ran first").not.toBe("");
    // Another device's session, opened on local Auth itself before the reset (the lock is the app's, not Auth's).
    const elsewhere = await authSession(account().email, e2eAccounts().password);

    // A mail scanner loads the page and runs it, and presses nothing: the link is not spent (decision 16), no session
    // begins, and the person's press below still works.
    const sessionsBefore = await openSessions();
    const scanner = await browser.newContext();
    try {
      const scan = await scanner.newPage();
      await openLink(scan, link);
      await expect(scan.getByRole("button", { name: "Continuar" })).toBeVisible();
      await scan.waitForLoadState("networkidle");
    } finally {
      await scanner.close();
    }
    expect(await openSessions()).toBe(sessionsBefore);

    // The person opens it and presses «Continuar»: the confirm page, with axe in both themes, then the MFA step.
    await openLink(page, link);
    await expect(page.getByText(CONFIRM_INTRO)).toBeVisible();
    for (const theme of THEMES) {
      await setTheme(page, theme);
      await expectNoWcagViolations(page, `confirmar el enlace de restablecimiento (${theme})`);
    }
    await setTheme(page, "light");
    await Promise.all([
      page.waitForURL((url) => url.hostname === "acme-corp.localhost" && url.pathname === "/mfa/verify", { timeout: 30_000 }),
      page.getByRole("button", { name: "Continuar" }).click(),
    ]);
    expect(new URL(page.url()).searchParams.get("next")).toBe("/password-change");
    const secret = account().totp?.secret;
    if (!secret) throw new Error("the olvideContrasena account has no TOTP factor");
    await fillSecret(page.getByLabel("Código TOTP"), generateSync({ secret }));
    await page.getByRole("button", { name: "Continuar" }).click();
    await page.waitForURL((url) => url.hostname === "acme-corp.localhost" && url.pathname === "/password-change", { timeout: 20_000 });

    await expect(page.getByRole("heading", { level: 1, name: "Elige tu contraseña nueva" })).toBeVisible();
    // A reset asks no current password.
    await expect(field(page, "Contraseña actual")).toHaveCount(0);
    for (const theme of THEMES) {
      await setTheme(page, theme);
      await expectNoWcagViolations(page, `contraseña nueva tras el enlace (${theme})`);
    }
    await setTheme(page, "light");

    // The two new ones differ: the error goes under the confirmation, which takes the focus.
    const next = newPassword();
    const confirmation = field(page, "Confirma la contraseña nueva");
    await fillSecret(field(page, "Contraseña nueva"), next);
    await fillSecret(confirmation, `${next}x`);
    await confirmation.press("Enter");
    await expect(confirmation).toHaveAttribute("aria-invalid", "true", { timeout: 15_000 });
    await expect(confirmation).toBeFocused();
    await expect(confirmation).toHaveAccessibleDescription(/Las contraseñas nuevas no coinciden\./);
    await expectNoWcagViolations(page, "contraseña nueva con la confirmación distinta");
    expect(await securityState()).toMatchObject({ locked: true, changed: false });

    await fillSecret(confirmation, next);
    await confirmation.press("Enter");
    await page.waitForURL((url) => url.hostname === "acme-corp.localhost" && url.pathname === "/dashboard", { timeout: 20_000 });
    await expect(toast(page, RESET_SAVED)).toBeVisible();

    // Unlocked, the marks gone, the password recorded; the other device's session is closed and the old password
    // no longer signs in.
    expect(await securityState()).toEqual({ must: false, locked: false, failures: 0, changed: true, marks_cleared: true });
    expect(await addressLocks()).toEqual([{ failures: 0, locked: false }]);
    expect(await resetAudits(since)).toEqual([{ required_cleared: false, unlocked: true }]);
    expect(await authRenewal(elsewhere)).toEqual({ status: 400, code: "refresh_token_not_found" });
    expect(await openSessions()).toBe(1);
    await expect(authSession(account().email, e2eAccounts().password)).rejects.toThrow(/local Auth refused the sign-in/);
    expect(problems()).toEqual([]);
  });

  test("el mismo enlace ya no sirve: el aviso con el foco y «Pedir un enlace nuevo»", async ({ browser }) => {
    test.setTimeout(120_000);
    expect(link, "the request ran first").not.toBe("");
    const fresh = await browser.newContext();
    try {
      const other = await fresh.newPage();
      const otherProblems = watchPage(other);
      await other.goto("/login");
      await openLink(other, link);
      await other.getByRole("button", { name: "Continuar" }).press("Enter");
      const alert = other.getByRole("alert").filter({ hasText: LINK_INVALID });
      await expect(alert).toBeVisible({ timeout: 15_000 });
      await expect(alert).toBeFocused();
      // A spent link leaves no button to press again.
      await expect(other.getByRole("button", { name: "Continuar" })).toHaveCount(0);
      for (const theme of THEMES) {
        await setTheme(other, theme);
        await expectNoWcagViolations(other, `enlace de restablecimiento no válido (${theme})`);
      }
      await setTheme(other, "light");
      await other.getByRole("link", { name: "Pedir un enlace nuevo" }).click();
      await other.waitForURL((url) => url.pathname === "/login/forgot");
      await expect(other.getByRole("heading", { level: 1, name: "Restablece tu contraseña" })).toBeVisible();
      // Opening it again changed nothing: one reset, one session.
      expect(await resetAudits(since)).toHaveLength(1);
      expect(await openSessions()).toBe(1);
      expect(otherProblems()).toEqual([]);
    } finally {
      await fresh.close();
    }
  });
});
