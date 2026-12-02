"use client";

import { useEffect, useRef } from "react";
import type { WorkflowRequestStatus } from "@/lib/workflows/engine";
import type { InboxActionName, RequestReadBack } from "@/lib/workflows/inbox";

// D59 (PR 7): an action on a request answers with the request as it is now
// (actOnRequest), and no action renders the page again. When ⌘K acts, the
// page under it may show the same request (its page, the inbox's list or the
// Home's card): this tells them what changed, so each takes it into its own
// state. A module of its own, not a window event: nothing else on the page can
// send one.

export interface RequestActed {
  requestId: string;
  action: InboxActionName;
  /** The engine's status after the action. */
  status: WorkflowRequestStatus;
  /** The request as it is now: shown, hidden by RLS, or not read (with its message and request id). */
  readBack: RequestReadBack;
}

type Listener = (acted: RequestActed) => void;

const listeners = new Set<Listener>();

/** Tells every screen listening that an action on a request was saved. */
export function announceRequestActed(acted: RequestActed): void {
  for (const listener of [...listeners]) listener(acted);
}

/** Listens while mounted; the latest handler is the one called. */
export function useRequestActed(handler: Listener): void {
  const current = useRef(handler);
  useEffect(() => {
    current.current = handler;
  });
  useEffect(() => {
    const listener: Listener = (acted) => current.current(acted);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
}
