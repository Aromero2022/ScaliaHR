import { stringFromBase64URL } from "@supabase/ssr";
import type { Session, SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

/** The header Next.js's client router puts on every Server Action it sends. */
export const NEXT_ACTION_HEADER = "next-action";

/**
 * D67: a Server Action uses the stored session as it is while its token has at least this many
 * seconds left; below that, auth-js renews it as before. It is checked on every read of the
 * session, so a long action (the CSV import) never sends a token that expires on the way.
 */
export const ACTION_TOKEN_MIN_SECONDS = 10;

// What auth-js itself requires of a stored session (its _isValidSession), and the token's exp.
const StoredSession = z.looseObject({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_at: z.number(),
});
const TokenPayload = z.looseObject({ exp: z.number() });

type LoadSession = () => Promise<{ data: { session: Session | null }; error: unknown }>;

/**
 * What D67 reaches inside auth-js's GoTrueClient (2.120): __loadSession, the one method every
 * session read goes through (getSession, getUser, getClaims, the MFA level, the Data API's token
 * and the INITIAL_SESSION event) and the only place the early renewal is decided; and the storage
 * it reads. __loadSession is private: the contract tests in __tests__/auth/action-session.test.ts pin it.
 */
type GoTrueInternals = {
  __loadSession: LoadSession;
  storage: { getItem(key: string): Promise<string | null> | string | null };
  storageKey: string;
};

/** True for a request the client router sent to run a Server Action. */
export function isServerActionRequest(headers: Pick<Headers, "get">): boolean {
  return headers.get(NEXT_ACTION_HEADER) !== null;
}

/** The token's exp, read without verifying it: getClaims(), Auth and PostgREST verify it. Null if it is not a JWT. */
function tokenExp(token: string): number | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const parsed = TokenPayload.safeParse(JSON.parse(stringFromBase64URL(payload)));
    return parsed.success ? parsed.data.exp : null;
  } catch {
    // Not a JWT: nothing to keep, auth-js's own path decides (and getClaims() refuses it).
    return null;
  }
}

/**
 * The stored session (what @supabase/ssr's storage returns: a JSON string or an object) when its
 * token is still valid for ACTION_TOKEN_MIN_SECONDS or more, by the earlier of the session's
 * expires_at and the token's own exp. Null otherwise: auth-js's own path then reads it.
 */
export function sessionToKeep(stored: unknown, nowMs: number): Session | null {
  let value = stored;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      // Unreadable: auth-js's own path reads it and discards it.
      return null;
    }
  }
  const parsed = StoredSession.safeParse(value);
  if (!parsed.success) return null;
  const exp = tokenExp(parsed.data.access_token);
  if (exp === null) return null;
  const secondsLeft = Math.min(parsed.data.expires_at, exp) - nowMs / 1000;
  // The other fields of Session (user, token_type, expires_in) are the stored ones, as auth-js returns them.
  return secondsLeft >= ACTION_TOKEN_MIN_SECONDS ? (parsed.data as unknown as Session) : null;
}

/**
 * D67 (Phase 11 PR 5i): in a Server Action, this client neither renews nor writes the session
 * while its token is still valid. auth-js renews a session whose token is within 90 s of expiring
 * on every read, and a renewal in an action writes its cookie: Next.js 15.5 then paints the route
 * again in the action's answer, and the React it ships can leave the form's transition pending
 * for good (facebook/react#36134; D66, «Implementation (Phase 11 PR 5h)»).
 *
 * Every read serves the stored session while its token has ACTION_TOKEN_MIN_SECONDS left, and
 * otherwise runs auth-js's own read, which renews as before. Nothing is accepted that auth-js
 * would refuse: it returns the same stored session outside the window, and the token is still
 * verified (getClaims() checks its signature and exp, Auth checks it in getUser(), PostgREST in
 * every query). Explicit changes (refreshSession, signIn, signOut, the MFA verification) write
 * the session as before, and the next read sees what they stored.
 *
 * Call it right after createServerClient(), with no await in between: the client's
 * INITIAL_SESSION listeners read the session on the next microtask.
 */
export function keepSessionDuringAction(client: SupabaseClient): void {
  const auth = client.auth as unknown as GoTrueInternals;
  // An auth-js without the method renews as it did before D67; the contract test fails in CI first.
  if (typeof auth.__loadSession !== "function") return;
  const loadSession = auth.__loadSession.bind(client.auth);
  auth.__loadSession = async () => {
    const session = sessionToKeep(await auth.storage.getItem(auth.storageKey), Date.now());
    return session ? { data: { session }, error: null } : loadSession();
  };
}
