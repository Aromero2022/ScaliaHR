// MFA policy shared by the middleware and server components. Pure functions:
// the inputs are the verified JWT claims, never user.app_metadata, because the
// custom access token hook writes tenant_id, app_role, rbp_admin and mfa_all at
// the claim root.

// D63 (G4): AAL2 everywhere is for whoever holds an administrator-category
// RBP permission, which the hook writes as rbp_admin. These app_roles only
// decide for a token issued before the hook wrote it (jwt_expiry is 900 s).
export const MFA_REQUIRED_ROLES = ["owner", "hr_admin"] as const;
export const AAL2_PATHS = ["/admin-center"] as const;
export const MFA_PATHS = ["/mfa/enroll", "/mfa/verify"] as const;

type Claims = Record<string, unknown> | null | undefined;

function matchesPath(pathname: string, base: string): boolean {
  return pathname === base || pathname.startsWith(`${base}/`);
}

export function isMfaPath(pathname: string): boolean {
  return MFA_PATHS.some((p) => matchesPath(pathname, p));
}

/** app_role as written by custom_access_token_hook (claim root). */
export function appRoleFromClaims(claims: Claims): string | null {
  const role = claims?.app_role;
  return typeof role === "string" && role !== "" ? role : null;
}

/**
 * Whether the person holds an administrator-category RBP permission (D63, G4),
 * as written by custom_access_token_hook, which always writes a boolean. Any
 * other value (a token issued before the hook wrote the claim) falls back to
 * the app_role, as before D63, until the token is refreshed (jwt_expiry, 900 s).
 * The claim follows RBP, not app_role: an owner without an administrator
 * permission gets false and is asked AAL2 only on AAL2_PATHS (G4). A grant or
 * revocation reaches the claim at the next token.
 */
export function rbpAdminFromClaims(claims: Claims): boolean {
  const rbpAdmin = claims?.rbp_admin;
  if (typeof rbpAdmin === "boolean") return rbpAdmin;
  const role = appRoleFromClaims(claims);
  return role !== null && (MFA_REQUIRED_ROLES as readonly string[]).includes(role);
}

export function aalFromClaims(claims: Claims): "aal1" | "aal2" {
  return claims?.aal === "aal2" ? "aal2" : "aal1";
}

/**
 * D68 (item 5): the tenant requires MFA of everyone, as written by
 * custom_access_token_hook. Only the boolean true counts: a token issued
 * before the hook wrote the claim asks no more than before.
 */
export function mfaAllFromClaims(claims: Claims): boolean {
  return claims?.mfa_all === true;
}

/** AAL2 everywhere: an administrator permission (D63, G4) or the tenant's MFA for everyone (D68, item 5). */
export function mfaRequiredFromClaims(claims: Claims): boolean {
  return rbpAdminFromClaims(claims) || mfaAllFromClaims(claims);
}

/**
 * D68 (item 4's amendment of D21, decision 17): a token below AAL2 of someone
 * AAL2 is required of everywhere. The hook writes no tenant_id in it, so it
 * skips the tenant lookup and reaches only the MFA step and sign-out, on any host.
 */
export function isMfaStepToken(claims: Claims): boolean {
  return mfaRequiredFromClaims(claims) && aalFromClaims(claims) !== "aal2";
}

/**
 * D68 (Phase 11 PR 6b-2, item 4): the required change of password, its own
 * route outside (protected). The hook writes password_change_required, always a
 * boolean, and no tenant_id while it is true. Only the boolean true counts: a
 * token issued before the hook wrote the claim asks nothing more.
 */
export const PASSWORD_CHANGE_PATH = "/password-change";

export function passwordChangeRequiredFromClaims(claims: Claims): boolean {
  return claims?.password_change_required === true;
}

/**
 * D68 (Phase 11 PR 6d-2): the required change comes from a reset link (the
 * session began with it and no password was set in it yet). The hook writes
 * password_reset with password_change_required; the change then asks for no
 * current password. Only the boolean true counts.
 */
export function passwordResetFromClaims(claims: Claims): boolean {
  return passwordChangeRequiredFromClaims(claims) && claims?.password_reset === true;
}

/**
 * Where a token with a required change may go besides the public paths: the
 * change itself and the MFA step (Auth asks AAL2 to change the password of an
 * account with a verified factor). Every other path redirects to the change.
 */
export function isPasswordChangeStepPath(pathname: string): boolean {
  return matchesPath(pathname, PASSWORD_CHANGE_PATH) || isMfaPath(pathname);
}

/** Whoever AAL2 is required of everywhere (mfaRequiredFromClaims) needs it on every path; anyone needs it on AAL2_PATHS. */
export function requiresAal2(pathname: string, mfaRequired: boolean): boolean {
  if (isMfaPath(pathname)) return false;
  if (mfaRequired) return true;
  return AAL2_PATHS.some((p) => matchesPath(pathname, p));
}

/**
 * Where to send a session that is below AAL2: users with a verified factor
 * (nextLevel aal2) verify it; users without one enroll first.
 */
export function mfaStepFor(nextLevel: string | null | undefined): "/mfa/verify" | "/mfa/enroll" {
  return nextLevel === "aal2" ? "/mfa/verify" : "/mfa/enroll";
}

/** What Auth says of the session's level (getAuthenticatorAssuranceLevel), as signInLanding reads it. */
export interface AssuranceLevels {
  currentLevel: string | null;
  nextLevel: string | null;
}

/**
 * D68 (Phase 11 PR 6e-3): the first page a sign-in loads, where the middleware
 * and the change's page send it: the MFA step for a step token
 * (isMfaStepToken), else, with a required change, the change, whose page first
 * verifies a factor the account has (password-change-page.ts); else
 * /dashboard. A notice for that first page (D70) is left for this pathname,
 * the only page that says it. `levels` null (Auth did not answer) reads as no
 * verified factor.
 */
export function signInLanding(mfaStep: boolean, passwordChange: boolean, levels: AssuranceLevels | null): string {
  if (mfaStep) return mfaStepFor(levels?.nextLevel);
  if (!passwordChange) return "/dashboard";
  return levels?.nextLevel === "aal2" && levels.currentLevel !== "aal2" ? "/mfa/verify" : PASSWORD_CHANGE_PATH;
}
