// D68 (Phase 11 PR 6b-1, items 4 and 5, decision 17): the person's own tenant
// when the token carries none. A token below AAL2 of someone AAL2 is required of
// everywhere has no tenant_id, so the server paths that took the tenant from the
// token get it from public.session_account_tenant() instead: through
// users.auth_uid, unique in the instance (D13), and only with an active
// membership. The function reads auth.uid() from the claims set here from the
// verified token (getClaims), never from an argument; EXECUTE is prisma_app's only.
import "server-only";
import { cache } from "react";
import { prisma } from "@/lib/db/tenant-client";
import { writeAuditLog } from "@/lib/audit/log";
import { currentUserOrError } from "@/lib/auth/current-user";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";
import { auditContext } from "@/lib/rbp/session-write";
import { getClaims, type SessionClaims } from "@/lib/supabase/claims";

export type AccountTenant = { tenantId: string; personId: string; suspended: boolean };

type Row = { tenant_id: string; user_id: string; tenant_suspended: boolean };

/** The account's tenant, or null without an active account. Throws when the lookup fails: each caller decides (D45). */
export const accountTenant = cache(async (authUid: string): Promise<AccountTenant | null> => {
  const claims = JSON.stringify({ sub: authUid, role: "authenticated" });
  const rows = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${claims}, true)`;
    return tx.$queryRaw<Row[]>`SELECT tenant_id::text, user_id::text, tenant_suspended FROM public.session_account_tenant()`;
  });
  const row = rows[0];
  return row ? { tenantId: row.tenant_id, personId: row.user_id, suspended: row.tenant_suspended } : null;
});

/**
 * D68 (item 4's amendment of D21): the MFA step refuses a suspended tenant
 * itself, because the middleware lets a step token skip the tenant lookup.
 * A failed lookup refuses too (D45: fail closed, logged with the request id).
 */
export async function stepTenantRefused(claims: SessionClaims): Promise<boolean> {
  if (!claims.mfaStep) return false;
  try {
    return (await accountTenant(claims.userId))?.suspended ?? false;
  } catch (error) {
    reportError("auth.step_tenant_lookup", error, await requestContext());
    return true;
  }
}

/**
 * The tenant whose limits and buckets apply to the caller (D28): the token's,
 * else the account's while it is not suspended. Null when there is none, or when
 * the lookup failed (logged): the caller's bucket is then still their own.
 */
export async function callerTenantId(claims: SessionClaims): Promise<string | null> {
  if (claims.tenantId) return claims.tenantId;
  try {
    const account = await accountTenant(claims.userId);
    return account && !account.suspended ? account.tenantId : null;
  } catch (error) {
    reportError("auth.caller_tenant_lookup", error, await requestContext());
    return null;
  }
}

export type SessionAuditAction = "AUTH_LOGIN" | "MFA_ENROLL" | "MFA_ENROLL_FAILED" | "MFA_VERIFY" | "MFA_VERIFY_FAILED";

/**
 * An audit entry about the person's own session: the sign-in and the MFA step.
 * With a tenant in the token it is written as before, with the person's own
 * client. Without one (a step token) it is written through prisma_app for the
 * account's tenant, and not for a suspended tenant, as before. A failure is
 * logged with the request id and does not stop the sign-in (D45).
 */
export async function auditSessionEvent(action: SessionAuditAction, entity: "session" | "mfa_factor"): Promise<void> {
  const claims = await getClaims();
  if (!claims) return;

  if (claims.tenantId) {
    // D45: without the employee row there is no actor to audit; a failed read is
    // already logged with the request id by getCurrentUser.
    const { user: bizUser } = await currentUserOrError();
    if (!bizUser) return;
    await writeAuditLog({ tenantId: claims.tenantId, actorId: bizUser.id, action, entity });
    return;
  }

  try {
    const account = await accountTenant(claims.userId);
    if (!account || account.suspended) return;
    const { ip, userAgent } = await auditContext();
    const scoped = JSON.stringify({ sub: claims.userId, tenant_id: account.tenantId, role: "authenticated" });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${scoped}, true)`;
      // The tenant and the actor are NULL: write_audit_log takes both from the claims, never from its caller.
      await tx.$queryRaw`
        SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, ${entity}, NULL::text, NULL::jsonb,
          ${ip}::inet, ${userAgent}::text)::text AS id`;
    });
  } catch (error) {
    reportError("audit.write_failed", error, await requestContext(), { action });
  }
}
