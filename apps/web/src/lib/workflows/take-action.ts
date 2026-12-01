// D59 (Phase 10, PR 6b): the Home's «Tomar acción» card, as SuccessFactors'
// «Take Action»: what waits on the person's approval, from any workflow, with
// approve and reject in the card itself. Pure and client-safe: the card's
// client component imports these; the read (loadTakeAction, inbox.ts) and the
// Server Actions (listMyTakeAction, actFromHome, inbox/actions.ts) are server
// side. Delegating, sending back and commenting stay on the request's page.
import type { WorkflowAction } from "./engine";

/** The actions the card runs. */
export const TAKE_ACTION_ACTIONS = ["approve", "reject"] as const satisfies readonly WorkflowAction[];
export type TakeActionName = (typeof TAKE_ACTION_ACTIONS)[number];

/** The card shows this many, the one waiting longest first. */
export const TAKE_ACTION_VISIBLE = 5;

/** One request that waits on the person's approval, as the browser receives it: texts only, the date already in the tenant's zone (D42). */
export interface TakeActionItem {
  id: string;
  /** The workflow's name, the kind of request («Cambio de puesto»), whatever its object type. */
  title: string;
  subjectName: string;
  /** Who started it. */
  initiatorName: string;
  /** Its current step, counted among the steps the request has reached (1, 2, …), not the stored position. */
  step: number;
  /** When it reached the person, in the tenant's time zone. */
  receivedAt: string;
}

export interface TakeAction {
  /** The oldest first; the card shows TAKE_ACTION_VISIBLE and the rest take their places. */
  items: TakeActionItem[];
  /** All that wait on the person's approval, also those not in items (the read sends the TAKE_ACTION_READ oldest). */
  total: number;
  /** The person has more than INBOX_LIMIT live approver assignments: the total counts the oldest INBOX_LIMIT and is a floor. */
  truncated: boolean;
}
