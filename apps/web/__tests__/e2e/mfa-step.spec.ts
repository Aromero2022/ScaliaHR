// D68 (Phase 11 PR 6b-1, decision 17 and the D21 amendment): an administrator's password alone gives a token
// with no tenant. With the company code the sign-in still reaches /mfa/verify (the step skips D21's tenant
// lookup instead of answering 404), any other page sends the step back there, and the TOTP step lands on the
// page that was asked for, with the tenant. The suite signs in with its own administrator (E2E_SUITE_ADMINS).
import { expect, test } from "@playwright/test";
import { generateSync } from "otplib";
import { e2eAccounts, fillSecret, signIn } from "./support/env";
import { watchPage } from "./support/pages";

test("admin con código de empresa: solo el paso MFA antes del código, y la página pedida después", async ({ page }) => {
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

  const secret = account.totp?.secret;
  if (!secret) throw new Error("the adminPasoMfa account has no TOTP factor");
  await fillSecret(page.getByLabel("Código TOTP"), generateSync({ secret }));
  await page.getByRole("button", { name: "Continuar" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  // After the step the token carries the tenant again: the Admin Center opens.
  await page.goto("/admin-center");
  await expect(page).toHaveURL(/\/admin-center$/);
  await expect(page.locator("main h1")).toBeVisible();
  expect(problems()).toEqual([]);
});
