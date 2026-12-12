"use client";

import { useEffect, useRef } from "react";
import { renewSessionWith, startSessionKeeper, type SessionKeeper as Keeper } from "@/lib/auth/session-keeper";

const renewSession = () => renewSessionWith((input, init) => fetch(input, init));

/**
 * What counts as using the page. A screen reader in browse mode or voice control can activate
 * a control with a click and no key or pointer event, and dictation can type with no key event.
 */
const ACTIVITY_EVENTS = ["keydown", "pointerdown", "click", "input"] as const;

/**
 * D67 (Phase 11 PR 5i): keeps the session renewed while the person uses the page, so a Server
 * Action finds its token valid. Renders nothing; see src/lib/auth/session-keeper.ts. One keeper
 * for the page's life: a new measure from the layout updates it, keeping its activity.
 */
export function SessionKeeper({ expiresIn }: { expiresIn: number }) {
  const firstExpiresIn = useRef(expiresIn);
  const keeper = useRef<Keeper | null>(null);

  useEffect(() => {
    const started = startSessionKeeper(
      firstExpiresIn.current,
      { now: () => Date.now(), setTimer: (run, ms) => window.setTimeout(run, ms), clearTimer: (id) => window.clearTimeout(id) },
      renewSession,
    );
    keeper.current = started;
    const onActivity = () => started.activity();
    const options = { capture: true, passive: true } as const;
    ACTIVITY_EVENTS.forEach((type) => window.addEventListener(type, onActivity, options));
    return () => {
      started.stop();
      keeper.current = null;
      ACTIVITY_EVENTS.forEach((type) => window.removeEventListener(type, onActivity, options));
    };
  }, []);

  useEffect(() => {
    keeper.current?.update(expiresIn);
  }, [expiresIn]);

  return null;
}
