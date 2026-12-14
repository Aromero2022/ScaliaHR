// D68 (Phase 11, PR 6d-1): the lockout and «Cuentas de usuario» end to end.
// This suite's own administrator (E2E_SUITE_ADMINS: Ximena Navarro,
// adminCuentas), since the page spends the reader's «api» bucket on every
// render, and its own account to lock (Óscar Domínguez, bloqueada), which no
// other suite uses and which keeps no stored session.
//
// The suite gives the demo tenant 3 attempts and steps of 5 and 15 minutes
// (as postgres; the policy's own screen is admin-login-policy.spec.ts's), so
// the first lock outlasts the suite, and puts back the backfill's 5 and
// {1,5,15} when it ends; scripts/e2e-accounts.mjs does it after the run in
// any case, with the account's counts and locks. Three wrong passwords
// through the login form lock the account from this browser's address; the
// fourth attempt, with the right password, gets the same message as the
// wrong ones, after the same floor, and nothing on the screen says the
// account is locked. The person learns it by email (Mailpit), and the lock is
// audited as the platform. Axe reads the refusal in both themes.
//
// The administrator finds the tool in the hub's search, sees the account in
// the list with until when, and unlocks it with the keyboard: the page loads
// in full and says so (fullReload, D70), the account's counts and locks are
// gone, and ACCOUNT_UNLOCKED says who did it. The person then signs in with
// the same password. Axe reads the list in both themes. The attempts stay
// under D28's limits: five on the account's address (5 a minute), five from
// this IP (20 a minute).
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { e2eAccounts, fillSecret, storageStatePath } from "./support/env";
import { emailsTo, withDb } from "./support/local-stack";
import { openProtected, setTheme, THEMES, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";

const PAGE = "/admin-center/user-accounts";
const HUB = "/admin-center";
const TOOL = "Cuentas de usuario";
const SAME_REFUSAL = "Correo, número de empleado o contraseña incorrectos.";
/** FAILED_SIGN_IN_FLOOR_MS (app/login/actions.ts): every refusal after a password takes at least this long. */
const FLOOR_MS = 500;
/** The lockout this suite gives the demo tenant: three wrong passwords lock that address for 5 minutes. */
const THRESHOLD = 3;
const STEPS = [5, 15];
const DEMO_LOCKOUT = { threshold: 5, steps: [1, 5, 15] };
/** seed.sql's demo tenant; the lock warning names it. */
const DEMO_TENANT_NAME = "Acme Corp";
const VICTIM_NAME = "Óscar Domínguez";
const VICTIM_NUMBER = "EMP-027";

const main = (page: Page) => page.getByRole("main");
const toast = (page: Page, text: string) => page.locator("[data-toast]").filter({ hasText: text });

async function press(page: Page, control: Locator, key = "Enter") {
  await control.focus();
  await page.keyboard.press(key);
}

/** Axe on the page as it is, in both themes; it ends in the light one. */
async function axeBothThemes(page: Page, scan: string) {
  for (const theme of THEMES) {
    await setTheme(page, theme);
    await expectNoWcagViolations(page, `${scan} (${theme})`);
  }
  await setTheme(page, "light");
}

async function signedIn(browser: Browser) {
  const context = await browser.newContext({ storageState: storageStatePath("adminCuentas") });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** A browser with no session, for the login form. */
async function signedOut(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/** The account this suite locks, as the run created it. */
function victim() {
  const { accounts, password } = e2eAccounts();
  return { email: accounts.bloqueada.email, userId: accounts.bloqueada.userId, password };
}

/**
 * One sign-in on a fresh login page with the company code, waiting for the page it lands on or, with `landing` null,
 * for the one refusal; it returns how long the browser waited after pressing the button. The password field is
 * emptied before anything else can fail: an ARIA snapshot would show what it holds (env.ts signIn).
 */
async function attemptSignIn(page: Page, secret: string, landing: RegExp | null): Promise<number> {
  await page.goto("/login");
  const form = page.locator("form");
  await form.getByLabel("Código de empresa (opcional)").fill("acme-corp");
  await form.getByLabel("Correo o número de empleado").fill(victim().email);
  const password = form.getByLabel("Contraseña");
  await fillSecret(password, secret);
  const pressed = Date.now();
  await form.getByRole("button", { name: "Iniciar sesión" }).click();
  try {
    if (landing) await page.waitForURL(landing, { timeout: 15_000 });
    else await form.getByText(SAME_REFUSAL, { exact: true }).waitFor({ timeout: 15_000 });
    return Date.now() - pressed;
  } finally {
    if (new URL(page.url()).pathname === "/login") await fillSecret(password, "");
  }
}

type Lockout = { threshold: number | null; steps: number[] };

async function storedLockout(): Promise<Lockout> {
  const { rows } = await withDb((db) =>
    db.query<Lockout>(
      `SELECT lockout_threshold AS threshold, lockout_steps_minutes::int[] AS steps
         FROM public.tenant_login_policies WHERE tenant_id = $1`,
      [DEMO_TENANT],
    ),
  );
  if (rows.length !== 1) throw new Error("the demo tenant has no login policy row");
  return rows[0];
}

const setLockout = ({ threshold, steps }: Lockout) =>
  withDb((db) =>
    db.query("UPDATE public.tenant_login_policies SET lockout_threshold = $2, lockout_steps_minutes = $3 WHERE tenant_id = $1", [
      DEMO_TENANT,
      threshold,
      steps,
    ]),
  );

type LockState = {
  addresses: { failures: number; lockStep: number; locked: boolean }[];
  account: { failures: number; locked: boolean } | null;
};

/** The account's counts and locks: per address (account_login_failures) and for the whole account. */
async function lockState(): Promise<LockState> {
  return withDb(async (db) => {
    const { rows: addresses } = await db.query<LockState["addresses"][number]>(
      `SELECT failures, lock_step AS "lockStep", coalesce(locked_until > now(), false) AS locked
         FROM public.account_login_failures WHERE tenant_id = $1 AND user_id = $2`,
      [DEMO_TENANT, victim().userId],
    );
    const { rows: account } = await db.query<{ failures: number; locked: boolean }>(
      `SELECT login_failures AS failures, coalesce(locked_until > now(), false) AS locked
         FROM public.account_security_states WHERE tenant_id = $1 AND user_id = $2`,
      [DEMO_TENANT, victim().userId],
    );
    return { addresses, account: account[0] ?? null };
  });
}

/** Clears the account's counts and locks, as scripts/e2e-accounts.mjs does after the run. */
const clearLockState = () =>
  withDb(async (db) => {
    await db.query("DELETE FROM public.account_login_failures WHERE tenant_id = $1 AND user_id = $2", [DEMO_TENANT, victim().userId]);
    await db.query(
      `UPDATE public.account_security_states
          SET login_failures = 0, login_failures_since = NULL, locked_until = NULL, lock_notified_at = NULL
        WHERE tenant_id = $1 AND user_id = $2`,
      [DEMO_TENANT, victim().userId],
    );
  });

const dbNow = () => withDb(async (db) => (await db.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now);

/** The account's lock, unlock and sign-in audit entries since a moment, oldest first. */
async function auditsSince(since: Date): Promise<{ action: string; actor_kind: string; user_id: string | null; diff: unknown }[]> {
  const { rows } = await withDb((db) =>
    db.query<{ action: string; actor_kind: string; user_id: string | null; diff: unknown }>(
      `SELECT action, actor_kind, user_id::text, diff FROM public.audit_logs
        WHERE tenant_id = $1 AND created_at >= $2
          AND ((action IN ('ACCOUNT_LOCKED', 'ACCOUNT_UNLOCKED') AND entity_id = $3::text) OR (action = 'AUTH_LOGIN' AND user_id = $3::uuid))
        ORDER BY created_at, id`,
      [DEMO_TENANT, since, victim().userId],
    ),
  );
  return rows;
}

test.describe.serial("Bloqueo de cuentas y «Cuentas de usuario» (D68, PR 6d-1)", () => {
  let lockedAt: Date;

  test.beforeAll(async () => {
    expect(await storedLockout(), "the suite starts from the demo lockout").toEqual(DEMO_LOCKOUT);
    expect(await lockState(), "the suite's account starts with no count and no lock").toMatchObject({ addresses: [] });
    await setLockout({ threshold: THRESHOLD, steps: STEPS });
  });

  test.afterAll(async () => {
    await setLockout(DEMO_LOCKOUT);
    await clearLockState();
    expect(await storedLockout(), "the demo lockout is back").toEqual(DEMO_LOCKOUT);
  });

  test("tres contraseñas incorrectas bloquean la cuenta; la cuarta, aunque sea la correcta, recibe el mismo mensaje y el mismo piso de tiempo, y el aviso llega por correo, nunca a la pantalla", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const visitor = await signedOut(browser);
    const { page } = visitor;
    const account = victim();
    try {
      lockedAt = await dbNow();
      for (let attempt = 1; attempt <= THRESHOLD; attempt += 1) {
        const waited = await attemptSignIn(page, `${account.password}-incorrecta`, null);
        expect(waited, `wrong password ${attempt} waits the floor`).toBeGreaterThanOrEqual(FLOOR_MS);
      }
      expect(await lockState()).toEqual({ addresses: [{ failures: 0, lockStep: 1, locked: true }], account: { failures: THRESHOLD, locked: false } });

      // The right password from that address: the same message after the same floor, and no word of a lock.
      const waited = await attemptSignIn(page, account.password, null);
      expect(waited, "the locked account waits the floor").toBeGreaterThanOrEqual(FLOOR_MS);
      expect(new URL(page.url()).pathname).toBe("/login");
      await expect(page.locator("body")).not.toContainText(/bloque/i);
      await axeBothThemes(page, "inicio de sesión rechazado a una cuenta bloqueada");
      expect((await lockState()).addresses, "an attempt during the lock is not counted").toEqual([{ failures: 0, lockStep: 1, locked: true }]);

      // The lock is audited as the platform, and the person gets one email, with no link.
      expect(await auditsSince(lockedAt)).toEqual([
        { action: "ACCOUNT_LOCKED", actor_kind: "platform", user_id: null, diff: { scope: "ip", minutes: STEPS[0] } },
      ]);
      const subject = `Tu cuenta de ${DEMO_TENANT_NAME} se bloqueó`;
      await expect
        .poll(async () => (await emailsTo(account.email, subject, lockedAt)).length, { timeout: 30_000, message: "the lock warning reaches Mailpit" })
        .toBe(1);
      const [email] = await emailsTo(account.email, subject, lockedAt);
      expect(email.to).toEqual([account.email]);
      expect(email.text).toContain(`Tu cuenta en ${DEMO_TENANT_NAME} se bloqueó por varios intentos fallidos de inicio de sesión.`);
      expect(email.text).toContain(`Podrás volver a intentarlo en ${STEPS[0]} minutos, o antes si el área de Recursos Humanos desbloquea tu cuenta.`);
      expect(email.text).not.toMatch(/https?:\/\//);
      expect(visitor.problems()).toEqual([]);
    } finally {
      await visitor.done();
    }
  });

  test("RH encuentra «Cuentas de usuario» en el buscador del hub, ve la cuenta bloqueada y la desbloquea con el teclado; la página se recarga y lo dice, la auditoría dice quién, y la persona vuelve a entrar", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser);
    const { page } = admin;
    const adminId = e2eAccounts().accounts.adminCuentas.userId;
    try {
      await openProtected(page, HUB);
      const search = main(page).getByRole("combobox", { name: "Buscar herramientas" });
      await search.fill("cuenta bloqueada");
      await expect(main(page).getByRole("listbox", { name: "Buscar herramientas" }).getByRole("option", { name: new RegExp(TOOL) })).toBeVisible();
      await search.fill("");
      await expect(main(page).getByRole("region", { name: "Seguridad" }).getByRole("link", { name: TOOL, exact: true })).toHaveAttribute(
        "href",
        PAGE,
      );

      await openProtected(page, PAGE);
      await expect(page.getByRole("heading", { level: 1, name: TOOL })).toBeVisible();
      const table = main(page).getByRole("table", { name: "Cuentas bloqueadas" });
      const row = table.getByRole("row").filter({ hasText: VICTIM_NAME });
      await expect(row).toHaveCount(1);
      await expect(row).toContainText(VICTIM_NUMBER);
      await expect(row).toContainText("desde 1 dirección");
      await axeBothThemes(page, "cuentas de usuario con una cuenta bloqueada");

      const since = await dbNow();
      await Promise.all([
        page.waitForEvent("load", { timeout: 15_000 }),
        press(page, row.getByRole("button", { name: `Desbloquear la cuenta de ${VICTIM_NAME}` })),
      ]);
      await expect(toast(page, `Desbloqueamos la cuenta de ${VICTIM_NAME}.`)).toBeVisible();
      await expect(table.getByRole("row").filter({ hasText: VICTIM_NAME })).toHaveCount(0);
      // unlock_account clears the address row in place (step back to 0); a row idle a day goes with the next failure.
      expect(await lockState()).toEqual({
        addresses: [{ failures: 0, lockStep: 0, locked: false }],
        account: { failures: 0, locked: false },
      });
      expect(await auditsSince(since)).toEqual([
        { action: "ACCOUNT_UNLOCKED", actor_kind: "user", user_id: adminId, diff: { account: false, addresses: 1 } },
      ]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }

    // The person signs in again with the same password, from the same address.
    const visitor = await signedOut(browser);
    try {
      const since = await dbNow();
      await attemptSignIn(visitor.page, victim().password, /\/dashboard$/);
      await expect(visitor.page.locator("main h1")).toBeVisible();
      expect((await auditsSince(since)).map((a) => a.action)).toEqual(["AUTH_LOGIN"]);
      expect(visitor.problems()).toEqual([]);
    } finally {
      await visitor.done();
    }
  });
});
