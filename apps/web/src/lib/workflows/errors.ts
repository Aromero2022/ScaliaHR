import { messages } from "@/lib/i18n/es-MX";

/**
 * D59: the codes the engine's functions raise (SQLSTATE P0001, the code as the
 * message) and the text each one shows. Any other error is not the engine's
 * to explain and gets safeError()'s generic text (D27).
 */
export const WORKFLOW_ERROR_MESSAGES = {
  "workflow.no_session": messages.workflowErrors.noSession,
  "workflow.no_published_version": messages.workflowErrors.noPublishedVersion,
  "workflow.no_steps": messages.workflowErrors.noSteps,
  "workflow.invalid_subject": messages.workflowErrors.invalidSubject,
  "workflow.already_started": messages.workflowErrors.alreadyStarted,
  "workflow.already_open": messages.workflowErrors.alreadyOpen,
  "workflow.no_assignee": messages.workflowErrors.noAssignee,
  "workflow.not_found": messages.workflowErrors.notFound,
  "workflow.invalid_state": messages.workflowErrors.invalidState,
  "workflow.not_your_step": messages.workflowErrors.notYourStep,
  "workflow.not_initiator": messages.workflowErrors.notInitiator,
  "workflow.invalid_delegate": messages.workflowErrors.invalidDelegate,
  "workflow.comment_required": messages.workflowErrors.commentRequired,
  // D64 (PR 3c): the request's module is off; it waits, frozen, until the module is on again.
  "workflow.module_inactive": messages.workflowErrors.moduleInactive,
  // PR 6: workflow_new_version() and workflow_publish(), and the guards that keep a published route fixed.
  "workflow.not_allowed": messages.workflowErrors.notAllowed,
  "workflow.not_draft": messages.workflowErrors.notDraft,
  "workflow.draft_changed": messages.workflowErrors.draftChanged,
  "workflow.draft_exists": messages.workflowErrors.draftExists,
  "workflow.empty_definition": messages.workflowErrors.emptyDefinition,
  "workflow.invalid_assignee": messages.workflowErrors.invalidAssignee,
  "workflow.stale_version": messages.workflowErrors.staleVersion,
  // D66 (PR 5f): a type outside the closed list of workflow_object_types.
  "workflow.object_type_not_listed": messages.workflowErrors.objectTypeNotListed,
  // D66 (PR 5f): workflow_reassign(), the administrator's reassignment of a stalled step.
  "workflow.not_stalled": messages.workflowErrors.notStalled,
  "workflow.invalid_reassign": messages.workflowErrors.invalidReassign,
} as const;

export type WorkflowErrorCode = keyof typeof WORKFLOW_ERROR_MESSAGES;

function isWorkflowErrorCode(value: string): value is WorkflowErrorCode {
  return Object.hasOwn(WORKFLOW_ERROR_MESSAGES, value);
}

/**
 * The engine's code in an error Prisma threw for a raw query (P2010, with the
 * database's SQLSTATE and message in meta), or null for anything else.
 */
export function workflowErrorCode(error: unknown): WorkflowErrorCode | null {
  if (typeof error !== "object" || error === null) return null;
  const meta = (error as { code?: unknown; meta?: unknown }).meta;
  if ((error as { code?: unknown }).code !== "P2010" || typeof meta !== "object" || meta === null) return null;
  const { code, message } = meta as { code?: unknown; message?: unknown };
  if (code !== "P0001" || typeof message !== "string") return null;
  const found = /^(?:ERROR:\s*)?(workflow\.[a-z_]+)$/.exec(message.trim());
  return found && isWorkflowErrorCode(found[1]) ? found[1] : null;
}
