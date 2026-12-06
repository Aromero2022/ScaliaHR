// MFA policy shared by the middleware and server components. Pure functions:
// the inputs are the verified JWT claims, never user.app_metadata, because the
// custom access token hook writes tenant_id, app_role and rbp_admin at the
// claim root.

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

/** Holders of an administrator permission need AAL2 everywhere; anyone needs it on AAL2_PATHS. */
export function requiresAal2(pathname: string, rbpAdmin: boolean): boolean {
  if (isMfaPath(pathname)) return false;
  if (rbpAdmin) return true;
  return AAL2_PATHS.some((p) => matchesPath(pathname, p));
}

/**
 * Where to send a session that is below AAL2: users with a verified factor
 * (nextLevel aal2) verify it; users without one enroll first.
 */
export function mfaStepFor(nextLevel: string | null | undefined): "/mfa/verify" | "/mfa/enroll" {
  return nextLevel === "aal2" ? "/mfa/verify" : "/mfa/enroll";
}

/** Only same-origin absolute paths are accepted as post-MFA destinations. */
export function safeNextPath(next: string | null | undefined, fallback = "/dashboard"): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return fallback;
  return isMfaPath(next) ? fallback : next;
}
