// D68 (Phase 11, PR 6e-3): HR's reset of MFA end to end. This suite's own
// administrator (E2E_SUITE_ADMINS: Tomás Cordero, adminMfa) removes the
// factors in «Cuentas de usuario» of Lorena Pacheco's account (sinMfa), which
// has TOTP and no email of its own (a reserved address, 6c), which no other
// suite uses and which keeps no stored session.
//
// The suite lets the demo tenant sign in by email or number (as postgres; the
// policy's own screen is admin-login-policy.spec.ts's), since a person with a
// reserved address signs in by number, and puts back the backfill's email when
// it ends; scripts/e2e-accounts.mjs does it after the run in any case.
//
// HR picks the person with the keyboard, reads what the reset does, and
// confirms; axe reads the confirmation in both themes. The page loads in full
// and says so (fullReload, D70). The person's factor and the session they had
// open are gone, MFA_FACTORS_RESET counts them and says the person learns of
// it at sign-in, and each Owner gets a notice with no link and nothing of the
// factor. The demo tenant asks MFA of administrators only (the backfill's
// 'admins'), so the 24-hour rule's refusal is not this suite's: the suite's
// administrator is an Owner, whom the rule does not stop, and the integration
// tests cover it (mfa-reset-contract.test.ts, mfa-reset-actions.test.ts).
//
// The person then signs in with the number and the password, with no MFA
// step, and the first page says what HR did (D70); axe reads the notice in
// both themes. The notice is said once: it is gone from the database, and the
// next sign-in shows none.
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { e2eAccounts, signIn, storageStatePath } from "./support/env";
import { authRenewal, authSession, oneEmailEach, withDb } from "./support/local-stack";
import { openProtected, setTheme, THEMES, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";

const PAGE = "/admin-center/user-accounts";
const PERSON = "Lorena Pacheco";
const PERSON_NUMBER = "EMP-034";
const ADMIN = "Tomás Cordero";
/** seed.sql's demo tenant; the Owners' notices name it. */
const DEMO_TENANT_NAME = "Acme Corp";
const OWNERS_SUBJECT = `Se restableció la verificación en dos pasos (MFA) de una cuenta en ${DEMO_TENANT_NAME}`;
const NO_FACTORS = "Esta persona no tiene ningún método de verificación en dos pasos configurado. No hay nada que restablecer.";
const NOTICE =
  "Recursos Humanos quitó tus métodos de verificación en dos pasos (MFA) y cerró tus sesiones. Si no lo pediste, avisa a Recursos Humanos.";

const main = (page: Page) => page.getByRole("main");
const toast = (page: Page, text: string) => page.locator("[data-toast]").filter({ hasText: text });
const dialog = (page: Page) => page.getByRole("dialog");
const section = (page: Page) => main(page).getByRole("region", { name: "Restablecer MFA" });
const person = () => e2eAccounts().accounts.sinMfa;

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
  const context = await browser.newContext({ storageState: storageStatePath("adminMfa") });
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

const storedIdentifier = () =>
  withDb(async (db) => {
    const { rows } = await db.query<{ identifier: string }>(
      "SELECT login_identifier AS identifier FROM public.tenant_login_policies WHERE tenant_id = $1",
      [DEMO_TENANT],
    );
    if (rows.length !== 1) throw new Error("the demo tenant has no login policy row");
    return rows[0].identifier;
  });

const setIdentifier = (identifier: string) =>
  withDb((db) => db.query("UPDATE public.tenant_login_policies SET login_identifier = $2 WHERE tenant_id = $1", [DEMO_TENANT, identifier]));

const dbNow = () => withDb(async (db) => (await db.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now);

/** The person's factors in Auth, verified or not. */
const factors = () =>
  withDb(async (db) => {
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM auth.mfa_factors f JOIN public.users u ON u.auth_uid = f.user_id
        WHERE u.tenant_id = $1 AND u.id = $2`,
      [DEMO_TENANT, person().userId],
    );
    return rows[0].n;
  });

/** Whether the person's security state holds a reset of the factors, and a notice still to say. */
async function resetState(): Promise<{ reset: boolean; notice: boolean }> {
  const { rows } = await withDb((db) =>
    db.query<{ reset: boolean; notice: boolean }>(
      `SELECT mfa_factors_reset_at IS NOT NULL AS reset, mfa_reset_notice_at IS NOT NULL AS notice
         FROM public.account_security_states WHERE tenant_id = $1 AND user_id = $2`,
      [DEMO_TENANT, person().userId],
    ),
  );
  return rows[0] ?? { reset: false, notice: false };
}

/** The person's resets of the factors since a moment. */
async function resetsSince(since: Date) {
  const { rows } = await withDb((db) =>
    db.query<{ actor: string | null; diff: Record<string, unknown> }>(
      `SELECT user_id::text AS actor, diff FROM public.audit_logs
        WHERE tenant_id = $1 AND created_at >= $2 AND entity_id = $3::text AND action = 'MFA_FACTORS_RESET'
        ORDER BY created_at, id`,
      [DEMO_TENANT, since, person().userId],
    ),
  );
  return rows;
}

/** The Owners the notices go to, as the reset reads them. */
const ownerEmails = () =>
  withDb(async (db) => (await db.query<{ emails: string[] }>("SELECT public.temporary_password_owner_emails($1) AS emails", [DEMO_TENANT])).rows[0].emails);

test.describe.serial("Restablecer MFA por RH (D68, PR 6e-3)", () => {
  let resetAt: Date;

  test.beforeAll(async () => {
    expect(await storedIdentifier(), "the suite starts from the backfill's email").toBe("email");
    expect(await factors(), "the suite's account starts with its TOTP factor").toBe(1);
    expect(await resetState(), "the suite's account starts with no reset").toEqual({ reset: false, notice: false });
    await setIdentifier("both");
  });

  test.afterAll(async () => {
    await setIdentifier("email");
    expect(await storedIdentifier(), "the backfill's email is back").toBe("email");
  });

  test("RH quita los factores con el teclado: la página se recarga y lo dice, se cierran las sesiones de la persona y los Owners reciben un aviso sin enlaces", async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    // A session the person had open before.
    const earlier = await authSession(person().email, e2eAccounts().password);
    const admin = await signedIn(browser);
    const { page } = admin;
    const adminId = e2eAccounts().accounts.adminMfa.userId;
    try {
      await openProtected(page, PAGE);
      await expect(section(page)).toBeVisible();

      // The person, with the keyboard: type, Down to the first match, Enter; then the button.
      const search = section(page).getByRole("combobox", { name: "Persona" });
      await search.focus();
      await page.keyboard.type("Lorena");
      await expect(section(page).getByRole("option", { name: new RegExp(`^${PERSON}`) })).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await press(page, section(page).getByRole("button", { name: "Restablecer MFA" }));

      // What the reset does, before anything changes.
      await expect(dialog(page)).toHaveAccessibleName(`Restablecer el MFA de ${PERSON}`);
      await expect(dialog(page)).toContainText(
        "Se quitan todos sus métodos de verificación en dos pasos y se cierran todas las sesiones que tenga abiertas.",
      );
      await expect(dialog(page)).toContainText("La persona recibe un aviso por correo o, si no tiene correo propio, al iniciar sesión.");
      expect(await factors(), "nothing changed before the confirmation").toBe(1);
      await axeBothThemes(page, "confirmación del restablecimiento de MFA");

      resetAt = await dbNow();
      await Promise.all([
        page.waitForEvent("load", { timeout: 20_000 }),
        press(page, dialog(page).getByRole("button", { name: "Restablecer MFA" })),
      ]);
      await expect(toast(page, `Restablecimos el MFA de ${PERSON}.`)).toBeVisible();
      await expect(dialog(page)).toHaveCount(0);

      expect(await factors(), "the factor is gone").toBe(0);
      expect(await resetState()).toEqual({ reset: true, notice: true });
      expect(await authRenewal(earlier), "the session the person had open is closed").toEqual({ status: 400, code: "refresh_token_not_found" });
      const entries = await resetsSince(resetAt);
      expect(entries).toEqual([{ actor: adminId, diff: { factors: 1, sessions: expect.any(Number), person_notice: "sign_in" } }]);
      expect(entries[0].diff.sessions as number, "at least the session opened above").toBeGreaterThanOrEqual(1);

      // Each Owner's notice: exactly one, with the person's number, no link and nothing of the factor.
      const owners = await ownerEmails();
      expect(owners.length, "the demo tenant has an Owner with an email").toBeGreaterThan(0);
      const secret = person().totp?.secret ?? "";
      expect(secret, "the run knows the factor's secret").not.toBe("");
      const emails = await oneEmailEach(owners, OWNERS_SUBJECT, resetAt);
      for (const [i, owner] of owners.entries()) {
        const email = emails[i]!;
        expect(email.to).toEqual([owner]);
        expect(email.text).toContain(
          `${ADMIN} quitó los métodos de verificación en dos pasos (MFA) de la cuenta de ${PERSON} (número de empleado ${PERSON_NUMBER}) en ${DEMO_TENANT_NAME}.`,
        );
        expect(email.text).not.toMatch(/https?:\/\//);
        expect(email.text.includes(secret), "the notice carries nothing of the factor").toBe(false);
      }

      // Once more: nothing is left to reset. The refusal is said under the button, which names it, and axe reads it.
      await search.focus();
      await page.keyboard.type("Lorena");
      await expect(section(page).getByRole("option", { name: new RegExp(`^${PERSON}`) })).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      const button = section(page).getByRole("button", { name: "Restablecer MFA" });
      await press(page, button);
      await press(page, dialog(page).getByRole("button", { name: "Restablecer MFA" }));
      const refusal = section(page).getByRole("alert");
      await expect(refusal).toContainText(NO_FACTORS);
      await expect(dialog(page)).toHaveCount(0);
      await expect(button).toHaveAccessibleDescription(new RegExp(`^${NO_FACTORS}`));
      expect(await resetsSince(resetAt), "the refusal wrote nothing").toHaveLength(1);
      await axeBothThemes(page, "rechazo del restablecimiento de MFA sin métodos");
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la persona entra con su número sin paso de MFA, la primera página le dice lo que hizo RH, y solo una vez", async ({ browser }) => {
    test.setTimeout(120_000);
    expect(resetAt, "the first test reset the factors").toBeDefined();
    const first = await signedOut(browser);
    try {
      const { page } = first;
      await page.goto("/login");
      await signIn(page, PERSON_NUMBER, /\/dashboard$/);
      const notice = toast(page, NOTICE);
      await expect(notice).toBeVisible({ timeout: 15_000 });
      expect(await resetState(), "the notice was taken when it was handed to the browser").toEqual({ reset: true, notice: false });
      // The pointer over the notice holds it (WCAG 2.2.1) while axe reads it.
      await notice.hover();
      await axeBothThemes(page, "aviso del restablecimiento de MFA al iniciar sesión");
      expect(first.problems()).toEqual([]);
    } finally {
      await first.done();
    }

    const second = await signedOut(browser);
    try {
      const { page } = second;
      await page.goto("/login");
      await signIn(page, PERSON_NUMBER, /\/dashboard$/);
      await expect(main(page).getByRole("heading", { level: 1 })).toBeVisible();
      await expect(toast(page, NOTICE)).toHaveCount(0);
      expect(second.problems()).toEqual([]);
    } finally {
      await second.done();
    }
  });
});
