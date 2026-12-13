import { cache } from "react";
import { createClient } from "./server";
import { aalFromClaims, appRoleFromClaims, isMfaStepToken, mfaStepFor } from "@/lib/auth/mfa-policy";

type ClaimsBase = {
  userId: string;
  email: string;
  appRole: string | null;
  /** The token's exp, in seconds since the epoch (D67: SessionKeeper's schedule). */
  expiresAt: number;
};

/**
 * The verified session; in the app only readClaims builds it. D68 (item 4's
 * amendment of D21, decision 17): a step token (isMfaStepToken: AAL2 is
 * required of the person and the token is below it) is always AAL1 and never
 * has a tenant here, whatever tenant_id it carries. Any other token keeps the
 * hook's tenant_id, which is an empty string when the hook resolved no tenant:
 * callers test tenantId for truthiness, never against null alone.
 */
export type SessionClaims = ClaimsBase &
  ({ mfaStep: true; aal: "aal1"; tenantId: null } | { mfaStep: false; aal: "aal1" | "aal2"; tenantId: string | null });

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
  };
  if (isMfaStepToken(claims)) return { ...base, mfaStep: true, aal: "aal1", tenantId: null };
  return {
    ...base,
    mfaStep: false,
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
    return redirect(`${mfaStepFor(data?.nextLevel)}?next=${encodeURIComponent(next)}`) as never;
  }

  return claims;
}
