// D68 (Phase 11 PR 6e-1, decision 14 and adjustment a): the only module of the
// app that reads SUPABASE_SERVICE_ROLE_KEY, and the only call it makes with it:
// set one account's password through Auth's admin API. Auth applies its own
// floor and ends the account's sessions itself (measured on the pinned Auth).
//
// Three tests hold it to the server and to one importer:
// - `import "server-only"` below, so a client import breaks the build;
// - __tests__/static/auth-admin.test.ts: the 6e Server Action is its only
//   importer, it exports this one function and calls the admin API once;
// - scripts/check-prod-build.mjs: no client chunk names the key or this client.
//
// The caller passes an auth_uid read in the tenant's transaction
// (the reset's first transaction), never one taken from a form. The key, the
// password and Auth's error text are never logged or returned.
import "server-only";
import { createClient } from "@supabase/supabase-js";
import { supabaseServerTarget } from "@/lib/supabase/server-url";
import { newPasswordSchema, type PasswordPolicy } from "./password-policy";

/** How long Auth may take: the action's two transactions and this call stay well inside a request. */
const AUTH_ADMIN_TIMEOUT_MS = 10_000;

/**
 * - refused: Auth answered with a client error, or the password broke the policy before any call: nothing changed.
 * - unknown: no answer, or a server error: the password may have changed.
 * - not_configured: the server has no key: nothing was sent.
 */
type SetAuthPasswordResult =
  | { ok: true }
  | { ok: false; outcome: "refused" | "unknown" | "not_configured"; status: number | null };

export async function setAuthUserPassword(authUid: string, password: string, policy: PasswordPolicy): Promise<SetAuthPasswordResult> {
  if (!newPasswordSchema(policy).safeParse(password).success) return { ok: false, outcome: "refused", status: null };
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return { ok: false, outcome: "not_configured", status: null };

  const client = createClient(supabaseServerTarget().url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: {
      headers: { "X-Client-Info": "scalia-auth-admin" },
      // auth-js takes no signal for this call: the timeout goes on every request of this client.
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(AUTH_ADMIN_TIMEOUT_MS) }),
    },
  });
  try {
    const { error } = await client.auth.admin.updateUserById(authUid, { password });
    if (!error) return { ok: true };
    // A status of 0 or none: the answer never arrived (auth-js' retryable fetch error).
    const status = typeof error.status === "number" && error.status > 0 ? error.status : null;
    return { ok: false, outcome: status !== null && status < 500 ? "refused" : "unknown", status };
  } catch {
    return { ok: false, outcome: "unknown", status: null };
  }
}
