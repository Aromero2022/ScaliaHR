// D59 (Phase 10, PR 5): what ⌘K shows of «Mis pendientes». Pure and
// client-safe: the palette reads the list once per opening (listMyPending,
// inbox/actions.ts) and matches it here, so what the person types never leaves
// the browser. Of the actions the engine offers, the palette runs four;
// delegating, resubmitting and cancelling stay on the request's page, where
// the person picks a delegate or reads the log first.
import type { InboxActionName, InboxRow } from "@/lib/workflows/inbox";
import type { WorkflowAction } from "@/lib/workflows/engine";

/** One open request of the person's, as the palette receives it: an inbox row without its date, and no log. */
export type PendingItem = Pick<InboxRow, "id" | "title" | "subjectName" | "status" | "role" | "actions">;

/** The inbox row cut down to what the palette shows; nothing else crosses to the browser. */
export function toPendingItem({ id, title, subjectName, status, role, actions }: InboxRow): PendingItem {
  return { id, title, subjectName, status, role, actions };
}

export const PALETTE_ACTIONS = ["approve", "send_back", "reject", "comment"] as const satisfies readonly WorkflowAction[];
export type PaletteAction = (typeof PALETTE_ACTIONS)[number];

/** With an empty search, the palette lists this many, the most recently changed first. */
export const RECENT_PENDING = 5;

export function normalize(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("es-MX");
}

function isPaletteAction(action: InboxActionName): action is PaletteAction {
  return (PALETTE_ACTIONS as readonly string[]).includes(action);
}

/** The actions the palette runs, in the order the request offers them. */
export function paletteActions(actions: readonly InboxActionName[]): PaletteAction[] {
  return actions.filter(isPaletteAction);
}

/** Whether the request also offers an action that only its page runs (delegate, resubmit, cancel). */
export function hasDetailOnlyActions(actions: readonly InboxActionName[]): boolean {
  return actions.some((action) => !isPaletteAction(action));
}

/** The requests whose title or person contains the search, ignoring accents and case; the most recent ones without a search. */
export function matchPending(items: readonly PendingItem[], query: string): PendingItem[] {
  const q = normalize(query.trim());
  if (!q) return items.slice(0, RECENT_PENDING);
  return items.filter((item) => normalize(item.title).includes(q) || normalize(item.subjectName).includes(q));
}
