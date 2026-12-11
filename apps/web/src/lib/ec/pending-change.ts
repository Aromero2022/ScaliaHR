// D66 (Phase 11 PR 5h, decision 12): an EC change whose event reason has a
// workflow is not written; it is sent to ec_pending_change_submit(), which
// checks it as the write would, starts the request and keeps the change, with
// its audit entry, in one transaction (20261221000100_d66_ec_pending_changes).
// The final approval writes it, in the database. Only prisma_app executes the
// function, so it runs here in a Prisma transaction that carries the session's
// claims (asSession), AAL2 included: the database asks it too.
import "server-only";
import { z } from "zod";
import { asSession } from "@/lib/workflows/engine";
import { WORKFLOW_ERROR_MESSAGES, workflowErrorCode } from "@/lib/workflows/errors";
import type { Read } from "@/lib/workflows/inbox";
import { safeError } from "@/lib/errors/safe-error";
import { enumLabel, messages } from "@/lib/i18n/es-MX";
import { formatDateOnly } from "@/lib/format/dates";
import { getClaims } from "@/lib/supabase/claims";
import { getPicklistLabeler } from "@/lib/picklists/read";
import { getEventReasonLabeler } from "@/lib/event-reasons/read";
import { EC_PICKLIST_CODES, PICKLIST_FIELD_BINDINGS } from "@/lib/picklists/bindings";
import { nationalityLabel } from "@/lib/picklists/form";
import { configurableFields, isConfigurableCode } from "@/lib/mdf/config";
import { mdfFieldLabel } from "@/lib/mdf/labels";
import { ecFields, type EcTable } from "./effective-record";

/**
 * The codes ec_pending_change_submit() and insert_effective_record() raise (SQLSTATE P0001 or
 * 42501, the code as the message) and the text each one shows. ec_pending.dry_run is the submit's
 * own sentinel, caught inside it: it never leaves the database.
 */
export const EC_PENDING_ERROR_MESSAGES = {
  "ec_pending.aal2_required": messages.ecPending.aal2Required,
  "ec_pending.no_workflow": messages.ecPending.noWorkflow,
  "ec_pending.workflow_mismatch": messages.ecPending.workflowMismatch,
  "ec_pending.approval_required": messages.ecPending.approvalRequired,
} as const;

export type EcPendingErrorCode = keyof typeof EC_PENDING_ERROR_MESSAGES;

function isEcPendingErrorCode(value: string): value is EcPendingErrorCode {
  return Object.hasOwn(EC_PENDING_ERROR_MESSAGES, value);
}

/** The code in an error Prisma threw for a raw query (P2010, the database's message in meta), or null. */
export function ecPendingErrorCode(error: unknown): EcPendingErrorCode | null {
  if (typeof error !== "object" || error === null) return null;
  const meta = (error as { code?: unknown; meta?: unknown }).meta;
  if ((error as { code?: unknown }).code !== "P2010" || typeof meta !== "object" || meta === null) return null;
  const { message } = meta as { message?: unknown };
  if (typeof message !== "string") return null;
  const found = /^(?:ERROR:\s*)?(ec_pending\.[a-z_0-9]+)$/.exec(message.trim());
  return found && isEcPendingErrorCode(found[1]) ? found[1] : null;
}

/** A refusal of the write's own checks, as the immediate path's PostgREST error carries it (Prisma drops DETAIL). */
const refusalSchema = z
  .object({ code: z.string(), message: z.string(), details: z.string().nullable(), hint: z.string().nullable() })
  .strict();
export type DbRefusal = z.infer<typeof refusalSchema>;

const submittedSchema = z.union([
  z.object({ request_id: z.guid(), pending_id: z.guid() }).strict(),
  z.object({ refused: refusalSchema }).strict(),
]);

export type PendingSubmit =
  | { kind: "sent"; requestId: string }
  /** The write would refuse it: the caller explains it as it explains the immediate path's error. */
  | { kind: "refused"; refusal: DbRefusal }
  /** Our own text for the person (an engine's or this module's code, or safeError's with its request id). */
  | { kind: "failed"; userMessage: string };

/**
 * Sends a change for approval. The caller has spent the write token, checked zod, AAL2 and can(),
 * and built the record (the change on top of the record in force); the database checks it all again.
 * `event` names the log entry of an error.
 */
export async function submitPendingChange(input: {
  table: EcTable;
  userId: string;
  data: Record<string, unknown>;
  startDate: string;
  event: string;
}): Promise<PendingSubmit> {
  const claims = await getClaims();
  if (!claims?.tenantId) return { kind: "failed", userMessage: messages.workflowErrors.noSession };
  const scope = { userId: claims.userId, tenantId: claims.tenantId, ...(claims.aal === "aal2" ? { aal: "aal2" as const } : {}) };
  const payload = JSON.stringify(input.data);
  try {
    const rows = await asSession(scope, (tx) =>
      tx.$queryRaw<{ r: unknown }[]>`
        SELECT public.ec_pending_change_submit(${input.table}, ${input.userId}::uuid, ${payload}::jsonb, ${input.startDate}::date) AS r`,
    );
    const parsed = submittedSchema.safeParse(rows[0]?.r);
    if (!parsed.success) return { kind: "failed", userMessage: await safeError(`${input.event}.pending_shape`, parsed.error) };
    if ("refused" in parsed.data) return { kind: "refused", refusal: parsed.data.refused };
    return { kind: "sent", requestId: parsed.data.request_id };
  } catch (error) {
    const workflow = workflowErrorCode(error);
    const own = ecPendingErrorCode(error);
    const known = workflow ? WORKFLOW_ERROR_MESSAGES[workflow] : own ? EC_PENDING_ERROR_MESSAGES[own] : undefined;
    return { kind: "failed", userMessage: await safeError(`${input.event}.pending`, error, known) };
  }
}

const EC_TABLES = ["ec_job_information", "ec_compensation", "ec_personal_information"] as const satisfies readonly EcTable[];

/** Whether a request's object type is one of the EC tables a change can wait on. */
export function isEcTable(objectType: string): objectType is EcTable {
  return (EC_TABLES as readonly string[]).includes(objectType);
}

// ─── The employee file: which blocks have a change that waits ───────────

/** A block of the employee file with a change that waits; its request only to the request's participants. */
export interface PendingBlock {
  objectType: EcTable;
  /** The change's effective date, as the forms show a date. */
  effectiveDate: string;
  requestId: string | null;
}

const blockRow = z.object({ object_type: z.enum(EC_TABLES), start_date: z.string(), request_id: z.guid().nullable() }).strict();

/**
 * The blocks of the person's file with a change that waits for approval, read by ec_pending_blocks()
 * with the session's claims: the database decides who sees each block (D47's read keys of its table)
 * and who its request. A failed read is the error with its request id (D45), never «nothing waits».
 */
export async function loadPendingBlocks(subjectId: string): Promise<{ blocks: ReadonlyMap<EcTable, PendingBlock>; error: string | null }> {
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) throw new Error("no session");
    const rows = await asSession({ userId: claims.userId, tenantId: claims.tenantId }, (tx) =>
      tx.$queryRaw<unknown[]>`
        SELECT object_type, start_date::text AS start_date, workflow_request_id::text AS request_id
        FROM public.ec_pending_blocks(${subjectId}::uuid)`,
    );
    const parsed = z.array(blockRow).safeParse(rows);
    if (!parsed.success) throw parsed.error;
    const blocks = new Map(
      parsed.data.map((row) => [
        row.object_type,
        { objectType: row.object_type, effectiveDate: formatDateOnly(row.start_date), requestId: row.request_id },
      ]),
    );
    return { blocks, error: null };
  } catch (error) {
    return { blocks: new Map(), error: await safeError("employee_detail.pending_blocks", error) };
  }
}

// ─── The request's page: the change its participants approve ───────────

/** What became of a change that waited (ec_pending_changes.status, as its CHECK lists them). */
const STATUSES = ["pending", "applied", "not_applied", "rejected", "cancelled"] as const;
export type PendingChangeStatus = (typeof STATUSES)[number];

/** A change as its request's participants see it, all of it text: the request's page and an action's read-back show it. */
export interface PendingChangeView {
  /** The effective date, as the forms show a date. */
  effectiveDate: string;
  /** The fields the change sets (their column, their label), in the forms' order, with their values as text; the reason last. */
  rows: { column: string; field: string; value: string }[];
  status: PendingChangeStatus;
  /** What became of it, in words; when it was not applied, why. */
  outcome: string;
  /** The labels of its codes could not be read: they show as stored (D45), and the page says so. */
  labelsError: string | null;
}

const OUTCOME_REASONS = [
  "conflict", "subject_unavailable", "initiator_unavailable", "not_authorized", "fields_not_permitted", "field_required",
  "reason_not_valid", "code_not_offered", "reference_not_valid", "later_record", "invalid",
] as const;

const valuesRow = z
  .object({
    object_type: z.enum(EC_TABLES),
    start_date: z.string(),
    data: z.record(z.string(), z.unknown()),
    labels: z.record(z.string(), z.string()),
    status: z.enum(STATUSES),
    outcome_reason: z.enum(OUTCOME_REASONS).nullable(),
    outcome_detail: z.string().nullable(),
  })
  .strict();
export type PendingChangeRow = z.infer<typeof valuesRow>;

/** The columns whose value is another record's id: its name comes from the database (labels). */
const REFERENCES = new Set(["position_id", "department_id", "job_classification_id", "location_id", "manager_id"]);
const NUMBER = new Intl.NumberFormat("es-MX", { maximumFractionDigits: 2 });
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A column or a field code the database named, by its name in the forms (the configuration's code otherwise). */
function fieldName(table: EcTable, token: string): string {
  const field = ecFields(table).find((f) => f.column === token);
  if (field) return field.label;
  const mdf = isConfigurableCode(table) ? configurableFields(table).find((f) => f.code === token || f.column === token) : undefined;
  return mdf ? mdfFieldLabel(table, mdf.code) : token;
}

function valueText(
  row: PendingChangeRow,
  column: string,
  value: unknown,
  label: (picklistCode: string, code: string) => string,
  reason: (code: string) => string,
): string {
  if (value === null || value === undefined || value === "") return messages.ecPending.cleared;
  if (typeof value === "object") return JSON.stringify(value);
  const text = String(value);
  const table = row.object_type;
  if (column === "event_reason") return reason(text);
  if (REFERENCES.has(column)) return row.labels[column] ?? text;
  if (table === "ec_personal_information" && column === "nationality") return nationalityLabel(label, text);
  const binding = PICKLIST_FIELD_BINDINGS.find((b) => b.table === table && b.column === column);
  if (binding?.kind === "picklist") return label(binding.picklist, text);
  if (column === "frequency") return enumLabel("pay_frequency", text);
  if (column === "bonus_target") return `${text}%`;
  if (column === "base_salary" && typeof value === "number") return NUMBER.format(value);
  if (column === "date_of_birth" && CALENDAR_DATE.test(text)) return formatDateOnly(text);
  return text;
}

function outcomeText(row: PendingChangeRow): string {
  const { status: statusText, outcome, notApplied } = messages.ecPending;
  if (row.status !== "not_applied") return statusText[row.status];
  const named = (row.outcome_detail ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => fieldName(row.object_type, token))
    .join(", ");
  switch (row.outcome_reason) {
    case "fields_not_permitted":
    case "field_required":
    case "code_not_offered":
    case "reference_not_valid":
      return notApplied(named ? outcome[row.outcome_reason](named) : outcome.invalid);
    case null:
      return notApplied(outcome.invalid);
    default:
      return notApplied(outcome[row.outcome_reason]);
  }
}

/** The change as text: its fields in the forms' order with their labels, then its reason, and what became of it. */
export function pendingChangeView(
  row: PendingChangeRow,
  label: (picklistCode: string, code: string) => string,
  reason: (code: string) => string,
  labelsError: string | null,
): PendingChangeView {
  const order = ecFields(row.object_type).map((f) => f.column);
  const rank = (column: string) => (order.includes(column) ? order.indexOf(column) : order.length);
  const columns = Object.keys(row.data)
    .filter((column) => column !== "event_reason")
    .sort((x, y) => rank(x) - rank(y) || x.localeCompare(y));
  const rows = columns.map((column) => ({
    column,
    field: fieldName(row.object_type, column),
    value: valueText(row, column, row.data[column], label, reason),
  }));
  if (Object.hasOwn(row.data, "event_reason")) {
    rows.push({ column: "event_reason", field: messages.fields.reason, value: valueText(row, "event_reason", row.data.event_reason, label, reason) });
  }
  return {
    effectiveDate: formatDateOnly(row.start_date),
    rows,
    status: row.status,
    outcome: outcomeText(row),
    labelsError,
  };
}

/**
 * The change a request carries, for its participants (initiator, approvers, contributors), read by
 * ec_pending_change_values() with the session's claims: null when it carries none or the person does
 * not take part in it (a CC, D59). Its codes are labelled as the employee file labels them. A failed
 * read is a failure (D45), never «no change».
 */
export async function loadPendingChange(requestId: string): Promise<Read<PendingChangeView | null>> {
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) return { data: null, failure: { event: "inbox.pending_change_session", error: new Error("no session") } };
    const rows = await asSession({ userId: claims.userId, tenantId: claims.tenantId }, (tx) =>
      tx.$queryRaw<unknown[]>`
        SELECT object_type, start_date::text AS start_date, data, labels, status, outcome_reason, outcome_detail
        FROM public.ec_pending_change_values(${requestId}::uuid)`,
    );
    const parsed = z.array(valuesRow).max(1).safeParse(rows);
    if (!parsed.success) return { data: null, failure: { event: "inbox.pending_change_shape", error: parsed.error } };
    const row = parsed.data[0];
    if (!row) return { data: null, failure: null };
    const [picklists, reasons] = await Promise.all([getPicklistLabeler(EC_PICKLIST_CODES), getEventReasonLabeler()]);
    return { data: pendingChangeView(row, picklists.label, reasons.label, picklists.error ?? reasons.error), failure: null };
  } catch (error) {
    return { data: null, failure: { event: "inbox.pending_change", error } };
  }
}
