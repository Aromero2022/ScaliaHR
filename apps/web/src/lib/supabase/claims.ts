import { cache } from "react";
import { createClient } from "./server";
import { aalFromClaims, appRoleFromClaims, isMfaStepToken, mfaStepFor } from "@/lib/auth/mfa-policy";

export type SessionClaims = {
  userId: string;
  email: string;
  tenantId: string | null;
  appRole: string | null;
  aal: "aal1" | "aal2";
  /** D68 (item 4's amendment of D21): a token that must still take the MFA step (isMfaStepToken). */
  mfaStep: boolean;
  /** The token's exp, in seconds since the epoch (D67: SessionKeeper's schedule). */
  expiresAt: number;
};

// Reads the verified JWT: tenant_id and app_role are written at the claim
// root by custom_access_token_hook, aal by Supabase Auth. React's cache()
// makes it one verification per request (layout, page and actions share it, D35).
export const getClaims = cache(readClaims);

async function readClaims(): Promise<SessionClaims | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.auth.getClaims();
  const claims = data?.claims;

  if (error || !claims?.sub) return null;

  return {
    userId: claims.sub,
    email: claims.email ?? "",
    tenantId: typeof claims.tenant_id === "string" ? claims.tenant_id : null,
    appRole: appRoleFromClaims(claims),
    aal: aalFromClaims(claims),
    mfaStep: isMfaStepToken(claims),
    expiresAt: claims.exp,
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
