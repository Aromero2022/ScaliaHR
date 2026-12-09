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
import { Prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { auditContext, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { PICKLIST_CSV_COLUMNS, toCsv, type PicklistCsvIssue } from "./csv";
import type { PicklistCsvRow } from "./csv-import";
import {
  PICKLIST_LOCALES,
  VALUE_CODE,
  type CreatePicklistInput,
  type CreateValueInput,
  type Labels,
  type PicklistField,
  type PicklistLocale,
  type PicklistStatus,
  type SetValueStatusInput,
  type UpdatePicklistInput,
  type UpdateValueInput,
} from "./model";

const t = messages.picklistsPage.errors;

export type PicklistResult<T> = { success: true; data: T } | { success: false; error: string; field?: PicklistField };

/**
 * The scope of a write: the session's, with its AAL2 already checked by the
 * caller (the Server Action reads it from the claims). Required in the type,
 * so no caller gets RLS's AAL2 without having checked it.
 */
export type PicklistScope = SessionScope & { aal: "aal2" };

export type PicklistAuditAction =
  | "PICKLIST_CREATED"
  | "PICKLIST_UPDATED"
  | "PICKLIST_VALUE_CREATED"
  | "PICKLIST_VALUE_UPDATED"
  | "PICKLIST_VALUE_ACTIVATED"
  | "PICKLIST_VALUE_DEACTIVATED"
  | "PICKLIST_IMPORTED"
  | "PICKLIST_EXPORTED";

// ─── Errors ────────────────────────────────────────────────────────────────

/** A refusal the app itself decides, with the text the person reads. */
class PicklistRefusal extends Error {
  constructor(
    readonly userMessage: string,
    readonly field?: PicklistField,
  ) {
    super(userMessage);
    this.name = "PicklistRefusal";
  }
}

const GUARD_CODES = [
  "picklist.parent_required",
  "picklist.parent_not_allowed",
  "picklist.parent_wrong_picklist",
  "picklist.value_locked",
  "picklist.value_in_use",
  "picklist.es_mx_required",
  // A frozen column or a platform-only row: the app never sends these, so they
  // mean a bug or a forged call. They read as a failed save, logged with the code.
  "picklist.identity_frozen",
  "picklist.value_identity_frozen",
  "picklist.label_identity_frozen",
  "picklist.system_platform_only",
  "picklist.locked_platform_only",
] as const;
type GuardCode = (typeof GUARD_CODES)[number];

/** What the person reads for each guard code, and the field it belongs to. */
const GUARD_TEXT: Record<GuardCode, { text: string; field?: PicklistField }> = {
  "picklist.parent_required": { text: t["picklist.parent_required"], field: "parentValueId" },
  "picklist.parent_not_allowed": { text: t["picklist.parent_not_allowed"], field: "parentValueId" },
  "picklist.parent_wrong_picklist": { text: t["picklist.parent_wrong_picklist"], field: "parentValueId" },
  "picklist.value_locked": { text: t["picklist.value_locked"] },
  "picklist.value_in_use": { text: t["picklist.value_in_use"] },
  "picklist.es_mx_required": { text: t.labelRequired, field: "labelEs" },
  "picklist.identity_frozen": { text: t.saveError },
  "picklist.value_identity_frozen": { text: t.saveError },
  "picklist.label_identity_frozen": { text: t.saveError },
  "picklist.system_platform_only": { text: t.saveError },
  "picklist.locked_platform_only": { text: t.saveError },
};

/**
 * The database's error text, or "": a raw query's (P2010's meta.message), or
 * the COMMIT's (a deferred check, which the engine reports as an unknown
 * request error carrying the database's message).
 */
function errorText(error: unknown): string {
  if (error instanceof Prisma.PrismaClientUnknownRequestError) return error.message;
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return "";
  const meta = error.meta as { message?: unknown } | undefined;
  return typeof meta?.message === "string" ? meta.message : "";
}

/** The guard's own code in a raw query's error, or null. */
export function picklistGuardCode(error: unknown): GuardCode | null {
  const text = errorText(error);
  // No code is contained in another («picklist.identity_frozen» is not in «picklist.value_identity_frozen»).
  return GUARD_CODES.find((code) => text.includes(code)) ?? null;
}

/** A unique violation's text and field, which the write knows (a picklist's code, or a value's within its picklist). */
interface Duplicate {
  text: string;
  field?: PicklistField;
  /** PR 4c: the in-use refusal's text when the write is a whole picklist's (picklists_in_use_guard), not a value's. */
  inUse?: string;
}

/**
 * What the person reads for a failed write, with the field it belongs to;
 * every failure is logged with the request id (D27), and the event names the
 * SQLSTATE or the guard's code so a log tells them apart.
 */
async function picklistError(event: string, error: unknown, duplicate: Duplicate): Promise<{ error: string; field?: PicklistField }> {
  const refused = async (logged: string, text: string, field?: PicklistField) => {
    const message = await safeError(logged, error, text);
    return field ? { error: message, field } : { error: message };
  };
  if (error instanceof PicklistRefusal) return refused(event, error.userMessage, error.field);
  const guard = picklistGuardCode(error);
  if (guard === "picklist.value_in_use" && duplicate.inUse) return refused(`${event}.${guard}`, duplicate.inUse);
  if (guard) return refused(`${event}.${guard}`, GUARD_TEXT[guard].text, GUARD_TEXT[guard].field);
  const state = sqlState(error);
  const text = errorText(error);
  if (state === "23505") return refused(`${event}.${state}`, duplicate.text, duplicate.field);
  if (state === "23514" && /picklists_system_active/.test(text)) return refused(`${event}.${state}`, t["picklist.system_active"]);
  // A parent or value that is not there (a stale page, or another tenant's id).
  if (state === "23503") return refused(`${event}.${state}`, t.notFound);
  // The policy refused: admin.manage_picklists or AAL2 lost since the action checked them.
  if (state === "42501") return refused(`${event}.${state}`, t.noPermission);
  return refused(event, t.saveError);
}

// ─── Shared ────────────────────────────────────────────────────────────────

/** The per-tenant lock of the Picklist Center's writes (6505): one write per tenant at a time. */
async function lockPicklists(tx: Tx, scope: PicklistScope): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(6505, hashtext(${scope.tenantId}::uuid::text))::text AS locked`;
}

async function audit(
  tx: Tx,
  action: PicklistAuditAction,
  entityType: "picklist" | "picklist_value" | "picklist_csv",
  id: string,
  diff: Record<string, unknown>,
): Promise<void> {
  const { ip, userAgent } = await auditContext();
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, ${entityType}, ${id},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

async function write<T>(
  event: string,
  scope: PicklistScope,
  fn: (tx: Tx) => Promise<T>,
  duplicate: Duplicate = { text: t.saveError },
): Promise<PicklistResult<T>> {
  try {
    return {
      success: true,
      data: await asSession(scope, async (tx) => {
        await lockPicklists(tx, scope);
        return fn(tx);
      }),
    };
  } catch (error) {
    return { success: false, ...(await picklistError(event, error, duplicate)) };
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
      if (before[locale] !== undefined) throw new PicklistRefusal(t.labelCannotClear, locale === "es-MX" ? "labelEs" : "labelEn");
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
export function createPicklist(scope: PicklistScope, input: CreatePicklistInput): Promise<PicklistResult<{ id: string; code: string }>> {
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
  }, { text: t.duplicatePicklist, field: "code" });
}

/** Changes a picklist's name or status; nothing is written, or audited, when nothing changes. */
export function updatePicklist(scope: PicklistScope, input: UpdatePicklistInput): Promise<PicklistResult<{ changed: boolean; code: string }>> {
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
  }, { text: t.saveError, inUse: t.picklistInUse });
}

// ─── Values ────────────────────────────────────────────────────────────────

/** Adds a value with its labels; the database checks the cascade and es-MX. */
export function createValue(scope: PicklistScope, input: CreateValueInput): Promise<PicklistResult<{ id: string; code: string }>> {
  return write("picklists.value_create", scope, async (tx) => {
    const picklist = await tx.$queryRaw<{ code: string }[]>`SELECT code FROM public.picklists WHERE id = ${input.picklistId}::uuid`;
    if (!picklist[0]) throw new PicklistRefusal(t.notFound);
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
    return { id, code: picklist[0].code };
  }, { text: t.duplicateValue, field: "externalCode" });
}

interface ValueState {
  /** The code of the value's picklist, which the page shows again after the write. */
  picklist_code: string;
  external_code: string;
  sort_order: number;
  status: PicklistStatus;
  effective_start: string;
  effective_end: string | null;
  parent_value_id: string | null;
}

async function readValue(tx: Tx, valueId: string): Promise<ValueState> {
  const rows = await tx.$queryRaw<ValueState[]>`
    SELECT p.code AS picklist_code, v.external_code, v.sort_order::int AS sort_order, v.status,
           v.effective_start::text AS effective_start, v.effective_end::text AS effective_end,
           v.parent_value_id::text AS parent_value_id
    FROM public.picklist_values v
    JOIN public.picklists p ON p.tenant_id = v.tenant_id AND p.id = v.picklist_id
    WHERE v.id = ${valueId}::uuid`;
  if (!rows[0]) throw new PicklistRefusal(t.notFound);
  return rows[0];
}

/**
 * Changes a value's labels, order, validity or parent. The entry carries each
 * change with its old and new value, labels included (D65, decision 4).
 */
export function updateValue(scope: PicklistScope, input: UpdateValueInput): Promise<PicklistResult<{ changed: boolean; code: string }>> {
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
    return { changed, code: row.picklist_code };
  });
}

/** Activates or deactivates a value; a locked value is refused by the guard (picklist.value_locked). */
export function setValueStatus(scope: PicklistScope, input: SetValueStatusInput): Promise<PicklistResult<{ changed: boolean; code: string }>> {
  return write("picklists.value_status", scope, async (tx) => {
    const row = await readValue(tx, input.valueId);
    if (row.status === input.status) return { changed: false, code: row.picklist_code };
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
    return { changed: true, code: row.picklist_code };
  });
}

// ─── CSV import and export (PR 4c) ─────────────────────────────────────────

/** An import may write up to 5,000 rows in its one transaction: Prisma's 5 s default is not enough. */
const IMPORT_TRANSACTION = { timeout: 60_000, maxWait: 5_000 } as const;

const csvText = messages.picklistsPage.csv;

/** Why a row stops an import that has already begun to write: the database refused it (a race, or a guard). */
class CsvRowFailure extends Error {
  constructor(
    readonly line: number,
    readonly column: PicklistCsvIssue["column"],
    readonly refusal: unknown,
  ) {
    super("picklist csv row refused");
    this.name = "CsvRowFailure";
  }
}

/** The column each guard's refusal belongs to, in the import's report. */
const GUARD_COLUMN: Partial<Record<GuardCode, PicklistCsvIssue["column"]>> = {
  "picklist.parent_required": "parent_external_code",
  "picklist.parent_not_allowed": "parent_external_code",
  "picklist.parent_wrong_picklist": "parent_external_code",
  "picklist.value_locked": "status",
  "picklist.value_in_use": "status",
  "picklist.es_mx_required": "label_es-MX",
};

interface CsvPicklist {
  id: string;
  code: string;
  is_system: boolean;
  parent_picklist_id: string | null;
}

interface CsvValue {
  id: string;
  picklist_id: string;
  external_code: string;
  sort_order: number;
  status: PicklistStatus;
  effective_start: string;
  effective_end: string | null;
  parent_value_id: string | null;
  is_locked: boolean;
  labels: Labels;
}

type ValueChanges = Record<string, { old: unknown; new: unknown }>;

export interface PicklistImportSummary {
  created: number;
  updated: number;
  unchanged: number;
}

export type PicklistImportResult =
  | { success: true; data: PicklistImportSummary }
  | { success: false; error: string; issues?: PicklistCsvIssue[] };

/**
 * D65 (PR 4c): writes a parsed CSV, all of it or none of it, in one
 * transaction under the tenant's picklist lock. Every row is checked first
 * against what the tenant has (its picklists, values, labels and which values
 * are in use), and any problem returns the whole report with nothing written.
 * Then only the rows that change are written; the database's guards stay the
 * last word, and a refusal there (another writer got in between) rolls back
 * the import and is reported on its row. Values only: an unknown picklist is
 * an error (the CSV carries no picklist name), nothing is deleted and no
 * external code changes (a row's code is its key, so another code is another
 * value). One audit entry for the import, with the file's hash, the rows, and
 * each created and updated value with its changes (decision 4).
 */
export async function importPicklists(
  scope: PicklistScope,
  file: { sha256: string; rows: readonly PicklistCsvRow[] },
): Promise<PicklistImportResult> {
  try {
    const outcome = await asSession(
      scope,
      async (tx): Promise<{ issues: PicklistCsvIssue[] } | { summary: PicklistImportSummary }> => {
        await lockPicklists(tx, scope);
        const codes = [...new Set(file.rows.map((r) => r.picklistCode))];
        const picklists = await tx.$queryRaw<CsvPicklist[]>`
          SELECT id::text AS id, code, is_system, parent_picklist_id::text AS parent_picklist_id
          FROM public.picklists
          WHERE code = ANY(${codes}::text[]) OR id IN (
            SELECT parent_picklist_id FROM public.picklists WHERE code = ANY(${codes}::text[]))`;
        const byCode = new Map(picklists.map((p) => [p.code, p]));
        const byId = new Map(picklists.map((p) => [p.id, p]));
        const ids = picklists.map((p) => p.id);
        const values = await tx.$queryRaw<CsvValue[]>`
          SELECT v.id::text AS id, v.picklist_id::text AS picklist_id, v.external_code, v.sort_order::int AS sort_order,
                 v.status, v.effective_start::text AS effective_start, v.effective_end::text AS effective_end,
                 v.parent_value_id::text AS parent_value_id, v.is_locked,
                 coalesce((SELECT jsonb_object_agg(l.locale, l.label) FROM public.picklist_value_labels l WHERE l.value_id = v.id), '{}'::jsonb) AS labels
          FROM public.picklist_values v
          WHERE v.picklist_id = ANY(${ids}::uuid[])`;
        // A value by (picklist id, external code); the import adds the ones it creates, for the children that follow.
        const key = (picklistId: string, code: string) => `${picklistId}\u0000${code}`;
        const existing = new Map(values.map((v) => [key(v.picklist_id, v.external_code), v]));
        const codeOfValue = new Map(values.map((v) => [v.id, v.external_code]));
        // Which values are in use matters only where the file deactivates an active value: only those picklists are asked.
        const deactivating = new Set<CsvPicklist>();
        for (const row of file.rows) {
          const picklist = byCode.get(row.picklistCode);
          const current = picklist ? existing.get(key(picklist.id, row.externalCode)) : undefined;
          if (picklist && current?.status === "active" && row.status === "inactive") deactivating.add(picklist);
        }
        const inUse = new Set<string>();
        for (const picklist of deactivating) {
          const used = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM public.picklist_values_in_use(${picklist.id}::uuid) AS id`;
          for (const u of used) inUse.add(u.id);
        }

        // Parents before children: a child row may name a value that a parent row of the same file creates.
        const depth = (p: CsvPicklist | undefined): number => {
          let n = 0;
          for (let at = p; at?.parent_picklist_id && n < 16; at = byId.get(at.parent_picklist_id)) n++;
          return n;
        };
        const ordered = [...file.rows].sort((a, b) => depth(byCode.get(a.picklistCode)) - depth(byCode.get(b.picklistCode)));

        // 1. Check every row; nothing is written while any is wrong.
        const issues: PicklistCsvIssue[] = [];
        const planned = new Set<string>();
        const plans: { row: PicklistCsvRow; picklist: CsvPicklist; current: CsvValue | undefined; parentKey: string | null }[] = [];
        for (const row of ordered) {
          const issue = (column: PicklistCsvIssue["column"], message: string) => issues.push({ line: row.line, column, message });
          const picklist = byCode.get(row.picklistCode);
          if (!picklist) {
            issue("picklist_code", csvText.unknownPicklist(row.picklistCode));
            continue;
          }
          const current = existing.get(key(picklist.id, row.externalCode));
          let parentKey: string | null = null;
          const parentList = picklist.parent_picklist_id ? byId.get(picklist.parent_picklist_id) : undefined;
          if (!parentList) {
            if (row.parentCode !== null) issue("parent_external_code", csvText.parentNotAllowed);
          } else if (row.parentCode === null) {
            issue("parent_external_code", csvText.parentRequired(parentList.code));
          } else {
            parentKey = key(parentList.id, row.parentCode);
            if (!existing.has(parentKey) && !planned.has(parentKey)) {
              issue("parent_external_code", csvText.parentUnknown(row.parentCode, parentList.code));
            }
          }
          if (!current) {
            if (!VALUE_CODE.test(row.externalCode)) issue("external_code", t.invalidValueCode);
            planned.add(key(picklist.id, row.externalCode));
          } else {
            const currentParent = current.parent_value_id ? (codeOfValue.get(current.parent_value_id) ?? null) : null;
            if (current.is_locked) {
              if (row.status !== current.status) issue("status", csvText.lockedField);
              if (row.effectiveStart !== current.effective_start) issue("effective_start", csvText.lockedField);
              if (row.effectiveEnd !== current.effective_end) issue("effective_end", csvText.lockedField);
              if (row.parentCode !== currentParent) issue("parent_external_code", csvText.lockedField);
            }
            if (current.status === "active" && row.status === "inactive" && inUse.has(current.id)) issue("status", csvText.inUse);
            if (row.labels["en-US"] === undefined && current.labels["en-US"] !== undefined) issue("label_en-US", t.labelCannotClear);
          }
          plans.push({ row, picklist, current, parentKey });
        }
        if (issues.length > 0) return { issues: issues.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)) };

        // 2. Write the rows that change.
        const idOf = new Map(values.map((v) => [key(v.picklist_id, v.external_code), v.id]));
        const created: { picklist: string; code: string; values: ValueChanges }[] = [];
        const updated: { picklist: string; code: string; changes: ValueChanges }[] = [];
        let unchanged = 0;
        for (const { row, picklist, current, parentKey } of plans) {
          const parentId = parentKey ? (idOf.get(parentKey) ?? null) : null;
          try {
            if (!current) {
              const inserted = await tx.$queryRaw<{ id: string }[]>`
                INSERT INTO public.picklist_values
                  (tenant_id, picklist_id, external_code, sort_order, status, effective_start, effective_end, parent_value_id)
                VALUES (${scope.tenantId}::uuid, ${picklist.id}::uuid, ${row.externalCode}, ${row.sortOrder}, ${row.status},
                        ${row.effectiveStart}::date, ${row.effectiveEnd}::date, ${parentId}::uuid)
                RETURNING id::text AS id`;
              const id = inserted[0]?.id;
              if (!id) throw new Error("picklist value insert returned no row");
              idOf.set(key(picklist.id, row.externalCode), id);
              const labels = await writeLabels(tx, "picklist_value_labels", scope.tenantId, id, {}, row.labels);
              created.push({
                picklist: picklist.code,
                code: row.externalCode,
                values: {
                  sortOrder: { old: null, new: row.sortOrder },
                  status: { old: null, new: row.status },
                  effectiveStart: { old: null, new: row.effectiveStart },
                  effectiveEnd: { old: null, new: row.effectiveEnd },
                  parent: { old: null, new: row.parentCode },
                  ...labels,
                },
              });
              continue;
            }
            const changes: ValueChanges = {};
            const currentParent = current.parent_value_id ? (codeOfValue.get(current.parent_value_id) ?? null) : null;
            if (current.sort_order !== row.sortOrder) changes.sortOrder = { old: current.sort_order, new: row.sortOrder };
            if (current.status !== row.status) changes.status = { old: current.status, new: row.status };
            if (current.effective_start !== row.effectiveStart) changes.effectiveStart = { old: current.effective_start, new: row.effectiveStart };
            if (current.effective_end !== row.effectiveEnd) changes.effectiveEnd = { old: current.effective_end, new: row.effectiveEnd };
            if (currentParent !== row.parentCode) changes.parent = { old: currentParent, new: row.parentCode };
            if (Object.keys(changes).length > 0) {
              const written = await tx.$queryRaw<{ id: string }[]>`
                UPDATE public.picklist_values
                SET sort_order = ${row.sortOrder}, status = ${row.status}, effective_start = ${row.effectiveStart}::date,
                    effective_end = ${row.effectiveEnd}::date, parent_value_id = ${parentId}::uuid
                WHERE id = ${current.id}::uuid
                RETURNING id::text AS id`;
              // Zero rows: the policy hid the row (the key lost) — an error, never a silent no-op.
              if (written.length !== 1) throw new PicklistRefusal(t.noPermission);
            }
            const labels = await writeLabels(tx, "picklist_value_labels", scope.tenantId, current.id, current.labels, row.labels);
            Object.assign(changes, labels);
            if (Object.keys(changes).length > 0) updated.push({ picklist: picklist.code, code: row.externalCode, changes });
            else unchanged++;
          } catch (error) {
            // Only a refusal of this row's data is reported on its line: a guard, the policy, or a data,
            // constraint or privilege error (SQLSTATE classes 22, 23 and 42). A timeout or a lost
            // connection is the whole import's, reported with no line.
            const state = sqlState(error);
            if (error instanceof PicklistRefusal || picklistGuardCode(error) !== null || (state !== null && /^(22|23|42)/.test(state))) {
              throw new CsvRowFailure(row.line, "", error);
            }
            throw error;
          }
        }

        await audit(tx, "PICKLIST_IMPORTED", "picklist_csv", file.sha256, {
          sha256: file.sha256,
          rows: file.rows.length,
          picklists: codes,
          created,
          updated,
          unchanged,
        });
        return { summary: { created: created.length, updated: updated.length, unchanged } };
      },
      IMPORT_TRANSACTION,
    );
    if ("issues" in outcome) return { success: false, error: csvText.rejected(outcome.issues.length), issues: outcome.issues };
    return { success: true, data: outcome.summary };
  } catch (error) {
    if (error instanceof CsvRowFailure) {
      // The database refused a row after the checks passed: the same texts as the forms', on that row.
      const { error: message } = await picklistError("picklists.csv_import", error.refusal, { text: t.duplicateValue });
      const guard = picklistGuardCode(error.refusal);
      const column = guard ? (GUARD_COLUMN[guard] ?? "") : sqlState(error.refusal) === "23505" ? "external_code" : error.column;
      const issues: PicklistCsvIssue[] = [{ line: error.line, column, message }];
      return { success: false, error: csvText.rejected(1), issues };
    }
    // The commit itself (a deferred check) or anything else: the whole file, logged with the request id.
    const { error: message } = await picklistError("picklists.csv_import", error, { text: csvText.saveFailed });
    return { success: false, error: message };
  }
}

/** One export: the file and what its audit entry says (codes and a count, never the values). */
export interface PicklistExport {
  csv: string;
  picklists: string[];
  rows: number;
}

/**
 * D65 (PR 4c): the tenant's picklists (or one of them) as a CSV with the
 * import's columns, read under the session's RLS, and its audit entry in the
 * same transaction: no file leaves without its entry. Null when the picklist
 * asked for is not the tenant's.
 */
export async function exportPicklists(scope: SessionScope, picklistCode: string | null): Promise<PicklistExport | null> {
  return asSession(scope, async (tx) => {
    const picklists = await tx.$queryRaw<{ code: string }[]>`
      SELECT code FROM public.picklists
      WHERE ${picklistCode}::text IS NULL OR code = ${picklistCode}::text
      ORDER BY code`;
    if (picklistCode !== null && picklists.length === 0) return null;
    const rows = await tx.$queryRaw<
      {
        picklist_code: string;
        external_code: string;
        label_es: string | null;
        label_en: string | null;
        sort_order: number;
        status: string;
        effective_start: string;
        effective_end: string | null;
        parent_code: string | null;
      }[]
    >`
      SELECT p.code AS picklist_code, v.external_code,
             (SELECT l.label FROM public.picklist_value_labels l WHERE l.value_id = v.id AND l.locale = 'es-MX') AS label_es,
             (SELECT l.label FROM public.picklist_value_labels l WHERE l.value_id = v.id AND l.locale = 'en-US') AS label_en,
             v.sort_order::int AS sort_order, v.status, v.effective_start::text AS effective_start,
             v.effective_end::text AS effective_end, pv.external_code AS parent_code
      FROM public.picklist_values v
      JOIN public.picklists p ON p.tenant_id = v.tenant_id AND p.id = v.picklist_id
      LEFT JOIN public.picklist_values pv ON pv.tenant_id = v.tenant_id AND pv.id = v.parent_value_id
      WHERE ${picklistCode}::text IS NULL OR p.code = ${picklistCode}::text
      ORDER BY p.code, v.sort_order, v.external_code`;
    const csv = toCsv(
      PICKLIST_CSV_COLUMNS,
      rows.map((r) => [
        r.picklist_code,
        r.external_code,
        r.label_es ?? "",
        r.label_en ?? "",
        String(r.sort_order),
        r.status,
        r.effective_start,
        r.effective_end ?? "",
        r.parent_code ?? "",
      ]),
    );
    const codes = picklists.map((p) => p.code);
    await audit(tx, "PICKLIST_EXPORTED", "picklist_csv", picklistCode ?? "all", { picklists: codes, rows: rows.length });
    return { csv, picklists: codes, rows: rows.length };
  });
}
