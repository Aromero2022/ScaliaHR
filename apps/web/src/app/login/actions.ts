"use server";

import { randomUUID } from "node:crypto";
import type { AuthError } from "@supabase/supabase-js";
import { cookies, headers } from "next/headers";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { COMPANY_CODE_COOKIE, TenantSlug, requestedTenant } from "@/lib/tenant/host";
import { clientIp, consumeRateLimit, limitWrite, rateLimitMessage } from "@/lib/rate-limit";
import { signInErrorMessage } from "@/lib/auth/messages";
import { auditSessionEvent } from "@/lib/auth/session-tenant";
import {
  FAILED_SIGN_IN_FLOOR_MS,
  loginBucket,
  PasswordResetRequestInput,
  passwordResetTarget,
  SignInCredentials,
  signInTarget,
} from "@/lib/auth/sign-in-identifier";
import {
  lockedCredentials,
  lockoutIpHash,
  loginLocked,
  recordLoginFailure,
  recordLoginSuccess,
  type LockNotice,
} from "@/lib/auth/sign-in-lockout";
import { takeSignInNotice, type SignInNotice } from "@/lib/auth/sign-in-notice";
import { checkSignInPassword } from "@/lib/auth/sign-in-policy";
import { enqueueEmail } from "@/lib/email";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { log, type LogContext } from "@/lib/log/logger";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";

const CompanyCode = z.string().trim().toLowerCase().pipe(z.union([z.literal(""), TenantSlug]));

/**
 * Resolves when FAILED_SIGN_IN_FLOOR_MS have passed since `startedAt`, a performance.now() reading. It
 * checks performance.now() and waits again until the time is up, because a timer may fire before
 * performance.now() reaches it (Node schedules timers on libuv's loop clock, which counts whole
 * milliseconds).
 */
async function floor(startedAt: number): Promise<void> {
  const until = startedAt + FAILED_SIGN_IN_FLOOR_MS;
  while (performance.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, Math.ceil(until - performance.now())));
  }
}

/** D68 (PR 6c): a failed attempt answers no sooner than FAILED_SIGN_IN_FLOOR_MS after its lookup began. */
async function failedAfter<T>(startedAt: number, result: T): Promise<T> {
  await floor(startedAt);
  return result;
}

/**
 * D68 (PR 6d-1): counts a refused attempt toward the lockout and, when it
 * starts a lock, warns the person by email (the login page never says it).
 * Neither changes the answer: only an existing account reaches the writes, so
 * an error here is reported in the server's log, never shown. It rejects only
 * if the reporter itself throws (signIn then keeps its answer).
 */
async function countFailure(email: string, ipHash: string, context: LogContext): Promise<void> {
  let notice: LockNotice | null;
  try {
    notice = await recordLoginFailure(email, ipHash);
  } catch (error) {
    // Fails open for the count alone: the attempt is still refused, and this line is what says so.
    reportError("auth.lockout_record_failed", error, context);
    return;
  }
  if (!notice) return;
  try {
    // The worker renders it in the tenant's locale; the address is the account's, never what was typed.
    await enqueueEmail({ template: "account_locked", tenantId: notice.tenantId, to: email, data: { lockedForMinutes: notice.minutes } });
  } catch (error) {
    // lock_notified_at is already set: the person gets no other warning for 24 h (an observation of D68).
    reportError("auth.lockout_notice_failed", error, context, { tenantId: notice.tenantId });
  }
}

/**
 * D21: on the app host the company code picks the tenant the session must
 * belong to (subdomains carry it in the host instead). Only the format is
 * checked here, so the answer never tells whether that company exists.
 */
export async function rememberCompanyCode(input: unknown): Promise<{ error?: string }> {
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = CompanyCode.safeParse(input);
  if (!parsed.success) return { error: "Código de empresa inválido" };
  const jar = await cookies();
  if (parsed.data === "") {
    jar.delete(COMPANY_CODE_COOKIE);
  } else {
    jar.set(COMPANY_CODE_COOKIE, parsed.data, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 60 * 60 * 24 * 30,
    });
  }
  return {};
}

/**
 * D28: the password sign-in runs on the server so the limiter cannot be
 * skipped by the login form. One token per attempt from the client IP and one
 * from the account (loginBucket: an email by itself, an employee number by the
 * requested tenant and the number); either one empty, or the limiter
 * unreachable, refuses the attempt before Supabase Auth sees it.
 *
 * D68 (PR 6c): the identifier is an email or an employee number. The tenant a
 * number is looked up in is the one the host or the company code names (D21),
 * never a value of the form, and the middleware still checks the token's
 * tenant afterwards. Every attempt whose lookup answers makes exactly one call
 * to Auth (signInTarget), and every refusal of the credentials in a context
 * gets the same text; a lookup that fails, or a call to Auth that throws,
 * refuses with safeError. Past the limiters, none of them answers sooner
 * than FAILED_SIGN_IN_FLOOR_MS; a malformed identifier and a limiter's
 * refusal answer at once, and neither depends on whether the account exists.
 *
 * D68 (PR 6d-1, item 7a): the lockout runs after the limiters, which it does
 * not replace (D28): a limiter's refusal is never counted. An attempt that
 * meets a lock still makes its one call to Auth, with a random password, and
 * gets the same text in the same time as a wrong password; the person learns
 * of the lock by email. A refusal of the credentials (Auth's 400) is counted,
 * unless the tenant's policy refuses the email typed, and the answer never
 * waits for the count past the floor; a sign-in resets the counts of its IP
 * and account. When whether a lock applies is unknown the attempt is refused;
 * a count or a reset that fails leaves the answer as it is, in the server's log.
 *
 * D68 (PR 6e-3, decision 7 of 2026-12-16): a sign-in after HR reset the
 * person's MFA, on an account without an address of its own, carries the
 * notice for its first page (takeSignInNotice), only when there is one.
 */
export async function signIn(input: unknown): Promise<{ error?: string; passwordChange?: true; notice?: SignInNotice }> {
  const tenant = requestedTenant((await headers()).get("host"), (await cookies()).get(COMPANY_CODE_COOKIE)?.value);
  const failed = signInErrorMessage({ status: 400 }, tenant !== null);
  const parsed = SignInCredentials.safeParse(input);
  if (!parsed.success) return { error: failed };
  const { identifier, password } = parsed.data;

  const ip = await clientIp();
  for (const [action, parts] of [
    ["login_ip", [ip]],
    ["login", loginBucket(identifier, tenant)],
  ] as const) {
    const result = await consumeRateLimit(action, parts);
    if (!result.allowed) return { error: rateLimitMessage(result) };
  }

  const startedAt = performance.now();
  const ipHash = lockoutIpHash(ip);
  let target: Awaited<ReturnType<typeof signInTarget>>;
  try {
    target = await signInTarget(identifier, password, tenant);
  } catch (error) {
    // The lookup could not answer: refused, as the limiter refuses when it cannot answer.
    return failedAfter(startedAt, { error: await safeError("auth.login_lookup_failed", error, signInErrorMessage(null)) });
  }
  let locked: boolean;
  try {
    locked = await loginLocked(target.email, ipHash);
  } catch (error) {
    // Whether a lock applies is unknown: refused the same way, under its own event.
    return failedAfter(startedAt, { error: await safeError("auth.lockout_check_failed", error, signInErrorMessage(null)) });
  }

  const { lookup, ...credentials } = target;
  let authError: AuthError | null;
  try {
    const supabase = await createClient();
    authError = (await supabase.auth.signInWithPassword(locked ? lockedCredentials(credentials.email) : credentials)).error;
  } catch (error) {
    // Auth threw instead of answering (its network, say): refused, through the floor like any other failure.
    return failedAfter(startedAt, { error: await safeError("auth.login_call_failed", error, signInErrorMessage(null)) });
  }
  if (authError) {
    const context = await requestContext();
    // The kind of identifier and what its lookup found, never its value nor the address it was looked up to.
    // A 400 is the expected failure (a wrong address or password); any other status (Auth's own limiter, Auth
    // failing) is worth a warning.
    log(
      authError.status === 400 ? "info" : "warn",
      "auth.login_failed",
      { status: authError.status, identifier: identifier.kind, lookup, locked },
      context,
    );
    // Only a refusal of the credentials counts: Auth's own limiter or an Auth failure says nothing about them.
    // An email the tenant's policy refuses (6c) can never sign in, so it is no attempt on the account: it
    // counts nowhere, as an identifier of no account.
    if (authError.status === 400 && lookup !== "email_refused") {
      // The answer waits for the count within the floor, never past it: a lock starting (its audit entry and
      // its email) must not make an existing account answer later than one that does not exist. The web is a
      // long-lived Node server (standalone), so a count that outlasts the answer still ends.
      // countFailure reports its own errors; it rejects only if the reporter itself throws, and then there is
      // nothing left to report with, while the answer must still be any wrong password's.
      const counting = countFailure(credentials.email, ipHash, context).catch(() => undefined);
      await Promise.race([counting, floor(startedAt)]);
    }
    return failedAfter(startedAt, { error: signInErrorMessage(authError, tenant !== null) });
  }

  try {
    await recordLoginSuccess(credentials.email, ipHash);
  } catch (error) {
    // The session exists already; a count left behind only ends with its window.
    reportError("auth.lockout_reset_failed", error, await requestContext(), { identifier: identifier.kind, lookup });
  }

  // D68 (PR 6b-1): with a step token (decision 17) the tenant comes from users.auth_uid.
  await auditSessionEvent("AUTH_LOGIN", "session", { identifier: identifier.kind });

  // D68 (PR 6b-2, decision 8): a password below the tenant's policy asks for a change before going on.
  // The answer says only that a change is due, never which rule or policy.
  const checked = await checkSignInPassword(password);
  if ("error" in checked) return { error: checked.error };
  const notice = await takeSignInNotice(checked.passwordChange);
  return { ...(checked.passwordChange ? { passwordChange: true as const } : {}), ...(notice ? { notice } : {}) };
}

/**
 * D68 (Phase 11 PR 6d-2, decision 16 as amended): «Olvidé mi contraseña». The
 * identifier is the sign-in's (an email, or an employee number within the
 * tenant the host or the company code names, D21), under the tenant's policy
 * (6c). Its own limiters, per client IP and per account as the sign-in names
 * it (loginBucket), both fail closed (D28). Past them the answer is always
 * `sent`, no sooner than FAILED_SIGN_IN_FLOOR_MS after the lookup began:
 * whether the account exists, is locked, may not get a link, or the lookup or
 * the queue failed (then only the server's log says so, with the request id).
 * The job names the account and the request, never the address typed or a
 * link: the worker sends the link to the account's own address (decision 16,
 * amended). Nothing is written here, so there is no audit entry; the reset is
 * audited when it is completed (PASSWORD_RESET_COMPLETED).
 */
export async function requestPasswordReset(input: unknown): Promise<{ sent?: true; error?: string }> {
  const tenant = requestedTenant((await headers()).get("host"), (await cookies()).get(COMPANY_CODE_COOKIE)?.value);
  const parsed = PasswordResetRequestInput.safeParse(input);
  if (!parsed.success) return { error: messages.passwordReset.invalidInput };
  const { identifier } = parsed.data;

  const ip = await clientIp();
  for (const [action, parts] of [
    ["password_reset_ip", [ip]],
    ["password_reset", loginBucket(identifier, tenant)],
  ] as const) {
    const result = await consumeRateLimit(action, parts);
    if (!result.allowed) return { error: rateLimitMessage(result) };
  }

  const startedAt = performance.now();
  // The middleware sets the request id; without one the job still carries an id the logs share.
  const requested = await requestContext();
  const context = { ...requested, requestId: requested.requestId ?? randomUUID() };
  const queueing = (async () => {
    try {
      const target = await passwordResetTarget(identifier, tenant);
      if (target) {
        await enqueueEmail({
          template: "password_reset_request",
          tenantId: target.tenantId,
          userId: target.userId,
          requestId: context.requestId,
          requestedAt: new Date().toISOString(),
        });
      }
      // The kind of identifier and whether a request was queued, never its value nor the account.
      log("info", "auth.password_reset_requested", { identifier: identifier.kind, queued: target !== null }, context);
    } catch (error) {
      reportError("auth.password_reset_request_failed", error, context, { identifier: identifier.kind });
    }
    // reportError rejects only if the reporter itself throws; the answer is still `sent`.
  })().catch(() => undefined);
  // The user's condition 3: the lookup and the queue wait within the floor, never past it, as signIn's count
  // does. A cold queue or a slow pool must not make an existing account answer later than one that does not
  // exist; what outlasts the answer still ends (the web is a long-lived Node server, standalone).
  await Promise.race([queueing, floor(startedAt)]);
  return failedAfter(startedAt, { sent: true });
}
