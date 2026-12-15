// D68 (Phase 11, PR 6b-3): «Contraseña e inicio de sesión» end to end. This
// suite's own administrator (E2E_SUITE_ADMINS: Isabel Torres, adminAcceso),
// since the page spends the reader's «api» bucket on every render and changes
// the demo tenant's policy. The tool shows in the hub's search and in ⌘K, and
// «Configuración del sistema» shows in neither and its address is a 404 (D68
// decision 6). The administrator saves 12 characters, a symbol and 90 days;
// the page loads in full and says so (fullReload, D70), and the audit entry
// holds each column's before and after. The two confirmations say their count
// before anything is written, and the count is the one the database gives the
// same session: MFA for everyone (the accounts without a factor) and «Pedir a
// todos cambiar de contraseña» (the accounts it reaches, which are the ones it
// marks). Axe reads the screen and both dialogs in both themes. The suite puts
// the policy and every account's security state back as it found them; after
// the run scripts/e2e-accounts.mjs does it in any case.
//
// D68 (Phase 11, PR 6c): «Inicio de sesión», with the same account. The
// administrator saves «ambos», «solo número» and «solo correo» from the screen
// (each audited, axe on each), and the same account signs in through the login
// form: by its employee number in any case on the tenant's subdomain, through
// the MFA step to its company, and with the company code on the app host. The
// identifier the policy leaves out, a number that does not exist and a wrong
// password all get the same message. Axe reads the login form on the subdomain,
// on the app host before and after the company code, and each refusal (one of
// them in both themes). While one active account has no number, the change to
// «solo número» is refused in place with the count and nothing is written; the
// suite gives the number back (scripts/e2e-accounts.mjs does too). The
// attempts stay under D28's limits: four on the account's number, nine from
// this IP.
//
// D68 (Phase 11, PR 6d-1): the lockout, with the same account. The
// administrator saves 4 attempts and 2, 10 and 30 minutes from the screen
// (audited, axe), sees out-of-bounds values refused in place, turns the
// lockout off (the minutes stay as stored) and back on, and leaves the demo's
// 5 and 1, 5, 15. The lock itself and «Cuentas de usuario» are
// admin-user-accounts.spec.ts's.
//
// D68 (Phase 11, PR 6d-2): the switch of «¿Olvidaste tu contraseña?», with the
// same account. It shows on by default, named and described by what the link
// does; the administrator turns it off and back on with the keyboard (each save
// audited, axe in both themes with it off and on), and leaves the demo's on.
// What a request answers with it off is integration/password-reset.test.ts's.
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { generateSync } from "otplib";
import { expectNoWcagViolations } from "./support/axe";
import { e2eAccounts, fillSecret, storageStatePath } from "./support/env";
import { withDb } from "./support/local-stack";
import { openProtected, setTheme, THEMES, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";

const PAGE = "/admin-center/login-policy";
const HUB = "/admin-center";
const RETIRED = "/admin-center/system-configuration";
const TOOL = "Contraseña e inicio de sesión";
const PALETTE = "Buscar secciones, herramientas, pendientes y personas";
const SAVED = "Guardamos la política de contraseña e inicio de sesión.";

async function signedIn(browser: Browser) {
  const context = await browser.newContext({ storageState: storageStatePath("adminAcceso") });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

const main = (page: Page) => page.getByRole("main");
const minLength = (page: Page) => main(page).getByRole("textbox", { name: "Largo mínimo" });
const symbol = (page: Page) =>
  main(page).getByRole("checkbox", { name: "Pedir también un símbolo (un carácter que no sea letra ni número)" });
const expires = (page: Page) => main(page).getByRole("checkbox", { name: "Las contraseñas vencen" });
const maxAgeDays = (page: Page) => main(page).getByRole("textbox", { name: "Días antes de que venza" });
const mfaFor = (page: Page, who: "admins" | "everyone") =>
  main(page).getByRole("radio", {
    name: who === "admins" ? "Solo las personas con permisos de administración" : "Todas las personas de la empresa",
  });
const saveButton = (page: Page) => main(page).getByRole("button", { name: "Guardar cambios" });
const requestAllButton = (page: Page) => main(page).getByRole("button", { name: "Pedir a todos cambiar de contraseña" });
const lockoutOn = (page: Page) => main(page).getByRole("checkbox", { name: "Bloquear el acceso tras varios intentos fallidos" });
const lockoutThreshold = (page: Page) => main(page).getByRole("textbox", { name: "Intentos fallidos antes del bloqueo" });
const lockoutSteps = (page: Page) => main(page).getByRole("textbox", { name: "Minutos de cada bloqueo" });
const selfServiceReset = (page: Page) =>
  main(page).getByRole("checkbox", { name: "Permitir que cada persona restablezca la contraseña con «¿Olvidaste tu contraseña?»" });
const toast = (page: Page, text: string) => page.locator("[data-toast]").filter({ hasText: text });

async function press(page: Page, control: Locator, key = "Enter") {
  await control.focus();
  await page.keyboard.press(key);
}

/**
 * Presses a control whose save reloads the page (D70) and waits for that load, so the toast checked next is the
 * new page's and never one an earlier save left on screen.
 */
async function pressAndReload(page: Page, control: Locator) {
  await Promise.all([page.waitForEvent("load", { timeout: 15_000 }), press(page, control)]);
}

/** Axe on the page as it is, in both themes; it ends in the light one. */
async function axeBothThemes(page: Page, scan: string) {
  for (const theme of THEMES) {
    await setTheme(page, theme);
    await expectNoWcagViolations(page, `${scan} (${theme})`);
  }
  await setTheme(page, "light");
}

type Policy = {
  minLength: number;
  symbol: boolean;
  maxAgeDays: number | null;
  startedAt: boolean;
  mfa: string;
  loginIdentifier: string;
  lockoutThreshold: number | null;
  lockoutSteps: number[];
  selfServiceReset: boolean;
};
const DEMO_POLICY: Policy = {
  minLength: 8,
  symbol: false,
  maxAgeDays: null,
  startedAt: false,
  mfa: "admins",
  loginIdentifier: "email",
  lockoutThreshold: 5,
  lockoutSteps: [1, 5, 15],
  selfServiceReset: true,
};

async function storedPolicy(): Promise<Policy> {
  const { rows } = await withDb((db) =>
    db.query<Policy>(
      `SELECT password_min_length AS "minLength", password_require_symbol AS symbol, password_max_age_days AS "maxAgeDays",
              policy_started_at IS NOT NULL AS "startedAt", mfa_required_for AS mfa, login_identifier AS "loginIdentifier",
              lockout_threshold AS "lockoutThreshold", lockout_steps_minutes::int[] AS "lockoutSteps",
              self_service_reset_enabled AS "selfServiceReset"
         FROM public.tenant_login_policies WHERE tenant_id = $1`,
      [DEMO_TENANT],
    ),
  );
  if (rows.length !== 1) throw new Error("the demo tenant has no login policy row");
  return rows[0];
}

/** The demo tenant's policy as seed.sql leaves it (the trigger clears policy_started_at with the expiry). */
const restorePolicy = () =>
  withDb((db) =>
    db.query(
      `UPDATE public.tenant_login_policies
          SET password_min_length = 8, password_require_symbol = false, password_max_age_days = NULL, mfa_required_for = 'admins',
              login_identifier = 'email', lockout_threshold = 5, lockout_steps_minutes = '{1,5,15}',
              self_service_reset_enabled = true
        WHERE tenant_id = $1`,
      [DEMO_TENANT],
    ),
  );

const dbNow = () => withDb(async (db) => (await db.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now);

/** The login policy's audit entries since a moment, oldest first. */
async function auditsSince(since: Date): Promise<{ action: string; diff: unknown }[]> {
  const { rows } = await withDb((db) =>
    db.query<{ action: string; diff: unknown }>(
      `SELECT action, diff FROM public.audit_logs
        WHERE tenant_id = $1 AND action IN ('LOGIN_POLICY_UPDATED', 'PASSWORD_CHANGE_REQUESTED_ALL') AND created_at >= $2
        ORDER BY created_at`,
      [DEMO_TENANT, since],
    ),
  );
  return rows;
}

/**
 * A count function of the policy screen with the administrator's own session's
 * claims at AAL2, nothing written. As postgres (the local postgres role may not
 * SET ROLE prisma_app): the function is SECURITY DEFINER, so it runs as its
 * owner whoever calls it, and answers from the claims alone.
 */
async function countAsAdmin(
  fn: "login_policy_accounts_without_mfa" | "login_policy_password_change_reach" | "login_policy_accounts_without_number",
): Promise<number> {
  return withDb(async (db) => {
    const { rows: who } = await db.query<{ sub: string }>(
      "SELECT auth_uid::text AS sub FROM public.users WHERE id = $1 AND auth_uid IS NOT NULL",
      [e2eAccounts().accounts.adminAcceso.userId],
    );
    if (who.length !== 1) throw new Error("the suite's administrator has no account");
    await db.query("BEGIN");
    try {
      const claims = JSON.stringify({ sub: who[0].sub, tenant_id: DEMO_TENANT, role: "authenticated", aal: "aal2" });
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [claims]);
      const { rows } = await db.query<{ n: number }>(`SELECT public.${fn}()::int AS n`);
      return rows[0].n;
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

type SecurityState = {
  user_id: string;
  password_changed_at: string | null;
  must_change_password: boolean;
  must_change_reason: string | null;
  temporary_password_expires_at: string | null;
  hr_recovery_pending_until: string | null;
  reset_link_sent_at: string | null;
  updated_at: string;
};

/** Every account security state of the demo tenant, as text so it comes back exactly. */
async function securityStates(): Promise<SecurityState[]> {
  const { rows } = await withDb((db) =>
    db.query<{ state: SecurityState }>(
      `SELECT to_jsonb(s) - 'tenant_id' AS state FROM public.account_security_states s WHERE tenant_id = $1 ORDER BY user_id`,
      [DEMO_TENANT],
    ),
  );
  return rows.map((r) => r.state);
}

/** Puts the demo tenant's security states back as a snapshot had them: new rows go, the others get their columns back. */
async function restoreSecurityStates(snapshot: SecurityState[]) {
  await withDb(async (db) => {
    await db.query("BEGIN");
    try {
      await db.query("DELETE FROM public.account_security_states WHERE tenant_id = $1 AND NOT (user_id = ANY($2::uuid[]))", [
        DEMO_TENANT,
        snapshot.map((s) => s.user_id),
      ]);
      await db.query(
        `UPDATE public.account_security_states s
            SET password_changed_at = o.password_changed_at, must_change_password = o.must_change_password,
                must_change_reason = o.must_change_reason, temporary_password_expires_at = o.temporary_password_expires_at,
                hr_recovery_pending_until = o.hr_recovery_pending_until, reset_link_sent_at = o.reset_link_sent_at, updated_at = o.updated_at
           FROM jsonb_populate_recordset(NULL::public.account_security_states, $2::jsonb) o
          WHERE s.tenant_id = $1 AND s.user_id = o.user_id`,
        [DEMO_TENANT, JSON.stringify(snapshot)],
      );
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

// ─── D68 (PR 6c): sign in by employee number ─────────────────────────────────

const DEMO_SLUG = "acme-corp";
const IDENTIFIER = "Correo o número de empleado";
const SAME_REFUSAL = "Correo, número de empleado o contraseña incorrectos.";
const signInMethod = (page: Page, value: "email" | "employee_id" | "both") =>
  main(page).getByRole("radio", {
    name: { email: "Solo con su correo", employee_id: "Solo con su número de empleado", both: "Con su correo o con su número de empleado" }[value],
    exact: true,
  });

/** The login page on the demo tenant's subdomain (acme-corp.localhost), which names the company by itself (D21). */
function subdomainLogin(): string {
  const base = new URL(test.info().project.use.baseURL ?? "http://localhost:3000");
  base.hostname = `${DEMO_SLUG}.${base.hostname}`;
  return new URL("/login", base).href;
}

/** What the suite's administrator signs in with: its address, its employee number and the run's password. */
function adminSignIn() {
  const { accounts, password } = e2eAccounts();
  return { email: accounts.adminAcceso.email, number: ADMIN_ACCESO_NUMBER, password, totp: accounts.adminAcceso.totp };
}

/** A browser with no session, for the login form. */
async function signedOut(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

/**
 * Fills the login form on the page it is on and waits for the page it lands on, or, with `landing` null, for the
 * one refusal. Each attempt starts on a fresh login page, so the refusal checked is this attempt's. The password
 * field is emptied before anything else can fail: an ARIA snapshot would show what it holds (env.ts signIn).
 */
async function attemptSignIn(page: Page, identifier: string, secret: string, landing: RegExp | null): Promise<void> {
  const form = page.locator("form");
  await form.getByLabel(IDENTIFIER).fill(identifier);
  const password = form.getByLabel("Contraseña");
  await fillSecret(password, secret);
  await form.getByRole("button", { name: "Iniciar sesión" }).click();
  try {
    if (landing) await page.waitForURL(landing, { timeout: 15_000 });
    else await form.getByText(SAME_REFUSAL, { exact: true }).waitFor({ timeout: 15_000 });
  } finally {
    if (new URL(page.url()).pathname === "/login") await fillSecret(password, "");
  }
}

/** Opens the subdomain's login page and tries one sign-in there (see attemptSignIn). */
async function signInOnSubdomain(page: Page, identifier: string, secret: string, landing: RegExp | null): Promise<void> {
  await page.goto(subdomainLogin());
  await expect(page.locator("form").getByLabel("Código de empresa (opcional)")).toHaveCount(0);
  await attemptSignIn(page, identifier, secret, landing);
}

/** The administrator's sign-ins audited since a moment (AUTH_LOGIN, only after Auth took the password), oldest first. */
async function signInsSince(since: Date): Promise<unknown[]> {
  const { rows } = await withDb((db) =>
    db.query<{ diff: unknown }>(
      `SELECT diff FROM public.audit_logs
        WHERE tenant_id = $1 AND user_id = $2 AND action = 'AUTH_LOGIN' AND created_at >= $3 ORDER BY created_at`,
      [DEMO_TENANT, e2eAccounts().accounts.adminAcceso.userId, since],
    ),
  );
  return rows.map((r) => r.diff);
}

/** seed.sql's number for adminAcceso (e15), this suite's own administrator; scripts/e2e-accounts.mjs gives it back after the run as well. */
const ADMIN_ACCESO_NUMBER = "EMP-015";

/** Sets or clears a demo employee's number, as postgres (no screen writes it before PR 10). */
async function setEmployeeNumber(userId: string, number: string | null): Promise<void> {
  const { rowCount } = await withDb((db) =>
    db.query("UPDATE public.users SET employee_id = $3 WHERE tenant_id = $1 AND id = $2", [DEMO_TENANT, userId, number]),
  );
  if (rowCount !== 1) throw new Error(`employee ${userId} not found in the demo tenant`);
}

/** Saves one way to sign in from the screen; the page reloads and says so (D70). */
async function saveSignInMethod(page: Page, value: "email" | "employee_id" | "both"): Promise<void> {
  await press(page, signInMethod(page, value), "Space");
  await expect(signInMethod(page, value)).toBeChecked();
  await pressAndReload(page, saveButton(page));
  await expect(toast(page, SAVED)).toBeVisible();
  await expect(signInMethod(page, value)).toBeChecked();
  expect((await storedPolicy()).loginIdentifier).toBe(value);
}

const MFA_STEP = /\/mfa\/verify\?next=%2Fdashboard$/;

test.describe.serial("Contraseña e inicio de sesión (D68, PR 6b-3 y 6c)", () => {
  test.beforeAll(async () => {
    expect(await storedPolicy(), "the suite starts from the demo policy").toEqual(DEMO_POLICY);
  });

  test("la herramienta está en el buscador del hub y en ⌘K; «Configuración del sistema» ya no está y su dirección es un 404", async ({
    browser,
  }) => {
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await openProtected(page, HUB);
      const search = main(page).getByRole("combobox", { name: "Buscar herramientas" });
      const listbox = main(page).getByRole("listbox", { name: "Buscar herramientas" });
      await search.fill("contraseña e inicio");
      await expect(main(page).getByRole("status").filter({ hasText: "1 herramienta encontrada." })).toBeVisible();
      await expect(listbox.getByRole("option", { name: new RegExp(TOOL) })).toBeVisible();
      await search.fill("configuración del sistema");
      await expect(main(page).getByRole("status").filter({ hasText: "Ninguna herramienta coincide." })).toBeVisible();
      await search.fill("");
      await expect(page.locator(`a[href="${RETIRED}"]`)).toHaveCount(0);
      await expect(main(page).getByRole("region", { name: "Seguridad" }).getByRole("link", { name: TOOL, exact: true })).toHaveAttribute(
        "href",
        PAGE,
      );

      await page.keyboard.press("Control+k");
      const dialog = page.getByRole("dialog", { name: PALETTE });
      await expect(dialog).toBeVisible();
      await page.keyboard.type("configuración del sistema");
      const tools = dialog.getByRole("group", { name: "Herramientas de Administración" });
      await expect(tools).toContainText("Ninguna herramienta coincide.");
      await expect(dialog.getByRole("option", { name: /Configuración del sistema/ })).toHaveCount(0);
      await page.keyboard.press("Control+a");
      await page.keyboard.type("contraseña e inicio");
      await expect(tools.getByRole("option", { name: new RegExp(TOOL) })).toBeVisible();
      await expectNoWcagViolations(page, "⌘K con «Contraseña e inicio de sesión» (light)");
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === PAGE, { timeout: 15_000 });
      await expect(page.getByRole("heading", { level: 1, name: TOOL })).toBeVisible();

      // The retired page's address answers 404, and its page says so. A request with the admin's session, not a
      // navigation: the browser logs every 404 navigation as a console error, and the page must stay without one.
      const retired = await page.request.get(RETIRED, { maxRedirects: 0 });
      expect(retired.status(), `${RETIRED} status`).toBe(404);
      expect(await retired.text(), `${RETIRED} body`).toMatch(/<h1[^>]*>404<\/h1>/);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("con el teclado guarda 12 caracteres, símbolo y 90 días; la página se recarga, lo dice y la auditoría tiene el antes y el después", async ({
    browser,
  }) => {
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      await openProtected(page, PAGE);
      await expect(page.getByRole("heading", { level: 1, name: TOOL })).toBeVisible();
      await expect(minLength(page)).toHaveValue("8");
      await expect(symbol(page)).not.toBeChecked();
      await expect(expires(page)).not.toBeChecked();
      await expect(maxAgeDays(page)).toHaveCount(0);
      await expect(mfaFor(page, "admins")).toBeChecked();
      // D68's limit, on the screen: a direct call to the Auth API only asks the platform's minimum.
      await expect(main(page)).toContainText("Una llamada directa a la API de autenticación solo exige el mínimo de la plataforma.");
      await axeBothThemes(page, "contraseña e inicio de sesión");

      // Out of bounds is said in place, the focus goes to that field, and nothing is written.
      const since = await dbNow();
      await minLength(page).fill("7");
      await press(page, saveButton(page));
      await expect(main(page).getByText("El largo mínimo debe ser un número entero de 8 a 64.")).toBeVisible();
      await expect(minLength(page)).toBeFocused();
      await expectNoWcagViolations(page, "contraseña e inicio de sesión con un error (light)");

      await minLength(page).fill("12");
      await press(page, symbol(page), "Space");
      await expect(symbol(page)).toBeChecked();
      await press(page, expires(page), "Space");
      await expect(maxAgeDays(page)).toHaveValue("90");
      await pressAndReload(page, saveButton(page));
      await expect(toast(page, SAVED)).toBeVisible();
      await expect(minLength(page)).toHaveValue("12");
      await expect(symbol(page)).toBeChecked();
      await expect(maxAgeDays(page)).toHaveValue("90");
      expect(await storedPolicy()).toEqual({ ...DEMO_POLICY, minLength: 12, symbol: true, maxAgeDays: 90, startedAt: true });
      expect(await auditsSince(since)).toEqual([
        {
          action: "LOGIN_POLICY_UPDATED",
          diff: {
            password_min_length: { before: 8, after: 12 },
            password_require_symbol: { before: false, after: true },
            password_max_age_days: { before: null, after: 90 },
          },
        },
      ]);

      // A save with nothing to change says so in place and writes nothing.
      await press(page, saveButton(page));
      await expect(main(page).getByRole("status").filter({ hasText: "No hay cambios que guardar." })).toBeVisible();
      expect(await auditsSince(since)).toHaveLength(1);

      // Back to the demo policy, from the screen.
      await minLength(page).fill("8");
      await press(page, symbol(page), "Space");
      await press(page, expires(page), "Space");
      await pressAndReload(page, saveButton(page));
      await expect(toast(page, SAVED)).toBeVisible();
      expect(await storedPolicy()).toEqual(DEMO_POLICY);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
      await restorePolicy();
    }
  });

  test("MFA para todos: la confirmación dice cuántas cuentas no tienen factor, cancelar no guarda y confirmar sí; luego regresa a solo administradores", async ({
    browser,
  }) => {
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      const withoutFactor = await countAsAdmin("login_policy_accounts_without_mfa");
      const counted =
        withoutFactor === 0
          ? "Todas las cuentas activas ya tienen un factor de MFA."
          : withoutFactor === 1
            ? "1 cuenta activa todavía no tiene un factor de MFA."
            : `${withoutFactor} cuentas activas todavía no tienen un factor de MFA.`;
      const since = await dbNow();
      await openProtected(page, PAGE);
      const dialog = page.getByRole("dialog", { name: "Pedir MFA a todas las personas" });

      await press(page, mfaFor(page, "everyone"), "Space");
      await expect(mfaFor(page, "everyone")).toBeChecked();
      await press(page, saveButton(page));
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("status")).toContainText(counted);
      await axeBothThemes(page, "confirmación de MFA para todos");
      await press(page, dialog.getByRole("button", { name: "Cancelar" }));
      await expect(dialog).toBeHidden();
      expect((await storedPolicy()).mfa, "a cancelled confirmation writes nothing").toBe("admins");
      expect(await auditsSince(since)).toEqual([]);

      await press(page, saveButton(page));
      await expect(dialog.getByRole("status")).toContainText(counted);
      await pressAndReload(page, dialog.getByRole("button", { name: "Pedir MFA a todos y guardar" }));
      await expect(toast(page, SAVED)).toBeVisible();
      await expect(mfaFor(page, "everyone")).toBeChecked();
      expect((await storedPolicy()).mfa).toBe("everyone");
      expect(await auditsSince(since)).toEqual([
        { action: "LOGIN_POLICY_UPDATED", diff: { mfa_required_for: { before: "admins", after: "everyone" } } },
      ]);

      // Back to the administrators only: no confirmation that way.
      await press(page, mfaFor(page, "admins"), "Space");
      await pressAndReload(page, saveButton(page));
      await expect(toast(page, SAVED)).toBeVisible();
      await expect(dialog).toHaveCount(0);
      expect(await storedPolicy()).toEqual(DEMO_POLICY);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
      await restorePolicy();
    }
  });

  test("pedir a todos cambiar de contraseña: la confirmación dice a cuántas cuentas, y son las que quedan marcadas", async ({
    browser,
  }) => {
    const admin = await signedIn(browser);
    const { page } = admin;
    const snapshot = await securityStates();
    try {
      const reach = await countAsAdmin("login_policy_password_change_reach");
      expect(reach, "the demo tenant has other active accounts to ask").toBeGreaterThan(1);
      const since = await dbNow();
      await openProtected(page, PAGE);
      const dialog = page.getByRole("dialog", { name: "Pedir a todos cambiar de contraseña" });

      await press(page, requestAllButton(page));
      await expect(dialog.getByRole("status")).toHaveText(`Se pedirá el cambio a ${reach} cuentas. Tu cuenta no cambia.`);
      await expect(dialog.getByRole("button", { name: "Pedir el cambio" })).toBeEnabled();
      await axeBothThemes(page, "confirmación de pedir a todos cambiar de contraseña");
      await press(page, dialog.getByRole("button", { name: "Cancelar" }));
      await expect(dialog).toBeHidden();
      expect(await securityStates(), "a cancelled confirmation marks nobody").toEqual(snapshot);

      await press(page, requestAllButton(page));
      await expect(dialog.getByRole("status")).toHaveText(`Se pedirá el cambio a ${reach} cuentas. Tu cuenta no cambia.`);
      await pressAndReload(page, dialog.getByRole("button", { name: "Pedir el cambio" }));
      await expect(toast(page, `Pedimos el cambio de contraseña a ${reach} cuentas.`)).toBeVisible();

      const before = new Set(snapshot.filter((s) => s.must_change_password).map((s) => s.user_id));
      const marked = (await securityStates()).filter(
        (s) => s.must_change_password && s.must_change_reason === "requested" && !before.has(s.user_id),
      );
      expect(marked, "the accounts marked are as many as the confirmation said").toHaveLength(reach);
      expect(
        marked.map((s) => s.user_id),
        "the administrator's own account is not asked",
      ).not.toContain(e2eAccounts().accounts.adminAcceso.userId);
      expect(await auditsSince(since)).toEqual([{ action: "PASSWORD_CHANGE_REQUESTED_ALL", diff: { marked: reach } }]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
      await restoreSecurityStates(snapshot);
    }
    expect(await securityStates(), "every account's security state is back as it was").toEqual(snapshot);
  });

  test("bloqueo por intentos fallidos (PR 6d-1): con el teclado guarda 4 intentos y 2, 10 y 30 minutos, rechaza en su lugar lo que sale de los límites, se apaga sin perder los minutos y vuelve a los de la demo", async ({
    browser,
  }) => {
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      const since = await dbNow();
      await openProtected(page, PAGE);
      await expect(main(page).getByRole("heading", { level: 2, name: "Bloqueo por intentos fallidos" })).toBeVisible();
      await expect(lockoutOn(page)).toBeChecked();
      await expect(lockoutThreshold(page)).toHaveValue("5");
      await expect(lockoutSteps(page)).toHaveValue("1, 5, 15");
      // The screen says the lock never shows on the login page.
      await expect(main(page)).toContainText("La pantalla de inicio de sesión nunca dice que una cuenta está bloqueada");

      // Out of bounds is said in place, the focus goes to the field, and nothing is written.
      await lockoutThreshold(page).fill("2");
      await press(page, saveButton(page));
      await expect(main(page).getByText("Los intentos antes del bloqueo deben ser un número entero de 3 a 20.")).toBeVisible();
      await expect(lockoutThreshold(page)).toBeFocused();
      await lockoutThreshold(page).fill("4");
      await lockoutSteps(page).fill("30, 10");
      await press(page, saveButton(page));
      await expect(
        main(page).getByText("Los minutos de bloqueo deben ser de 1 a 5 números enteros de 1 a 60, separados por comas y de menor a mayor."),
      ).toBeVisible();
      await expect(lockoutSteps(page)).toBeFocused();
      await axeBothThemes(page, "contraseña e inicio de sesión con un error en el bloqueo");
      expect(await storedPolicy()).toEqual(DEMO_POLICY);

      await lockoutSteps(page).fill("2, 10, 30");
      await pressAndReload(page, saveButton(page));
      await expect(toast(page, SAVED)).toBeVisible();
      await expect(lockoutThreshold(page)).toHaveValue("4");
      await expect(lockoutSteps(page)).toHaveValue("2, 10, 30");
      expect(await storedPolicy()).toEqual({ ...DEMO_POLICY, lockoutThreshold: 4, lockoutSteps: [2, 10, 30] });

      // Off: the attempts and the minutes leave the screen, and the minutes stay as stored for when it comes back.
      await press(page, lockoutOn(page), "Space");
      await expect(lockoutThreshold(page)).toHaveCount(0);
      await expect(lockoutSteps(page)).toHaveCount(0);
      await pressAndReload(page, saveButton(page));
      await expect(toast(page, SAVED)).toBeVisible();
      await expect(lockoutOn(page)).not.toBeChecked();
      await axeBothThemes(page, "contraseña e inicio de sesión con el bloqueo apagado");
      expect(await storedPolicy()).toEqual({ ...DEMO_POLICY, lockoutThreshold: null, lockoutSteps: [2, 10, 30] });

      // Back on, with the demo's values.
      await press(page, lockoutOn(page), "Space");
      await expect(lockoutSteps(page)).toHaveValue("2, 10, 30");
      await lockoutThreshold(page).fill("5");
      await lockoutSteps(page).fill("1, 5, 15");
      await pressAndReload(page, saveButton(page));
      await expect(toast(page, SAVED)).toBeVisible();
      expect(await storedPolicy()).toEqual(DEMO_POLICY);
      expect(await auditsSince(since)).toEqual([
        {
          action: "LOGIN_POLICY_UPDATED",
          diff: { lockout_threshold: { before: 5, after: 4 }, lockout_steps_minutes: { before: [1, 5, 15], after: [2, 10, 30] } },
        },
        { action: "LOGIN_POLICY_UPDATED", diff: { lockout_threshold: { before: 4, after: null } } },
        {
          action: "LOGIN_POLICY_UPDATED",
          diff: { lockout_threshold: { before: null, after: 5 }, lockout_steps_minutes: { before: [2, 10, 30], after: [1, 5, 15] } },
        },
      ]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
      await restorePolicy();
    }
  });

  test("«¿Olvidaste tu contraseña?» (PR 6d-2): encendido por omisión, con el teclado se apaga y se vuelve a encender, y cada cambio se audita", async ({
    browser,
  }) => {
    const admin = await signedIn(browser);
    const { page } = admin;
    try {
      const since = await dbNow();
      await openProtected(page, PAGE);
      await expect(main(page).getByRole("heading", { level: 2, name: "Restablecer la contraseña" })).toBeVisible();
      await expect(selfServiceReset(page)).toBeChecked();
      await expect(selfServiceReset(page)).toHaveAccessibleDescription(
        /^El enlace llega al correo de la propia cuenta, vence en 15 minutos y sirve una sola vez\. Apagado, no se envía ningún enlace/,
      );

      await press(page, selfServiceReset(page), "Space");
      await expect(selfServiceReset(page)).not.toBeChecked();
      await pressAndReload(page, saveButton(page));
      await expect(toast(page, SAVED)).toBeVisible();
      await expect(selfServiceReset(page)).not.toBeChecked();
      await axeBothThemes(page, "contraseña e inicio de sesión con «¿Olvidaste tu contraseña?» apagado");
      expect(await storedPolicy()).toEqual({ ...DEMO_POLICY, selfServiceReset: false });

      // Back on, from the screen.
      await press(page, selfServiceReset(page), "Space");
      await expect(selfServiceReset(page)).toBeChecked();
      await pressAndReload(page, saveButton(page));
      await expect(toast(page, SAVED)).toBeVisible();
      await expect(selfServiceReset(page)).toBeChecked();
      await axeBothThemes(page, "contraseña e inicio de sesión con «¿Olvidaste tu contraseña?» encendido");
      expect(await storedPolicy()).toEqual(DEMO_POLICY);
      expect(await auditsSince(since)).toEqual([
        { action: "LOGIN_POLICY_UPDATED", diff: { self_service_reset_enabled: { before: true, after: false } } },
        { action: "LOGIN_POLICY_UPDATED", diff: { self_service_reset_enabled: { before: false, after: true } } },
      ]);
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
      await restorePolicy();
    }
  });

  test("«ambos» se guarda desde la pantalla y se audita; el número entra en el subdominio por el paso MFA a su empresa y con el código de empresa; uno que no existe recibe el mensaje de siempre", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser);
    const visitor = await signedOut(browser);
    const account = adminSignIn();
    try {
      const withoutNumber = await countAsAdmin("login_policy_accounts_without_number");
      expect(withoutNumber, "every account of the run has its employee's number").toBe(0);
      const since = await dbNow();
      await openProtected(admin.page, PAGE);
      await expect(signInMethod(admin.page, "email")).toBeChecked();
      await expect(main(admin.page).getByRole("group", { name: "Con qué inician sesión las personas" })).toContainText(
        "Todas las cuentas activas tienen número de empleado.",
      );
      await saveSignInMethod(admin.page, "both");
      await axeBothThemes(admin.page, "contraseña e inicio de sesión con «ambos»");
      expect(await auditsSince(since)).toEqual([
        { action: "LOGIN_POLICY_UPDATED", diff: { login_identifier: { before: "email", after: "both" } } },
      ]);

      // On the subdomain the form asks for an email or a number from the start, with no company code.
      const { page } = visitor;
      await page.goto(subdomainLogin());
      await expect(page.locator("form").getByLabel(IDENTIFIER)).toHaveAttribute("type", "text");
      await axeBothThemes(page, "login en el subdominio");
      await signInOnSubdomain(page, "NO-EXISTE-15", account.password, null);
      await expect(page.locator("form").getByRole("alert")).toHaveText(SAME_REFUSAL);
      await axeBothThemes(page, "login en el subdominio con un número que no existe");

      // The number in another case, through the administrator's MFA step (decision 17), to the company's dashboard.
      await signInOnSubdomain(page, account.number.toLowerCase(), account.password, MFA_STEP);
      if (!account.totp) throw new Error("the adminAcceso account has no TOTP factor");
      await fillSecret(page.getByLabel("Código TOTP"), generateSync({ secret: account.totp.secret }));
      await page.getByRole("button", { name: "Continuar" }).click();
      await expect(page).toHaveURL((url) => url.origin === new URL(subdomainLogin()).origin && url.pathname === "/dashboard");
      await expect(page.locator("main h1")).toBeVisible();

      // On the app host the field asks for an email until the company code is typed.
      const host = await signedOut(browser);
      try {
        await host.page.goto("/login");
        const form = host.page.locator("form");
        await expect(form.getByLabel("Correo electrónico")).toHaveAttribute("type", "email");
        await axeBothThemes(host.page, "login en el host de la app sin código de empresa");
        await form.getByLabel("Código de empresa (opcional)").fill(DEMO_SLUG);
        await expect(form.getByLabel(IDENTIFIER)).toHaveAttribute("type", "text");
        await axeBothThemes(host.page, "login con el código de empresa escrito");
        await attemptSignIn(host.page, account.number, account.password, MFA_STEP);
        expect(host.problems()).toEqual([]);
      } finally {
        await host.done();
      }
      expect(await signInsSince(since)).toEqual([{ identifier: "employee_id" }, { identifier: "employee_id" }]);
      expect(admin.problems()).toEqual([]);
      expect(visitor.problems()).toEqual([]);
    } finally {
      await admin.done();
      await visitor.done();
      await restorePolicy();
    }
  });

  test("«solo número» y «solo correo»: el identificador que la política deja fuera recibe el mismo mensaje que un número que no existe y que una contraseña incorrecta", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const admin = await signedIn(browser);
    const account = adminSignIn();
    const attempts: { problems: () => string[]; done: () => Promise<void> }[] = [];
    /** A new browser with no session on the subdomain's login page, one per attempt that lands somewhere else. */
    const visitor = async () => {
      const opened = await signedOut(browser);
      attempts.push(opened);
      return opened.page;
    };
    try {
      const since = await dbNow();
      await openProtected(admin.page, PAGE);
      await saveSignInMethod(admin.page, "employee_id");
      await expectNoWcagViolations(admin.page, "contraseña e inicio de sesión con «solo número» (light)");

      // Only the number: the address, a number that does not exist and another account's wrong password say the same.
      const refused = await visitor();
      await signInOnSubdomain(refused, account.email, account.password, null);
      await expectNoWcagViolations(refused, "login con «solo número» y el correo (light)");
      await signInOnSubdomain(refused, "NO-EXISTE-16", account.password, null);
      await signInOnSubdomain(refused, "EMP-001", `${account.password}-x`, null);
      await signInOnSubdomain(await visitor(), account.number, account.password, MFA_STEP);

      // Back to the email only, from the screen: now the number is what gets the same message, and the address signs in.
      await saveSignInMethod(admin.page, "email");
      const byNumber = await visitor();
      await signInOnSubdomain(byNumber, account.number, account.password, null);
      await expectNoWcagViolations(byNumber, "login con «solo correo» y el número (light)");
      await signInOnSubdomain(await visitor(), account.email, account.password, MFA_STEP);

      expect(await auditsSince(since)).toEqual([
        { action: "LOGIN_POLICY_UPDATED", diff: { login_identifier: { before: "email", after: "employee_id" } } },
        { action: "LOGIN_POLICY_UPDATED", diff: { login_identifier: { before: "employee_id", after: "email" } } },
      ]);
      expect(await signInsSince(since)).toEqual([{ identifier: "employee_id" }, { identifier: "email" }]);
      expect(await storedPolicy()).toEqual(DEMO_POLICY);
      expect(admin.problems()).toEqual([]);
      expect(attempts.flatMap((a) => a.problems())).toEqual([]);
    } finally {
      await admin.done();
      for (const attempt of attempts) await attempt.done();
      await restorePolicy();
    }
  });

  test("con una cuenta activa sin número, el cambio a «solo número» se rechaza en la pantalla con el conteo y no se escribe nada", async ({
    browser,
  }) => {
    const admin = await signedIn(browser);
    const { userId } = e2eAccounts().accounts.adminAcceso;
    try {
      await setEmployeeNumber(userId, null);
      expect(await countAsAdmin("login_policy_accounts_without_number")).toBe(1);
      const since = await dbNow();
      const { page } = admin;
      await openProtected(page, PAGE);
      await expect(main(page).getByRole("group", { name: "Con qué inician sesión las personas" })).toContainText(
        "1 cuenta activa no tiene número de empleado. Mientras sea así, no se podrá guardar «Solo con su número de empleado».",
      );
      await press(page, signInMethod(page, "employee_id"), "Space");
      await press(page, saveButton(page));
      // A refused write carries the request id (safeError, D27), as login-policy-actions.test.ts expects.
      await expect(main(page).getByRole("alert")).toHaveText(
        /^No se puede pedir solo el número de empleado: 1 cuenta activa no tiene número\. Código: [0-9a-f-]{36}$/,
      );
      await expect(saveButton(page)).toBeFocused();
      await axeBothThemes(page, "contraseña e inicio de sesión: «solo número» rechazado con una cuenta sin número");
      expect(await storedPolicy()).toEqual(DEMO_POLICY);
      expect(await auditsSince(since)).toEqual([]);
      expect(admin.problems()).toEqual([]);
    } finally {
      // The number and the policy first, each whatever the step before it did: the next suites read them.
      try {
        await setEmployeeNumber(userId, ADMIN_ACCESO_NUMBER);
      } finally {
        try {
          await restorePolicy();
        } finally {
          await admin.done();
        }
      }
    }
    expect(await countAsAdmin("login_policy_accounts_without_number"), "every account has its number again").toBe(0);
  });
});
