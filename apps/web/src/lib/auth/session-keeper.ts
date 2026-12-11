/**
 * D67 (Phase 11 PR 5i): renews the session from the page before its token expires, so a
 * Server Action does not find it expired and renew it inside the action (the case D67's pin
 * cannot cover: an expired token must be renewed before the action can run).
 *
 * The server renews a session only inside auth-js's 90 s margin, on any request but a
 * Server Action (D34, D67), so the keeper asks then, RENEW_BEFORE_SECONDS before the token
 * expires, with a GET to /api/session. It asks only if the person pressed a key or the
 * pointer since the last renewal: an idle page lets its token expire, and Auth's inactivity
 * timeout (supabase/config.toml, 1 h) still ends an idle session. A page coming back from a
 * nap renews on its first key or pointer press.
 */

/** Inside auth-js's 90 s margin, where the middleware renews, with room for a late timer. */
export const RENEW_BEFORE_SECONDS = 75;
/** The least time between two requests, whatever their answer: the keeper never loops. */
export const MIN_GAP_MS = 15_000;

/** What /api/session answered: the token's seconds left, the session gone (401 or a redirect), or no answer. */
export type RenewResult = { kind: "renewed"; expiresIn: number } | { kind: "gone" } | { kind: "failed" };

export interface KeeperClock {
  now(): number;
  setTimer(run: () => void, ms: number): number;
  clearTimer(id: number): void;
}

export interface SessionKeeper {
  /** A key or pointer press on the page. */
  activity(): void;
  stop(): void;
}

/** Starts the keeper for a token with `expiresIn` seconds left, measured by the server. */
export function startSessionKeeper(
  expiresIn: number,
  clock: KeeperClock,
  renewSession: () => Promise<RenewResult>,
): SessionKeeper {
  let dueAt = clock.now() + (expiresIn - RENEW_BEFORE_SECONDS) * 1000;
  let active = false;
  let busy = false;
  let stopped = false;
  let lastRequest = Number.NEGATIVE_INFINITY;
  let timer: number | null = null;

  function schedule(): void {
    if (timer !== null) clock.clearTimer(timer);
    timer = clock.setTimer(onDue, Math.max(0, dueAt - clock.now()));
  }

  function stop(): void {
    stopped = true;
    if (timer !== null) clock.clearTimer(timer);
    timer = null;
  }

  async function renew(): Promise<void> {
    if (busy || stopped || clock.now() - lastRequest < MIN_GAP_MS) return;
    busy = true;
    lastRequest = clock.now();
    active = false;
    let result: RenewResult;
    try {
      result = await renewSession();
    } finally {
      busy = false;
    }
    if (stopped) return;
    if (result.kind === "gone") {
      // Nothing left to renew from here: the next navigation goes to /login or the MFA step.
      stop();
      return;
    }
    if (result.kind === "renewed") {
      dueAt = clock.now() + (result.expiresIn - RENEW_BEFORE_SECONDS) * 1000;
      schedule();
    }
    // "failed" (offline, a 429 or a 5xx): dueAt stays, and the next key or pointer press asks again.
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
    stop,
  };
}
