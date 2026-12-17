// D68 (Phase 11, PR 6e-1, decision 15): HR's temporary password end to end.
// This suite's own administrator (E2E_SUITE_ADMINS: Paola Estrada,
// adminReseteo) makes it in «Cuentas de usuario» for Julio Medina's account
// (temporal), which has no email of its own (a reserved address, 6c), which
// no other suite uses and which keeps no stored session.
//
// The suite lets the demo tenant sign in by email or number (as postgres; the
// policy's own screen is admin-login-policy.spec.ts's), since a temporary
// password is only for a person who signs in by number, and puts back the
// backfill's email when it ends; scripts/e2e-accounts.mjs does it after the
// run in any case.
//
// HR picks the person with the keyboard, reads what the change does, and
// confirms: the dialog shows the password once, with when it expires, and
// gets the focus. Axe reads the confirmation and the password in both
// themes. «Listo» loads the page in full and says so (fullReload, D70), and
// the password is nowhere on the page. The session the person had open is
// closed (Auth itself), USER_PASSWORD_RESET says who did it, and each Owner
// gets a notice with no password and no link.
//
// The person then signs in with the number and the temporary password: the
// required change opens, with when the password expires, and no other page;
// axe reads it in both themes. The person sets their own password and lands
// on the dashboard; PASSWORD_CHANGED_AFTER_RESET names HR's entry, the Owners
// get a second notice, and the temporary password no longer signs in. Both
// passwords are registered with the run's secrets, so the artifact scan
// (scripts/e2e-accounts.mjs scan) fails if either shows up in a report, a
// trace or the web's log.
import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { e2eAccounts, fillSecret, registerSecret, signIn, storageStatePath } from "./support/env";
import { authRenewal, authSession, oneEmailEach, withDb } from "./support/local-stack";
import { openProtected, setTheme, THEMES, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";

const PAGE = "/admin-center/user-accounts";
const REQUIRED = "/password-change";
const PERSON = "Julio Medina";
const PERSON_NUMBER = "EMP-030";
const ADMIN = "Paola Estrada";
/** seed.sql's demo tenant; the Owners' notices name it. */
const DEMO_TENANT_NAME = "Acme Corp";
const SAVED = "Tu contraseña se cambió y se cerraron tus otras sesiones.";

const main = (page: Page) => page.getByRole("main");
const toast = (page: Page, text: string) => page.locator("[data-toast]").filter({ hasText: text });
const dialog = (page: Page) => page.getByRole("dialog");
const field = (page: Page, name: string) => main(page).getByRole("textbox", { name, exact: true });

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
  const context = await browser.newContext({ storageState: storageStatePath("adminReseteo") });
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

const person = () => e2eAccounts().accounts.temporal;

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

/** The Owners the notices go to, as the reset reads them. */
const ownerEmails = () =>
  withDb(async (db) => (await db.query<{ emails: string[] }>("SELECT public.temporary_password_owner_emails($1) AS emails", [DEMO_TENANT])).rows[0].emails);

type Entry = { action: string; actor: string | null; diff: Record<string, unknown>; id: string };

/** The person's reset and change entries since a moment. */
async function auditsSince(since: Date): Promise<Entry[]> {
  const { rows } = await withDb((db) =>
    db.query<Entry>(
      `SELECT action, user_id::text AS actor, diff, id::text AS id FROM public.audit_logs
        WHERE tenant_id = $1 AND created_at >= $2 AND entity_id = $3::text
          AND action IN ('USER_PASSWORD_RESET', 'PASSWORD_CHANGED_AFTER_RESET')
        ORDER BY created_at, id`,
      [DEMO_TENANT, since, person().userId],
    ),
  );
  return rows;
}

async function securityState(): Promise<{ must: boolean; reason: string | null; expires: boolean } | null> {
  const { rows } = await withDb((db) =>
    db.query<{ must: boolean; reason: string | null; expires: boolean }>(
      `SELECT must_change_password AS must, must_change_reason AS reason, temporary_password_expires_at IS NOT NULL AS expires
         FROM public.account_security_states WHERE tenant_id = $1 AND user_id = $2`,
      [DEMO_TENANT, person().userId],
    ),
  );
  return rows[0] ?? null;
}

/** Each Owner's notice with this subject since a moment: exactly one each, with no password and no link. */
async function expectOwnerNotices(subject: string, since: Date, body: string, secrets: string[]) {
  const owners = await ownerEmails();
  expect(owners.length, "the demo tenant has an Owner with an email").toBeGreaterThan(0);
  const emails = await oneEmailEach(owners, subject, since);
  for (const [i, owner] of owners.entries()) {
    const email = emails[i]!;
    expect(email.to).toEqual([owner]);
    expect(email.text).toContain(body);
    expect(email.text).not.toMatch(/https?:\/\//);
    for (const secret of secrets) expect(email.text.includes(secret), "the notice carries no password").toBe(false);
  }
}

test.describe.serial("Contraseña temporal de RH (D68, PR 6e-1)", () => {
  let temporary = "";
  let resetAt: Date;

  test.beforeAll(async () => {
    expect(await storedIdentifier(), "the suite starts from the backfill's email").toBe("email");
    expect(await securityState(), "the suite's account starts with no security state").toBeNull();
    await setIdentifier("both");
  });

  test.afterAll(async () => {
    await setIdentifier("email");
    expect(await storedIdentifier(), "the backfill's email is back").toBe("email");
  });

  test("RH crea la contraseña temporal con el teclado: la ve una sola vez, la página se recarga y lo dice, se cierran las sesiones de la persona y los Owners reciben un aviso sin la contraseña", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    // A session the person had open before.
    const earlier = await authSession(person().email, e2eAccounts().password);
    const admin = await signedIn(browser);
    const { page } = admin;
    const adminId = e2eAccounts().accounts.adminReseteo.userId;
    try {
      await openProtected(page, PAGE);
      const section = main(page).getByRole("region", { name: "Contraseña temporal" });
      await expect(section).toBeVisible();

      // The person, with the keyboard: type, Down to the first match, Enter; then the button.
      const search = section.getByRole("combobox", { name: "Persona" });
      await search.focus();
      await page.keyboard.type("Julio");
      await expect(section.getByRole("option", { name: new RegExp(`^${PERSON}`) })).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await press(page, section.getByRole("button", { name: "Crear contraseña temporal" }));

      // What the change does, before anything changes.
      await expect(dialog(page)).toHaveAccessibleName(`Crear una contraseña temporal para ${PERSON}`);
      await expect(dialog(page)).toContainText("La contraseña que tiene ahora deja de funcionar y se cierran todas las sesiones que tenga abiertas.");
      expect(await securityState(), "nothing changed before the confirmation").toBeNull();
      await axeBothThemes(page, "confirmación de la contraseña temporal");

      resetAt = await dbNow();
      await press(page, dialog(page).getByRole("button", { name: "Crear contraseña temporal" }));
      await expect(dialog(page)).toHaveAccessibleName(`Contraseña temporal de ${PERSON}`, { timeout: 20_000 });
      const shown = dialog(page).getByRole("group", { name: "Contraseña temporal" });
      await expect(shown).toBeFocused();
      temporary = ((await shown.locator("code").textContent()) ?? "").trim();
      expect(temporary.length, "the temporary password is shown").toBeGreaterThanOrEqual(16);
      registerSecret(temporary);
      // A screen reader hears it with the focus (its description), in groups of four.
      const spelled = new RegExp(`^${[...temporary].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*")}$`);
      await expect(shown).toHaveAccessibleDescription(spelled);
      await expect(shown.locator("code span")).toHaveCount(Math.ceil(temporary.length / 4));
      await expect(dialog(page)).toContainText("No se vuelve a mostrar y no queda guardada: se cierra solo con «Listo».");
      await expect(dialog(page)).toContainText(/Vence el /);
      await expect(dialog(page).getByRole("alert")).toHaveCount(0);
      await expect(dialog(page)).not.toContainText("No se pudo enviar el aviso a los Owners");
      // Only «Listo» closes it: no X, and Esc does nothing, so a stray key does not lose the password.
      await expect(dialog(page).getByRole("button", { name: "Cerrar" })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(dialog(page)).toHaveAccessibleName(`Contraseña temporal de ${PERSON}`);
      // Not toHaveText(temporary): since D72 a shard's blob report keeps each matcher's expected value.
      expect(((await shown.locator("code").textContent()) ?? "").trim() === temporary, "Esc leaves the same password on screen").toBe(true);
      await axeBothThemes(page, "contraseña temporal mostrada una vez");

      // «Listo»: the page loads in full and says so; the password is nowhere on it.
      await Promise.all([page.waitForEvent("load", { timeout: 15_000 }), press(page, dialog(page).getByRole("button", { name: "Listo" }))]);
      await expect(toast(page, `Creamos una contraseña temporal para ${PERSON}.`)).toBeVisible();
      await expect(dialog(page)).toHaveCount(0);
      expect((await page.content()).includes(temporary), "the reloaded page holds no password").toBe(false);

      expect(await securityState()).toEqual({ must: true, reason: "reset", expires: true });
      expect(await authRenewal(earlier), "Auth closed the session the person had open").toEqual({ status: 400, code: "refresh_token_not_found" });
      const entries = await auditsSince(resetAt);
      expect(entries.map(({ action, actor, diff }) => ({ action, actor, diff }))).toEqual([
        {
          action: "USER_PASSWORD_RESET",
          actor: adminId,
          diff: { method: "temporary_password", outcome: "set", expires_at: expect.any(String), unlocked: false },
        },
      ]);
      await expectOwnerNotices(
        `Se creó una contraseña temporal en ${DEMO_TENANT_NAME}`,
        resetAt,
        `${ADMIN} creó una contraseña temporal para ${PERSON} (número de empleado ${PERSON_NUMBER}) en ${DEMO_TENANT_NAME}.`,
        [temporary],
      );
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la persona entra con su número y la contraseña temporal, solo puede elegir una nueva, y después la temporal ya no sirve", async ({ browser }) => {
    test.setTimeout(120_000);
    expect(temporary, "the first test showed the temporary password").not.toBe("");
    const visitor = await signedOut(browser);
    const { page } = visitor;
    try {
      await page.goto("/login");
      await signIn(page, PERSON_NUMBER, /\/password-change$/, temporary);
      await expect(page.getByRole("heading", { level: 1, name: "Cambia tu contraseña para continuar" })).toBeVisible();
      await expect(main(page)).toContainText(/Iniciaste sesión con una contraseña temporal que vence el .+\. Elige una contraseña nueva para continuar\./);
      // No page of the app opens before the change.
      for (const path of ["/dashboard", "/employees", "/profile"]) {
        const response = await page.request.get(path, { maxRedirects: 0 });
        expect(response.status(), path).toBe(307);
        expect(new URL(response.headers().location ?? "", page.url()).pathname, path).toBe(REQUIRED);
      }
      await axeBothThemes(page, "cambio obligatorio tras una contraseña temporal");

      const own = `Pw1-${randomBytes(30).toString("base64url")}`;
      registerSecret(own);
      const since = await dbNow();
      await field(page, "Contraseña actual").focus();
      await fillSecret(field(page, "Contraseña actual"), temporary);
      await page.keyboard.press("Tab");
      await fillSecret(field(page, "Contraseña nueva"), own);
      await page.keyboard.press("Tab");
      await fillSecret(field(page, "Confirma la contraseña nueva"), own);
      await page.keyboard.press("Enter");
      await page.waitForURL(/\/dashboard$/, { timeout: 20_000 });
      await expect(toast(page, SAVED)).toBeVisible();

      expect(await securityState()).toEqual({ must: false, reason: null, expires: false });
      const [reset] = await auditsSince(resetAt);
      const after = (await auditsSince(since)).filter((entry) => entry.action === "PASSWORD_CHANGED_AFTER_RESET");
      expect(after.map(({ actor, diff }) => ({ actor, diff }))).toEqual([{ actor: person().userId, diff: { reset_entry: reset.id } }]);
      await expectOwnerNotices(
        `Se cambió una contraseña temporal en ${DEMO_TENANT_NAME}`,
        since,
        `Se puso una contraseña nueva en la cuenta de ${PERSON} (número de empleado ${PERSON_NUMBER}) en ${DEMO_TENANT_NAME}, con la contraseña temporal que creó Recursos Humanos.`,
        [temporary, own],
      );

      // The temporary password no longer signs in; the person's own does.
      await expect(authSession(person().email, temporary)).rejects.toThrow(/refused the sign-in/);
      expect(await authSession(person().email, own)).not.toBe("");
      expect(visitor.problems()).toEqual([]);
    } finally {
      await visitor.done();
    }
  });
});
