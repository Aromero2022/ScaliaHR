// D68 (Phase 11 PR 6b-3, 6c, 6d-1 and 6d-2, items 4 to 7c): «Contraseña e inicio de sesión», the
// rules of what the screen sends (zod, .strict()) and the policy's transport
// (D58). The database checks the same bounds again (tenant_login_policies'
// CHECKs, 20261223000100), whoever writes. The browser imports only
// login-policy-values.ts; reading and writing are login-policy-admin.ts, server
// only.
import { z } from "zod";
import { messages } from "@/lib/i18n/es-MX";
import {
  LOGIN_IDENTIFIERS,
  LOGIN_POLICY_LOCKOUT_STEPS,
  LOGIN_POLICY_LOCKOUT_THRESHOLD,
  LOGIN_POLICY_MAX_AGE_DAYS,
  LOGIN_POLICY_MIN_LENGTH,
  lockoutStepsValid,
  MFA_REQUIRED_FOR,
  type LoginPolicySettings,
} from "./login-policy-values";

export * from "./login-policy-values";

const t = messages.loginPolicy.errors;

const MinLength = z
  .number({ message: t.invalidMinLength })
  .int({ message: t.invalidMinLength })
  .min(LOGIN_POLICY_MIN_LENGTH.min, { message: t.invalidMinLength })
  .max(LOGIN_POLICY_MIN_LENGTH.max, { message: t.invalidMinLength });

const MaxAgeDays = z
  .number({ message: t.invalidMaxAge })
  .int({ message: t.invalidMaxAge })
  .min(LOGIN_POLICY_MAX_AGE_DAYS.min, { message: t.invalidMaxAge })
  .max(LOGIN_POLICY_MAX_AGE_DAYS.max, { message: t.invalidMaxAge })
  .nullable();

const MfaRequiredForSchema = z.enum(MFA_REQUIRED_FOR, {
  message: t.invalidMfa,
});

const LoginIdentifierSchema = z.enum(LOGIN_IDENTIFIERS, {
  message: t.invalidIdentifier,
});

const LockoutThreshold = z
  .number({ message: t.invalidLockoutThreshold })
  .int({ message: t.invalidLockoutThreshold })
  .min(LOGIN_POLICY_LOCKOUT_THRESHOLD.min, { message: t.invalidLockoutThreshold })
  .max(LOGIN_POLICY_LOCKOUT_THRESHOLD.max, { message: t.invalidLockoutThreshold })
  .nullable();

const LockoutSteps = z
  .array(z.number({ message: t.invalidLockoutSteps }), { message: t.invalidLockoutSteps })
  .max(LOGIN_POLICY_LOCKOUT_STEPS.maxSteps, { message: t.invalidLockoutSteps })
  .refine(lockoutStepsValid, { message: t.invalidLockoutSteps });

/** What the screen saves: the eight settings, nothing else. */
export const UpdateLoginPolicy = z
  .object({
    minLength: MinLength,
    requireSymbol: z.boolean({ message: t.invalidInput }),
    maxAgeDays: MaxAgeDays,
    mfaRequiredFor: MfaRequiredForSchema,
    loginIdentifier: LoginIdentifierSchema,
    lockoutThreshold: LockoutThreshold,
    lockoutStepsMinutes: LockoutSteps,
    selfServiceResetEnabled: z.boolean({ message: t.invalidInput }),
  })
  .strict();
export type UpdateLoginPolicyInput = z.infer<typeof UpdateLoginPolicy>;

/** «Pedir a todos cambiar de contraseña» sends its confirmation and nothing else. */
export const RequestPasswordChangeAll = z.object({ confirmed: z.literal(true) }).strict();

/**
 * The counts the screen shows: the two the confirmations read before anything
 * is written, and the accounts without an employee number (PR 6c).
 */
export const LOGIN_POLICY_COUNTS = ["password_change_reach", "accounts_without_mfa", "accounts_without_number"] as const;
export type LoginPolicyCount = (typeof LOGIN_POLICY_COUNTS)[number];
export const ReadLoginPolicyCount = z.object({ count: z.enum(LOGIN_POLICY_COUNTS) }).strict();

const READABLE = new Set<string>([
  t.invalidMinLength,
  t.invalidMaxAge,
  t.invalidMfa,
  t.invalidIdentifier,
  t.invalidLockoutThreshold,
  t.invalidLockoutSteps,
]);

/** The first zod message the person can read, or the generic one. */
export function loginPolicyInputError(error: z.ZodError): string {
  const message = error.issues[0]?.message;
  return message !== undefined && READABLE.has(message) ? message : t.invalidInput;
}

/** The column each setting is stored in: the audit entry and the transport name them so. */
export const LOGIN_POLICY_COLUMNS = {
  minLength: "password_min_length",
  requireSymbol: "password_require_symbol",
  maxAgeDays: "password_max_age_days",
  mfaRequiredFor: "mfa_required_for",
  loginIdentifier: "login_identifier",
  lockoutThreshold: "lockout_threshold",
  lockoutStepsMinutes: "lockout_steps_minutes",
  selfServiceResetEnabled: "self_service_reset_enabled",
} as const satisfies Record<keyof LoginPolicySettings, string>;

/**
 * D58: the policy as it travels to another instance, as configuration by
 * column. policy_started_at never travels (the receiving database sets it when
 * expiry turns on, so DEV's date never lands in PRD), nor do updated_at and
 * updated_by. login_identifier joined with 6c: the receiving side must refuse
 * «employee_id» while an active account of its tenant has no number, as
 * updateLoginPolicy does. The columns of item 7 joined as 6d made them
 * editable: the lockout's two with 6d-1, self_service_reset_enabled with
 * 6d-2. The receiving side reads it with PortableLoginPolicy, the screen's
 * rules, and writes it through the same CHECKs.
 */
export const PortableLoginPolicy = z
  .object({
    [LOGIN_POLICY_COLUMNS.minLength]: MinLength,
    [LOGIN_POLICY_COLUMNS.requireSymbol]: z.boolean(),
    [LOGIN_POLICY_COLUMNS.maxAgeDays]: MaxAgeDays,
    [LOGIN_POLICY_COLUMNS.mfaRequiredFor]: MfaRequiredForSchema,
    [LOGIN_POLICY_COLUMNS.loginIdentifier]: LoginIdentifierSchema,
    [LOGIN_POLICY_COLUMNS.lockoutThreshold]: LockoutThreshold,
    [LOGIN_POLICY_COLUMNS.lockoutStepsMinutes]: LockoutSteps,
    [LOGIN_POLICY_COLUMNS.selfServiceResetEnabled]: z.boolean(),
  })
  .strict();
/** The package's type, read from its schema so the two never drift. */
export type PortableLoginPolicy = z.output<typeof PortableLoginPolicy>;

export function toPortableLoginPolicy(settings: LoginPolicySettings): PortableLoginPolicy {
  return {
    [LOGIN_POLICY_COLUMNS.minLength]: settings.minLength,
    [LOGIN_POLICY_COLUMNS.requireSymbol]: settings.requireSymbol,
    [LOGIN_POLICY_COLUMNS.maxAgeDays]: settings.maxAgeDays,
    [LOGIN_POLICY_COLUMNS.mfaRequiredFor]: settings.mfaRequiredFor,
    [LOGIN_POLICY_COLUMNS.loginIdentifier]: settings.loginIdentifier,
    [LOGIN_POLICY_COLUMNS.lockoutThreshold]: settings.lockoutThreshold,
    [LOGIN_POLICY_COLUMNS.lockoutStepsMinutes]: [...settings.lockoutStepsMinutes],
    [LOGIN_POLICY_COLUMNS.selfServiceResetEnabled]: settings.selfServiceResetEnabled,
  };
}
