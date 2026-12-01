"use server";

import { revalidatePath } from "next/cache";
import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";
import type { SessionScope } from "@/lib/workflows/engine";
import {
  AddParticipant,
  CreateWorkflow,
  DraftRef,
  MoveStep,
  NewVersion,
  RemoveParticipant,
  RemoveStep,
  SaveStep,
  UpdateDetails,
  addParticipant as addParticipantToStep,
  createDraftVersion as createDraft,
  createWorkflow as createDefinition,
  deleteDraft as deleteDefinitionDraft,
  inputError,
  moveStep as moveRouteStep,
  publishDraft,
  removeParticipant as removeStepParticipant,
  removeStep as removeRouteStep,
  saveStep as saveRouteStep,
  updateDetails as updateDefinitionDetails,
  type ConfigResult,
} from "@/lib/workflows/config";

// D59 (Phase 10, PR 6): the workflow configuration's Server Actions. Like the
// rest of Admin Center's configuration: a write token (D28), zod (D31), a
// session of the tenant with AAL2, and admin.manage_config (edit). The
// database asks for the same permission again (policies and functions) and
// keeps a published version fixed. Errors carry the request id (D27).

const t = messages.workflowConfig;
const LIST = "/admin-center/workflows";

/** The session's scope when it may configure workflows, or the text that says why not. */
async function authorize(): Promise<{ scope: SessionScope; error?: never } | { scope?: never; error: string }> {
  const claims = await getClaims();
  if (!claims?.tenantId) return { error: messages.workflowErrors.noSession };
  if (claims.aal !== "aal2") return { error: t.needsMfa };
  // D45: a failed read of the employee row returns its safe error, not "no session".
  const { user, error } = await currentUserOrError();
  if (error) return { error };
  if (!user) return { error: messages.workflowErrors.noSession };
  let allowed: boolean;
  try {
    ({ allowed } = await can(user.id, "admin.manage_config", "edit"));
  } catch (error) {
    return { error: await safeError("workflow_config.authorize", error, t.saveError) };
  }
  if (!allowed) return { error: t.noPermission };
  return { scope: { userId: claims.userId, tenantId: claims.tenantId } };
}

/**
 * The list and every version's page show the change: the whole segment, as
 * the inbox does. Revalidating one version's own path left the action's
 * response open on a page loaded in full (the e2e found it).
 */
function refresh(): void {
  revalidatePath(LIST, "layout");
}

export async function createWorkflow(input: unknown): Promise<ConfigResult<{ definitionId: string }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = CreateWorkflow.safeParse(input);
  if (!parsed.success) return { success: false, error: inputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const result = await createDefinition(auth.scope, parsed.data);
  if (result.success) refresh();
  return result;
}

export async function updateWorkflowDetails(input: unknown): Promise<ConfigResult<object>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = UpdateDetails.safeParse(input);
  if (!parsed.success) return { success: false, error: inputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const result = await updateDefinitionDetails(auth.scope, parsed.data);
  if (result.success) refresh();
  return result;
}

export async function deleteWorkflowDraft(input: unknown): Promise<ConfigResult<object>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = DraftRef.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const result = await deleteDefinitionDraft(auth.scope, parsed.data);
  // No revalidation here: it would render the deleted draft's own page again, as a 404, inside this action's
  // response, before the editor could take the person to the list. The list is read fresh when they get there.
  return result;
}

export async function createWorkflowVersion(input: unknown): Promise<ConfigResult<{ definitionId: string; version: number }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = NewVersion.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const result = await createDraft(auth.scope, parsed.data);
  if (result.success) refresh();
  return result;
}

export async function saveWorkflowStep(input: unknown): Promise<ConfigResult<{ stepId: string }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = SaveStep.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const result = await saveRouteStep(auth.scope, parsed.data);
  if (result.success) refresh();
  return result;
}

export async function moveWorkflowStep(input: unknown): Promise<ConfigResult<{ place: number }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = MoveStep.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const result = await moveRouteStep(auth.scope, parsed.data);
  if (result.success) refresh();
  return result;
}

export async function removeWorkflowStep(input: unknown): Promise<ConfigResult<object>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = RemoveStep.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const result = await removeRouteStep(auth.scope, parsed.data);
  if (result.success) refresh();
  return result;
}

export async function addWorkflowParticipant(input: unknown): Promise<ConfigResult<{ participantId: string }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = AddParticipant.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const result = await addParticipantToStep(auth.scope, parsed.data);
  if (result.success) refresh();
  return result;
}

export async function removeWorkflowParticipant(input: unknown): Promise<ConfigResult<object>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = RemoveParticipant.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const result = await removeStepParticipant(auth.scope, parsed.data);
  if (result.success) refresh();
  return result;
}

export async function publishWorkflow(input: unknown): Promise<ConfigResult<{ version: number }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = DraftRef.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  const result = await publishDraft(auth.scope, parsed.data);
  // The retired version's page changes too; the list shows both.
  if (result.success) refresh();
  return result;
}
