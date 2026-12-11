// D66 (Phase 11, PR 5b): «Gestionar datos»'s writes, for every foundation
// object of the registry. They run through prisma_app with the session's
// claims and its AAL2 (asSession): RLS asks the object's key (the registry's
// rbp_key, edit) and requesting_aal2() for every INSERT and UPDATE, the
// object's module must be on (D64), prisma_app holds INSERT and UPDATE of the
// contract's and the fields' columns only, and the database's guards refuse
// the rest (a frozen code, a reference or picklist value not current on the
// record's date, a department cycle, a record in use deactivated). Each
// write, under the tenant's lock, writes its rows and its audit entry with
// write_audit_log() in one transaction. Nothing is deleted.
//
// Every table and column named here comes from the registry
// (mdf.generated.ts), chosen by an object code zod already checked against
// it; values are always parameters.
import "server-only";
import { Prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { toCsv } from "@/lib/picklists/csv";
import type { CsvIssue } from "@/lib/csv/read";
import { auditContext, errorText, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { publishedConfigIn } from "./config-admin";
import { requiredFieldsSchema } from "./config-schema";
import { mdfCsvColumns } from "./csv";
import { mdfFieldLabel } from "./labels";
import { mdfFields, mdfObject, refObject, type MdfField, type MdfLabels, type MdfObjectCode, type MdfStatus } from "./registry";
import type { CreateRecordInput, EndRecordValidityInput, FieldValues, SetRecordStatusInput, UpdateRecordInput } from "./schema";
import { RECORD_CODE } from "./schema";
import { toPortable, portableToCsvRow, workflowGaps, type PortableRecord, type WorkflowGap } from "./portable";

const t = messages.mdf.errors;
const csvText = messages.mdf.csv;

export type MdfResult<T> = { success: true; data: T } | { success: false; error: string; field?: string };

/** The scope of a write: the session's, with its AAL2 already checked by the caller (the Server Action reads it from the claims). */
export type MdfScope = SessionScope & { aal: "aal2" };

export type MdfAuditAction =
  | "MDF_RECORD_CREATED"
  | "MDF_RECORD_UPDATED"
  | "MDF_RECORD_ACTIVATED"
  | "MDF_RECORD_DEACTIVATED"
  | "MDF_IMPORTED"
  | "MDF_EXPORTED";

// ─── Names from the registry ───────────────────────────────────────────────

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** A table or column name from the registry, quoted; anything else is a bug, never input. */
function ident(name: string): Prisma.Sql {
  if (!IDENTIFIER.test(name)) throw new Error(`not a registry identifier: ${name}`);
  return Prisma.raw(`"${name}"`);
}

function table(object: MdfObjectCode): Prisma.Sql {
  return Prisma.sql`public.${ident(mdfObject(object).table)}`;
}

function labelsTable(object: MdfObjectCode): Prisma.Sql {
  return Prisma.sql`public.${ident(mdfObject(object).labelsTable)}`;
}

// ─── Errors ────────────────────────────────────────────────────────────────

/** A refusal the app itself decides, with the text the person reads and the field it belongs to. */
class MdfRefusal extends Error {
  constructor(
    readonly userMessage: string,
    readonly field?: string,
  ) {
    super(userMessage);
    this.name = "MdfRefusal";
  }
}

const GUARD_CODES = [
  "mdf.record_in_use",
  "mdf.reference_not_valid",
  "mdf.parent_cycle",
  "mdf.timezone_invalid",
  "picklist.code_not_offered",
  // D66 (PR 5c): a reason that a current EC record stores keeps an event that record's table records.
  "ec.event_in_use",
  // A frozen code or label key: the app never sends these, so they mean a bug or a forged call (a failed save, logged with the code).
  "mdf.identity_frozen",
  "mdf.label_identity_frozen",
  // D66 (PR 5e): a field the tenant's published configuration requires, left empty (DETAIL: the field codes).
  "mdf.field_required",
] as const;
type GuardCode = (typeof GUARD_CODES)[number];

/** The guard's code and its DETAIL (the field or column it names), from a raw query's error. */
function guardRefusal(error: unknown): { code: GuardCode; detail: string } | null {
  const text = errorText(error);
  // A code at a word start: «mdf.identity_frozen» does not match inside «mdf.label_identity_frozen».
  const code = GUARD_CODES.find((c) => new RegExp(`(^|[^a-z_.])${c.replace(".", "\\.")}\\b`).test(text));
  if (!code) return null;
  return { code, detail: /^DETAIL:\s*(.*)$/m.exec(text)?.[1]?.trim() ?? "" };
}

/** The form field a guard's DETAIL names: a field code (reference check) or a column (picklist check). */
function fieldOf(object: MdfObjectCode, detail: string): string | undefined {
  const field = mdfFields(object).find((f) => f.code === detail || f.column === detail);
  return field ? `fields.${field.code}` : undefined;
}

/**
 * What the person reads for a failed write, with the field it belongs to;
 * every failure is logged with the request id (D27), and the event names the
 * SQLSTATE or the guard's code so a log tells them apart.
 */
async function mdfError(event: string, object: MdfObjectCode, error: unknown): Promise<{ error: string; field?: string }> {
  const refused = async (logged: string, text: string, field?: string) => {
    const message = await safeError(logged, error, text);
    return field ? { error: message, field } : { error: message };
  };
  if (error instanceof MdfRefusal) return refused(event, error.userMessage, error.field);
  const guard = guardRefusal(error);
  if (guard) {
    const logged = `${event}.${guard.code}`;
    switch (guard.code) {
      case "mdf.record_in_use":
        return refused(logged, t["mdf.record_in_use"]);
      case "mdf.reference_not_valid":
      case "picklist.code_not_offered":
        return refused(logged, t[guard.code], fieldOf(object, guard.detail));
      case "mdf.parent_cycle":
        return refused(logged, t["mdf.parent_cycle"], "fields.parent");
      case "mdf.timezone_invalid":
        return refused(logged, t["mdf.timezone_invalid"], fieldOf(object, guard.detail || "timezone"));
      case "ec.event_in_use":
        return refused(logged, t["ec.event_in_use"], fieldOf(object, "event"));
      case "mdf.field_required": {
        // The app checks the same version first (requiredFields), so this is a version published in between, or a forged call.
        const code = guard.detail.split(",")[0]?.trim() ?? "";
        return refused(logged, messages.mdfConfig.fieldRequired(mdfFieldLabel(object, code)), fieldOf(object, code));
      }
      default:
        return refused(logged, t.saveError);
    }
  }
  const state = sqlState(error);
  // The code is unique in the tenant (<table>_tenant_code_key).
  if (state === "23505") return refused(`${event}.${state}`, t.duplicateCode, "code");
  if (state === "23514" && /_validity_check/.test(errorText(error))) return refused(`${event}.${state}`, t.invalidWindow, "effectiveEnd");
  // D66 (PR 5c): an active reason names its event (event_reasons_event_required); the form leaves the event optional,
  // since an inactive reason may have none (the legacy ones), so the database says so, on the event field.
  if (state === "23514" && /event_reasons_event_required/.test(errorText(error)))
    return refused(`${event}.${state}`, t["event_reason.event_required"], fieldOf(object, "event"));
  // Another CHECK (a length, a name): zod checks the same bounds, so this is a bug or a forged call.
  if (state === "23514") return refused(`${event}.${state}`, t.invalidInput);
  // D66 (PR 5f): the reason names a workflow with no published version in the tenant (event_reasons_workflow_fkey).
  if (state === "23503" && /event_reasons_workflow_fkey/.test(errorText(error)))
    return refused(`${event}.${state}`, t["event_reason.workflow_unpublished"], fieldOf(object, "workflow"));
  // A referenced record that is not there (another tenant's id, or gone).
  if (state === "23503") return refused(`${event}.${state}`, t.notFound);
  // The policy refused: the key, AAL2 or the module lost since the action checked them.
  if (state === "42501") return refused(`${event}.${state}`, t.noPermission);
  return refused(event, t.saveError);
}

// ─── Shared ────────────────────────────────────────────────────────────────

/**
 * D66 (PR 5e, decision 5): every field the tenant's published configuration
 * requires is filled, checked with zod against the version published when the
 * write runs (read in its transaction), on every save of a form, whatever the
 * record's dates. The first empty one is refused on its field; the import
 * reports every one, per row.
 */
async function requiredFields(tx: Tx, object: MdfObjectCode, values: FieldValues): Promise<void> {
  const parsed = requiredFieldsSchema(await publishedConfigIn(tx, object)).safeParse(values);
  const issue = parsed.success ? undefined : parsed.error.issues[0];
  if (issue) throw new MdfRefusal(issue.message, `fields.${String(issue.path[0])}`);
}

/** D66 (PR 5f): the codes of the tenant's published workflows, read in the transaction under the session. */
async function publishedWorkflowCodes(tx: Tx): Promise<Set<string>> {
  const rows = await tx.$queryRaw<{ code: string }[]>`SELECT code FROM public.workflow_published_codes()`;
  return new Set(rows.map((r) => r.code));
}

/**
 * D58 (PR 5f): the transport's check of workflow codes, under the target
 * tenant's session: each record of a package whose workflow field names a code
 * with no published version in the target. The simulation fails on any of
 * them; simulating and applying a package is Phase 12's.
 */
export async function unpublishedWorkflows(scope: MdfScope, records: readonly PortableRecord[]): Promise<WorkflowGap[]> {
  return asSession(scope, async (tx) => workflowGaps(records, await publishedWorkflowCodes(tx)));
}

/** The per-tenant lock of «Gestionar datos»'s writes (6602; 6601 is the department cycle guard's): one write per tenant at a time. */
async function lockMdf(tx: Tx, scope: MdfScope): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(6602, hashtext(${scope.tenantId}::uuid::text))::text AS locked`;
}

async function audit(tx: Tx, action: MdfAuditAction, object: MdfObjectCode, id: string, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, ${object}, ${id},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

async function write<T>(event: string, scope: MdfScope, object: MdfObjectCode, fn: (tx: Tx) => Promise<T>): Promise<MdfResult<T>> {
  try {
    return {
      success: true,
      data: await asSession(scope, async (tx) => {
        await lockMdf(tx, scope);
        return fn(tx);
      }),
    };
  } catch (error) {
    return { success: false, ...(await mdfError(event, object, error)) };
  }
}

/** A record as the framework reads it: references by the referenced record's code (D58). */
export interface MdfRecord {
  id: string;
  code: string;
  status: MdfStatus;
  effectiveStart: string;
  effectiveEnd: string | null;
  labels: MdfLabels;
  fields: FieldValues;
}

interface RecordRow {
  id: string;
  code: string;
  status: MdfStatus;
  effective_start: string;
  effective_end: string | null;
  labels: Record<string, string> | null;
  [alias: `f_${string}`]: string | null;
}

/** One field as text: a reference as the referenced record's code, any other value as text. */
function fieldSelect(field: MdfField): Prisma.Sql {
  const alias = ident(`f_${field.code}`);
  if (field.type === "object") {
    const ref = mdfObject(refObject(field));
    return Prisma.sql`(SELECT x.${ident(ref.codeColumn)} FROM public.${ident(ref.table)} x
      WHERE x.tenant_id = r.tenant_id AND x.id = r.${ident(field.column)}) AS ${alias}`;
  }
  return Prisma.sql`r.${ident(field.column)}::text AS ${alias}`;
}

function toRecord(object: MdfObjectCode, row: RecordRow): MdfRecord {
  const labels = row.labels ?? {};
  return {
    id: row.id,
    code: row.code,
    status: row.status,
    effectiveStart: row.effective_start,
    effectiveEnd: row.effective_end,
    labels: labels["en-US"] === undefined ? { "es-MX": labels["es-MX"] ?? row.code } : { "es-MX": labels["es-MX"] ?? row.code, "en-US": labels["en-US"] },
    fields: Object.fromEntries(mdfFields(object).map((f) => [f.code, row[`f_${f.code}`] ?? null])),
  };
}

/**
 * Records of the object, by id or all of them, read in the write's
 * transaction (RLS: the tenant's). `lock` takes them FOR UPDATE, so the
 * version the write compares is the one it changes.
 */
async function readRecords(tx: Tx, object: MdfObjectCode, where: { id: string } | "all", lock = false): Promise<MdfRecord[]> {
  const o = mdfObject(object);
  const fields = mdfFields(object);
  const selects = Prisma.join([
    Prisma.sql`r.id::text AS id`,
    Prisma.sql`r.${ident(o.codeColumn)} AS code`,
    Prisma.sql`r.status`,
    Prisma.sql`r.effective_start::text AS effective_start`,
    Prisma.sql`r.effective_end::text AS effective_end`,
    Prisma.sql`(SELECT jsonb_object_agg(l.locale, l.label) FROM ${labelsTable(object)} l
      WHERE l.tenant_id = r.tenant_id AND l.record_id = r.id) AS labels`,
    ...fields.map(fieldSelect),
  ]);
  const filter = where === "all" ? Prisma.empty : Prisma.sql`WHERE r.id = ${where.id}::uuid`;
  const forUpdate = lock ? Prisma.sql`FOR UPDATE OF r` : Prisma.empty;
  const rows = await tx.$queryRaw<RecordRow[]>`
    SELECT ${selects} FROM ${table(object)} r ${filter} ORDER BY r.${ident(o.codeColumn)} ${forUpdate}`;
  return rows.map((row) => toRecord(object, row));
}

/** The record to change, locked, if the version the editor saw is still the one stored. */
async function lockedRecord(tx: Tx, object: MdfObjectCode, recordId: string, updatedAt: string): Promise<MdfRecord> {
  const [record] = await readRecords(tx, object, { id: recordId }, true);
  if (!record) throw new MdfRefusal(t.notFound);
  const [same] = await tx.$queryRaw<{ same: boolean }[]>`
    SELECT (updated_at = ${updatedAt}::timestamptz) AS same FROM ${table(object)} WHERE id = ${recordId}::uuid`;
  if (!same?.same) throw new MdfRefusal(t.changed);
  return record;
}

/** The ids of referenced records already read, by object and code: an import reads each referenced object once. */
type ReferenceIds = Map<MdfObjectCode, Map<string, string>>;

/** The ids of the referenced records, by code, in the tenant; an unknown code refuses the write on its field. */
async function resolveReferences(
  tx: Tx,
  scope: MdfScope,
  object: MdfObjectCode,
  values: FieldValues,
  known?: ReferenceIds,
): Promise<Map<string, string | null>> {
  const ids = new Map<string, string | null>();
  for (const field of mdfFields(object)) {
    if (field.type !== "object") continue;
    const code = values[field.code] ?? null;
    if (code === null) {
      ids.set(field.code, null);
      continue;
    }
    const target = refObject(field);
    const knownId = known?.get(target)?.get(code);
    if (knownId !== undefined) {
      ids.set(field.code, knownId);
      continue;
    }
    const ref = mdfObject(target);
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM public.${ident(ref.table)}
      WHERE tenant_id = ${scope.tenantId}::uuid AND ${ident(ref.codeColumn)} = ${code}`;
    if (!row) throw new MdfRefusal(t.referenceUnknown, `fields.${field.code}`);
    ids.set(field.code, row.id);
  }
  return ids;
}

/** A field's value as the column stores it: a reference's id, any other value as given. */
function columnValue(field: MdfField, values: FieldValues, refs: Map<string, string | null>): Prisma.Sql {
  if (field.type === "object") return Prisma.sql`${refs.get(field.code) ?? null}::uuid`;
  return Prisma.sql`${values[field.code] ?? null}::text`;
}

type Changes = Record<string, { old: unknown; new: unknown } | { changed: true }>;

/** One change for the audit: old and new values, or only that it changed for a sensitive field (D66). */
function change(field: MdfField | null, before: unknown, after: unknown): { old: unknown; new: unknown } | { changed: true } {
  return field?.sensitive ? { changed: true } : { old: before, new: after };
}

/** Writes the en-US label; es-MX is the record's name, mirrored by the database. A saved label is never deleted. */
async function writeEnglishLabel(tx: Tx, scope: MdfScope, object: MdfObjectCode, id: string, before: string | undefined, after: string | undefined): Promise<boolean> {
  if (after === undefined) {
    if (before !== undefined) throw new MdfRefusal(t.labelCannotClear, "labels.en-US");
    return false;
  }
  if (before === after) return false;
  await tx.$queryRaw`
    INSERT INTO ${labelsTable(object)} (tenant_id, record_id, locale, label)
    VALUES (${scope.tenantId}::uuid, ${id}::uuid, 'en-US', ${after})
    ON CONFLICT (tenant_id, record_id, locale) DO UPDATE SET label = EXCLUDED.label
    RETURNING locale`;
  return true;
}

interface NewRecord {
  code: string;
  labels: MdfLabels;
  status: MdfStatus;
  effectiveStart: string;
  effectiveEnd: string | null;
  fields: FieldValues;
}

/** Inserts a record and its labels; returns its id and what the audit says. */
async function insertRecord(
  tx: Tx,
  scope: MdfScope,
  object: MdfObjectCode,
  record: NewRecord,
  known?: ReferenceIds,
): Promise<{ id: string; values: Changes }> {
  const o = mdfObject(object);
  const fields = mdfFields(object);
  const refs = await resolveReferences(tx, scope, object, record.fields, known);
  const columns = Prisma.join([
    Prisma.sql`tenant_id`,
    ident(o.codeColumn),
    ident(o.nameColumn),
    ...fields.map((f) => ident(f.column)),
    Prisma.sql`status`,
    Prisma.sql`effective_start`,
    Prisma.sql`effective_end`,
  ]);
  const values = Prisma.join([
    Prisma.sql`${scope.tenantId}::uuid`,
    Prisma.sql`${record.code}`,
    Prisma.sql`${record.labels["es-MX"]}`,
    ...fields.map((f) => columnValue(f, record.fields, refs)),
    Prisma.sql`${record.status}`,
    Prisma.sql`${record.effectiveStart}::date`,
    Prisma.sql`${record.effectiveEnd}::date`,
  ]);
  const [inserted] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO ${table(object)} (${columns}) VALUES (${values}) RETURNING id::text AS id`;
  if (!inserted) throw new Error("mdf record insert returned no row");
  // The es-MX label is created from the name by the database (mdf_name_to_label).
  await writeEnglishLabel(tx, scope, object, inserted.id, undefined, record.labels["en-US"]);
  const audited: Changes = {
    "label.es-MX": change(null, null, record.labels["es-MX"]),
    status: change(null, null, record.status),
    effectiveStart: change(null, null, record.effectiveStart),
    effectiveEnd: change(null, null, record.effectiveEnd),
  };
  if (record.labels["en-US"] !== undefined) audited["label.en-US"] = change(null, null, record.labels["en-US"]);
  for (const f of fields) if (record.fields[f.code] !== null && record.fields[f.code] !== undefined) audited[f.code] = change(f, null, record.fields[f.code]);
  return { id: inserted.id, values: audited };
}

/** Writes what differs between the record and `next`; returns the changes (empty: nothing was written). */
async function updateRecordRow(
  tx: Tx,
  scope: MdfScope,
  object: MdfObjectCode,
  current: MdfRecord,
  next: Omit<NewRecord, "code">,
  known?: ReferenceIds,
): Promise<Changes> {
  const fields = mdfFields(object);
  const changes: Changes = {};
  const sets: Prisma.Sql[] = [];
  const changedFields = fields.filter((f) => (current.fields[f.code] ?? null) !== (next.fields[f.code] ?? null));
  if (changedFields.length > 0) {
    const refs = await resolveReferences(tx, scope, object, next.fields, known);
    for (const f of changedFields) {
      sets.push(Prisma.sql`${ident(f.column)} = ${columnValue(f, next.fields, refs)}`);
      changes[f.code] = change(f, current.fields[f.code] ?? null, next.fields[f.code] ?? null);
    }
  }
  if (current.status !== next.status) {
    sets.push(Prisma.sql`status = ${next.status}`);
    changes.status = change(null, current.status, next.status);
  }
  if (current.effectiveStart !== next.effectiveStart) {
    sets.push(Prisma.sql`effective_start = ${next.effectiveStart}::date`);
    changes.effectiveStart = change(null, current.effectiveStart, next.effectiveStart);
  }
  if (current.effectiveEnd !== next.effectiveEnd) {
    sets.push(Prisma.sql`effective_end = ${next.effectiveEnd}::date`);
    changes.effectiveEnd = change(null, current.effectiveEnd, next.effectiveEnd);
  }
  if (sets.length > 0) {
    const written = await tx.$queryRaw<{ id: string }[]>`
      UPDATE ${table(object)} SET ${Prisma.join(sets)} WHERE id = ${current.id}::uuid RETURNING id::text AS id`;
    // Zero rows: the policy hid the row (the key lost) — an error, never a silent no-op.
    if (written.length !== 1) throw new MdfRefusal(t.noPermission);
  }
  if (current.labels["es-MX"] !== next.labels["es-MX"]) {
    // The name follows the es-MX label (mdf_label_to_name); prisma_app holds no UPDATE of the name itself.
    const written = await tx.$queryRaw<{ locale: string }[]>`
      UPDATE ${labelsTable(object)} SET label = ${next.labels["es-MX"]}
      WHERE record_id = ${current.id}::uuid AND locale = 'es-MX' RETURNING locale`;
    if (written.length !== 1) throw new MdfRefusal(t.noPermission);
    changes["label.es-MX"] = change(null, current.labels["es-MX"], next.labels["es-MX"]);
  }
  if (await writeEnglishLabel(tx, scope, object, current.id, current.labels["en-US"], next.labels["en-US"])) {
    changes["label.en-US"] = change(null, current.labels["en-US"] ?? null, next.labels["en-US"]);
  }
  return changes;
}

// ─── Forms ─────────────────────────────────────────────────────────────────

/** Creates a record, active, with its labels and its audit entry. */
export function createRecord(scope: MdfScope, input: CreateRecordInput): Promise<MdfResult<{ id: string; code: string }>> {
  return write("mdf.create", scope, input.object, async (tx) => {
    await requiredFields(tx, input.object, input.fields);
    const { id, values } = await insertRecord(tx, scope, input.object, {
      code: input.code,
      labels: input.labels,
      status: "active",
      effectiveStart: input.effectiveStart,
      effectiveEnd: input.effectiveEnd,
      fields: input.fields,
    });
    await audit(tx, "MDF_RECORD_CREATED", input.object, id, { code: input.code, values });
    return { id, code: input.code };
  });
}

/** Changes a record's labels, validity and fields; nothing is written, or audited, when nothing changes. Its status has its own action. */
export function updateRecord(scope: MdfScope, input: UpdateRecordInput): Promise<MdfResult<{ id: string; changed: boolean }>> {
  return write("mdf.update", scope, input.object, async (tx) => {
    const current = await lockedRecord(tx, input.object, input.recordId, input.updatedAt);
    await requiredFields(tx, input.object, input.fields);
    const changes = await updateRecordRow(tx, scope, input.object, current, {
      labels: input.labels,
      status: current.status,
      effectiveStart: input.effectiveStart,
      effectiveEnd: input.effectiveEnd,
      fields: input.fields,
    });
    if (Object.keys(changes).length === 0) return { id: current.id, changed: false };
    await audit(tx, "MDF_RECORD_UPDATED", input.object, current.id, { code: current.code, changes });
    return { id: current.id, changed: true };
  });
}

/** Ends a record's validity on a day (D66: a record in use is not deactivated; its validity ends). */
export function endRecordValidity(scope: MdfScope, input: EndRecordValidityInput): Promise<MdfResult<{ id: string; changed: boolean }>> {
  return write("mdf.end_validity", scope, input.object, async (tx) => {
    const current = await lockedRecord(tx, input.object, input.recordId, input.updatedAt);
    if (input.effectiveEnd < current.effectiveStart) throw new MdfRefusal(t.invalidWindow, "effectiveEnd");
    const changes = await updateRecordRow(tx, scope, input.object, current, { ...current, effectiveEnd: input.effectiveEnd });
    if (Object.keys(changes).length === 0) return { id: current.id, changed: false };
    await audit(tx, "MDF_RECORD_UPDATED", input.object, current.id, { code: current.code, changes });
    return { id: current.id, changed: true };
  });
}

/** Activates or deactivates a record; the database refuses to deactivate one in use (mdf.record_in_use). */
export function setRecordStatus(scope: MdfScope, input: SetRecordStatusInput): Promise<MdfResult<{ id: string; changed: boolean }>> {
  return write("mdf.status", scope, input.object, async (tx) => {
    const current = await lockedRecord(tx, input.object, input.recordId, input.updatedAt);
    if (current.status === input.status) return { id: current.id, changed: false };
    await updateRecordRow(tx, scope, input.object, current, { ...current, status: input.status });
    await audit(tx, input.status === "active" ? "MDF_RECORD_ACTIVATED" : "MDF_RECORD_DEACTIVATED", input.object, current.id, {
      code: current.code,
      status: { old: current.status, new: input.status },
    });
    return { id: current.id, changed: true };
  });
}

// ─── CSV import and export ─────────────────────────────────────────────────

/** An import may write up to 5,000 rows in its one transaction: Prisma's 5 s default is not enough. */
const IMPORT_TRANSACTION = { timeout: 60_000, maxWait: 5_000 } as const;

/** One row of a valid file, with its line (1 = the header). */
export interface MdfCsvRow extends NewRecord {
  line: number;
}

export interface MdfImportSummary {
  created: number;
  updated: number;
  unchanged: number;
}

export type MdfImportResult =
  | { success: true; data: MdfImportSummary }
  | { success: false; error: string; issues?: CsvIssue[] };

/** Why a row stops an import that has already begun to write: the database refused it (a race, or a guard). */
class CsvRowFailure extends Error {
  constructor(
    readonly line: number,
    readonly refusal: unknown,
  ) {
    super("mdf csv row refused");
    this.name = "CsvRowFailure";
  }
}

/**
 * The rows in the order they can be written: a row whose reference to its
 * own object names a record the same file creates comes after that row (a
 * department after its parent). A loop keeps its file order; the cycle
 * guard refuses it on its line.
 */
function writeOrder(object: MdfObjectCode, rows: readonly MdfCsvRow[]): MdfCsvRow[] {
  const selfRefs = mdfFields(object).filter((f) => f.type === "object" && f.refObject === object);
  if (selfRefs.length === 0) return [...rows];
  const byCode = new Map(rows.map((r) => [r.code, r]));
  const depth = new Map<string, number>();
  const depthOf = (row: MdfCsvRow, seen: Set<string>): number => {
    const known = depth.get(row.code);
    if (known !== undefined) return known;
    if (seen.has(row.code)) return 0;
    seen.add(row.code);
    let d = 0;
    for (const f of selfRefs) {
      const parent = row.fields[f.code];
      const parentRow = parent ? byCode.get(parent) : undefined;
      if (parentRow) d = Math.max(d, depthOf(parentRow, seen) + 1);
    }
    depth.set(row.code, d);
    return d;
  };
  return rows.map((r) => ({ r, d: depthOf(r, new Set()) })).sort((a, b) => a.d - b.d).map(({ r }) => r);
}

/**
 * D66 (PR 5b, decision 16): writes a parsed CSV of one object, all of it or
 * none of it, in one transaction under the tenant's lock. Every row is
 * checked first against what the tenant has (its records, the records a
 * reference names, which records are in use), and any problem returns the
 * whole report with nothing written. Then only the rows that change are
 * written; the database's guards stay the last word, and a refusal there
 * rolls the import back and is reported on its row. A row's code is its key:
 * another code is another record, nothing is deleted, and no code changes.
 * One audit entry for the import: the file's hash, the rows, the codes
 * created and the codes updated with their changes.
 */
export async function importRecords(
  scope: MdfScope,
  object: MdfObjectCode,
  file: { sha256: string; rows: readonly MdfCsvRow[] },
): Promise<MdfImportResult> {
  try {
    const outcome = await asSession(
      scope,
      async (tx): Promise<{ issues: CsvIssue[] } | { summary: MdfImportSummary }> => {
        await lockMdf(tx, scope);
        const existing = new Map((await readRecords(tx, object, "all")).map((r) => [r.code, r]));
        const fileCodes = new Set(file.rows.map((r) => r.code));

        // The codes each reference may name, with their ids, read once per referenced object (the rows
        // then resolve their references here, not one query each): the referenced object's records, and
        // this file's own for a reference to itself, added as they are created.
        const known: ReferenceIds = new Map();
        for (const f of mdfFields(object)) {
          if (f.type !== "object") continue;
          const target = refObject(f);
          if (known.has(target)) continue;
          const ref = mdfObject(target);
          const rows = await tx.$queryRaw<{ code: string; id: string }[]>`
            SELECT ${ident(ref.codeColumn)} AS code, id::text AS id FROM public.${ident(ref.table)} WHERE tenant_id = ${scope.tenantId}::uuid`;
          known.set(target, new Map(rows.map((r) => [r.code, r.id])));
        }

        // Which records are in use matters only where the file deactivates an active one.
        const deactivating = file.rows.some((r) => existing.get(r.code)?.status === "active" && r.status === "inactive");
        const inUse = new Set<string>();
        if (deactivating) {
          const used = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM public.mdf_records_in_use(${object}) AS id`;
          for (const u of used) inUse.add(u.id);
        }

        // The fields the published configuration requires, checked on every row (D66, PR 5e).
        const required = requiredFieldsSchema(await publishedConfigIn(tx, object));

        // D66 (PR 5f): the codes a workflow field may name, read once (the database checks again on write).
        const workflowFields = mdfFields(object).filter((f) => f.type === "workflow");
        const published = workflowFields.length > 0 ? await publishedWorkflowCodes(tx) : new Set<string>();

        // 1. Check every row; nothing is written while any is wrong.
        const issues: CsvIssue[] = [];
        for (const row of file.rows) {
          const issue = (column: string, message: string) => issues.push({ line: row.line, column, message });
          const current = existing.get(row.code);
          if (!current && !RECORD_CODE.test(row.code)) issue("code", t.codeInvalid);
          const filled = required.safeParse(row.fields);
          if (!filled.success) for (const missing of filled.error.issues) issue(String(missing.path[0]), missing.message);
          for (const f of mdfFields(object)) {
            if (f.type !== "object") continue;
            const code = row.fields[f.code];
            if (code === null || code === undefined) continue;
            const target = refObject(f);
            const exists = known.get(target)?.has(code) || (target === object && fileCodes.has(code));
            if (!exists) issue(f.code, csvText.referenceUnknown(code, messages.mdf.objects[target].one));
          }
          for (const f of workflowFields) {
            const code = row.fields[f.code];
            if (code !== null && code !== undefined && !published.has(code)) issue(f.code, csvText.workflowUnpublished(code));
          }
          if (current) {
            if (current.status === "active" && row.status === "inactive" && inUse.has(current.id)) issue("status", csvText.inUse);
            if (row.labels["en-US"] === undefined && current.labels["en-US"] !== undefined) issue("label_en-US", t.labelCannotClear);
          }
        }
        if (issues.length > 0) return { issues: issues.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)) };

        // 2. Write the rows that change.
        const created: string[] = [];
        const updated: { code: string; changes: Changes }[] = [];
        let unchanged = 0;
        for (const row of writeOrder(object, file.rows)) {
          try {
            const current = existing.get(row.code);
            if (!current) {
              const { id } = await insertRecord(tx, scope, object, row, known);
              known.get(object)?.set(row.code, id);
              created.push(row.code);
              continue;
            }
            const changes = await updateRecordRow(tx, scope, object, current, row, known);
            if (Object.keys(changes).length > 0) updated.push({ code: row.code, changes });
            else unchanged++;
          } catch (error) {
            // Only a refusal of this row's data is reported on its line: a guard, the policy, or a data,
            // constraint or privilege error (SQLSTATE classes 22, 23 and 42). A timeout or a lost
            // connection is the whole import's, reported with no line.
            const state = sqlState(error);
            if (error instanceof MdfRefusal || guardRefusal(error) !== null || (state !== null && /^(22|23|42)/.test(state))) {
              throw new CsvRowFailure(row.line, error);
            }
            throw error;
          }
        }

        await audit(tx, "MDF_IMPORTED", object, file.sha256, { sha256: file.sha256, rows: file.rows.length, created, updated, unchanged });
        return { summary: { created: created.length, updated: updated.length, unchanged } };
      },
      IMPORT_TRANSACTION,
    );
    if ("issues" in outcome) return { success: false, error: csvText.rejected(outcome.issues.length), issues: outcome.issues };
    return { success: true, data: outcome.summary };
  } catch (error) {
    if (error instanceof CsvRowFailure) {
      // The database refused a row after the checks passed: the same texts as the forms', on that row.
      const { error: message, field } = await mdfError("mdf.csv_import", object, error.refusal);
      const column = field?.startsWith("fields.") ? field.slice("fields.".length) : field === "code" ? "code" : field === "labels.en-US" ? "label_en-US" : field === "effectiveEnd" ? "effective_end" : "";
      return { success: false, error: csvText.rejected(1), issues: [{ line: error.line, column, message }] };
    }
    // The commit itself or anything else: the whole file, logged with the request id.
    const { error: message } = await mdfError("mdf.csv_import", object, error);
    return { success: false, error: message === t.saveError ? csvText.saveFailed : message };
  }
}

/** One export: the file and what its audit entry says (a count, never the values). */
export interface MdfExport {
  csv: string;
  rows: number;
}

/**
 * D66 (PR 5b): an object's records as a CSV with the import's columns, read
 * under the session's RLS through the transport's portable form (references
 * by code), and its audit entry in the same transaction: no file leaves
 * without its entry.
 */
export async function exportRecords(scope: SessionScope, object: MdfObjectCode): Promise<MdfExport> {
  return asSession(scope, async (tx) => {
    const records: PortableRecord[] = (await readRecords(tx, object, "all")).map((r) => toPortable(object, r));
    const csv = toCsv(mdfCsvColumns(object), records.map(portableToCsvRow));
    await audit(tx, "MDF_EXPORTED", object, "all", { rows: records.length });
    return { csv, rows: records.length };
  });
}
