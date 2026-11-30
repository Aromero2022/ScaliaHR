"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { currentUserOrError } from "@/lib/auth/current-user";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitRead, limitWrite } from "@/lib/rate-limit";
import { toPendingItem, type PendingItem } from "@/lib/navigation/palette-pending";
import { loadInbox } from "@/lib/workflows/inbox";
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
// items. listMyPending is ⌘K's read (PR 5).
const actionName = z.enum(WORKFLOW_ACTIONS);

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
