/**
 * D67 (Phase 11 PR 5i): renews the session from the page before its token expires, so a
 * Server Action does not find it expired and renew it inside the action (the case D67's pin
 * cannot cover: an expired token must be renewed before the action can run).
 *
 * The server renews a session only inside auth-js's 90 s margin, on any request but a
 * Server Action (D34, D67), so the keeper asks then, RENEW_BEFORE_SECONDS before the token
 * expires, with a GET to /api/session. It asks only if the person used the page (a key,
 * pointer or click, or text typed) since the last renewal: an idle page lets its token
 * expire, and Auth's inactivity timeout (supabase/config.toml, 1 h) still ends an idle
 * session. A page coming back from a nap renews on its first use.
 */

/** Inside auth-js's 90 s margin, where the middleware renews, with room for a late timer. */
export const RENEW_BEFORE_SECONDS = 75;
/** The least time between two requests, whatever their answer: the keeper never loops. */
export const MIN_GAP_MS = 15_000;

/** The body of /api/session's 200: the seconds the session's token has left, by the server's clock. */
export type SessionResponse = { expiresIn: number };

/** What /api/session answered: the token's seconds left, the session gone (401 or a redirect), or no answer. */
export type RenewResult = { kind: "renewed"; expiresIn: number } | { kind: "gone" } | { kind: "failed" };

/**
 * The expiresIn of a /api/session body, or null if it is not a SessionResponse. Checked by
 * hand: zod in the browser probes eval, which the CSP refuses (D29).
 */
export function expiresInFrom(body: unknown): number | null {
  if (typeof body !== "object" || body === null || !("expiresIn" in body)) return null;
  const { expiresIn } = body;
  return typeof expiresIn === "number" && Number.isInteger(expiresIn) && expiresIn >= 0 ? expiresIn : null;
}

/** The fetch a renewal needs: the browser's in the page, a fake one in the tests. */
export type FetchSession = (input: string, init: RequestInit) => Promise<Pick<Response, "type" | "status" | "ok" | "json">>;

/** Asks /api/session, whose GET the middleware renews inside auth-js's 90 s margin (D67). */
export async function renewSessionWith(fetchSession: FetchSession): Promise<RenewResult> {
  try {
    const res = await fetchSession("/api/session", { cache: "no-store", credentials: "same-origin", redirect: "manual" });
    // The middleware's redirect (to /login or an MFA step) or a 401: no session to keep from here.
    if (res.type === "opaqueredirect" || res.status === 401) return { kind: "gone" };
    if (!res.ok) return { kind: "failed" };
    const expiresIn = expiresInFrom(await res.json());
    return expiresIn === null ? { kind: "failed" } : { kind: "renewed", expiresIn };
  } catch {
    // Offline, no answer or a body that is not JSON: the keeper asks again on the next use.
    return { kind: "failed" };
  }
}

export interface KeeperClock {
  now(): number;
  setTimer(run: () => void, ms: number): number;
  clearTimer(id: number): void;
}

export interface SessionKeeper {
  /** The person used the page: a key, pointer or click, or text typed. */
  activity(): void;
  /**
   * The server measured the token again (the layout rendered again): follows it, keeping
   * the activity and the last request. A keeper the session had left resumes with it.
   */
  update(expiresIn: number): void;
  stop(): void;
}

/** Starts the keeper for a token with `expiresIn` seconds left, measured by the server. */
export function startSessionKeeper(
  expiresIn: number,
  clock: KeeperClock,
  renewSession: () => Promise<RenewResult>,
): SessionKeeper {
  let dueAt = dueFor(expiresIn);
  let active = false;
  let busy = false;
  let gone = false;
  let stopped = false;
  let lastRequest = Number.NEGATIVE_INFINITY;
  let timer: number | null = null;

  function dueFor(secondsLeft: number): number {
    return clock.now() + (secondsLeft - RENEW_BEFORE_SECONDS) * 1000;
  }

  function schedule(): void {
    if (timer !== null) clock.clearTimer(timer);
    timer = clock.setTimer(onDue, Math.max(0, dueAt - clock.now()));
  }

  function cancel(): void {
    if (timer !== null) clock.clearTimer(timer);
    timer = null;
  }

  async function renew(): Promise<void> {
    if (busy || gone || stopped || clock.now() - lastRequest < MIN_GAP_MS) return;
    busy = true;
    lastRequest = clock.now();
    active = false;
    let result: RenewResult;
    try {
      result = await renewSession();
    } catch {
      // renewSession answers "failed" itself; this keeps one that throws from leaving a rejection behind.
      result = { kind: "failed" };
    } finally {
      busy = false;
    }
    if (stopped) return;
    switch (result.kind) {
      case "gone":
        // Nothing left to renew from here: the next navigation goes to /login or the MFA step,
        // and a new measure from the server (update) resumes the keeper.
        gone = true;
        cancel();
        return;
      case "renewed":
        dueAt = dueFor(result.expiresIn);
        schedule();
        return;
      case "failed":
        // Offline, a 429 or a 5xx: dueAt stays, and the next use of the page asks again.
        return;
      default: {
        const unknown: never = result;
        return unknown;
      }
    }
  }

  function onDue(): void {
    timer = null;
    if (active) void renew();
  }

  schedule();
  return {
    activity() {
      active = true;
      if (clock.now() >= dueAt) void renew();
    },
    update(secondsLeft) {
      if (stopped) return;
      gone = false;
      dueAt = dueFor(secondsLeft);
      schedule();
    },
    stop() {
      stopped = true;
      cancel();
    },
  };
}
