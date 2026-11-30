"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import {
  actOnWorkflow,
  WORKFLOW_ACTIONS,
  type WorkflowRequestStatus,
  type WorkflowResult,
} from "@/lib/workflows/engine";

// D59: the inbox's only Server Action. It spends the write token (D28) and
// validates which action it is (D31); the engine validates the action's input
// and decides whether the step is the caller's. Reads and actions are guarded
// by RLS and the engine, not by an RBP key: everyone may have pending items.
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
