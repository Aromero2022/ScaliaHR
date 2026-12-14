import { describe, expect, it } from "vitest";
import {
  LOGIN_POLICY_COLUMNS,
  LOGIN_POLICY_MAX_AGE_DAYS,
  LOGIN_POLICY_MIN_LENGTH,
  PortableLoginPolicy,
  ReadLoginPolicyCount,
  RequestPasswordChangeAll,
  UpdateLoginPolicy,
  loginPolicyInputError,
  toPortableLoginPolicy,
} from "@/lib/auth/login-policy-settings";
import { messages } from "@/lib/i18n/es-MX";

/**
 * D68 (Phase 11 PR 6b-3): the rules of what «Contraseña e inicio de sesión»
 * sends, and of the policy's transport (D58). The bounds are the CHECKs of
 * tenant_login_policies (20261223000100), which the integration tests show
 * refuse the same values at the database.
 */

const e = messages.loginPolicy.errors;
const VALID = { minLength: 12, requireSymbol: true, maxAgeDays: 90, mfaRequiredFor: "everyone" };

describe("UpdateLoginPolicy (zod .strict())", () => {
  it("takes the four settings within the database's bounds", () => {
    expect(LOGIN_POLICY_MIN_LENGTH).toEqual({ min: 8, max: 64 });
    expect(LOGIN_POLICY_MAX_AGE_DAYS).toEqual({ min: 30, max: 365 });
    for (const input of [
      VALID,
      { ...VALID, minLength: 8, maxAgeDays: 30, mfaRequiredFor: "admins" },
      { ...VALID, minLength: 64, maxAgeDays: 365 },
      { ...VALID, maxAgeDays: null, requireSymbol: false },
    ]) {
      expect(UpdateLoginPolicy.parse(input), JSON.stringify(input)).toEqual(input);
    }
  });

  it("refuses a value out of bounds with the field's own text, and anything else with the generic one", () => {
    const cases: [unknown, string][] = [
      [{ ...VALID, minLength: 7 }, e.invalidMinLength],
      [{ ...VALID, minLength: 65 }, e.invalidMinLength],
      [{ ...VALID, minLength: 12.5 }, e.invalidMinLength],
      [{ ...VALID, minLength: "12" }, e.invalidMinLength],
      [{ ...VALID, maxAgeDays: 29 }, e.invalidMaxAge],
      [{ ...VALID, maxAgeDays: 366 }, e.invalidMaxAge],
      [{ ...VALID, maxAgeDays: 90.5 }, e.invalidMaxAge],
      [{ ...VALID, mfaRequiredFor: "all" }, e.invalidMfa],
      [{ ...VALID, requireSymbol: "true" }, e.invalidInput],
      [{ ...VALID, tenantId: "00000000-0000-0000-0000-000000000000" }, e.invalidInput],
      [{ ...VALID, policyStartedAt: "2020-01-01" }, e.invalidInput],
      [{ minLength: 12 }, e.invalidInput],
      [null, e.invalidInput],
    ];
    for (const [input, text] of cases) {
      const parsed = UpdateLoginPolicy.safeParse(input);
      expect(parsed.success, JSON.stringify(input)).toBe(false);
      if (!parsed.success) expect(loginPolicyInputError(parsed.error), JSON.stringify(input)).toBe(text);
    }
  });
});

describe("the confirmations' inputs (zod .strict())", () => {
  it("«Pedir a todos» takes its confirmation and nothing else", () => {
    expect(RequestPasswordChangeAll.safeParse({ confirmed: true }).success).toBe(true);
    for (const input of [{}, { confirmed: false }, { confirmed: "true" }, { confirmed: true, tenantId: "x" }, null]) {
      expect(RequestPasswordChangeAll.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
  });

  it("the counts are the two the confirmations show", () => {
    for (const count of ["password_change_reach", "accounts_without_mfa"]) {
      expect(ReadLoginPolicyCount.safeParse({ count }).success, count).toBe(true);
    }
    for (const input of [{}, { count: "users" }, { count: "accounts_without_mfa", tenantId: "x" }]) {
      expect(ReadLoginPolicyCount.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
  });
});

describe("D58: the policy's transport", () => {
  it("names each setting by its column, and carries neither policy_started_at nor who changed it", () => {
    const portable = toPortableLoginPolicy({ minLength: 12, requireSymbol: true, maxAgeDays: 90, mfaRequiredFor: "everyone" });
    expect(portable).toEqual({
      password_min_length: 12,
      password_require_symbol: true,
      password_max_age_days: 90,
      mfa_required_for: "everyone",
    });
    expect(Object.keys(portable).sort()).toEqual(Object.values(LOGIN_POLICY_COLUMNS).sort());
    expect(PortableLoginPolicy.parse(JSON.parse(JSON.stringify(portable)))).toEqual(portable);
  });

  it("refuses a package with another column, a value the screen refuses, or a missing setting", () => {
    const portable = toPortableLoginPolicy({ minLength: 12, requireSymbol: true, maxAgeDays: null, mfaRequiredFor: "admins" });
    for (const bad of [
      { ...portable, policy_started_at: "2020-01-01T00:00:00Z" },
      { ...portable, updated_at: "2020-01-01T00:00:00Z" },
      { ...portable, updated_by: "00000000-0000-0000-0000-000000000000" },
      { ...portable, login_identifier: "email" },
      { ...portable, password_min_length: 7 },
      { ...portable, password_max_age_days: 29 },
      { ...portable, mfa_required_for: "nobody" },
      { password_min_length: 12 },
    ]) {
      expect(PortableLoginPolicy.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
