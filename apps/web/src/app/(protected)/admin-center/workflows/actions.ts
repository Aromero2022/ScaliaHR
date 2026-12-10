"use server";

import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitRead, limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import type { SessionScope } from "@/lib/workflows/engine";
import {
  AddParticipant,
  CreateWorkflow,
  DraftRef,
  MoveStep,
  NewVersion,
  ReassignStep,
  RemoveParticipant,
  RemoveStep,
  SaveStep,
  UpdateDetails,
  ViewRef,
  addParticipant as addParticipantToStep,
  createDraftVersion as createDraft,
  createWorkflow as createDefinition,
  deleteDraft as deleteDefinitionDraft,
  inputError,
  loadStalledRequests,
  loadWorkflowView,
  moveStep as moveRouteStep,
  publishDraft,
  reassignStep,
  removeParticipant as removeStepParticipant,
  removeStep as removeRouteStep,
  saveStep as saveRouteStep,
  updateDetails as updateDefinitionDetails,
  type ConfigResult,
  type StalledRequest,
  type WorkflowView,
} from "@/lib/workflows/config";

// D59 (Phase 10, PR 6): the workflow configuration's Server Actions. Like the
// rest of Admin Center's configuration: a write token (D28), zod (D31), a
// session of the tenant with AAL2, and admin.manage_workflows (edit; D66, PR 5f). The
// database asks for the same permission again (policies and functions) and
// keeps a published version fixed. Errors carry the request id (D27).
//
// No action revalidates a path. An edit returns the version as it is saved
// (`view`), and the editor shows that: rendering this route again in the
// action's response (revalidatePath) or after it (router.refresh) left, now and
// then, the segment under Admin Center's layout without data in Next's router,
// which then waited for it forever and the editor's dialog never closed (the
// e2e found it; see D59, «Also: workflow configuration in Admin Center»). The
// pages are dynamic, so the list and the other versions are read fresh when
// someone opens them.

const t = messages.workflowConfig;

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
    ({ allowed } = await can(user.id, "admin.manage_workflows", "edit"));
  } catch (error) {
    return { error: await safeError("workflow_config.authorize", error, t.saveError) };
  }
  if (!allowed) return { error: t.noPermission };
  return { scope: { userId: claims.userId, tenantId: claims.tenantId } };
}

/**
 * The version as saved, in the tenant's time zone, or null when it cannot be read: the edit is saved by then, so this
 * never throws, and every miss is logged with the request id (the editor then says the change is saved and to reload).
 */
async function savedView(scope: SessionScope, definitionId: string): Promise<WorkflowView | null> {
  try {
    const { timeZone } = await getTenantTimeZone(scope.tenantId);
    const read = await loadWorkflowView(definitionId, timeZone);
    if (read.error === null && read.data === null) {
      await safeError("workflow_config.saved_view_missing", new Error("the saved version is not readable"), t.viewStale);
    }
    return read.data;
  } catch (error) {
    await safeError("workflow_config.saved_view", error, t.viewStale);
    return null;
  }
}

/** A saved edit, with the version as it now is. */
async function withView<T extends object>(
  scope: SessionScope,
  definitionId: string,
  result: ConfigResult<T>,
): Promise<ConfigResult<T & { view: WorkflowView | null }>> {
  if (!result.success) return result;
  return { success: true, data: { ...result.data, view: await savedView(scope, definitionId) } };
}

export async function createWorkflow(input: unknown): Promise<ConfigResult<{ definitionId: string }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = CreateWorkflow.safeParse(input);
  if (!parsed.success) return { success: false, error: inputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  // The dialog opens the new draft's page, which is read fresh.
  return createDefinition(auth.scope, parsed.data);
}

export async function updateWorkflowDetails(input: unknown): Promise<ConfigResult<{ view: WorkflowView | null }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = UpdateDetails.safeParse(input);
  if (!parsed.success) return { success: false, error: inputError(parsed.error) };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return withView(auth.scope, parsed.data.definitionId, await updateDefinitionDetails(auth.scope, parsed.data));
}

export async function deleteWorkflowDraft(input: unknown): Promise<ConfigResult<object>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = DraftRef.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  // The editor takes the person to the list, which is read fresh.
  return deleteDefinitionDraft(auth.scope, parsed.data);
}

export async function createWorkflowVersion(input: unknown): Promise<ConfigResult<{ definitionId: string; version: number }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = NewVersion.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  // The editor opens the new draft's page, which is read fresh.
  return createDraft(auth.scope, parsed.data);
}

export async function saveWorkflowStep(input: unknown): Promise<ConfigResult<{ stepId: string; view: WorkflowView | null }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = SaveStep.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return withView(auth.scope, parsed.data.definitionId, await saveRouteStep(auth.scope, parsed.data));
}

export async function moveWorkflowStep(input: unknown): Promise<ConfigResult<{ place: number; view: WorkflowView | null }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = MoveStep.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return withView(auth.scope, parsed.data.definitionId, await moveRouteStep(auth.scope, parsed.data));
}

export async function removeWorkflowStep(input: unknown): Promise<ConfigResult<{ view: WorkflowView | null }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = RemoveStep.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return withView(auth.scope, parsed.data.definitionId, await removeRouteStep(auth.scope, parsed.data));
}

export async function addWorkflowParticipant(input: unknown): Promise<ConfigResult<{ participantId: string; view: WorkflowView | null }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = AddParticipant.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return withView(auth.scope, parsed.data.definitionId, await addParticipantToStep(auth.scope, parsed.data));
}

export async function removeWorkflowParticipant(input: unknown): Promise<ConfigResult<{ view: WorkflowView | null }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = RemoveParticipant.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return withView(auth.scope, parsed.data.definitionId, await removeStepParticipant(auth.scope, parsed.data));
}

export async function publishWorkflow(input: unknown): Promise<ConfigResult<{ version: number; view: WorkflowView | null }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = DraftRef.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  return withView(auth.scope, parsed.data.definitionId, await publishDraft(auth.scope, parsed.data));
}

/**
 * Reads one version again, for an editor whose draft changed underneath it (another tab or another administrator).
 * A read: one token of the api bucket (D28), like "Tomar Acción"'s lists (D45).
 */
export async function reloadWorkflowView(input: unknown): Promise<ConfigResult<{ view: WorkflowView }>> {
  const limited = await limitRead();
  if (limited) return { success: false, error: limited };
  const parsed = ViewRef.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  try {
    const { timeZone } = await getTenantTimeZone(auth.scope.tenantId);
    const read = await loadWorkflowView(parsed.data.definitionId, timeZone);
    if (read.error !== null) return { success: false, error: read.error };
    // Missing, deleted or another tenant's: one answer (D21).
    if (read.data === null) return { success: false, error: messages.workflowErrors.notDraft };
    return { success: true, data: { view: read.data } };
  } catch (error) {
    return { success: false, error: await safeError("workflow_config.reload", error, t.detailLoadError) };
  }
}

/**
 * D66 (PR 5f): the stalled requests as they are after a reassignment, or null when they cannot be read: the
 * reassignment is saved by then, so this never throws, and a miss is logged with the request id (the page then says
 * the step is reassigned and to reload).
 */
async function stalledAfter(scope: SessionScope): Promise<StalledRequest[] | null> {
  try {
    const { timeZone } = await getTenantTimeZone(scope.tenantId);
    return (await loadStalledRequests(timeZone)).data;
  } catch (error) {
    await safeError("workflow_config.stalled_after", error, t.stalled.listStale);
    return null;
  }
}

/**
 * D66 (PR 5f): gives the current step of a stalled request to one person who can act, and answers with the stalled
 * requests as they are now (no path is revalidated, as with the editor's edits).
 */
export async function reassignWorkflowStep(input: unknown): Promise<ConfigResult<{ stalled: StalledRequest[] | null }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = ReassignStep.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const auth = await authorize();
  if (auth.error !== undefined) return { success: false, error: auth.error };
  // authorize() checked AAL2; workflow_reassign asks for it again (requesting_aal2()).
  const result = await reassignStep({ ...auth.scope, aal: "aal2" }, parsed.data);
  if (!result.success) return result;
  return { success: true, data: { stalled: await stalledAfter(auth.scope) } };
}
