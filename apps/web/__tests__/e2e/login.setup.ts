// D44: the real logins of the suite. Each one keeps its browser session
// in E2E_PRIVATE_DIR for the other tests, so the run signs in once per account
// (the login limit is 5 per minute per account, D28).
import { expect, test, type Page } from "@playwright/test";
import { generateSync } from "otplib";
import { expectNoWcagViolations } from "./support/axe";
import { SUITE_ADMIN_KEYS, e2eAccounts, fillSecret, signIn, storageStatePath } from "./support/env";
import { THEMES, setTheme, watchPage } from "./support/pages";

/**
 * D68 (PR 6b-3): the setup signs in 21 accounts (22 since PR 6d-1, 23 since PR 6d-2, 26 since PR 6e-3, 27 since D73's PR 127, 28 since PR 7c, 29 since PR 7f-3, 31 since PR 7h-1), more than the 20
 * a minute an IP gets (login_ip, D28, a fixed window). When the login form refuses with the limiter's own text, the setup
 * waits the seconds that text gives, from the moment it signed in, and signs in once more. Any other failure fails the
 * login as before.
 */
async function signInWithinIpLimit(page: Page, email: string, landing: RegExp): Promise<void> {
  const tried = Date.now();
  try {
    await signIn(page, email, landing);
  } catch (error) {
    const refusal = await page
      .getByText(/^Demasiados intentos\. Intenta de nuevo en \d+ segundos\.$/)
      .textContent({ timeout: 1_000 })
      .catch(() => null);
    const seconds = Number(/\d+/.exec(refusal ?? "")?.[0]);
    if (!refusal || !Number.isInteger(seconds)) throw error;
    const left = tried + (seconds + 1) * 1_000 - Date.now();
    // The test gets the wait on top of its own time, so a wait near the whole window does not time it out.
    test.info().setTimeout(test.info().timeout + Math.max(left, 0) + 30_000);
    if (left > 0) await page.waitForTimeout(left);
    await signIn(page, email, landing);
  }
}

test("login de empleada: llega al inicio sin MFA", async ({ page }) => {
  const problems = watchPage(page);
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Inicia sesión en tu cuenta" })).toBeVisible();
  for (const theme of THEMES) {
    await setTheme(page, theme);
    await expectNoWcagViolations(page, `login (${theme})`);
  }
  await setTheme(page, "light");

  await signInWithinIpLimit(page, e2eAccounts().accounts.empleada.email, /\/dashboard$/);
  await expect(page.locator("main h1")).toBeVisible();
  // An employee is not asked for MFA, but the Admin Center still is (AAL2 path).
  // Asked without rendering it: the enrollment page would create a factor.
  const adminCenter = await page.request.get("/admin-center", { maxRedirects: 0 });
  expect(adminCenter.status()).toBe(307);
  expect(adminCenter.headers().location).toMatch(/\/mfa\/enroll\?next=%2Fadmin-center$/);
  expect(problems()).toEqual([]);
  await page.context().storageState({ path: storageStatePath("empleada") });
});

test("login de admin con MFA: verifica el código TOTP y entra a Administración", async ({ page }) => {
  const problems = watchPage(page);
  const admin = e2eAccounts().accounts.admin;
  await page.goto("/login");
  // hr_admin needs AAL2 everywhere; with a verified factor the next step is the verification.
  await signInWithinIpLimit(page, admin.email, /\/mfa\/verify\?next=%2Fdashboard$/);
  await expect(page.getByRole("heading", { name: "Verificar identidad" })).toBeVisible();
  for (const theme of THEMES) {
    await setTheme(page, theme);
    await expectNoWcagViolations(page, `mfa-verify (${theme})`);
  }
  await setTheme(page, "light");

  const secret = admin.totp?.secret;
  if (!secret) throw new Error("the admin account has no TOTP factor");
  await fillSecret(page.getByLabel("Código TOTP"), generateSync({ secret }));
  await page.getByRole("button", { name: "Continuar" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  await page.goto("/admin-center");
  await expect(page).toHaveURL(/\/admin-center$/);
  await expect(page.locator("main h1")).toBeVisible();
  expect(problems()).toEqual([]);
  await page.context().storageState({ path: storageStatePath("admin") });
});

// D66 (PR 5c): the administrator of each suite that reads «Gestionar datos» or the Picklist Center, with the
// same TOTP verification as the admin's; their own sessions keep each suite out of another's «api» bucket.
// axe and the themes of /mfa/verify run once, in the admin's login: the page is the same.
for (const key of SUITE_ADMIN_KEYS) {
  test(`login de ${key} con MFA: verifica el código TOTP y entra a Administración`, async ({ page }) => {
    const problems = watchPage(page);
    const account = e2eAccounts().accounts[key];
    await page.goto("/login");
    await signInWithinIpLimit(page, account.email, /\/mfa\/verify\?next=%2Fdashboard$/);
    await expect(page.getByRole("heading", { name: "Verificar identidad" })).toBeVisible();
    const secret = account.totp?.secret;
    if (!secret) throw new Error(`the ${key} account has no TOTP factor`);
    await fillSecret(page.getByLabel("Código TOTP"), generateSync({ secret }));
    await page.getByRole("button", { name: "Continuar" }).click();
    await expect(page).toHaveURL(/\/dashboard$/);

    await page.goto("/admin-center");
    await expect(page).toHaveURL(/\/admin-center$/);
    await expect(page.locator("main h1")).toBeVisible();
    expect(problems()).toEqual([]);
    await page.context().storageState({ path: storageStatePath(key) });
  });
}

// D73 (PR 127): the writer of ec-field-carry.spec.ts, with TOTP (a key that writes EC is an administrator's, D63 G4) and no
// administrator role, so he lands on the Home and «Administración» is not his.
test("login de escritorCampos con MFA: verifica el código TOTP y llega al inicio", async ({ page }) => {
  const problems = watchPage(page);
  const account = e2eAccounts().accounts.escritorCampos;
  await page.goto("/login");
  await signInWithinIpLimit(page, account.email, /\/mfa\/verify\?next=%2Fdashboard$/);
  const secret = account.totp?.secret;
  if (!secret) throw new Error("the escritorCampos account has no TOTP factor");
  await fillSecret(page.getByLabel("Código TOTP"), generateSync({ secret }));
  await page.getByRole("button", { name: "Continuar" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  await expect(page.locator("main h1")).toBeVisible();
  expect(problems()).toEqual([]);
  await page.context().storageState({ path: storageStatePath("escritorCampos") });
});

// D59 (PR 3): the approver and the delegate of the inbox e2e, employees without MFA; PR 6b: the manager of the Home's «Tomar acción»;
// D66 (PR 5f): the person a stalled step is reassigned to; PR 5h: the approver of the changes that wait for approval.
// D18 (PR 7h-1): the person who changes their own «Apariencia».
for (const key of ["aprobador", "delegada", "jefe", "reasignada", "aprobadoraCambios", "preferencias"] as const) {
  test(`login de ${key}: llega al inicio sin MFA`, async ({ page }) => {
    const problems = watchPage(page);
    await page.goto("/login");
    await signInWithinIpLimit(page, e2eAccounts().accounts[key].email, /\/dashboard$/);
    await expect(page.locator("main h1")).toBeVisible();
    expect(problems()).toEqual([]);
    await page.context().storageState({ path: storageStatePath(key) });
  });
}
