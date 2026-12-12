"use server";

import { z } from "zod";
import { getClaims } from "@/lib/supabase/claims";
import { createClient } from "@/lib/supabase/server";
import { consumeRateLimit, limitWrite, rateLimitMessage } from "@/lib/rate-limit";
import { mfaErrorMessage } from "@/lib/auth/messages";
import { auditSessionEvent, callerTenantId, stepTenantRefused } from "@/lib/auth/session-tenant";

const MfaCode = z.object({
  // D46: guid like every id; Supabase Auth's factor ids are v4 and still pass.
  factorId: z.guid(),
  code: z.string().regex(/^\d{6}$/),
});

/**
 * D28: the TOTP check runs on the server behind the mfa_verify bucket (one
 * per user in their tenant), fail-closed, and audits success and failure here
 * instead of trusting the page to report them.
 */
export async function verifyMfa(input: unknown): Promise<{ error?: string }> {
  const parsed = MfaCode.safeParse(input);
  if (!parsed.success) return { error: mfaErrorMessage({ status: 400 }) };

  const claims = await getClaims();
  if (!claims) return { error: mfaErrorMessage(null) };
  // D68 (item 4's amendment of D21): the step refuses a suspended tenant, as its page does.
  if (await stepTenantRefused(claims)) return { error: mfaErrorMessage(null) };

  const limited = await consumeRateLimit("mfa_verify", [(await callerTenantId(claims)) ?? "", claims.userId]);
  if (!limited.allowed) return { error: rateLimitMessage(limited) };

  const supabase = await createClient();
  const { error } = await supabase.auth.mfa.challengeAndVerify(parsed.data);
  if (error) {
    await auditSessionEvent("MFA_VERIFY_FAILED", "mfa_factor");
    return { error: mfaErrorMessage(error) };
  }

  await auditSessionEvent("MFA_VERIFY", "mfa_factor");
  return {};
}

// D68 (PR 6b-1): with a step token (decision 17) the tenant comes from users.auth_uid.
export async function logMfaEnroll(): Promise<void> {
  if (await limitWrite()) return;
  await auditSessionEvent("MFA_ENROLL", "mfa_factor");
}

export async function logMfaEnrollFailed(): Promise<void> {
  if (await limitWrite()) return;
  await auditSessionEvent("MFA_ENROLL_FAILED", "mfa_factor");
}
