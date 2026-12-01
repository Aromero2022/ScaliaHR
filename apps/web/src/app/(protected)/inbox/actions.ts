"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentUserOrError } from "@/lib/auth/current-user";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { formatInstant } from "@/lib/format/dates";
import { limitRead, limitWrite } from "@/lib/rate-limit";
import { toPendingItem, type PendingItem } from "@/lib/navigation/palette-pending";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { loadInbox, loadTakeAction } from "@/lib/workflows/inbox";
import { TAKE_ACTION_ACTIONS, groupTakeAction, type TakeAction } from "@/lib/workflows/take-action";
import {
  actOnWorkflow,
  WORKFLOW_ACTIONS,
  type WorkflowRequestStatus,
  type WorkflowResult,
} from "@/lib/workflows/engine";

// D59: the inbox's Server Actions. actOnRequest spends the write token (D28)
// and validates which action it is (D31); the engine validates the action's
// input and decides whether the step is the caller's. Reads and actions are
// guarded by RLS and the engine, not by an RBP key: everyone may have pending
// items. listMyPending is ⌘K's read (PR 5); listMyTakeAction and actFromHome
// are the Home's «Tomar acción» card (PR 6b).
const actionName = z.enum(WORKFLOW_ACTIONS);
const homeActionName = z.enum(TAKE_ACTION_ACTIONS);

export async function actOnRequest(
  action: unknown,
  input: unknown,
): Promise<WorkflowResult<{ status: WorkflowRequestStatus }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const which = actionName.safeParse(action);
  if (!which.success) return { success: false, error: messages.workflowErrors.invalidInput };
  const result = await actOnWorkflow(which.data, input);
  if (result.success) revalidatePath("/inbox", "layout");
  return result;
}

/**
 * The person's «Mis pendientes» for ⌘K, read once per opening: the inbox's
 * own reads (loadInbox, through the session's client, so RLS of PR 3 decides),
 * with one read token (D28, as loadActionOptions, D45). It takes no input; the
 * palette matches the search in the browser. A failed read is an error with
 * the request id, never an empty list.
 */
export async function listMyPending(): Promise<WorkflowResult<{ items: PendingItem[]; truncated: boolean }>> {
  const limited = await limitRead();
  if (limited) return { success: false, error: limited };
  const { user, error } = await currentUserOrError();
  if (error) return { success: false, error };
  if (!user) return { success: false, error: messages.workflowErrors.noSession };
  const inbox = await loadInbox(user.id);
  if (inbox.failure) {
    return { success: false, error: await safeError(inbox.failure.event, inbox.failure.error, messages.inbox.loadError) };
  }
  return {
    success: true,
    data: {
      // Only what the palette shows: no dates (D42), no log.
      items: inbox.data.rows.map(toPendingItem),
      // Past INBOX_LIMIT the palette searches the most recent ones and says so, never "no match" as if it were all (D45).
      truncated: inbox.data.truncated,
    },
  };
}

/**
 * The Home's «Tomar acción» card (PR 6b): what waits on the person's
 * approval, the oldest first. listMyPending's path: one read token (D28), the
 * session's client under the inbox's RLS, rows validated with zod, and a
 * failed read as an error with the request id (D45), never an empty card. The
 * dates go out as text in the tenant's zone (D42).
 */
export async function listMyTakeAction(): Promise<WorkflowResult<TakeAction>> {
  // It never rejects: the Home starts it before its own reads and awaits it in the card.
  try {
    const limited = await limitRead();
    if (limited) return { success: false, error: limited };
    const { user, error } = await currentUserOrError();
    if (error) return { success: false, error };
    if (!user) return { success: false, error: messages.workflowErrors.noSession };
    const read = await loadTakeAction(user.id);
    if (read.failure) {
      return { success: false, error: await safeError(read.failure.event, read.failure.error, messages.takeAction.loadError) };
    }
    if (read.data.rows.length === 0) return { success: true, data: { groups: [], total: read.data.total, truncated: read.data.truncated } };
    const { timeZone } = await getTenantTimeZone(user.tenant_id);
    const rows = read.data.rows.map((row) => ({ ...row, receivedAt: formatInstant(row.receivedAt, timeZone) }));
    // Grouped by request type (the user's decision of 2026-12-01): the registry's label, or the workflow's name.
    return { success: true, data: { groups: groupTakeAction(rows, read.data.counts), total: read.data.total, truncated: read.data.truncated } };
  } catch (error) {
    // The card is one part of the Home: a throw here would take the whole page down (or reject the Home's early start).
    return { success: false, error: await safeError("take_action.read", error, messages.takeAction.loadError) };
  }
}

/**
 * Approves or rejects from the Home's card: actOnRequest's path (one write
 * token, zod, and the engine, which validates the input and decides whether
 * the step is the person's, with its message and request id), for these two
 * actions only, and without revalidating a path. Any revalidation in a Server
 * Action makes Next render the current page again in the action's response;
 * on Admin Center that left a segment without data and the editor waiting
 * for it (D59, PR 6). The card takes the request out of its own list instead.
 */
export async function actFromHome(
  action: unknown,
  input: unknown,
): Promise<WorkflowResult<{ status: WorkflowRequestStatus }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const which = homeActionName.safeParse(action);
  if (!which.success) return { success: false, error: messages.workflowErrors.invalidInput };
  return actOnWorkflow(which.data, input);
}
