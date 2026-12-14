"use server";

import type { AuthError } from "@supabase/supabase-js";
import { cookies, headers } from "next/headers";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { COMPANY_CODE_COOKIE, TenantSlug, requestedTenant } from "@/lib/tenant/host";
import { clientIp, consumeRateLimit, limitWrite, rateLimitMessage } from "@/lib/rate-limit";
import { signInErrorMessage } from "@/lib/auth/messages";
import { auditSessionEvent } from "@/lib/auth/session-tenant";
import { FAILED_SIGN_IN_FLOOR_MS, loginBucket, SignInCredentials, signInTarget } from "@/lib/auth/sign-in-identifier";
import { checkSignInPassword } from "@/lib/auth/sign-in-policy";
import { safeError } from "@/lib/errors/safe-error";
import { log } from "@/lib/log/logger";
import { requestContext } from "@/lib/log/request-context";

const CompanyCode = z.string().trim().toLowerCase().pipe(z.union([z.literal(""), TenantSlug]));

/** D68 (PR 6c): a failed attempt answers no sooner than FAILED_SIGN_IN_FLOOR_MS after its lookup began. */
async function failedAfter<T>(startedAt: number, result: T): Promise<T> {
  const wait = startedAt + FAILED_SIGN_IN_FLOOR_MS - performance.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  return result;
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
 */
export async function signIn(input: unknown): Promise<{ error?: string; passwordChange?: true }> {
  const tenant = requestedTenant((await headers()).get("host"), (await cookies()).get(COMPANY_CODE_COOKIE)?.value);
  const failed = signInErrorMessage({ status: 400 }, tenant !== null);
  const parsed = SignInCredentials.safeParse(input);
  if (!parsed.success) return { error: failed };
  const { identifier, password } = parsed.data;

  for (const [action, parts] of [
    ["login_ip", [await clientIp()]],
    ["login", loginBucket(identifier, tenant)],
  ] as const) {
    const result = await consumeRateLimit(action, parts);
    if (!result.allowed) return { error: rateLimitMessage(result) };
  }

  const startedAt = performance.now();
  let target: Awaited<ReturnType<typeof signInTarget>>;
  try {
    target = await signInTarget(identifier, password, tenant);
  } catch (error) {
    // The lookup could not answer: refused, as the limiter refuses when it cannot answer.
    return failedAfter(startedAt, { error: await safeError("auth.login_lookup_failed", error, signInErrorMessage(null)) });
  }

  const { lookup, ...credentials } = target;
  let authError: AuthError | null;
  try {
    const supabase = await createClient();
    authError = (await supabase.auth.signInWithPassword(credentials)).error;
  } catch (error) {
    // Auth threw instead of answering (its network, say): refused, through the floor like any other failure.
    return failedAfter(startedAt, { error: await safeError("auth.login_call_failed", error, signInErrorMessage(null)) });
  }
  if (authError) {
    // The kind of identifier and what its lookup found, never its value nor the address it was looked up to.
    // A 400 is the expected failure (a wrong address or password); any other status (Auth's own limiter, Auth
    // failing) is worth a warning.
    log(
      authError.status === 400 ? "info" : "warn",
      "auth.login_failed",
      { status: authError.status, identifier: identifier.kind, lookup },
      await requestContext(),
    );
    return failedAfter(startedAt, { error: signInErrorMessage(authError, tenant !== null) });
  }

  // D68 (PR 6b-1): with a step token (decision 17) the tenant comes from users.auth_uid.
  await auditSessionEvent("AUTH_LOGIN", "session", { identifier: identifier.kind });

  // D68 (PR 6b-2, decision 8): a password below the tenant's policy asks for a change before going on.
  // The answer says only that a change is due, never which rule or policy.
  const checked = await checkSignInPassword(password);
  if ("error" in checked) return { error: checked.error };
  return checked.passwordChange ? { passwordChange: true } : {};
}
