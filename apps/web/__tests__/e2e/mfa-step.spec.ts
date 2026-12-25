// D68 (Phase 11 PR 6b-1, decision 17 and the D21 amendment): an administrator's password alone gives a token
// with no tenant. With the company code the sign-in still reaches /mfa/verify (the step skips D21's tenant
// lookup instead of answering 404), any other page sends the step back there, and the TOTP step lands on the
// page that was asked for, with the tenant. A tenant suspended while the step is pending gets a 404 from the
// step itself (the protected layout reads the tenant through users.auth_uid). A hostile `next` lands on
// /dashboard of this same origin (D69). The suite signs in with its own administrator (E2E_SUITE_ADMINS).
// PR 7f-3 (D18, D40): the step's page is measured with Glass's three variants too (walkGlass).
import { expect, test } from "@playwright/test";
import { generateSync } from "otplib";
import { expectNoWcagViolations } from "./support/axe";
import { e2eAccounts, fillSecret, signIn } from "./support/env";
import { walkGlass } from "./support/glass";
import { withDb } from "./support/local-stack";
import { DEMO_TENANT } from "./support/tenant-zone";
import { watchPage } from "./support/pages";

const suspend = (on: boolean) =>
  withDb((db) => db.query("UPDATE public.tenants SET suspended_at = CASE WHEN $2 THEN now() END WHERE id = $1", [DEMO_TENANT, on]));

test("admin con código de empresa: solo el paso MFA antes del código, y la página pedida después", async ({ page }) => {
  // PR 7f-3: 18 measures of the step's page with Glass.
  test.setTimeout(240_000);
  const problems = watchPage(page);
  const account = e2eAccounts().accounts.adminPasoMfa;
  await page.goto("/login");
  await signIn(page, account.email, /\/mfa\/verify\?next=%2Fdashboard$/);
  await expect(page.getByRole("heading", { name: "Verificar identidad" })).toBeVisible();

  // With the password alone, every page of the app is the step, never a 404 of the tenant lookup.
  for (const path of ["/admin-center", "/employees", "/dashboard"]) {
    const response = await page.request.get(path, { maxRedirects: 0 });
    expect(response.status(), path).toBe(307);
    expect(response.headers().location, path).toMatch(new RegExp(`/mfa/verify\\?next=${encodeURIComponent(path)}$`));
  }

  // The tenant is suspended while the step is pending: the step routes answer 404, as D21 answers the tenant.
  await suspend(true);
  try {
    for (const path of ["/mfa/verify", "/mfa/enroll"]) {
      expect((await page.request.get(path, { maxRedirects: 0 })).status(), path).toBe(404);
    }
  } finally {
    await suspend(false);
  }
  expect((await page.request.get("/mfa/verify", { maxRedirects: 0 })).status()).toBe(200);

  // D69: the step is taken with a hostile `next` and ends on the default page of this same origin, with no
  // visible error. The page reads `next` decoded once, and the browser's URL parser drops a tab, so
  // "/%09/evil.com" was "//evil.com" to the router: another host. A request to that host is answered here and
  // recorded, so the test never leaves the local stack. In this test and not in one of its own: Auth refuses a
  // TOTP code already used in its window, and another sign-in would spend the per-IP limit (D28).
  const origin = new URL(page.url()).origin;
  const elsewhere: string[] = [];
  await page.route(
    (url) => url.hostname === "evil.com",
    (route) => {
      elsewhere.push(route.request().url());
      return route.fulfill({ status: 200, contentType: "text/plain", body: "fuera del origen" });
    },
  );
  await page.goto("/mfa/verify?next=/%09/evil.com");
  await expect(page.getByRole("heading", { name: "Verificar identidad" })).toBeVisible();
  await expectNoWcagViolations(page, "mfa-verify (next hostil)");
  expect(await walkGlass(page, "/mfa/verify", "mfa-verificar")).toEqual([]);

  const secret = account.totp?.secret;
  if (!secret) throw new Error("the adminPasoMfa account has no TOTP factor");
  await fillSecret(page.getByLabel("Código TOTP"), generateSync({ secret }));
  await page.getByRole("button", { name: "Continuar" }).click();
  await expect(page).toHaveURL((url) => url.origin === origin && url.pathname === "/dashboard" && url.search === "");
  expect(elsewhere).toEqual([]);

  // After the step the token carries the tenant again: the Admin Center opens.
  await page.goto("/admin-center");
  await expect(page).toHaveURL(/\/admin-center$/);
  await expect(page.locator("main h1")).toBeVisible();
  expect(problems()).toEqual([]);
});
