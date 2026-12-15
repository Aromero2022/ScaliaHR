import { describe, expect, it } from "vitest";
import {
  LOGIN_POLICY_COLUMNS,
  LOGIN_POLICY_LOCKOUT_STEPS,
  LOGIN_POLICY_LOCKOUT_THRESHOLD,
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
const VALID = {
  minLength: 12,
  requireSymbol: true,
  maxAgeDays: 90,
  mfaRequiredFor: "everyone",
  loginIdentifier: "email",
  lockoutThreshold: 5,
  lockoutStepsMinutes: [1, 5, 15],
  selfServiceResetEnabled: true,
};

describe("UpdateLoginPolicy (zod .strict())", () => {
  it("takes the eight settings within the database's bounds", () => {
    expect(LOGIN_POLICY_MIN_LENGTH).toEqual({ min: 8, max: 64 });
    expect(LOGIN_POLICY_MAX_AGE_DAYS).toEqual({ min: 30, max: 365 });
    // PR 6d-1: tenant_login_policies_lockout_threshold and login_policy_lockout_steps_valid (20261223000100).
    expect(LOGIN_POLICY_LOCKOUT_THRESHOLD).toEqual({ min: 3, max: 20 });
    expect(LOGIN_POLICY_LOCKOUT_STEPS).toEqual({ minSteps: 1, maxSteps: 5, min: 1, max: 60 });
    for (const input of [
      VALID,
      { ...VALID, minLength: 8, maxAgeDays: 30, mfaRequiredFor: "admins" },
      { ...VALID, minLength: 64, maxAgeDays: 365 },
      { ...VALID, maxAgeDays: null, requireSymbol: false },
      { ...VALID, loginIdentifier: "employee_id" },
      { ...VALID, loginIdentifier: "both" },
      { ...VALID, lockoutThreshold: null },
      { ...VALID, lockoutThreshold: 3, lockoutStepsMinutes: [60] },
      { ...VALID, lockoutThreshold: 20, lockoutStepsMinutes: [1, 2, 3, 4, 60] },
      // PR 6d-2: «¿Olvidaste tu contraseña?» off.
      { ...VALID, selfServiceResetEnabled: false },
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
      [{ ...VALID, loginIdentifier: "username" }, e.invalidIdentifier],
      [{ ...VALID, loginIdentifier: "EMAIL" }, e.invalidIdentifier],
      [{ ...VALID, lockoutThreshold: 2 }, e.invalidLockoutThreshold],
      [{ ...VALID, lockoutThreshold: 21 }, e.invalidLockoutThreshold],
      [{ ...VALID, lockoutThreshold: 5.5 }, e.invalidLockoutThreshold],
      [{ ...VALID, lockoutThreshold: "5" }, e.invalidLockoutThreshold],
      [{ ...VALID, lockoutStepsMinutes: [] }, e.invalidLockoutSteps],
      [{ ...VALID, lockoutStepsMinutes: [0] }, e.invalidLockoutSteps],
      [{ ...VALID, lockoutStepsMinutes: [61] }, e.invalidLockoutSteps],
      [{ ...VALID, lockoutStepsMinutes: [5, 5] }, e.invalidLockoutSteps],
      [{ ...VALID, lockoutStepsMinutes: [15, 5] }, e.invalidLockoutSteps],
      [{ ...VALID, lockoutStepsMinutes: [1, 2, 3, 4, 5, 6] }, e.invalidLockoutSteps],
      [{ ...VALID, lockoutStepsMinutes: [1.5] }, e.invalidLockoutSteps],
      [{ ...VALID, lockoutStepsMinutes: ["5"] }, e.invalidLockoutSteps],
      [{ ...VALID, lockoutStepsMinutes: "1, 5, 15" }, e.invalidLockoutSteps],
      [{ ...VALID, lockoutStepsMinutes: undefined }, e.invalidLockoutSteps],
      [{ ...VALID, requireSymbol: "true" }, e.invalidInput],
      // PR 6d-2: the switch is a boolean, and it is always sent.
      [{ ...VALID, selfServiceResetEnabled: "false" }, e.invalidInput],
      [{ ...VALID, selfServiceResetEnabled: "true" }, e.invalidInput],
      [{ ...VALID, selfServiceResetEnabled: 0 }, e.invalidInput],
      [{ ...VALID, selfServiceResetEnabled: 1 }, e.invalidInput],
      [{ ...VALID, selfServiceResetEnabled: null }, e.invalidInput],
      [{ ...VALID, selfServiceResetEnabled: undefined }, e.invalidInput],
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

  it("the counts are the two the confirmations show and the accounts without a number (6c)", () => {
    for (const count of ["password_change_reach", "accounts_without_mfa", "accounts_without_number"]) {
      expect(ReadLoginPolicyCount.safeParse({ count }).success, count).toBe(true);
    }
    for (const input of [{}, { count: "users" }, { count: "accounts_without_mfa", tenantId: "x" }]) {
      expect(ReadLoginPolicyCount.safeParse(input).success, JSON.stringify(input)).toBe(false);
    }
  });
});

describe("D58: the policy's transport", () => {
  it("names each setting by its column, and carries neither policy_started_at nor who changed it", () => {
    const portable = toPortableLoginPolicy({
      minLength: 12,
      requireSymbol: true,
      maxAgeDays: 90,
      mfaRequiredFor: "everyone",
      loginIdentifier: "both",
      lockoutThreshold: 8,
      lockoutStepsMinutes: [2, 10, 30],
      selfServiceResetEnabled: false,
    });
    expect(portable).toEqual({
      password_min_length: 12,
      password_require_symbol: true,
      password_max_age_days: 90,
      mfa_required_for: "everyone",
      login_identifier: "both",
      lockout_threshold: 8,
      lockout_steps_minutes: [2, 10, 30],
      // PR 6d-2: the switch travels, off as it was.
      self_service_reset_enabled: false,
    });
    expect(Object.keys(portable).sort()).toEqual(Object.values(LOGIN_POLICY_COLUMNS).sort());
    expect(PortableLoginPolicy.parse(JSON.parse(JSON.stringify(portable)))).toEqual(portable);
  });

  it("refuses a package with another column, a value the screen refuses, or a missing setting", () => {
    const portable = toPortableLoginPolicy({
      minLength: 12,
      requireSymbol: true,
      maxAgeDays: null,
      mfaRequiredFor: "admins",
      loginIdentifier: "email",
      lockoutThreshold: null,
      lockoutStepsMinutes: [1, 5, 15],
      selfServiceResetEnabled: true,
    });
    expect(PortableLoginPolicy.parse({ ...portable, self_service_reset_enabled: false }).self_service_reset_enabled).toBe(false);
    const withoutSwitch = Object.fromEntries(Object.entries(portable).filter(([column]) => column !== "self_service_reset_enabled"));
    for (const bad of [
      { ...portable, policy_started_at: "2020-01-01T00:00:00Z" },
      { ...portable, updated_at: "2020-01-01T00:00:00Z" },
      { ...portable, updated_by: "00000000-0000-0000-0000-000000000000" },
      // PR 6d-2: the switch travels as a boolean, and a package without it is refused.
      { ...portable, self_service_reset_enabled: "false" },
      { ...portable, self_service_reset_enabled: null },
      { ...portable, self_service_reset_enabled: 0 },
      withoutSwitch,
      // PR 6d-1: the lockout's bounds, the same as the screen's.
      { ...portable, lockout_threshold: 2 },
      { ...portable, lockout_threshold: 21 },
      { ...portable, lockout_steps_minutes: [] },
      { ...portable, lockout_steps_minutes: [5, 5] },
      { ...portable, lockout_steps_minutes: [1, 2, 3, 4, 5, 6] },
      { ...portable, lockout_steps_minutes: [61] },
      { password_min_length: 12, password_require_symbol: true, password_max_age_days: null, mfa_required_for: "admins", login_identifier: "email" },
      { ...portable, login_identifier: "username" },
      { ...portable, password_min_length: 7 },
      { ...portable, password_max_age_days: 29 },
      { ...portable, mfa_required_for: "nobody" },
      { password_min_length: 12 },
    ]) {
      expect(PortableLoginPolicy.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
