// D68 (Phase 11 PR 6b-3 and 6c, items 4 to 6): the values «Contraseña e inicio de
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

/** The five columns of tenant_login_policies this screen edits, as the app names them. */
export interface LoginPolicySettings {
  minLength: number;
  requireSymbol: boolean;
  /** null: passwords never expire (the default). */
  maxAgeDays: number | null;
  mfaRequiredFor: MfaRequiredFor;
  loginIdentifier: LoginIdentifier;
}
