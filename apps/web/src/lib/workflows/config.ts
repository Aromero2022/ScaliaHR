// D59 (Phase 10, PR 6): configuring a workflow in Admin Center. Reads go
// through the session's Supabase client, under the configuration's RLS
// (admin.manage_workflows, view or edit; D66, PR 5f). Writes go through prisma_app with the
// session's claims (asSession), under the draft-only policies of
// 20261130010000_d59_workflow_model.sql and the guards of
// 20261201010000_d59_workflow_config.sql: since PR 6 the Data API reads the configuration and
// writes none of it. Every write is one transaction: it first "touches" the
// draft the administrator reviewed (only if its updated_at is the one they
// saw, which locks the row and moves updated_at), then makes the change and
// writes its audit entry. A publish (workflow_publish, FOR UPDATE on every
// version of the code) and a write therefore never interleave, and a publish
// of a draft that changed since it was reviewed is refused. The write
// functions leave the write token (D28) to their caller: only Server Actions
// import them by name (rate-limit-coverage.test.ts).
import "server-only";
import { isIP } from "node:net";
import { headers } from "next/headers";
import { z } from "zod";
import { Prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { formatInstant } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";
import { asSession, type SessionScope } from "./engine";
import { WORKFLOW_ERROR_MESSAGES, workflowErrorCode } from "./errors";

const t = messages.workflowConfig;

export type ConfigResult<T> = { success: true; data: T } | { success: false; error: string };

export const ASSIGNEE_TYPES = ["direct_manager", "second_manager", "rbp_role", "dynamic_group", "person"] as const;
export type AssigneeType = (typeof ASSIGNEE_TYPES)[number];
export const PARTICIPANT_ROLES = ["contributor", "cc"] as const;
export type ParticipantRole = (typeof PARTICIPANT_ROLES)[number];
export const DEFINITION_STATUSES = ["draft", "published", "retired"] as const;
export type DefinitionStatus = (typeof DEFINITION_STATUSES)[number];

// ─── Input schemas: the same bounds as the tables' CHECK constraints ───────
// D46: ids with z.guid(). A code follows the table's regex.
const id = z.guid();
const identifier = /^[a-z][a-z0-9_-]{1,62}$/;
const code = z.string().trim().regex(identifier, t.validation.code);

/** D66 (PR 5f): an object type that can start a workflow, from the closed list. */
export type WorkflowObjectType = keyof typeof messages.workflowRequestTypes;
/** The closed list, the same set as public.workflow_object_types (workflow-object-types.test.ts compares them). */
export const WORKFLOW_OBJECT_TYPES = Object.keys(messages.workflowRequestTypes) as [WorkflowObjectType, ...WorkflowObjectType[]];
const objectType = z.enum(WORKFLOW_OBJECT_TYPES, { message: t.validation.objectType });
const name = z.string().trim().min(1, t.validation.name).max(200, t.validation.name);
// An empty description is no description.
const description = z
  .string()
  .trim()
  .max(2000, t.validation.description)
  .transform((value) => (value === "" ? null : value));
// The draft's updated_at exactly as the database wrote it (to the microsecond): the version the administrator saw.
const updatedAt = z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/);

/** Who acts, matching the CHECK workflow_*_assignee_target: no target for the two managers, exactly one otherwise. */
export const AssigneeTarget = z.discriminatedUnion("assigneeType", [
  z.object({ assigneeType: z.literal("direct_manager") }).strict(),
  z.object({ assigneeType: z.literal("second_manager") }).strict(),
  z.object({ assigneeType: z.literal("rbp_role"), roleId: id }).strict(),
  z.object({ assigneeType: z.literal("dynamic_group"), groupId: id }).strict(),
  z.object({ assigneeType: z.literal("person"), userId: id }).strict(),
]);
export type AssigneeTargetInput = z.infer<typeof AssigneeTarget>;

const draft = { definitionId: id, updatedAt };

export const CreateWorkflow = z.object({ code, name, objectType, description: description.optional() }).strict();
export const UpdateDetails = z.object({ ...draft, name, description }).strict();
export const DraftRef = z.object(draft).strict();
export const NewVersion = z.object({ code }).strict();
export const SaveStep = z.object({ ...draft, stepId: id.optional(), target: AssigneeTarget }).strict();
export const MoveStep = z.object({ ...draft, stepId: id, direction: z.enum(["up", "down"]) }).strict();
export const RemoveStep = z.object({ ...draft, stepId: id }).strict();
export const AddParticipant = z
  .object({ ...draft, stepId: id, participantRole: z.enum(PARTICIPANT_ROLES), target: AssigneeTarget })
  .strict();
export const RemoveParticipant = z.object({ ...draft, participantId: id }).strict();
export const ViewRef = z.object({ definitionId: id }).strict();
/** D66 (PR 5f): a stalled request's step, given to one person; the comment's bound is workflow_actions' CHECK. */
export const ReassignStep = z
  .object({ requestId: id, toUserId: id, comment: z.string().trim().min(1).max(4000).optional() })
  .strict();

/** The first message of a failed parse: the field's own text, or the generic one. */
export function inputError(error: z.ZodError): string {
  const message = error.issues[0]?.message;
  return message && Object.values(t.validation).includes(message as never) ? message : t.invalidInput;
}

// ─── Errors ────────────────────────────────────────────────────────────────

/** A refusal the app itself decides, with the text the user sees. */
class ConfigRefusal extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "ConfigRefusal";
  }
}

/**
 * SQLSTATE of an error Prisma threw for a raw query (P2010), and for a unique
 * violation the columns of the key it hit: Prisma passes the error's detail
 * ("Key (tenant_id, code, version)=(…) already exists."), not the index name.
 */
function sqlFailure(error: unknown): { state: string; key: string | null } | null {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2010") return null;
  const meta = error.meta as { code?: unknown; message?: unknown } | undefined;
  if (typeof meta?.code !== "string") return null;
  const message = typeof meta.message === "string" ? meta.message : "";
  return { state: meta.code, key: /Key \(([a-z_, ]+)\)=/.exec(message)?.[1] ?? null };
}

// The unique indexes an edit can meet, by their columns (20261130010000 and 20261201010000).
const UNIQUE_KEY_MESSAGES: Record<string, string> = {
  // workflow_definitions_code_version_key: two administrators creating the same code at once.
  "tenant_id, code, version": t.codeTaken,
  // workflow_definitions_one_draft_key: a draft of the code already exists. workflow_definitions_one_published_key
  // has the same columns, but no edit can meet it: workflow_publish retires first, under the code's lock.
  "tenant_id, code": messages.workflowErrors.draftExists,
  // workflow_step_participants_once_key.
  "tenant_id, step_id, participant_role, assignee_type, role_id, group_id, user_id": t.participantExists,
  // workflow_steps_position_key: the route changed underneath.
  "tenant_id, definition_id, position": messages.workflowErrors.draftChanged,
};

/** What the user reads for a failed write; every failure is logged with the request id (D27). */
async function configError(event: string, error: unknown): Promise<string> {
  if (error instanceof ConfigRefusal) return safeError(event, error, error.userMessage);
  const engineCode = workflowErrorCode(error);
  if (engineCode) return safeError(event, error, WORKFLOW_ERROR_MESSAGES[engineCode]);
  const failure = sqlFailure(error);
  if (failure?.state === "23505" && failure.key && Object.hasOwn(UNIQUE_KEY_MESSAGES, failure.key)) {
    return safeError(event, error, UNIQUE_KEY_MESSAGES[failure.key]);
  }
  // A role, a group or a person not of this tenant (the composite foreign keys).
  if (failure?.state === "23503") return safeError(event, error, t.targetUnavailable);
  // The policies refused: the session lost admin.manage_workflows (edit).
  if (failure?.state === "42501") return safeError(event, error, t.noPermission);
  return safeError(event, error, t.saveError);
}

// ─── Writes ────────────────────────────────────────────────────────────────

type Tx = Prisma.TransactionClient;
type AuditAction = "WORKFLOW_CREATED" | "WORKFLOW_DRAFT_UPDATED" | "WORKFLOW_DRAFT_DELETED";

/** The request's client address (when it is one) and user agent, as writeAuditLog() records them. */
async function auditContext(): Promise<{ ip: string | null; userAgent: string | null }> {
  const h = await headers();
  const first = h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return { ip: isIP(first) ? first : null, userAgent: h.get("user-agent")?.slice(0, 1000) ?? null };
}

/** The audit entry, in the write's own transaction: write_audit_log() takes the tenant and the actor from the claims. */
async function audit(tx: Tx, action: AuditAction, definitionId: string, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, 'workflow_definition', ${definitionId},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

/**
 * Locks the draft the administrator reviewed and moves its updated_at, only
 * if it is still a live draft with the updated_at they saw. Otherwise: it
 * changed (draft_changed) or it is no longer a draft (not_draft).
 */
async function touchDraft(tx: Tx, scope: SessionScope, definitionId: string, seen: string): Promise<{ code: string; version: number }> {
  const rows = await tx.$queryRaw<{ code: string; version: number }[]>`
    UPDATE public.workflow_definitions SET name = name
    WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${definitionId}::uuid AND updated_at = ${seen}::timestamptz
      AND status = 'draft' AND deleted_at IS NULL
    RETURNING code, version`;
  if (rows.length === 1) return rows[0];
  const found = await tx.$queryRaw<{ draft: boolean }[]>`
    SELECT (status = 'draft' AND deleted_at IS NULL) AS draft FROM public.workflow_definitions
    WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${definitionId}::uuid`;
  throw new ConfigRefusal(found[0]?.draft ? messages.workflowErrors.draftChanged : messages.workflowErrors.notDraft);
}

function targetColumns(target: AssigneeTargetInput): { roleId: string | null; groupId: string | null; userId: string | null } {
  return {
    roleId: target.assigneeType === "rbp_role" ? target.roleId : null,
    groupId: target.assigneeType === "dynamic_group" ? target.groupId : null,
    userId: target.assigneeType === "person" ? target.userId : null,
  };
}

/** Runs one write as the session, mapping any failure to its text. */
async function write<T>(event: string, scope: SessionScope, fn: (tx: Tx) => Promise<T>): Promise<ConfigResult<T>> {
  try {
    return { success: true, data: await asSession(scope, fn) };
  } catch (error) {
    return { success: false, error: await configError(event, error) };
  }
}

/** A new workflow: its first version, as a draft. A code ever used in the tenant, deleted drafts included, is refused. */
export function createWorkflow(scope: SessionScope, input: z.infer<typeof CreateWorkflow>) {
  return write("workflow_config.create", scope, async (tx) => {
    const used = await tx.$queryRaw<{ found: number }[]>`
      SELECT 1 AS found FROM public.workflow_definitions WHERE tenant_id = ${scope.tenantId}::uuid AND code = ${input.code} LIMIT 1`;
    if (used.length > 0) throw new ConfigRefusal(t.codeTaken);
    let row: { id: string };
    try {
      [row] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO public.workflow_definitions (tenant_id, code, name, description, object_type)
        VALUES (${scope.tenantId}::uuid, ${input.code}, ${input.name}, ${input.description ?? null}, ${input.objectType})
        RETURNING id::text AS id`;
    } catch (error) {
      // Two administrators creating the same code at once: the second INSERT meets a unique index on the code (its
      // version 1, or its one draft). Prisma does not always pass the key's columns (CI once got «Unique constraint
      // failed: » with none, and configError fell back to the generic text; D59, PR 7), so any unique violation of
      // this new code is the code taken.
      if (sqlFailure(error)?.state === "23505") throw new ConfigRefusal(t.codeTaken);
      throw error;
    }
    await audit(tx, "WORKFLOW_CREATED", row.id, { code: input.code, version: 1, name: input.name, object_type: input.objectType });
    return { definitionId: row.id };
  });
}

export function updateDetails(scope: SessionScope, input: z.infer<typeof UpdateDetails>) {
  return write("workflow_config.update_details", scope, async (tx) => {
    const { code: workflow, version } = await touchDraft(tx, scope, input.definitionId, input.updatedAt);
    await tx.$executeRaw`
      UPDATE public.workflow_definitions SET name = ${input.name}, description = ${input.description}
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${input.definitionId}::uuid`;
    await audit(tx, "WORKFLOW_DRAFT_UPDATED", input.definitionId, {
      code: workflow,
      version,
      change: "details",
      name: input.name,
      description: input.description,
    });
    return {};
  });
}

/** Soft delete (D59, `deleted_at`): a deleted draft is never edited or restored again, and its version number is never reused. */
export function deleteDraft(scope: SessionScope, input: z.infer<typeof DraftRef>) {
  return write("workflow_config.delete_draft", scope, async (tx) => {
    const { code: workflow, version } = await touchDraft(tx, scope, input.definitionId, input.updatedAt);
    await tx.$executeRaw`
      UPDATE public.workflow_definitions SET deleted_at = now()
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${input.definitionId}::uuid`;
    await audit(tx, "WORKFLOW_DRAFT_DELETED", input.definitionId, { code: workflow, version });
    return {};
  });
}

/** A new draft from the published version (workflow_new_version writes its own audit entry). */
export function createDraftVersion(scope: SessionScope, input: z.infer<typeof NewVersion>) {
  return write("workflow_config.new_version", scope, async (tx) => {
    // Called once, on its own: the function is volatile and writes.
    const [created] = await tx.$queryRaw<{ id: string }[]>`SELECT public.workflow_new_version(${input.code})::text AS id`;
    const [row] = await tx.$queryRaw<{ version: number }[]>`
      SELECT version FROM public.workflow_definitions WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${created.id}::uuid`;
    return { definitionId: created.id, version: row.version };
  });
}

/** Adds a step at the end of the route, or changes who approves an existing one. */
export function saveStep(scope: SessionScope, input: z.infer<typeof SaveStep>) {
  return write("workflow_config.save_step", scope, async (tx) => {
    const { code: workflow, version } = await touchDraft(tx, scope, input.definitionId, input.updatedAt);
    const { roleId, groupId, userId } = targetColumns(input.target);
    const type = input.target.assigneeType;
    let stepId = input.stepId;
    if (stepId) {
      const changed = await tx.$executeRaw`
        UPDATE public.workflow_steps
        SET assignee_type = ${type}::public.workflow_assignee_type, role_id = ${roleId}::uuid, group_id = ${groupId}::uuid, user_id = ${userId}::uuid
        WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${stepId}::uuid AND definition_id = ${input.definitionId}::uuid AND deleted_at IS NULL`;
      if (changed !== 1) throw new ConfigRefusal(messages.workflowErrors.draftChanged);
    } else {
      const [row] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id, group_id, user_id)
        SELECT ${scope.tenantId}::uuid, ${input.definitionId}::uuid, coalesce(max(s.position), 0) + 1,
               ${type}::public.workflow_assignee_type, ${roleId}::uuid, ${groupId}::uuid, ${userId}::uuid
        FROM public.workflow_steps s
        WHERE s.tenant_id = ${scope.tenantId}::uuid AND s.definition_id = ${input.definitionId}::uuid AND s.deleted_at IS NULL
        RETURNING id::text AS id`;
      stepId = row.id;
    }
    await audit(tx, "WORKFLOW_DRAFT_UPDATED", input.definitionId, {
      code: workflow,
      version,
      change: input.stepId ? "step_changed" : "step_added",
      step_id: stepId,
      assignee_type: type,
      role_id: roleId,
      group_id: groupId,
      user_id: userId,
    });
    return { stepId };
  });
}

/** Swaps a step with its neighbor; returns its new place in the route (1 is the first). */
export function moveStep(scope: SessionScope, input: z.infer<typeof MoveStep>) {
  return write("workflow_config.move_step", scope, async (tx) => {
    const { code: workflow, version } = await touchDraft(tx, scope, input.definitionId, input.updatedAt);
    const steps = await tx.$queryRaw<{ id: string; position: number }[]>`
      SELECT id::text AS id, position FROM public.workflow_steps
      WHERE tenant_id = ${scope.tenantId}::uuid AND definition_id = ${input.definitionId}::uuid AND deleted_at IS NULL
      ORDER BY position`;
    const index = steps.findIndex((s) => s.id === input.stepId);
    if (index < 0) throw new ConfigRefusal(messages.workflowErrors.draftChanged);
    const target = input.direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= steps.length) throw new ConfigRefusal(t.noNeighbor);
    const [moving, other] = [steps[index], steps[target]];
    // Positions are unique among live steps: the moving one waits past the end while the other takes its place.
    const parked = steps[steps.length - 1].position + 1;
    for (const [stepId, position] of [
      [moving.id, parked],
      [other.id, moving.position],
      [moving.id, other.position],
    ] as const) {
      await tx.$executeRaw`
        UPDATE public.workflow_steps SET position = ${position}
        WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${stepId}::uuid`;
    }
    await audit(tx, "WORKFLOW_DRAFT_UPDATED", input.definitionId, {
      code: workflow,
      version,
      change: "step_moved",
      step_id: moving.id,
      from: index + 1,
      to: target + 1,
    });
    return { place: target + 1 };
  });
}

/** Soft-deletes a step and its participants (theirs first: a participant's policy asks for a live step). */
export function removeStep(scope: SessionScope, input: z.infer<typeof RemoveStep>) {
  return write("workflow_config.remove_step", scope, async (tx) => {
    const { code: workflow, version } = await touchDraft(tx, scope, input.definitionId, input.updatedAt);
    const owned = await tx.$queryRaw<{ found: number }[]>`
      SELECT 1 AS found FROM public.workflow_steps
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${input.stepId}::uuid AND definition_id = ${input.definitionId}::uuid AND deleted_at IS NULL`;
    if (owned.length !== 1) throw new ConfigRefusal(messages.workflowErrors.draftChanged);
    const participants = await tx.$executeRaw`
      UPDATE public.workflow_step_participants SET deleted_at = now()
      WHERE tenant_id = ${scope.tenantId}::uuid AND step_id = ${input.stepId}::uuid AND deleted_at IS NULL`;
    await tx.$executeRaw`
      UPDATE public.workflow_steps SET deleted_at = now()
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${input.stepId}::uuid`;
    await audit(tx, "WORKFLOW_DRAFT_UPDATED", input.definitionId, {
      code: workflow,
      version,
      change: "step_removed",
      step_id: input.stepId,
      participants_removed: participants,
    });
    return {};
  });
}

export function addParticipant(scope: SessionScope, input: z.infer<typeof AddParticipant>) {
  return write("workflow_config.add_participant", scope, async (tx) => {
    const { code: workflow, version } = await touchDraft(tx, scope, input.definitionId, input.updatedAt);
    const { roleId, groupId, userId } = targetColumns(input.target);
    const type = input.target.assigneeType;
    // Checked under the draft's lock, so no other edit of this draft runs in between (the index refuses it anyway).
    const twice = await tx.$queryRaw<{ found: number }[]>`
      SELECT 1 AS found FROM public.workflow_step_participants
      WHERE tenant_id = ${scope.tenantId}::uuid AND step_id = ${input.stepId}::uuid AND deleted_at IS NULL
        AND participant_role = ${input.participantRole}::public.workflow_participant_role
        AND assignee_type = ${type}::public.workflow_assignee_type
        AND role_id IS NOT DISTINCT FROM ${roleId}::uuid AND group_id IS NOT DISTINCT FROM ${groupId}::uuid
        AND user_id IS NOT DISTINCT FROM ${userId}::uuid`;
    if (twice.length > 0) throw new ConfigRefusal(t.participantExists);
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, role_id, group_id, user_id)
      SELECT s.tenant_id, s.id, ${input.participantRole}::public.workflow_participant_role, ${type}::public.workflow_assignee_type,
             ${roleId}::uuid, ${groupId}::uuid, ${userId}::uuid
      FROM public.workflow_steps s
      WHERE s.tenant_id = ${scope.tenantId}::uuid AND s.id = ${input.stepId}::uuid
        AND s.definition_id = ${input.definitionId}::uuid AND s.deleted_at IS NULL
      RETURNING id::text AS id`;
    if (rows.length !== 1) throw new ConfigRefusal(messages.workflowErrors.draftChanged);
    await audit(tx, "WORKFLOW_DRAFT_UPDATED", input.definitionId, {
      code: workflow,
      version,
      change: "participant_added",
      step_id: input.stepId,
      participant_id: rows[0].id,
      participant_role: input.participantRole,
      assignee_type: type,
      role_id: roleId,
      group_id: groupId,
      user_id: userId,
    });
    return { participantId: rows[0].id };
  });
}

export function removeParticipant(scope: SessionScope, input: z.infer<typeof RemoveParticipant>) {
  return write("workflow_config.remove_participant", scope, async (tx) => {
    const { code: workflow, version } = await touchDraft(tx, scope, input.definitionId, input.updatedAt);
    const removed = await tx.$executeRaw`
      UPDATE public.workflow_step_participants p SET deleted_at = now()
      FROM public.workflow_steps s
      WHERE p.tenant_id = ${scope.tenantId}::uuid AND p.id = ${input.participantId}::uuid AND p.deleted_at IS NULL
        AND s.tenant_id = p.tenant_id AND s.id = p.step_id AND s.definition_id = ${input.definitionId}::uuid AND s.deleted_at IS NULL`;
    if (removed !== 1) throw new ConfigRefusal(messages.workflowErrors.draftChanged);
    await audit(tx, "WORKFLOW_DRAFT_UPDATED", input.definitionId, {
      code: workflow,
      version,
      change: "participant_removed",
      participant_id: input.participantId,
    });
    return {};
  });
}

/** Publishes the reviewed draft and retires the published version, in one transaction (workflow_publish). */
export function publishDraft(scope: SessionScope, input: z.infer<typeof DraftRef>) {
  return write("workflow_config.publish", scope, async (tx) => {
    const [row] = await tx.$queryRaw<{ version: number }[]>`
      SELECT public.workflow_publish(${input.definitionId}::uuid, ${input.updatedAt}::timestamptz) AS version`;
    return { version: row.version };
  });
}

/**
 * D66 (PR 5f): gives the current step of a stalled request to one person who can act (workflow_reassign). In one
 * transaction the step's approvers are released, the person becomes its approver and is notified, and the request's
 * history and the audit record it. The database asks again for admin.manage_workflows (edit) and AAL2, and refuses a
 * request that is no longer stalled (someone on the step can act again) or a person who cannot take it.
 */
export function reassignStep(scope: SessionScope & { aal: "aal2" }, input: z.infer<typeof ReassignStep>) {
  return write("workflow_config.reassign", scope, async (tx) => {
    // $executeRaw: the function returns void, which a query result cannot carry.
    await tx.$executeRaw`
      SELECT public.workflow_reassign(${input.requestId}::uuid, ${input.toUserId}::uuid, ${input.comment ?? null}::text)`;
    return {};
  });
}

// ─── Reads, under RLS ──────────────────────────────────────────────────────

export interface DefinitionRow {
  id: string;
  code: string;
  version: number;
  name: string;
  description: string | null;
  objectType: string;
  status: DefinitionStatus;
  publishedAt: string | null;
  retiredAt: string | null;
  updatedAt: string;
}

export interface WorkflowSummary {
  code: string;
  name: string;
  objectType: string;
  /** The version the list links to: the draft when there is one, else the published one, else the latest. */
  href: string;
  versions: { id: string; version: number; status: DefinitionStatus }[];
  updatedAt: string;
}

export type Target =
  | { assigneeType: "direct_manager" | "second_manager" }
  | { assigneeType: "rbp_role"; roleId: string; name: string | null }
  | { assigneeType: "dynamic_group"; groupId: string; name: string | null }
  | {
      assigneeType: "person";
      userId: string;
      person: { firstName: string; lastName: string; email: string | null; canAct: boolean; hasAccount: boolean } | null;
    };

export interface ParticipantRow {
  id: string;
  participantRole: ParticipantRole;
  target: Target;
}

export interface StepRow {
  id: string;
  position: number;
  target: Target;
  participants: ParticipantRow[];
}

export interface WorkflowDetail {
  definition: DefinitionRow;
  versions: DefinitionRow[];
  steps: StepRow[];
  roles: { id: string; name: string }[];
  groups: { id: string; name: string }[];
}

const DefinitionDb = z.object({
  id: z.string(),
  code: z.string(),
  version: z.number().int(),
  name: z.string(),
  description: z.string().nullable(),
  object_type: z.string(),
  status: z.enum(DEFINITION_STATUSES),
  published_at: z.string().nullable(),
  retired_at: z.string().nullable(),
  updated_at: z.string(),
});
const DEFINITION_COLUMNS = "id, code, version, name, description, object_type, status, published_at, retired_at, updated_at";

function toDefinition(row: z.infer<typeof DefinitionDb>): DefinitionRow {
  return {
    id: row.id,
    code: row.code,
    version: row.version,
    name: row.name,
    description: row.description,
    objectType: row.object_type,
    status: row.status,
    publishedAt: row.published_at,
    retiredAt: row.retired_at,
    updatedAt: row.updated_at,
  };
}

type Load<T> = { data: T; error: null } | { data: null; error: string };

/** Every live workflow of the tenant, one row per code with its versions (newest first). */
export async function loadWorkflowList(): Promise<Load<WorkflowSummary[]>> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("workflow_definitions")
    .select(DEFINITION_COLUMNS)
    .is("deleted_at", null)
    .order("code")
    .order("version", { ascending: false });
  if (error) return { data: null, error: await safeError("workflow_config.list", error, t.loadError) };
  const parsed = z.array(DefinitionDb).safeParse(data);
  if (!parsed.success) return { data: null, error: await safeError("workflow_config.list_shape", parsed.error, t.loadError) };

  const byCode = new Map<string, DefinitionRow[]>();
  for (const row of parsed.data.map(toDefinition)) byCode.set(row.code, [...(byCode.get(row.code) ?? []), row]);
  const list = [...byCode.values()].map((versions): WorkflowSummary => {
    const latest = versions[0];
    const shown = versions.find((v) => v.status === "draft") ?? versions.find((v) => v.status === "published") ?? latest;
    return {
      code: latest.code,
      name: shown.name,
      objectType: latest.objectType,
      href: shown.id,
      versions: versions.map(({ id: versionId, version, status }) => ({ id: versionId, version, status })),
      updatedAt: versions.map((v) => v.updatedAt).sort().at(-1) ?? latest.updatedAt,
    };
  });
  list.sort((a, b) => a.name.localeCompare(b.name, "es-MX"));
  return { data: list, error: null };
}

/** D66 (PR 5f): a pending request none of whose current step's approvers can act. */
export interface StalledRequest {
  requestId: string;
  workflowCode: string;
  workflowName: string;
  objectType: string;
  subjectName: string;
  initiatorName: string;
  /** The current step's place in its route (1, 2, …). */
  stepNumber: number;
  /** Since the step's approvers were named, and that instant in the tenant's time zone (formatted on the server). */
  waitingSince: string;
  waitingLabel: string;
  /** The step's approvers, none of whom can act (on leave, inactive, terminated or without an account). */
  approvers: string[];
}

/** D66 (PR 5f): at most this many stalled requests are listed, the ones waiting longest (every list is bounded, 9b). */
export const STALLED_LIMIT = 200;

/** The stalled requests listed, and whether more are waiting past STALLED_LIMIT. */
export interface StalledList {
  rows: StalledRequest[];
  truncated: boolean;
}

const StalledDb = z.object({
  request_id: z.guid(),
  workflow_code: z.string(),
  workflow_name: z.string(),
  object_type: z.string(),
  subject_name: z.string(),
  initiator_name: z.string(),
  step_number: z.number().int().positive(),
  waiting_since: z.string(),
  approvers: z.array(z.string()),
});

/**
 * The tenant's stalled requests, the longest waiting first (workflow_stalled_requests: the requests' policies show a
 * request to its participants only, so the function reads them for whoever holds admin.manage_workflows, view or edit,
 * and returns nothing to anyone else). A request whose module is off stays frozen and is not listed. At most `limit`
 * (STALLED_LIMIT; a test passes a smaller one): the row past it only says there are more.
 */
export async function loadStalledRequests(timeZone: string, limit = STALLED_LIMIT): Promise<Load<StalledList>> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .rpc("workflow_stalled_requests")
    .order("waiting_since", { ascending: true })
    .order("request_id", { ascending: true })
    .limit(limit + 1);
  if (error) return { data: null, error: await safeError("workflow_config.stalled", error, t.stalled.loadError) };
  const parsed = z.array(StalledDb).safeParse(data);
  if (!parsed.success) return { data: null, error: await safeError("workflow_config.stalled_shape", parsed.error, t.stalled.loadError) };
  const rows = parsed.data.slice(0, limit).map((row) => ({
    requestId: row.request_id,
    workflowCode: row.workflow_code,
    workflowName: row.workflow_name,
    objectType: row.object_type,
    subjectName: row.subject_name,
    initiatorName: row.initiator_name,
    stepNumber: row.step_number,
    waitingSince: row.waiting_since,
    waitingLabel: formatInstant(row.waiting_since, timeZone),
    approvers: row.approvers,
  }));
  return { data: { rows, truncated: parsed.data.length > limit }, error: null };
}

const StepDb = z.object({
  id: z.string(),
  position: z.number().int(),
  assignee_type: z.enum(ASSIGNEE_TYPES),
  role_id: z.string().nullable(),
  group_id: z.string().nullable(),
  user_id: z.string().nullable(),
});
const ParticipantDb = StepDb.omit({ position: true }).extend({ step_id: z.string(), participant_role: z.enum(PARTICIPANT_ROLES) });
const NamedDb = z.object({ id: z.string(), name: z.string() });
const PersonDb = z.object({
  id: z.string(),
  first_name: z.string(),
  last_name: z.string(),
  email: z.string().nullable(),
  status: z.string(),
  deleted_at: z.string().nullable(),
  is_anonymized: z.boolean(),
  auth_uid: z.string().nullable(),
});

/**
 * One version with its route, the code's other versions and the roles and
 * groups an administrator can pick. Null when the version does not exist, is
 * another tenant's or was deleted (the page answers 404).
 */
export async function loadWorkflow(definitionId: string): Promise<Load<WorkflowDetail | null>> {
  const supabase = await createClient();
  const fail = async (event: string, error: unknown): Promise<Load<WorkflowDetail | null>> => ({
    data: null,
    error: await safeError(event, error, t.detailLoadError),
  });

  // Three rounds: the version with what depends only on its id; then its code's versions and the steps'
  // participants; then the people they name.
  const [head, stepsRes, rolesRes, groupsRes] = await Promise.all([
    supabase.from("workflow_definitions").select(DEFINITION_COLUMNS).eq("id", definitionId).is("deleted_at", null).maybeSingle(),
    supabase
      .from("workflow_steps")
      .select("id, position, assignee_type, role_id, group_id, user_id")
      .eq("definition_id", definitionId)
      .is("deleted_at", null)
      .order("position"),
    // D63: a deactivated role or group is not offered.
    supabase.from("permission_roles").select("id, name").is("deleted_at", null).order("name"),
    supabase.from("permission_groups").select("id, name").is("deleted_at", null).order("name"),
  ]);
  if (head.error) return fail("workflow_config.detail", head.error);
  if (!head.data) return { data: null, error: null };
  const definition = DefinitionDb.safeParse(head.data);
  if (!definition.success) return fail("workflow_config.detail_shape", definition.error);
  const firstError = stepsRes.error ?? rolesRes.error ?? groupsRes.error;
  if (firstError) return fail("workflow_config.detail_related", firstError);
  const steps = z.array(StepDb).safeParse(stepsRes.data);
  const roles = z.array(NamedDb).safeParse(rolesRes.data);
  const groups = z.array(NamedDb).safeParse(groupsRes.data);
  if (!steps.success || !roles.success || !groups.success) {
    return fail("workflow_config.detail_related_shape", new Error("unexpected row shape"));
  }

  const stepIds = steps.data.map((s) => s.id);
  const [versionsRes, participantsRes] = await Promise.all([
    supabase
      .from("workflow_definitions")
      .select(DEFINITION_COLUMNS)
      .eq("code", definition.data.code)
      .is("deleted_at", null)
      .order("version", { ascending: false }),
    supabase
      .from("workflow_step_participants")
      .select("id, step_id, participant_role, assignee_type, role_id, group_id, user_id")
      // No step, no participant: an id that matches nothing keeps the query's shape.
      .in("step_id", stepIds.length > 0 ? stepIds : ["00000000-0000-0000-0000-000000000000"])
      .is("deleted_at", null)
      .order("created_at"),
  ]);
  if (versionsRes.error) return fail("workflow_config.detail_versions", versionsRes.error);
  if (participantsRes.error) return fail("workflow_config.detail_participants", participantsRes.error);
  const versions = z.array(DefinitionDb).safeParse(versionsRes.data);
  const participants = z.array(ParticipantDb).safeParse(participantsRes.data);
  if (!versions.success || !participants.success) {
    return fail("workflow_config.detail_versions_shape", new Error("unexpected row shape"));
  }

  const userIds = [...new Set([...steps.data, ...participants.data].map((r) => r.user_id).filter((u): u is string => u !== null))];
  let personRows: unknown = [];
  if (userIds.length > 0) {
    const { data: rows, error } = await supabase
      .from("users")
      .select("id, first_name, last_name, email, status, deleted_at, is_anonymized, auth_uid")
      .in("id", userIds);
    if (error) return fail("workflow_config.detail_people", error);
    personRows = rows;
  }
  const people = z.array(PersonDb).safeParse(personRows);
  if (!people.success) return fail("workflow_config.detail_people_shape", people.error);

  const roleNames = new Map(roles.data.map((r) => [r.id, r.name]));
  const groupNames = new Map(groups.data.map((g) => [g.id, g.name]));
  const personById = new Map(people.data.map((p) => [p.id, p]));
  // The CHECK workflow_*_assignee_target keeps each row's target; a row without it is a failed read, not "".
  const required = (value: string | null): string => {
    if (value === null) throw new TypeError("a route row without the target its type names");
    return value;
  };
  const target = (row: z.infer<typeof ParticipantDb> | z.infer<typeof StepDb>): Target => {
    switch (row.assignee_type) {
      case "rbp_role": {
        const roleId = required(row.role_id);
        return { assigneeType: "rbp_role", roleId, name: roleNames.get(roleId) ?? null };
      }
      case "dynamic_group": {
        const groupId = required(row.group_id);
        return { assigneeType: "dynamic_group", groupId, name: groupNames.get(groupId) ?? null };
      }
      case "person": {
        const userId = required(row.user_id);
        const p = personById.get(userId);
        return {
          assigneeType: "person",
          userId,
          person: p
            ? {
                firstName: p.first_name,
                lastName: p.last_name,
                email: p.email,
                // The same test as workflow_user_can_act(): active, not deleted, not anonymized, with an account.
                canAct: p.status === "ACTIVE" && p.deleted_at === null && !p.is_anonymized && p.auth_uid !== null,
                hasAccount: p.auth_uid !== null,
              }
            : null,
        };
      }
      case "direct_manager":
      case "second_manager":
        return { assigneeType: row.assignee_type };
    }
  };

  try {
    return {
      data: {
        definition: toDefinition(definition.data),
        versions: versions.data.map(toDefinition),
        steps: steps.data.map((s) => ({
          id: s.id,
          position: s.position,
          target: target(s),
          participants: participants.data
            .filter((p) => p.step_id === s.id)
            .map((p) => ({ id: p.id, participantRole: p.participant_role, target: target(p) })),
        })),
        roles: roles.data,
        groups: groups.data,
      },
      error: null,
    };
  } catch (error) {
    return fail("workflow_config.detail_route_shape", error);
  }
}

/**
 * Everything one version's page shows, with its dates already written in the
 * tenant's time zone (D42). The page renders it, and every editing Server
 * Action returns it once its change is saved, so the editor shows the saved
 * state without rendering the route again (see the Server Actions).
 */
export interface WorkflowView {
  definition: DefinitionRow & { publishedAtText: string; retiredAtText: string; updatedAtText: string };
  versions: { id: string; version: number; status: DefinitionStatus; publishedAtText: string; retiredAtText: string }[];
  /** The code's live draft, when this version is not it. */
  draft: { id: string; version: number } | null;
  /** The code's published version, when this version is not it. */
  published: { id: string; version: number } | null;
  steps: StepRow[];
  roles: { id: string; name: string }[];
  groups: { id: string; name: string }[];
}

export async function loadWorkflowView(definitionId: string, timeZone: string): Promise<Load<WorkflowView | null>> {
  const read = await loadWorkflow(definitionId);
  if (read.error !== null || read.data === null) return read.error !== null ? read : { data: null, error: null };
  const { definition, versions, steps, roles, groups } = read.data;
  const at = (value: string | null) => formatInstant(value, timeZone);
  const other = (status: DefinitionStatus) => {
    const found = versions.find((v) => v.status === status && v.id !== definition.id);
    return found ? { id: found.id, version: found.version } : null;
  };
  return {
    data: {
      definition: {
        ...definition,
        publishedAtText: at(definition.publishedAt),
        retiredAtText: at(definition.retiredAt),
        updatedAtText: at(definition.updatedAt),
      },
      versions: versions.map((v) => ({
        id: v.id,
        version: v.version,
        status: v.status,
        publishedAtText: at(v.publishedAt),
        retiredAtText: at(v.retiredAt),
      })),
      draft: other("draft"),
      published: other("published"),
      steps,
      roles,
      groups,
    },
    error: null,
  };
}
