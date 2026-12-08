// D65 (Phase 11, PR 4a): the Picklist Center's writes. They run through
// prisma_app with the session's claims and its AAL2 (asSession): RLS asks
// admin.manage_picklists (edit) and requesting_aal2() for every INSERT and
// UPDATE, prisma_app holds UPDATE of the editable columns only, and the
// database's guards refuse the rest (codes, is_system, is_locked, the
// cascade, es-MX required). Each write, under the tenant's picklist lock,
// writes its rows and its audit entry with write_audit_log() in one
// transaction. Nothing is deleted: a value is deactivated or its validity
// ends; no role holds DELETE.
import "server-only";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { auditContext, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import {
  PICKLIST_LOCALES,
  type CreatePicklistInput,
  type CreateValueInput,
  type Labels,
  type PicklistLocale,
  type PicklistStatus,
  type SetValueStatusInput,
  type UpdatePicklistInput,
  type UpdateValueInput,
} from "./model";

const t = messages.picklistsPage.errors;

export type PicklistResult<T> = { success: true; data: T } | { success: false; error: string };

export type PicklistAuditAction =
  | "PICKLIST_CREATED"
  | "PICKLIST_UPDATED"
  | "PICKLIST_VALUE_CREATED"
  | "PICKLIST_VALUE_UPDATED"
  | "PICKLIST_VALUE_ACTIVATED"
  | "PICKLIST_VALUE_DEACTIVATED";

// ─── Errors ────────────────────────────────────────────────────────────────

/** A refusal the app itself decides, with the text the person reads. */
class PicklistRefusal extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "PicklistRefusal";
  }
}

const GUARD_CODES = [
  "picklist.parent_required",
  "picklist.parent_not_allowed",
  "picklist.parent_wrong_picklist",
  "picklist.value_locked",
] as const;
type GuardCode = (typeof GUARD_CODES)[number];

/** The raw query's error text (P2010's meta.message), or "". */
function errorText(error: unknown): string {
  const meta = (error as { meta?: { message?: unknown } } | null)?.meta;
  return typeof meta?.message === "string" ? meta.message : "";
}

/** The guard's own code in a raw query's error, or null. */
export function picklistGuardCode(error: unknown): GuardCode | null {
  const text = errorText(error);
  return GUARD_CODES.find((code) => new RegExp(`\\b${code.replace(".", "\\.")}\\b`).test(text)) ?? null;
}

/**
 * What the person reads for a failed write; every failure is logged with the
 * request id (D27). `duplicate` is the text of a unique violation, which the
 * write knows (a picklist's code, or a value's within its picklist).
 */
async function picklistError(event: string, error: unknown, duplicate: string): Promise<string> {
  if (error instanceof PicklistRefusal) return safeError(event, error, error.userMessage);
  const guard = picklistGuardCode(error);
  if (guard) return safeError(`${event}.${guard}`, error, t[guard]);
  const state = sqlState(error);
  const text = errorText(error);
  if (state === "23505") return safeError(event, error, duplicate);
  if (state === "23514" && /picklists_system_active/.test(text)) return safeError(event, error, t["picklist.system_active"]);
  if (state === "23503") return safeError(event, error, t.notFound);
  // The policy refused (admin.manage_picklists or AAL2 lost), or a frozen column.
  if (state === "42501") return safeError(event, error, t.noPermission);
  return safeError(event, error, t.saveError);
}

// ─── Shared ────────────────────────────────────────────────────────────────

/** The per-tenant lock of the Picklist Center's writes (6505): one write per tenant at a time. */
async function lockPicklists(tx: Tx, scope: SessionScope): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(6505, hashtext(${scope.tenantId}::uuid::text))::text AS locked`;
}

async function audit(tx: Tx, action: PicklistAuditAction, entityType: "picklist" | "picklist_value", id: string, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, ${entityType}, ${id},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

async function write<T>(
  event: string,
  scope: SessionScope,
  fn: (tx: Tx) => Promise<T>,
  duplicate: string = t.saveError,
): Promise<PicklistResult<T>> {
  try {
    return {
      success: true,
      data: await asSession({ ...scope, aal: "aal2" }, async (tx) => {
        await lockPicklists(tx, scope);
        return fn(tx);
      }),
    };
  } catch (error) {
    return { success: false, error: await picklistError(event, error, duplicate) };
  }
}

type LabelTable = "picklist_labels" | "picklist_value_labels";

async function readLabels(tx: Tx, table: LabelTable, id: string): Promise<Labels> {
  const rows =
    table === "picklist_labels"
      ? await tx.$queryRaw<{ locale: string; label: string }[]>`SELECT locale, label FROM public.picklist_labels WHERE picklist_id = ${id}::uuid`
      : await tx.$queryRaw<{ locale: string; label: string }[]>`SELECT locale, label FROM public.picklist_value_labels WHERE value_id = ${id}::uuid`;
  const labels: Labels = {};
  for (const row of rows) if ((PICKLIST_LOCALES as readonly string[]).includes(row.locale)) labels[row.locale as PicklistLocale] = row.label;
  return labels;
}

/**
 * Writes the labels given; a label is never deleted (no role holds DELETE),
 * so a locale once labelled cannot be emptied. Returns the changes, old and new.
 */
async function writeLabels(
  tx: Tx,
  table: LabelTable,
  tenantId: string,
  id: string,
  before: Labels,
  next: Labels,
): Promise<Record<string, { old: string | null; new: string }>> {
  const changes: Record<string, { old: string | null; new: string }> = {};
  for (const locale of PICKLIST_LOCALES) {
    const label = next[locale];
    if (label === undefined) {
      if (before[locale] !== undefined) throw new PicklistRefusal(t.labelCannotClear);
      continue;
    }
    if (before[locale] === label) continue;
    if (table === "picklist_labels") {
      await tx.$queryRaw`
        INSERT INTO public.picklist_labels (tenant_id, picklist_id, locale, label)
        VALUES (${tenantId}::uuid, ${id}::uuid, ${locale}, ${label})
        ON CONFLICT (tenant_id, picklist_id, locale) DO UPDATE SET label = EXCLUDED.label
        RETURNING locale`;
    } else {
      await tx.$queryRaw`
        INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label)
        VALUES (${tenantId}::uuid, ${id}::uuid, ${locale}, ${label})
        ON CONFLICT (tenant_id, value_id, locale) DO UPDATE SET label = EXCLUDED.label
        RETURNING locale`;
    }
    changes[locale] = { old: before[locale] ?? null, new: label };
  }
  return changes;
}

// ─── Picklists ─────────────────────────────────────────────────────────────

/** Creates a customer picklist with its name (es-MX required, checked at commit by the database too). */
export function createPicklist(scope: SessionScope, input: CreatePicklistInput): Promise<PicklistResult<{ id: string; code: string }>> {
  return write("picklists.create", scope, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO public.picklists (tenant_id, code, status, parent_picklist_id)
      VALUES (${scope.tenantId}::uuid, ${input.code}, 'active', ${input.parentPicklistId}::uuid)
      RETURNING id::text AS id`;
    const id = rows[0]?.id;
    if (!id) throw new Error("picklist insert returned no row");
    const labels = await writeLabels(tx, "picklist_labels", scope.tenantId, id, {}, input.labels);
    await audit(tx, "PICKLIST_CREATED", "picklist", id, { code: input.code, parentPicklistId: input.parentPicklistId, labels });
    return { id, code: input.code };
  }, t.duplicatePicklist);
}

/** Changes a picklist's name or status; nothing is written, or audited, when nothing changes. */
export function updatePicklist(scope: SessionScope, input: UpdatePicklistInput): Promise<PicklistResult<{ changed: boolean; code: string }>> {
  return write("picklists.update", scope, async (tx) => {
    const current = await tx.$queryRaw<{ code: string; status: PicklistStatus; is_system: boolean }[]>`
      SELECT code, status, is_system FROM public.picklists WHERE id = ${input.picklistId}::uuid`;
    const row = current[0];
    if (!row) throw new PicklistRefusal(t.notFound);
    if (row.is_system && input.status !== "active") throw new PicklistRefusal(t["picklist.system_active"]);
    const before = await readLabels(tx, "picklist_labels", input.picklistId);
    const labels = await writeLabels(tx, "picklist_labels", scope.tenantId, input.picklistId, before, input.labels);
    let status: { old: PicklistStatus; new: PicklistStatus } | undefined;
    if (input.status !== row.status) {
      const updated = await tx.$queryRaw<{ id: string }[]>`
        UPDATE public.picklists SET status = ${input.status} WHERE id = ${input.picklistId}::uuid RETURNING id::text AS id`;
      // Zero rows: the policy hid the row (the key lost) — an error, never a silent no-op.
      if (updated.length !== 1) throw new PicklistRefusal(t.noPermission);
      status = { old: row.status, new: input.status };
    }
    const changed = status !== undefined || Object.keys(labels).length > 0;
    if (changed) await audit(tx, "PICKLIST_UPDATED", "picklist", input.picklistId, { code: row.code, labels, ...(status ? { status } : {}) });
    return { changed, code: row.code };
  });
}

// ─── Values ────────────────────────────────────────────────────────────────

/** Adds a value with its labels; the database checks the cascade and es-MX. */
export function createValue(scope: SessionScope, input: CreateValueInput): Promise<PicklistResult<{ id: string }>> {
  return write("picklists.value_create", scope, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO public.picklist_values
        (tenant_id, picklist_id, external_code, sort_order, status, effective_start, effective_end, parent_value_id)
      VALUES (${scope.tenantId}::uuid, ${input.picklistId}::uuid, ${input.externalCode}, ${input.sortOrder}, 'active',
              ${input.effectiveStart}::date, ${input.effectiveEnd}::date, ${input.parentValueId}::uuid)
      RETURNING id::text AS id`;
    const id = rows[0]?.id;
    if (!id) throw new Error("picklist value insert returned no row");
    const labels = await writeLabels(tx, "picklist_value_labels", scope.tenantId, id, {}, input.labels);
    await audit(tx, "PICKLIST_VALUE_CREATED", "picklist_value", id, {
      picklistId: input.picklistId,
      externalCode: input.externalCode,
      sortOrder: input.sortOrder,
      effectiveStart: input.effectiveStart,
      effectiveEnd: input.effectiveEnd,
      parentValueId: input.parentValueId,
      labels,
    });
    return { id };
  }, t.duplicateValue);
}

interface ValueState {
  external_code: string;
  sort_order: number;
  status: PicklistStatus;
  effective_start: string;
  effective_end: string | null;
  parent_value_id: string | null;
}

async function readValue(tx: Tx, valueId: string): Promise<ValueState> {
  const rows = await tx.$queryRaw<ValueState[]>`
    SELECT external_code, sort_order, status, effective_start::text AS effective_start,
           effective_end::text AS effective_end, parent_value_id::text AS parent_value_id
    FROM public.picklist_values WHERE id = ${valueId}::uuid`;
  if (!rows[0]) throw new PicklistRefusal(t.notFound);
  return rows[0];
}

/**
 * Changes a value's labels, order, validity or parent. The entry carries each
 * change with its old and new value, labels included (D65, decision 4).
 */
export function updateValue(scope: SessionScope, input: UpdateValueInput): Promise<PicklistResult<{ changed: boolean }>> {
  return write("picklists.value_update", scope, async (tx) => {
    const row = await readValue(tx, input.valueId);
    const fields: Record<string, { old: unknown; new: unknown }> = {};
    if (row.sort_order !== input.sortOrder) fields.sortOrder = { old: row.sort_order, new: input.sortOrder };
    if (row.effective_start !== input.effectiveStart) fields.effectiveStart = { old: row.effective_start, new: input.effectiveStart };
    if (row.effective_end !== input.effectiveEnd) fields.effectiveEnd = { old: row.effective_end, new: input.effectiveEnd };
    if (row.parent_value_id !== input.parentValueId) fields.parentValueId = { old: row.parent_value_id, new: input.parentValueId };
    if (Object.keys(fields).length > 0) {
      const updated = await tx.$queryRaw<{ id: string }[]>`
        UPDATE public.picklist_values
        SET sort_order = ${input.sortOrder}, effective_start = ${input.effectiveStart}::date,
            effective_end = ${input.effectiveEnd}::date, parent_value_id = ${input.parentValueId}::uuid
        WHERE id = ${input.valueId}::uuid
        RETURNING id::text AS id`;
      if (updated.length !== 1) throw new PicklistRefusal(t.noPermission);
    }
    const before = await readLabels(tx, "picklist_value_labels", input.valueId);
    const labels = await writeLabels(tx, "picklist_value_labels", scope.tenantId, input.valueId, before, input.labels);
    const changed = Object.keys(fields).length > 0 || Object.keys(labels).length > 0;
    if (changed) await audit(tx, "PICKLIST_VALUE_UPDATED", "picklist_value", input.valueId, { externalCode: row.external_code, ...fields, labels });
    return { changed };
  });
}

/** Activates or deactivates a value; a locked value is refused by the guard (picklist.value_locked). */
export function setValueStatus(scope: SessionScope, input: SetValueStatusInput): Promise<PicklistResult<{ changed: boolean }>> {
  return write("picklists.value_status", scope, async (tx) => {
    const row = await readValue(tx, input.valueId);
    if (row.status === input.status) return { changed: false };
    const updated = await tx.$queryRaw<{ id: string }[]>`
      UPDATE public.picklist_values SET status = ${input.status} WHERE id = ${input.valueId}::uuid RETURNING id::text AS id`;
    if (updated.length !== 1) throw new PicklistRefusal(t.noPermission);
    await audit(
      tx,
      input.status === "active" ? "PICKLIST_VALUE_ACTIVATED" : "PICKLIST_VALUE_DEACTIVATED",
      "picklist_value",
      input.valueId,
      { externalCode: row.external_code, status: { old: row.status, new: input.status } },
    );
    return { changed: true };
  });
}
