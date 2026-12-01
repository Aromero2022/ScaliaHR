// D59 (Phase 10, PR 6b): the Home's «Tomar acción» card, as SuccessFactors'
// «Take Action»: what waits on the person's approval, from any workflow, with
// approve and reject in the card itself, grouped by request type (the user's
// decision of 2026-12-01). Pure and client-safe: the card's client component
// imports these; the read (loadTakeAction, inbox.ts) and the Server Actions
// (listMyTakeAction, actFromHome, inbox/actions.ts) are server side.
// Delegating, sending back and commenting stay on the request's page.
import { messages } from "@/lib/i18n/es-MX";
import type { WorkflowAction } from "./engine";

/** The actions the card runs. */
export const TAKE_ACTION_ACTIONS = ["approve", "reject"] as const satisfies readonly WorkflowAction[];
export type TakeActionName = (typeof TAKE_ACTION_ACTIONS)[number];

/** An open group shows this many, the one waiting longest first. */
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

/** An item with the object type it is grouped by. */
export type TypedTakeActionItem = TakeActionItem & { objectType: string };

/** The requests of one type that wait on the person. */
export interface TakeActionGroup {
  /** The object type: the group's key and the inbox's filter (`/inbox?type=`). */
  type: string;
  /** The registry's label («Cambios de puesto»), or the name of the workflow of its oldest request. */
  label: string;
  /** The registry's module («Empleados»); null for a type without an entry. */
  module: string | null;
  /** All of this type that wait on the person, also those not in items (a floor when TakeAction.truncated). */
  count: number;
  /** The oldest first; an open group shows TAKE_ACTION_VISIBLE and the rest take their places. */
  items: TakeActionItem[];
}

export interface TakeAction {
  /** One per request type, the type whose oldest request waits longest first. */
  groups: TakeActionGroup[];
  /** All that wait on the person's approval. */
  total: number;
  /** The person has more than INBOX_LIMIT live approver assignments: the counts cover the oldest INBOX_LIMIT and are floors. */
  truncated: boolean;
}

/** A request type the platform knows: its module and its label in es-MX. */
export interface RequestType {
  module: string;
  label: string;
}

/** The registry's entry for an object type, or undefined: a type without one is still shown, under its workflow's name. */
export function knownRequestType(objectType: string): RequestType | undefined {
  // Only the registry's own keys: «constructor» or «toString» are not request types.
  const types: Readonly<Record<string, RequestType>> = messages.workflowRequestTypes;
  return Object.prototype.hasOwnProperty.call(types, objectType) ? types[objectType] : undefined;
}

/**
 * Groups the requests by object type, keeping their order (the oldest
 * first), so the groups come in the order of each type's oldest request.
 * `counts` has every type's count among the oldest INBOX_LIMIT assignments
 * (floors when TakeAction.truncated; the read sends only the oldest of each
 * type in full); a group never counts fewer than the items it holds.
 */
export function groupTakeAction(rows: readonly TypedTakeActionItem[], counts: ReadonlyMap<string, number>): TakeActionGroup[] {
  const groups = new Map<string, TakeActionGroup>();
  for (const { objectType, ...item } of rows) {
    let group = groups.get(objectType);
    if (!group) {
      const known = knownRequestType(objectType);
      group = { type: objectType, label: known?.label ?? item.title, module: known?.module ?? null, count: 0, items: [] };
      groups.set(objectType, group);
    }
    group.items.push(item);
  }
  for (const group of groups.values()) group.count = Math.max(counts.get(group.type) ?? 0, group.items.length);
  return [...groups.values()];
}
