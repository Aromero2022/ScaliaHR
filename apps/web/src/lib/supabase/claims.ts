import { cache } from "react";
import { createClient } from "./server";
import {
  aalFromClaims,
  appRoleFromClaims,
  isMfaStepToken,
  mfaStepFor,
  passwordChangeRequiredFromClaims,
  passwordResetFromClaims,
} from "@/lib/auth/mfa-policy";
import { safeNextPath } from "@/lib/auth/next-path";

type ClaimsBase = {
  userId: string;
  email: string;
  appRole: string | null;
  /** The token's exp, in seconds since the epoch (D67: SessionKeeper's schedule). */
  expiresAt: number;
  /** Auth's session id (D68, PR 6d-2: a reset is completed only from the session its link began). */
  sessionId?: string;
};

/**
 * The verified session; in the app only readClaims builds it. D68 (item 4's
 * amendment of D21, decision 17): a step token (isMfaStepToken: AAL2 is
 * required of the person and the token is below it) is always AAL1 and never
 * has a tenant here, whatever tenant_id it carries. Nor does a token with a
 * required change of password (passwordChange, PR 6b-2), at either level;
 * passwordReset (PR 6d-2) says that change comes from a reset link. Any
 * other token keeps the hook's tenant_id, which is an empty string when the
 * hook resolved no tenant: callers test tenantId for truthiness, never against
 * null alone.
 */
export type SessionClaims = ClaimsBase &
  (
    | { mfaStep: true; passwordChange: boolean; aal: "aal1"; tenantId: null }
    | { mfaStep: false; passwordChange: true; passwordReset?: boolean; aal: "aal1" | "aal2"; tenantId: null }
    | { mfaStep: false; passwordChange: false; aal: "aal1" | "aal2"; tenantId: string | null }
  );

// Reads the verified JWT: tenant_id and app_role are written at the claim
// root by custom_access_token_hook, aal by Supabase Auth. React's cache()
// makes it one verification per request (layout, page and actions share it, D35).
export const getClaims = cache(readClaims);

async function readClaims(): Promise<SessionClaims | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getClaims();
  const claims = data?.claims;

  if (error || !claims?.sub) return null;

  const base: ClaimsBase = {
    userId: claims.sub,
    email: claims.email ?? "",
    appRole: appRoleFromClaims(claims),
    expiresAt: claims.exp,
    ...(typeof claims.session_id === "string" && claims.session_id !== "" ? { sessionId: claims.session_id } : {}),
  };
  const passwordChange = passwordChangeRequiredFromClaims(claims);
  if (isMfaStepToken(claims)) return { ...base, mfaStep: true, passwordChange, aal: "aal1", tenantId: null };
  if (passwordChange) {
    return { ...base, mfaStep: false, passwordChange: true, passwordReset: passwordResetFromClaims(claims), aal: aalFromClaims(claims), tenantId: null };
  }
  return {
    ...base,
    mfaStep: false,
    passwordChange: false,
    aal: aalFromClaims(claims),
    tenantId: typeof claims.tenant_id === "string" ? claims.tenant_id : null,
  };
}

/** Seconds the session's token has left, by this server's clock; 0 once expired. */
export function tokenSecondsLeft(claims: SessionClaims): number {
  return Math.max(0, claims.expiresAt - Math.floor(Date.now() / 1000));
}

export async function requireAuth(): Promise<SessionClaims> {
  const claims = await getClaims();
  if (!claims) {
    const { redirect } = await import("next/navigation");
    return redirect("/login") as never;
  }
  return claims;
}

// Page-level guard for AAL2 routes, independent of the middleware.
export async function requireAal2(next: string): Promise<SessionClaims> {
  const claims = await requireAuth();

  if (claims.aal !== "aal2") {
    const supabase = await createClient();
    const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    const { redirect } = await import("next/navigation");
    return redirect(`${mfaStepFor(data?.nextLevel)}?next=${encodeURIComponent(safeNextPath(next))}`) as never;
  }

  return claims;
}
