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
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { e2eAccounts, storageStatePath } from "./support/env";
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

type Policy = { minLength: number; symbol: boolean; maxAgeDays: number | null; startedAt: boolean; mfa: string };
const DEMO_POLICY: Policy = { minLength: 8, symbol: false, maxAgeDays: null, startedAt: false, mfa: "admins" };

async function storedPolicy(): Promise<Policy> {
  const { rows } = await withDb((db) =>
    db.query<Policy>(
      `SELECT password_min_length AS "minLength", password_require_symbol AS symbol, password_max_age_days AS "maxAgeDays",
              policy_started_at IS NOT NULL AS "startedAt", mfa_required_for AS mfa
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
          SET password_min_length = 8, password_require_symbol = false, password_max_age_days = NULL, mfa_required_for = 'admins'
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
async function countAsAdmin(fn: "login_policy_accounts_without_mfa" | "login_policy_password_change_reach"): Promise<number> {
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

test.describe.serial("Contraseña e inicio de sesión (D68, PR 6b-3)", () => {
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
      expect(await storedPolicy()).toEqual({ minLength: 12, symbol: true, maxAgeDays: 90, startedAt: true, mfa: "admins" });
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
});
