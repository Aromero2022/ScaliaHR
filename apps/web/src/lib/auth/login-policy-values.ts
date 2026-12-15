// D68 (Phase 11 PR 6b-3, 6c, 6d-1 and 6d-2, items 4 to 7c): the values «Contraseña e inicio de
// sesión» edits and their bounds, the same as tenant_login_policies' CHECKs
// (20261223000100). No zod and no I/O: the browser's form imports this module
// (zod in the browser trips the CSP); the rules live in
// login-policy-settings.ts, the server's.

/** password_min_length: the platform's floor (8) to 64 (bcrypt reads 72 bytes). */
export const LOGIN_POLICY_MIN_LENGTH = { min: 8, max: 64 } as const;
/** password_max_age_days: none (null), or 30 to 365 days. */
export const LOGIN_POLICY_MAX_AGE_DAYS = { min: 30, max: 365 } as const;
/** mfa_required_for: administrators (the platform's minimum) or everyone. There is no value below admins. */
export const MFA_REQUIRED_FOR = ["admins", "everyone"] as const;
export type MfaRequiredFor = (typeof MFA_REQUIRED_FOR)[number];
/** login_identifier (D68 item 6, PR 6c): what signs in: the email (the default), the employee number alone, or either. */
export const LOGIN_IDENTIFIERS = ["email", "employee_id", "both"] as const;
export type LoginIdentifier = (typeof LOGIN_IDENTIFIERS)[number];

/** lockout_threshold (D68 item 7a, PR 6d-1): off (null), or 3 to 20 failures in 15 minutes. */
export const LOGIN_POLICY_LOCKOUT_THRESHOLD = { min: 3, max: 20 } as const;
/** lockout_steps_minutes: 1 to 5 increasing steps of 1 to 60 minutes (login_policy_lockout_steps_valid). */
export const LOGIN_POLICY_LOCKOUT_STEPS = { minSteps: 1, maxSteps: 5, min: 1, max: 60 } as const;

/** Whether `steps` holds 1 to 5 whole numbers of 1 to 60, each above the one before. */
export function lockoutStepsValid(steps: readonly number[]): boolean {
  const { minSteps, maxSteps, min, max } = LOGIN_POLICY_LOCKOUT_STEPS;
  return (
    steps.length >= minSteps &&
    steps.length <= maxSteps &&
    steps.every((minutes, i) => Number.isInteger(minutes) && minutes >= min && minutes <= max && (i === 0 || minutes > steps[i - 1]!))
  );
}

/** The eight columns of tenant_login_policies this screen edits, as the app names them. */
export interface LoginPolicySettings {
  minLength: number;
  requireSymbol: boolean;
  /** null: passwords never expire (the default). */
  maxAgeDays: number | null;
  mfaRequiredFor: MfaRequiredFor;
  loginIdentifier: LoginIdentifier;
  /** null: the lockout is off. */
  lockoutThreshold: number | null;
  /** The minutes of each lock in a row; the last one repeats. */
  lockoutStepsMinutes: number[];
  /** «¿Olvidaste tu contraseña?» (D68 item 7c, PR 6d-2): on by default; off, no account of the tenant gets a link. */
  selfServiceResetEnabled: boolean;
}
