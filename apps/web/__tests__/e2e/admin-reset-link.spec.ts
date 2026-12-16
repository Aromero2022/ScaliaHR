// D68 (Phase 11, PR 6e-2, decisions 14 and 15): HR's one-time link end to end.
// This suite's own administrator (E2E_SUITE_ADMINS: Bruno Salcedo,
// adminEnlace) asks for it in «Cuentas de usuario» for Elisa Quintero's
// account (enlace), which has an address of her own, which no other suite
// uses and which keeps no stored session.
//
// The tenant's «¿Olvidaste tu contraseña?» is turned off for the suite (as
// postgres; its own screen is password-reset.spec.ts's): HR's link does not
// depend on it. It goes back on when the suite ends; scripts/e2e-accounts.mjs
// does it after the run in any case.
//
// HR picks the person with the keyboard, reads what the request does, and
// confirms; axe reads the confirmation in both themes. The page loads in full
// and says so (fullReload, D70); «Envíos recientes» shows the request «En
// cola» and then «Enviado», with when the link expires and never the link or
// the address; axe reads it in both themes. USER_PASSWORD_RESET says who asked
// (method link, no token), each Owner gets a notice with no link, the
// session the person had open is closed and the old password no longer signs
// in.
//
// The worker's email reaches Mailpit with the tenant's text for a request by
// HR. The person opens the link, presses «Continuar», sets a new password
// without the current one and lands on the dashboard; the same link then says
// it is not valid. The link is a secret of the run (registerSecret: the
// artifact scan fails if it shows up in a report, a trace or the web's log),
// opened with window.location.assign() and never put in a step title, and its
// token is in no row of the request, the audit log, the queue, the outbox or the
// person's security state.
import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { expectNoWcagViolations } from "./support/axe";
import { e2eAccounts, fillSecret, registerSecret, storageStatePath } from "./support/env";
import { authRenewal, authSession, emailsTo, withDb } from "./support/local-stack";
import { openProtected, setTheme, THEMES, watchPage } from "./support/pages";
import { DEMO_TENANT } from "./support/tenant-zone";

const PAGE = "/admin-center/user-accounts";
const PERSON = "Elisa Quintero";
const PERSON_NUMBER = "EMP-032";
const ADMIN = "Bruno Salcedo";
/** seed.sql's demo tenant; the email and the Owners' notices name it. */
const DEMO_TENANT_NAME = "Acme Corp";
const SUBJECT = `Restablece tu contraseña de ${DEMO_TENANT_NAME}`;
const HR_BODY = `El área de Recursos Humanos de ${DEMO_TENANT_NAME} pidió que elijas una contraseña nueva para tu cuenta.`;
const CONFIRM_INTRO = "Usa este enlace para elegir una contraseña nueva. Sirve una sola vez.";
const RESET_SAVED = "Tu contraseña se restableció y se cerraron tus otras sesiones.";
const LINK_INVALID = "El enlace no es válido o ya venció. Pide uno nuevo.";
/** The link the worker sends: the tenant's subdomain of the app, the token in the fragment (packages/email recoveryLink). */
const LINK = /http:\/\/acme-corp\.localhost:3000\/auth\/confirm#([0-9a-f]{56})/;

const main = (page: Page) => page.getByRole("main");
const toast = (page: Page, text: string) => page.locator("[data-toast]").filter({ hasText: text });
const dialog = (page: Page) => page.getByRole("dialog");
const section = (page: Page) => main(page).getByRole("region", { name: "Enlace de restablecimiento" });
const field = (page: Page, name: string) => main(page).getByRole("textbox", { name, exact: true });
const person = () => e2eAccounts().accounts.enlace;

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
  const context = await browser.newContext({ storageState: storageStatePath("adminEnlace") });
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

async function signedOut(browser: Browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const problems = watchPage(page);
  return { page, problems, done: () => context.close() };
}

const dbNow = () => withDb(async (db) => (await db.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now);

const selfService = (enabled: boolean) =>
  withDb((db) => db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = $2 WHERE tenant_id = $1", [DEMO_TENANT, enabled]));

/** The person's requests, oldest first. */
async function links(): Promise<{ id: string; status: string; failure: string | null; token: boolean }[]> {
  const { rows } = await withDb((db) =>
    db.query<{ id: string; status: string; failure: string | null; token: boolean }>(
      `SELECT id::text, status, failure_code AS failure, token_at IS NOT NULL AS token
         FROM public.account_reset_links WHERE tenant_id = $1 AND user_id = $2 ORDER BY requested_at`,
      [DEMO_TENANT, person().userId],
    ),
  );
  return rows;
}

async function securityState(): Promise<{ sent: boolean; marker: boolean; origin: string | null } | null> {
  const { rows } = await withDb((db) =>
    db.query<{ sent: boolean; marker: boolean; origin: string | null }>(
      `SELECT reset_link_sent_at IS NOT NULL AS sent, recovery_requested_until IS NOT NULL AS marker, recovery_origin AS origin
         FROM public.account_security_states WHERE tenant_id = $1 AND user_id = $2`,
      [DEMO_TENANT, person().userId],
    ),
  );
  return rows[0] ?? null;
}

type Entry = { action: string; actor: string | null; diff: Record<string, unknown> };

async function auditsSince(since: Date): Promise<Entry[]> {
  const { rows } = await withDb((db) =>
    db.query<Entry>(
      `SELECT action, user_id::text AS actor, diff FROM public.audit_logs
        WHERE tenant_id = $1 AND created_at >= $2 AND entity_id = $3::text AND action = 'USER_PASSWORD_RESET'
        ORDER BY created_at, id`,
      [DEMO_TENANT, since, person().userId],
    ),
  );
  return rows;
}

/** The rows of the request, the audit log, the queue, the outbox and the security state that hold the token: none. */
async function rowsHolding(token: string): Promise<number> {
  const { rows } = await withDb((db) =>
    db.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM public.account_reset_links x WHERE strpos(x::text, $1) > 0)
            + (SELECT count(*) FROM public.audit_logs x WHERE tenant_id = $2 AND strpos(x::text, $1) > 0)
            + (SELECT count(*) FROM pgboss.job x WHERE strpos(x::text, $1) > 0)
            + (SELECT count(*) FROM public.notification_outbox x WHERE strpos(x::text, $1) > 0)
            + (SELECT count(*) FROM public.account_security_states x WHERE strpos(x::text, $1) > 0) AS n`,
      [token, DEMO_TENANT],
    ),
  );
  return Number(rows[0].n);
}

/** The Owners the notices go to, as the request reads them. */
const ownerEmails = () =>
  withDb(async (db) => (await db.query<{ emails: string[] }>("SELECT public.temporary_password_owner_emails($1) AS emails", [DEMO_TENANT])).rows[0].emails);

/**
 * Opens the link as the person's browser would, without putting it in a step title; it lands on /auth/confirm.
 * The wait for the token to leave the address bar is waitForFunction(), which records no value: an
 * expect.poll() keeps each failed try in the report, and its first try can still see the fragment.
 */
async function openLink(page: Page, link: string): Promise<void> {
  const onConfirm = (url: URL) => url.hostname === "acme-corp.localhost" && url.pathname === "/auth/confirm";
  await Promise.all([page.waitForURL(onConfirm, { timeout: 30_000 }), page.evaluate((target) => window.location.assign(target), link)]);
  await page.waitForFunction(() => window.location.hash === "", undefined, { timeout: 10_000 });
}

test.describe.serial("Enlace de restablecimiento de RH (D68, PR 6e-2)", () => {
  let link = "";
  let token = "";
  let askedAt: Date;

  test.beforeAll(async () => {
    expect(await securityState(), "the suite's account starts with no security state").toBeNull();
    expect(await links(), "the suite's account starts with no request").toEqual([]);
    await selfService(false);
  });

  test.afterAll(async () => {
    await selfService(true);
  });

  test("RH pide el enlace con el teclado: no ve el enlace, la página se recarga y lo dice, el envío pasa de «En cola» a «Enviado», se cierran las sesiones de la persona y los Owners reciben un aviso sin enlace", async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const earlier = await authSession(person().email, e2eAccounts().password);
    const admin = await signedIn(browser);
    const { page } = admin;
    const adminId = e2eAccounts().accounts.adminEnlace.userId;
    try {
      await openProtected(page, PAGE);
      await expect(section(page)).toBeVisible();
      // No request yet: the sentence in place of the table.
      await expect(section(page)).toContainText("No se ha pedido ningún enlace en las últimas 24 horas.");
      await expect(section(page).getByRole("table")).toHaveCount(0);

      // The person, with the keyboard: type, Down to the first match, Enter; then the button.
      const search = section(page).getByRole("combobox", { name: "Persona" });
      await search.focus();
      await page.keyboard.type("Elisa");
      await expect(section(page).getByRole("option", { name: new RegExp(`^${PERSON}`) })).toBeVisible({ timeout: 10_000 });
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await press(page, section(page).getByRole("button", { name: "Enviar enlace" }));

      // What the request does, before anything is asked.
      await expect(dialog(page)).toHaveAccessibleName(`Enviar un enlace de restablecimiento a ${PERSON}`);
      await expect(dialog(page)).toContainText("Tú no ves el enlace.");
      await expect(dialog(page)).toContainText("la contraseña que tiene ahora deja de funcionar y se cierran las sesiones que tenga abiertas.");
      expect(await links(), "nothing was asked before the confirmation").toEqual([]);
      await axeBothThemes(page, "confirmación del enlace de restablecimiento");

      askedAt = await dbNow();
      await Promise.all([page.waitForEvent("load", { timeout: 20_000 }), press(page, dialog(page).getByRole("button", { name: "Enviar enlace" }))]);
      await expect(toast(page, `Pedimos el enlace para ${PERSON}. Revisa su estado en «Envíos recientes».`)).toBeVisible();
      await expect(dialog(page)).toHaveCount(0);

      // «Envíos recientes»: the request, «En cola» until the worker sends it; «Actualizar envíos» loads the page again and says so.
      const table = section(page).getByRole("table", { name: "Enlaces de restablecimiento de las últimas 24 horas" });
      const row = table.getByRole("row").filter({ hasText: `${PERSON} (número de empleado ${PERSON_NUMBER})` });
      await expect(row).toHaveCount(1);
      await expect(row).toContainText(ADMIN);
      await expect(row).toContainText(/En cola|Enviado/);
      await expect
        .poll(
          async () => {
            await Promise.all([page.waitForEvent("load", { timeout: 15_000 }), section(page).getByRole("button", { name: "Actualizar envíos", exact: true }).click()]);
            return (await row.textContent()) ?? "";
          },
          { timeout: 60_000, intervals: [2_000], message: "the worker sends the link" },
        )
        .toContain("Enviado");
      await expect(toast(page, "Actualizamos los envíos recientes.")).toBeVisible();
      await expect(row).toContainText(/El enlace vence el /);
      await axeBothThemes(page, "envíos recientes con el enlace enviado");
      expect(await links()).toEqual([{ id: expect.any(String), status: "sent", failure: null, token: true }]);

      // The email: one, to the person's own address, with HR's text and the link on the tenant's subdomain.
      const emails = await emailsTo(person().email, SUBJECT, askedAt);
      expect(emails).toHaveLength(1);
      expect(emails[0].to).toEqual([person().email]);
      expect(emails[0].text.includes(HR_BODY), "the email says HR asked for it").toBe(true);
      const found = LINK.exec(emails[0].text);
      expect(found !== null, "the email carries a link on acme-corp's subdomain").toBe(true);
      link = found![0];
      token = found![1];
      registerSecret(link);
      registerSecret(token);
      // HR's page holds neither the link nor the address.
      const html = await page.content();
      expect(html.includes(token), "HR's page holds no link").toBe(false);
      expect(html.includes(person().email), "HR's page holds no address").toBe(false);
      expect(await rowsHolding(token), "no row of the request, the audit log, the queue, the outbox or the security state holds the token").toBe(0);

      // Who asked, with no token; the person's session closed and the old password refused.
      const entries = await auditsSince(askedAt);
      expect(entries).toEqual([{ action: "USER_PASSWORD_RESET", actor: adminId, diff: { method: "link", outcome: "queued", link_id: expect.any(String) } }]);
      expect(await securityState()).toMatchObject({ sent: true, marker: false, origin: null });
      expect(await authRenewal(earlier), "the session the person had open is closed").toEqual({ status: 400, code: "refresh_token_not_found" });
      await expect(authSession(person().email, e2eAccounts().password)).rejects.toThrow(/refused the sign-in/);

      // Each Owner: one notice, with no link.
      const owners = await ownerEmails();
      expect(owners.length, "the demo tenant has an Owner with an email").toBeGreaterThan(0);
      for (const owner of owners) {
        const subject = `Se pidió un enlace de restablecimiento en ${DEMO_TENANT_NAME}`;
        await expect.poll(async () => (await emailsTo(owner, subject, askedAt)).length, { timeout: 30_000, message: `the notice reaches ${owner}` }).toBe(1);
        const [notice] = await emailsTo(owner, subject, askedAt);
        expect(notice.text).toContain(
          `${ADMIN} pidió un enlace de un solo uso para restablecer la contraseña de ${PERSON} (número de empleado ${PERSON_NUMBER}) en ${DEMO_TENANT_NAME}.`,
        );
        expect(notice.text).not.toMatch(/https?:\/\//);
        expect(notice.text.includes(token), "the notice carries no link").toBe(false);
      }
      expect(admin.problems()).toEqual([]);
    } finally {
      await admin.done();
    }
  });

  test("la persona abre el enlace, elige su contraseña nueva sin la actual y entra; el mismo enlace ya no sirve", async ({ browser }) => {
    test.setTimeout(150_000);
    expect(link, "the first test read the link").not.toBe("");
    const visitor = await signedOut(browser);
    const { page } = visitor;
    try {
      await openLink(page, link);
      await expect(page.getByText(CONFIRM_INTRO)).toBeVisible();
      await axeBothThemes(page, "confirmar el enlace de RH");
      await Promise.all([
        page.waitForURL((url) => url.hostname === "acme-corp.localhost" && url.pathname === "/password-change", { timeout: 30_000 }),
        page.getByRole("button", { name: "Continuar" }).click(),
      ]);
      await expect(page.getByRole("heading", { level: 1, name: "Elige tu contraseña nueva" })).toBeVisible();
      await expect(field(page, "Contraseña actual")).toHaveCount(0);
      await axeBothThemes(page, "contraseña nueva tras el enlace de RH");

      const next = `Pw1-${randomBytes(30).toString("base64url")}`;
      registerSecret(next);
      await fillSecret(field(page, "Contraseña nueva"), next);
      await fillSecret(field(page, "Confirma la contraseña nueva"), next);
      await field(page, "Confirma la contraseña nueva").press("Enter");
      await page.waitForURL((url) => url.hostname === "acme-corp.localhost" && url.pathname === "/dashboard", { timeout: 20_000 });
      await expect(toast(page, RESET_SAVED)).toBeVisible();
      expect(await securityState()).toMatchObject({ sent: false, marker: false, origin: null });
      expect(await authSession(person().email, next)).not.toBe("");
      expect(visitor.problems()).toEqual([]);
    } finally {
      await visitor.done();
    }

    // The same link, in another browser: not valid, with the focus on the notice.
    const other = await signedOut(browser);
    try {
      await other.page.goto("/login");
      await openLink(other.page, link);
      await other.page.getByRole("button", { name: "Continuar" }).press("Enter");
      const alert = other.page.getByRole("alert").filter({ hasText: LINK_INVALID });
      await expect(alert).toBeVisible({ timeout: 15_000 });
      await expect(alert).toBeFocused();
      await expect(other.page.getByRole("button", { name: "Continuar" })).toHaveCount(0);
      expect(other.problems()).toEqual([]);
    } finally {
      await other.done();
    }
    expect(await rowsHolding(token)).toBe(0);
  });
});
