"use client";

import { useEffect } from "react";
import { startSessionKeeper, type RenewResult } from "@/lib/auth/session-keeper";

/** The route's one number, checked by hand: zod in the browser probes eval, which the CSP refuses (D29). */
function expiresInOf(body: unknown): number | null {
  if (typeof body !== "object" || body === null || !("expiresIn" in body)) return null;
  const { expiresIn } = body;
  return typeof expiresIn === "number" && Number.isInteger(expiresIn) && expiresIn >= 0 ? expiresIn : null;
}

/** Asks /api/session, whose GET the middleware renews inside the 90 s margin (D67). */
async function renewSession(): Promise<RenewResult> {
  try {
    const res = await fetch("/api/session", { cache: "no-store", credentials: "same-origin", redirect: "manual" });
    // The middleware's redirect (to /login or an MFA step) or a 401: no session to keep from here.
    if (res.type === "opaqueredirect" || res.status === 401) return { kind: "gone" };
    if (!res.ok) return { kind: "failed" };
    const expiresIn = expiresInOf(await res.json());
    return expiresIn === null ? { kind: "failed" } : { kind: "renewed", expiresIn };
  } catch {
    // Offline or no answer: the keeper asks again on the next key or pointer press.
    return { kind: "failed" };
  }
}

/**
 * D67 (Phase 11 PR 5i): keeps the session renewed while the person uses the page, so a Server
 * Action never meets an expired token. Renders nothing; see src/lib/auth/session-keeper.ts.
 */
export function SessionKeeper({ expiresIn }: { expiresIn: number }) {
  useEffect(() => {
    const keeper = startSessionKeeper(
      expiresIn,
      { now: () => Date.now(), setTimer: (run, ms) => window.setTimeout(run, ms), clearTimer: (id) => window.clearTimeout(id) },
      renewSession,
    );
    const onActivity = () => keeper.activity();
    const options = { capture: true, passive: true } as const;
    window.addEventListener("keydown", onActivity, options);
    window.addEventListener("pointerdown", onActivity, options);
    return () => {
      keeper.stop();
      window.removeEventListener("keydown", onActivity, options);
      window.removeEventListener("pointerdown", onActivity, options);
    };
  }, [expiresIn]);
  return null;
}
