// D68 (Phase 11 PR 6b-1, items 4 and 5, decision 17): the person's own tenant
// when the token carries none. A token below AAL2 for someone who must have AAL2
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
import { log } from "@/lib/log/logger";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";
import { auditContext, type Tx } from "@/lib/rbp/session-write";
import { getClaims, type SessionClaims } from "@/lib/supabase/claims";
import { TenantSlug } from "@/lib/tenant/host";

/** tenantId and personId are public.tenants.id and public.users.id (not the auth uid). */
export type AccountTenant = { tenantId: string; personId: string; suspended: boolean };

type Row = { tenant_id: string; user_id: string; tenant_suspended: boolean };

/**
 * The tenant of the verified session's account, or null without an active
 * person and membership. Throws when the lookup fails: each caller decides
 * (D45). Not exported: its only argument is the uid of a verified token.
 */
const accountTenant = cache(async (authUid: string): Promise<AccountTenant | null> => {
  const claims = JSON.stringify({ sub: authUid, role: "authenticated" });
  const rows = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${claims}, true)`;
    return tx.$queryRaw<Row[]>`SELECT tenant_id::text, user_id::text, tenant_suspended FROM public.session_account_tenant()`;
  });
  const row = rows[0];
  return row ? { tenantId: row.tenant_id, personId: row.user_id, suspended: row.tenant_suspended } : null;
});

/**
 * D68 (item 4's amendment of D21): the step routes refuse a suspended tenant
 * themselves, because the middleware lets a step token skip the tenant lookup:
 * a token that must take the MFA step, or (PR 6b-2) one with a required change
 * of password. False for any other token. True for a step token whose tenant is
 * suspended, whose account no longer has an active person and membership, or
 * whose lookup failed (D45: fail closed, logged with the request id).
 */
export async function stepTenantRefused(claims: SessionClaims): Promise<boolean> {
  if (!claims.mfaStep && !claims.passwordChange) return false;
  try {
    const account = await accountTenant(claims.userId);
    return account === null || account.suspended;
  } catch (error) {
    reportError("auth.step_tenant_lookup", error, await requestContext());
    return true;
  }
}

/**
 * D68 (PR 6b-2): the verified session's own account, for the paths that write
 * about it (the change of password and the check at sign-in). Null without an
 * active person and membership; throws when the lookup fails (D45).
 */
export async function sessionAccount(claims: SessionClaims): Promise<AccountTenant | null> {
  return accountTenant(claims.userId);
}

/**
 * D68 (PR 6d-2, D21): whether a session Auth has just begun from a reset link
 * (verifyOtp's user, so a verified uid) may go on on this request's host: its
 * account is active, its tenant is not suspended and, when the host or the
 * company code names a tenant, it is the account's. The slug is compared
 * under RLS as the account's tenant (tenants shows each session only its own).
 * Throws when a lookup fails: the caller refuses (D45).
 */
export async function recoveryTenantAllowed(authUid: string, requested: string | null): Promise<boolean> {
  const account = await accountTenant(authUid);
  if (!account || account.suspended) return false;
  if (requested === null) return true;
  if (!TenantSlug.safeParse(requested).success) return false;
  const scoped = JSON.stringify({ sub: authUid, tenant_id: account.tenantId, role: "authenticated" });
  const rows = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${scoped}, true)`;
    return tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM public.tenants WHERE slug = ${requested}`;
  });
  return rows.length === 1 && rows[0].id === account.tenantId;
}

/**
 * D68 (PR 6b-2): a prisma_app transaction whose claims are the session's
 * account in its own tenant, whatever tenant_id the token carries (none while a
 * step is pending). The functions of 20261224000100 and write_audit_log() take
 * the account, the tenant and the actor from these claims, never from an
 * argument, so a write and its audit entry go in one transaction.
 */
export async function inAccountScope<T>(claims: SessionClaims, account: AccountTenant, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const scoped = JSON.stringify({ sub: claims.userId, tenant_id: account.tenantId, role: "authenticated" });
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${scoped}, true)`;
    return fn(tx);
  });
}

/**
 * The tenant whose limits and buckets apply to the caller (D28): the token's,
 * else the account's while it is not suspended. Null when there is none, or when
 * the lookup failed (logged): the caller's bucket is then still their own, under
 * no tenant. verifyMfa asks stepTenantRefused first, which refuses a step token
 * whose lookup failed (the failure is cached for the request), so its bucket
 * never moves to the user-only key that way.
 */
export async function callerTenantId(claims: SessionClaims): Promise<string | null> {
  if (claims.tenantId) return claims.tenantId;
  try {
    const account = await accountTenant(claims.userId);
    return account && !account.suspended ? account.tenantId : null;
  } catch (error) {
    reportError("auth.caller_tenant_lookup", error, await requestContext(), { userId: claims.userId });
    return null;
  }
}

/** The audit actions about the person's own session that auditSessionEvent writes. */
export type SessionAuditAction = "AUTH_LOGIN" | "MFA_ENROLL" | "MFA_ENROLL_FAILED" | "MFA_VERIFY" | "MFA_VERIFY_FAILED";
/** The audited entity: the sign-in's session or the MFA factor. */
export type SessionAuditEntity = "session" | "mfa_factor";

/**
 * An audit entry about the person's own session: the sign-in and the MFA step.
 * With a tenant in the token it is written as before, with the person's own
 * client. Without one (a step token, or any token the hook gave no tenant) it
 * looks the account up and writes through prisma_app for the account's tenant.
 * It writes nothing when that tenant is suspended (as before) or when there is
 * no active account (logged as audit.no_account). A failure is logged with the
 * request id and does not stop the sign-in (D45). `details` goes in the entry's
 * diff: the sign-in's kind of identifier (D68, PR 6c), never its value.
 */
export async function auditSessionEvent(
  action: SessionAuditAction,
  entity: SessionAuditEntity,
  details: Record<string, string> | null = null,
): Promise<void> {
  const claims = await getClaims();
  if (!claims) return;

  if (claims.tenantId) {
    // D45: without the employee row there is no actor to audit; a failed read is
    // already logged with the request id by getCurrentUser.
    const { user: bizUser } = await currentUserOrError();
    if (!bizUser) return;
    await writeAuditLog({ tenantId: claims.tenantId, actorId: bizUser.id, action, entity, ...(details ? { diff: details } : {}) });
    return;
  }

  try {
    const account = await accountTenant(claims.userId);
    if (!account) {
      log("warn", "audit.no_account", { action, userId: claims.userId }, await requestContext());
      return;
    }
    if (account.suspended) return;
    const { ip, userAgent } = await auditContext();
    const scoped = JSON.stringify({ sub: claims.userId, tenant_id: account.tenantId, role: "authenticated" });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${scoped}, true)`;
      // The tenant and the actor are NULL: write_audit_log takes both from the claims, never from its caller.
      await tx.$queryRaw`
        SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, ${entity}, NULL::text,
          ${details === null ? null : JSON.stringify(details)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
    });
  } catch (error) {
    reportError("audit.write_failed", error, await requestContext(), { action });
  }
}
