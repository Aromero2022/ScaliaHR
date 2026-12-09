// D63, Phase 11 PR 2b: the writes of «Gestionar grupos», as SuccessFactors'
// Manage Permission Groups. Each one is one transaction through prisma_app
// with the session's claims (asSession): the per-tenant lock first, then the
// writes and their audit entries (write_audit_log, in the same transaction).
// No adminPrisma: the policies (admin.manage_permission_groups, edit) and the
// safeguards of 20261208000600 apply to every write here.
//
// A static group's members are written here; a dynamic group's members are
// never written by the app: its criteria are, and the database's refresh
// (rbp_refresh.process, 20261208000400) writes the members at COMMIT and
// audits GROUP_MEMBERS_REFRESHED. Criteria within one kind are OR'ed (one row
// per value) and the kinds are AND'ed.
//
// The functions leave the write token (D28), zod, AAL2 and can() to their
// caller: only the Server Actions of manage-groups/actions.ts import them.
import "server-only";
import { z } from "zod";
import { Prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { RBP_ERROR_MESSAGES, rbpErrorCode } from "./roles";
import { auditContext, errorText, lockTenant, sqlState, type Tx } from "./session-write";

const t = messages.groups.errors;

export type GroupResult<T> = { success: true; data: T } | { success: false; error: string };

// ─── Input ─────────────────────────────────────────────────────────────────

/** At most this many people in a static group edited at once, and options per criterion. */
export const MAX_MEMBERS = 500;
export const MAX_OPTIONS = 50;

const id = z.guid();
const name = z.string().trim().min(1, t.name).max(120, t.name);
const description = z
  .string()
  .trim()
  .max(500, t.description)
  .transform((value) => (value === "" ? null : value));
const updatedAt = z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/);
const ids = (max: number) =>
  z
    .array(id)
    .max(max, t.tooMany)
    .transform((list) => [...new Set(list)]);

export const Criteria = z
  .object({
    departmentIds: ids(MAX_OPTIONS),
    locationIds: ids(MAX_OPTIONS),
    positionIds: ids(MAX_OPTIONS),
    legalEntityIds: ids(MAX_OPTIONS),
    hasDirectReports: z.boolean(),
  })
  .strict();
export type GroupCriteria = z.infer<typeof Criteria>;

export function criteriaCount(c: GroupCriteria): number {
  return c.departmentIds.length + c.locationIds.length + c.positionIds.length + c.legalEntityIds.length + (c.hasDirectReports ? 1 : 0);
}

const Membership = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("static"), memberIds: ids(MAX_MEMBERS) }).strict(),
  z
    .object({ kind: z.literal("dynamic"), criteria: Criteria })
    .strict()
    .refine((m) => criteriaCount(m.criteria) > 0, t.noCriteria),
]);

export const CreateGroup = z.object({ name, description, membership: Membership }).strict();
export const UpdateGroup = z.object({ groupId: id, updatedAt, name, description, membership: Membership }).strict();
export const CopyGroup = z.object({ groupId: id, name }).strict();
export const DeactivateGroup = z.object({ groupId: id, updatedAt }).strict();
export const PreviewGroup = z.object({ criteria: Criteria }).strict();

/** The first message of a failed parse: the field's own text, or the generic one. */
export function groupInputError(error: z.ZodError): string {
  const message = error.issues[0]?.message;
  return message && Object.values(t).includes(message as never) ? message : t.invalidInput;
}

// ─── Errors ────────────────────────────────────────────────────────────────

/** A refusal the app itself decides, with the text the person reads. */
class GroupRefusal extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "GroupRefusal";
  }
}

/** What the person reads for a failed write; every failure is logged with the request id (D27). */
async function groupError(event: string, error: unknown): Promise<string> {
  if (error instanceof GroupRefusal) return safeError(event, error, error.userMessage);
  const state = sqlState(error);
  // permission_groups_tenant_name_live: a live group already has the name.
  if (state === "23505") return safeError(event, error, t.nameTaken);
  // A person, department, location, position or legal entity of another tenant, or one that is gone.
  if (state === "23503") return safeError(event, error, t.unavailable);
  // D66 (PR 5b): a department, location or legal entity not active or not valid today (mdf_criteria_reference_check).
  if (state === "23514" && /\bmdf\.reference_not_valid\b/.test(errorText(error))) return safeError(event, error, t.unavailable);
  // The policies refused: the session lost admin.manage_permission_groups (edit).
  if (state === "42501" && !rbpErrorCode(error)) return safeError(event, error, t.noPermission);
  const code = rbpErrorCode(error);
  if (code) return safeError(`${event}.${code}`, error, RBP_ERROR_MESSAGES[code]);
  return safeError(event, error, t.saveError);
}

// ─── Writes ────────────────────────────────────────────────────────────────

type AuditAction =
  | "GROUP_CREATED"
  | "GROUP_UPDATED"
  | "GROUP_DELETED"
  | "GROUP_CRITERIA_UPDATED"
  | "GROUP_MEMBER_ADDED"
  | "GROUP_MEMBER_REMOVED";

/** An audit entry about one group, in the write's own transaction: write_audit_log() takes the tenant and the actor from the claims. */
async function audit(tx: Tx, action: AuditAction, groupId: string, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, 'permission_group', ${groupId},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

async function write<T>(event: string, scope: SessionScope, fn: (tx: Tx) => Promise<T>): Promise<GroupResult<T>> {
  try {
    return {
      success: true,
      data: await asSession(scope, async (tx) => {
        await lockTenant(tx, scope);
        return fn(tx);
      }),
    };
  } catch (error) {
    return { success: false, error: await groupError(event, error) };
  }
}

interface GroupRow {
  name: string;
  description: string | null;
  kind: "static" | "dynamic";
}

/**
 * Claims the group at the version the editor saw (an optimistic check) and moves its updated_at, only if it is
 * still live with the updated_at they saw and is not «Todos los empleados».
 */
async function touchGroup(tx: Tx, scope: SessionScope, groupId: string, seen: string): Promise<GroupRow> {
  const rows = await tx.$queryRaw<GroupRow[]>`
    UPDATE public.permission_groups SET updated_at = now()
    WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${groupId}::uuid AND updated_at = ${seen}::timestamptz
      AND deleted_at IS NULL AND NOT is_system
    RETURNING name, description, kind::text AS kind`;
  if (rows.length === 1) return rows[0];
  const live = await tx.$queryRaw<{ is_system: boolean }[]>`
    SELECT is_system FROM public.permission_groups
    WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${groupId}::uuid AND deleted_at IS NULL`;
  if (live.length === 0) throw new GroupRefusal(t.notFound);
  throw new GroupRefusal(live[0].is_system ? t.systemGroup : t.changed);
}

async function addMembers(tx: Tx, scope: SessionScope, groupId: string, userIds: readonly string[]): Promise<void> {
  if (userIds.length === 0) return;
  const added = await tx.$queryRaw<{ id: string; user_id: string }[]>`
    INSERT INTO public.group_members (tenant_id, group_id, user_id)
    SELECT ${scope.tenantId}::uuid, ${groupId}::uuid, u FROM unnest(${userIds}::uuid[]) AS u
    RETURNING id::text AS id, user_id::text AS user_id`;
  await audit(tx, "GROUP_MEMBER_ADDED", groupId, { member_ids: added.map((m) => m.id), user_ids: added.map((m) => m.user_id) });
}

/** A static group's members as they should end: the missing ones are added, the others removed. */
async function setMembers(tx: Tx, scope: SessionScope, groupId: string, userIds: readonly string[]): Promise<void> {
  const removed = await tx.$queryRaw<{ id: string; user_id: string }[]>`
    UPDATE public.group_members SET deleted_at = now()
    WHERE tenant_id = ${scope.tenantId}::uuid AND group_id = ${groupId}::uuid AND deleted_at IS NULL
      AND NOT (user_id = ANY(${userIds}::uuid[]))
    RETURNING id::text AS id, user_id::text AS user_id`;
  if (removed.length > 0) {
    await audit(tx, "GROUP_MEMBER_REMOVED", groupId, { member_ids: removed.map((m) => m.id), user_ids: removed.map((m) => m.user_id) });
  }
  const live = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT user_id::text AS user_id FROM public.group_members
    WHERE tenant_id = ${scope.tenantId}::uuid AND group_id = ${groupId}::uuid AND deleted_at IS NULL`;
  const have = new Set(live.map((m) => m.user_id));
  await addMembers(tx, scope, groupId, userIds.filter((u) => !have.has(u)));
}

type CriterionColumn = "department_id" | "location_id" | "position_id" | "legal_entity_id" | "has_direct_reports";

/** One criteria row per value, as "column:value", the shape both the input and the table reduce to. */
function criteriaPairs(c: GroupCriteria): string[] {
  return [
    ...c.departmentIds.map((v) => `department_id:${v}`),
    ...c.locationIds.map((v) => `location_id:${v}`),
    ...c.positionIds.map((v) => `position_id:${v}`),
    ...c.legalEntityIds.map((v) => `legal_entity_id:${v}`),
    ...(c.hasDirectReports ? ["has_direct_reports:true"] : []),
  ];
}

// A constant, never input: the criteria row as "column:value".
const PAIR_SQL = Prisma.raw(`CASE
  WHEN department_id IS NOT NULL THEN 'department_id:' || department_id
  WHEN location_id IS NOT NULL THEN 'location_id:' || location_id
  WHEN position_id IS NOT NULL THEN 'position_id:' || position_id
  WHEN legal_entity_id IS NOT NULL THEN 'legal_entity_id:' || legal_entity_id
  ELSE 'has_direct_reports:true' END`);

async function insertCriterion(tx: Tx, scope: SessionScope, groupId: string, pair: string): Promise<void> {
  const [column, value] = pair.split(":") as [CriterionColumn, string];
  const v = (c: CriterionColumn) => (column === c ? value : null);
  await tx.$executeRaw`
    INSERT INTO public.permission_group_criteria
      (tenant_id, group_id, department_id, location_id, position_id, legal_entity_id, has_direct_reports)
    VALUES (${scope.tenantId}::uuid, ${groupId}::uuid, ${v("department_id")}::uuid, ${v("location_id")}::uuid,
      ${v("position_id")}::uuid, ${v("legal_entity_id")}::uuid, ${column === "has_direct_reports" ? true : null}::boolean)`;
}

/** A dynamic group's criteria as they should end; a criterion is never edited, only removed and added. */
async function setCriteria(tx: Tx, scope: SessionScope, groupId: string, criteria: GroupCriteria): Promise<void> {
  const wanted = criteriaPairs(criteria);
  const live = await tx.$queryRaw<{ id: string; pair: string }[]>`
    SELECT id::text AS id, ${PAIR_SQL} AS pair FROM public.permission_group_criteria
    WHERE tenant_id = ${scope.tenantId}::uuid AND group_id = ${groupId}::uuid AND deleted_at IS NULL`;
  const stale = live.filter((c) => !wanted.includes(c.pair));
  // Audited from what the UPDATE returned, not from the plan.
  const removed =
    stale.length === 0
      ? []
      : await tx.$queryRaw<{ pair: string }[]>`
          UPDATE public.permission_group_criteria SET deleted_at = now()
          WHERE tenant_id = ${scope.tenantId}::uuid AND id = ANY(${stale.map((c) => c.id)}::uuid[])
            AND deleted_at IS NULL
          RETURNING ${PAIR_SQL} AS pair`;
  const have = new Set(live.map((c) => c.pair));
  const added = wanted.filter((p) => !have.has(p));
  for (const pair of added) await insertCriterion(tx, scope, groupId, pair);
  if (removed.length > 0 || added.length > 0) {
    await audit(tx, "GROUP_CRITERIA_UPDATED", groupId, { added, removed: removed.map((c) => c.pair) });
  }
}

/** A new group with its people (static) or its criteria (dynamic), in one transaction. */
export function createGroup(scope: SessionScope, input: z.infer<typeof CreateGroup>) {
  return write("manage_groups.create", scope, async (tx) => {
    const { membership } = input;
    const [group] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO public.permission_groups (tenant_id, name, description, kind)
      VALUES (${scope.tenantId}::uuid, ${input.name}, ${input.description}, ${membership.kind}::public.rbp_group_kind)
      RETURNING id::text AS id`;
    await audit(tx, "GROUP_CREATED", group.id, { name: input.name, kind: membership.kind });
    if (membership.kind === "static") await addMembers(tx, scope, group.id, membership.memberIds);
    else await setCriteria(tx, scope, group.id, membership.criteria);
    return { groupId: group.id };
  });
}

/** An edit: name and description, and the people or criteria as they should end. The kind does not change. */
export function updateGroup(scope: SessionScope, input: z.infer<typeof UpdateGroup>) {
  return write("manage_groups.update", scope, async (tx) => {
    const before = await touchGroup(tx, scope, input.groupId, input.updatedAt);
    if (before.kind !== input.membership.kind) throw new GroupRefusal(RBP_ERROR_MESSAGES["rbp.group_kind_fixed"]);
    if (before.name !== input.name || before.description !== input.description) {
      await tx.$executeRaw`
        UPDATE public.permission_groups SET name = ${input.name}, description = ${input.description}
        WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${input.groupId}::uuid`;
      await audit(tx, "GROUP_UPDATED", input.groupId, {
        name: before.name === input.name ? undefined : { from: before.name, to: input.name },
        description_changed: before.description !== input.description,
      });
    }
    if (input.membership.kind === "static") await setMembers(tx, scope, input.groupId, input.membership.memberIds);
    else await setCriteria(tx, scope, input.groupId, input.membership.criteria);
    return { groupId: input.groupId };
  });
}

/** «Copiar grupo»: a new group of the same kind with the source's people or criteria; no grants. */
export function copyGroup(scope: SessionScope, input: z.infer<typeof CopyGroup>) {
  return write("manage_groups.copy", scope, async (tx) => {
    const source = await tx.$queryRaw<(GroupRow & { is_system: boolean })[]>`
      SELECT name, description, kind::text AS kind, is_system FROM public.permission_groups
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${input.groupId}::uuid AND deleted_at IS NULL`;
    if (source.length !== 1) throw new GroupRefusal(t.notFound);
    if (source[0].is_system) throw new GroupRefusal(t.systemGroup);
    const [group] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO public.permission_groups (tenant_id, name, description, kind)
      VALUES (${scope.tenantId}::uuid, ${input.name}, ${source[0].description}, ${source[0].kind}::public.rbp_group_kind)
      RETURNING id::text AS id`;
    await audit(tx, "GROUP_CREATED", group.id, { name: input.name, kind: source[0].kind, copied_from: input.groupId });
    if (source[0].kind === "static") {
      const members = await tx.$queryRaw<{ user_id: string }[]>`
        SELECT user_id::text AS user_id FROM public.group_members
        WHERE tenant_id = ${scope.tenantId}::uuid AND group_id = ${input.groupId}::uuid AND deleted_at IS NULL
        ORDER BY user_id`;
      await addMembers(tx, scope, group.id, members.map((m) => m.user_id));
    } else {
      const criteria = await tx.$queryRaw<{ pair: string }[]>`
        SELECT ${PAIR_SQL} AS pair FROM public.permission_group_criteria
        WHERE tenant_id = ${scope.tenantId}::uuid AND group_id = ${input.groupId}::uuid AND deleted_at IS NULL ORDER BY 1`;
      for (const { pair } of criteria) await insertCriterion(tx, scope, group.id, pair);
      await audit(tx, "GROUP_CRITERIA_UPDATED", group.id, { added: criteria.map((c) => c.pair), removed: [] });
    }
    return { groupId: group.id };
  });
}

/** Soft delete: refused by the database while a grant uses the group (safeguard 7), and never for «Todos los empleados». */
export function deactivateGroup(scope: SessionScope, input: z.infer<typeof DeactivateGroup>) {
  return write("manage_groups.deactivate", scope, async (tx) => {
    const before = await touchGroup(tx, scope, input.groupId, input.updatedAt);
    await tx.$executeRaw`
      UPDATE public.permission_groups SET deleted_at = now()
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${input.groupId}::uuid`;
    await audit(tx, "GROUP_DELETED", input.groupId, { name: before.name, kind: before.kind });
    return { groupId: input.groupId };
  });
}

/**
 * How many people the criteria match, with the refresh's own definition
 * (rbp_group_preview_count): null under 5, so a preview never singles anyone out.
 */
export async function previewGroup(scope: SessionScope, criteria: GroupCriteria): Promise<GroupResult<{ count: number | null }>> {
  try {
    const rows = await asSession(scope, (tx) =>
      tx.$queryRaw<{ count: number | null }[]>`
        SELECT public.rbp_group_preview_count(${criteria.departmentIds}::uuid[], ${criteria.locationIds}::uuid[],
          ${criteria.positionIds}::uuid[], ${criteria.legalEntityIds}::uuid[], ${criteria.hasDirectReports}) AS count`,
    );
    // The function always answers one row; anything else is an error, not «menos de 5».
    if (rows.length !== 1) throw new Error(`rbp_group_preview_count returned ${rows.length} rows`);
    return { success: true, data: { count: rows[0].count } };
  } catch (error) {
    return { success: false, error: await safeError("manage_groups.preview", error, t.previewError) };
  }
}
