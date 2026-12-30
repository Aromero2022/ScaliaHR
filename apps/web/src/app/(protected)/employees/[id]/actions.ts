"use server";

import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getClaims } from "@/lib/supabase/claims";
import { isModuleEnabled } from "@/lib/tenant/module-enabled";
import { writeAuditLog } from "@/lib/audit/log";
import { can } from "@/lib/authz/can";
import { userIdSchema } from "@/lib/authz/user-id";
import { safeError } from "@/lib/errors/safe-error";
import { isReferenceRefusal, mdfToday, validityEndsOnOrAfter } from "@/lib/mdf/current";
import { dateSchema as calendarDate } from "@/lib/mdf/schema";
import { limitRead, limitWrite } from "@/lib/rate-limit";
import { firstError } from "@/lib/errors/query-error";
import { messages } from "@/lib/i18n/es-MX";
import { isPersonalInfoField, type PersonalInfoFieldErrors } from "@/lib/personal-info-steps";
import { toFieldErrors } from "@/lib/validations/field-errors";
import { getFormPicklists } from "@/lib/picklists/read";
import { EC_PICKLIST_CODES, nationalityLabel, type CurrentCode, type FormPicklists } from "@/lib/picklists/form";
import { ecFieldOfColumn, picklistOf, type BoundColumn, type EcPicklistField } from "@/lib/picklists/bindings";
import { EC_EVENTS, eventFitsForm, type EventReasonForm } from "@/lib/event-reasons/forms";
import { getOfferedEventReasons } from "@/lib/event-reasons/read";
import type { PersonalInfoValues } from "@/components/personal-info-steps";
import {
  buildEffectiveRecord,
  fieldsNotPermittedMessage,
  refusedColumns,
  sentInput,
  startsBeforeARecord,
  type EcChanges,
  type EcColumn,
  type EcTable,
  type EffectiveRecord,
} from "@/lib/ec/effective-record";
import { readFieldsInForce, type EcValues, type FieldsInForce } from "@/lib/ec/fields-in-force";
import { formatDateOnly } from "@/lib/format/dates";
import type { EcFormAccess, FieldAccess } from "@/lib/ec/field-access";
import { log } from "@/lib/log/logger";
import { requestContext } from "@/lib/log/request-context";
import { ecFieldView, ecFormKey, type EcElementCode, type EcFormConfigs } from "@/lib/ec/form-config";
import { configLabel, configurableFields } from "@/lib/mdf/config";
import { loadPublishedConfigs } from "@/lib/mdf/config-read";
import { requiredFieldsSchema } from "@/lib/mdf/config-schema";
import { mdfFieldLabel } from "@/lib/mdf/labels";
import { submitPendingChange, type DbRefusal } from "@/lib/ec/pending-change";

// D46: guid, not uuid. The seed's ids (e0000000-…, 5c000000-…, aa100000-…) are
// not RFC 4122, and z.uuid() refused them, so nothing could be saved on demo data.
const idSchema = z.guid();
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Formato YYYY-MM-DD requerido");

// D65 (PR 4b): a picklist field carries an external code. zod checks its shape
// (the database's bounds: 1–128 characters, no control characters, so an
// unchanged legacy text like «Mexicana» still passes); the database checks
// that it is an active value valid on the record's date (picklist_codes_check).
const pf = messages.picklistFields;
const picklistCode = (required: string = pf.invalidCode) =>
  // No trim: a legacy text is its own code, byte for byte, and saving it unchanged must keep it.
  z.string().min(1, required).max(128, pf.invalidCode).regex(/^[^\u0000-\u001f\u007f]*$/, pf.invalidCode);

/**
 * The form field whose code the database refused (picklist.code_not_offered,
 * the column in the error's details), or null for any other error. The column
 * → field mapping is the bindings' (D65 PR 4c: generated from the database's
 * picklist_field_bindings(), no list of its own here).
 */
function refusedPicklistField(error: { message?: string; details?: string | null }): EcPicklistField | null {
  if (error.message !== "picklist.code_not_offered") return null;
  return error.details ? ecFieldOfColumn(error.details) : null;
}

/**
 * D66 (PR 5c): what the person reads when the database refused the reason: an
 * event the table does not record (ec.event_not_allowed), or a reason that is
 * not active or valid on the record's date (mdf.reference_not_valid on
 * event_reason). Null for any other error.
 */
function refusedReason(error: { message?: string; hint?: string | null }): string | null {
  if (error.message === "ec.event_not_allowed") return messages.eventReasons.notForThisChange;
  // HINT names the object the code points at (DETAIL the column).
  if (error.message === "mdf.reference_not_valid" && error.hint === "event_reason") return messages.eventReasons.notCurrent;
  return null;
}

/**
 * D66 (PR 5e, decision 5): the fields the tenant's published configuration
 * requires, each filled in the record the change writes (the record in force
 * with the change on top: what the database's mdf_required_fields_check()
 * checks on the INSERT), with zod against the version published now. Each
 * issue is the field's dialog key with its text. `failed` when the
 * configuration could not be read: nothing is written without it.
 * D73: only the fields the actor sees are checked here (and the reason); a hidden one is the database's
 * check, with the value it carries.
 */
type RequiredCheck = { failed: string } | { issues: { key: string; message: string }[] };

async function requiredIssues<T extends EcElementCode>(element: T, event: string, record: EffectiveRecord<T>): Promise<RequiredCheck> {
  const { byObject, error } = await loadPublishedConfigs();
  // The read's own error is already logged with this request id (mdf.config.read_published).
  if (error) return { failed: await safeError(`${event}.config_unavailable`, "published configuration unread", messages.mdfConfig.configUnavailable) };
  const fields = configurableFields(element);
  const values = Object.fromEntries(fields.map((f) => [f.code, record.seen[f.column]]));
  const checked = new Set<string>(
    fields.filter((f) => f.column === "event_reason" || (record.visible as ReadonlySet<string>).has(f.column)).map((f) => f.code),
  );
  const parsed = requiredFieldsSchema(byObject[element]).safeParse(values);
  if (parsed.success) return { issues: [] };
  return {
    issues: parsed.error.issues
      .filter((issue) => checked.has(String(issue.path[0])))
      .map((issue) => ({ key: ecFormKey(element, String(issue.path[0])) ?? "", message: issue.message })),
  };
}

/**
 * D66 (PR 5e): the database refused a field the published configuration
 * requires (23514 mdf.field_required, DETAIL the field codes): a version
 * published after the action checked, or a forged call. The first field, as
 * its dialog key with its text; null for any other error.
 */
async function refusedRequired(
  element: EcElementCode,
  error: { code?: string; message?: string; details?: string | null },
): Promise<{ key: string; message: string } | null> {
  if (error.code !== "23514" || error.message !== "mdf.field_required") return null;
  const code = error.details?.split(",")[0]?.trim() ?? "";
  const { byObject } = await loadPublishedConfigs();
  return { key: ecFormKey(element, code) ?? "", message: messages.mdfConfig.fieldRequired(configLabel(byObject[element], code, mdfFieldLabel(element, code))) };
}

/** Our own text for the person (a message of es-MX or safeError's), never a raw error. */
type ReasonCheck =
  | { kind: "fits"; workflowCode: string | null }
  | { kind: "refused"; userMessage: string }
  | { kind: "failed"; userMessage: string };
const ReasonRow = z.object({ event: z.enum(EC_EVENTS).nullable(), workflow_code: z.string().nullable() }).strict().nullable();

/**
 * D66 (PR 5c, decision 10): a form offers only the reasons of its events (job
 * change: JOB_CHANGE, PROMOTION, TRANSFER, DATA_CHANGE; pay: PAY_CHANGE,
 * PROMOTION, JOB_CHANGE, DATA_CHANGE; personal data: DATA_CHANGE), and the
 * action refuses any other, read under the caller's RLS: the database only
 * knows each table's events, which are more (HIRE, REHIRE, TERMINATION).
 * `fits` when the reason fits, with its workflow (D66 PR 5h: a reason with one
 * sends the change for approval); `refused` when it does not (the field's
 * text: a code that is no reason, or a reason of another event); `failed` when
 * it could not be read (logged, with the request id; never shown as the
 * field's). Whether it is active and valid on the date is the database's
 * check (mdf.reference_not_valid, refusedReason).
 */
async function reasonRefusal(supabase: Awaited<ReturnType<typeof createClient>>, form: EventReasonForm, code: string): Promise<ReasonCheck> {
  const { data, error } = await supabase.from("event_reasons").select("event, workflow_code").eq("code", code).maybeSingle();
  if (error) return { kind: "failed", userMessage: await safeError(`ec.${form}.reason`, error) };
  const row = ReasonRow.safeParse(data);
  if (!row.success) return { kind: "failed", userMessage: await safeError(`ec.${form}.reason_shape`, row.error) };
  if (!row.data) return { kind: "refused", userMessage: messages.eventReasons.notCurrent };
  if (!eventFitsForm(form, row.data.event)) return { kind: "refused", userMessage: messages.eventReasons.notForThisChange };
  return { kind: "fits", workflowCode: row.data.workflow_code };
}

/**
 * D66 (PR 5h, decision 12): the change written now (a reason without a workflow, as before) or sent
 * for approval (ec_pending_change_submit: kept until the request's final approval). `written.id` is
 * the new record's, or the request's when it waits. A refusal of the write's checks comes back with the
 * same fields on both paths (code, message, details, hint), so each action explains it once.
 */
type WriteOutcome =
  | { ok: true; written: { id: string; pending: boolean } }
  | { ok: false; refusal: DbRefusal | PostgrestRefusal }
  | { ok: false; userMessage: string };
type PostgrestRefusal = { code?: string; message?: string; details?: string | null; hint?: string | null };

async function writeOrSubmit(
  ctx: Exclude<Awaited<ReturnType<typeof getActorContext>>, string>,
  change: { table: EcTable; userId: string; data: Record<string, unknown>; startDate: string; workflowCode: string | null; event: string },
): Promise<WriteOutcome> {
  if (change.workflowCode) {
    const sent = await submitPendingChange({ table: change.table, userId: change.userId, data: change.data, startDate: change.startDate, event: change.event });
    if (sent.kind === "sent") return { ok: true, written: { id: sent.requestId, pending: true } };
    if (sent.kind === "refused") return { ok: false, refusal: sent.refusal };
    return { ok: false, userMessage: sent.userMessage };
  }
  const { data, error } = await ctx.supabase.rpc("insert_effective_record", {
    p_table: change.table,
    p_user_id: change.userId,
    p_data: change.data,
    p_start: change.startDate,
  });
  // The reason was given a workflow after it was read: the database refuses the write and keeps
  // nothing; the person sends the change again, and then it waits for approval.
  if (error?.message === "ec_pending.approval_required") return { ok: false, userMessage: messages.ecPending.approvalRequired };
  if (error) return { ok: false, refusal: error };
  return { ok: true, written: { id: data as string, pending: false } };
}

// Typed by the bindings: a column bound in a migration (and generated) does not compile until it has its label here.
const PICKLIST_FIELD_LABEL: Record<EcPicklistField, string> = {
  gender: messages.fields.gender,
  maritalStatus: messages.fields.maritalStatus,
  nationality: messages.fields.nationality,
  country: messages.fields.country,
  eventReason: messages.fields.reason,
  currency: messages.fields.currency,
  payGroup: messages.fields.payGroup,
};

/** D66 (PR 5h): the record written, or, when the change waits for approval, its request. */
export type EcWritten = { id: string; pending: boolean };

type ActionResult<T = unknown> =
  | { success: true; data: T }
  // D66 (PR 5c): field names the form field the refusal belongs to (the reason).
  | { success: false; error: string; field?: "eventReason" };

/** The actor of the action, or the message to return (D45: a failed read is not "No autenticado"). */
async function getActorContext() {
  const supabase = await createClient();
  const {
    data: { user: authUser },
  } = await supabase.auth.getUser();

  if (!authUser) return "No autenticado";

  const { data: profile, error } = await supabase
    .from("users")
    .select("id, tenant_id")
    .eq("auth_uid", authUser.id)
    .maybeSingle();

  if (error) return await safeError("ec.actor", error);
  if (!profile) return "No autenticado";

  return { supabase, actorId: profile.id, tenantId: profile.tenant_id };
}

/**
 * D63 (G4): an EC write asks AAL2 here too, not only in the middleware. The
 * keys that write EC are administrator-category, so their holders are already
 * at AAL2; this covers a key granted minutes ago, which reaches the token's
 * rbp_admin claim only when the token is refreshed (up to 900 s).
 */
async function needsMfa(): Promise<string | null> {
  const claims = await getClaims();
  return claims?.aal === "aal2" ? null : "Verifica tu identidad con MFA para cambiar datos de empleados";
}

// ─── "Tomar Acción" options ────────────────────────────────────────

type SelectOption = { id: string; label: string };

export type ActionOptions = {
  positions: SelectOption[];
  departments: SelectOption[];
  jobClassifications: SelectOption[];
  managers: SelectOption[];
  locations: SelectOption[];
  employeeName: string;
  /**
   * D65 (PR 4b): the EC picklists' active values with their validity, read once for every form; D66 (PR 5c): and,
   * under reasonsKey(form), the active reasons of each form's events.
   */
  picklists: FormPicklists;
  /** The current records' picklist codes with their labels, so a form shows them as they are (decision 5). */
  current: EcCurrentCodes;
  /**
   * PR 127: the records each form starts from. D73: with only the fields the actor sees over the person (a
   * hidden one is absent, its value never sent); PR B: each block's record in force on the dialog's date
   * (`on`). The server does not trust them: it builds the new record from the record in force on its start
   * date all the same.
   */
  currentJob: CurrentJob | null;
  currentPay: CurrentPay | null;
  currentPersonal: PersonalInfoValues | null;
  /** D73: each form's fields the actor sees and edits; null when they may not write that block. */
  access: EcFormAccess;
  /** D66 (PR 5e): the published configuration of each dialog's element: labels, visible and required. */
  configs: EcFormConfigs;
  /** PR B of PR 127: where a change on the dialog's date stands in each block's history; null as `access`. */
  periods: { job: RecordPeriod | null; compensation: RecordPeriod | null; personal: RecordPeriod | null };
};

/** PR B of PR 127: a change's place in the person's history, its dates formatted on the server (D42). */
export type RecordPeriod =
  /** A record is in force on the date, or the person has none yet (the change is the first). */
  | { beforeFirst: false; until: RecordEnd | null }
  /** No record is in force on the date and the first one starts on `until.nextStart`: a change there is refused. */
  | { beforeFirst: true; until: RecordEnd };

/** The last day a change on the date applies and the next record's first day, as text for the screen (not ISO). */
export type RecordEnd = { lastDay: string; nextStart: string };

/** D73: a field absent is one the actor does not see; null is a field they see, empty. */
export type CurrentJob = {
  jobTitle?: string | null;
  positionId?: string | null;
  departmentId?: string | null;
  jobClassificationId?: string | null;
  managerId?: string | null;
  locationId?: string | null;
};

export type CurrentPay = { baseSalary?: number | null; frequency?: string | null; bonusTargetPct?: number | null };

export type EcCurrentCodes = Partial<Record<"gender" | "maritalStatus" | "nationality" | "country" | "currency" | "payGroup", CurrentCode>>;

// PR B of PR 127: `on` is the dialog's effective date; each form starts from the records in force on it.
// PR B of PR 127: the date the values are read on goes to the database as a date: a real calendar day.
const actionOptionsSchema = z.object({ employeeId: userIdSchema, on: calendarDate }).strict();

/**
 * D45: the lists of the "Tomar Acción" dialog, read on the server under the
 * caller's RLS. Before, the browser read them itself and a failed list showed
 * as an empty select; now any failure is a safe error (request id) and the
 * dialog does not let the form be sent.
 */
export async function loadActionOptions(input: z.input<typeof actionOptionsSchema>): Promise<ActionResult<ActionOptions>> {
  const limited = await limitRead();
  if (limited) return { success: false, error: limited };

  const parsed = actionOptionsSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message };

  const ctx = await getActorContext();
  if (typeof ctx === "string") return { success: false, error: ctx };

  if (!(await isModuleEnabled(ctx.tenantId, "ec"))) return { success: false, error: messages.common.moduleInactive };

  const { allowed } = await can(ctx.actorId, "ec.manage_employees", "edit", parsed.data.employeeId);
  if (!allowed) return { success: false, error: "Sin permiso para gestionar empleados" };

  const { supabase } = ctx;
  const { employeeId, on } = parsed.data;
  // D66 (PR 5b): only the departments and locations current today are offered; PR 5d: the job classifications too.
  const today = mdfToday();
  const [posRes, deptRes, jcRes, mgrRes, locRes, empRes, personalRead, payRead, jobRead, picklists, reasons, configs] = await Promise.all([
    supabase.from("positions").select("id, title, position_code").order("title"),
    supabase.from("departments").select("id, name").eq("status", "active").lte("effective_start", today).or(validityEndsOnOrAfter(today)).order("name"),
    supabase.from("job_classifications").select("id, title").eq("status", "active").lte("effective_start", today).or(validityEndsOnOrAfter(today)).order("title"),
    supabase.from("users").select("id, first_name, last_name").eq("status", "ACTIVE").is("deleted_at", null).order("last_name"),
    supabase.from("locations").select("id, name").eq("status", "active").lte("effective_start", today).or(validityEndsOnOrAfter(today)).order("name"),
    // maybeSingle: an employee the caller cannot see is "not found", not a failure.
    supabase.from("users").select("first_name, last_name").eq("id", employeeId).maybeSingle(),
    // D73: each block's record in force on the dialog's date (PR B) with only the fields the actor sees (PR 127:
    // so each form starts from it; D65: with their picklist codes), and which they may edit; null for a block
    // they may not write.
    readFieldsInForce("ec_personal_information", employeeId, on, "ec.action_options"),
    readFieldsInForce("ec_compensation", employeeId, on, "ec.action_options"),
    readFieldsInForce("ec_job_information", employeeId, on, "ec.action_options"),
    getFormPicklists(EC_PICKLIST_CODES),
    getOfferedEventReasons(),
    loadPublishedConfigs(),
  ]);

  const error = firstError(posRes.error, deptRes.error, jcRes.error, mgrRes.error, locRes.error, empRes.error);
  if (error) return { success: false, error: await safeError("ec.action_options", error, messages.common.sectionLoadError) };
  // Already logged, with the request id (D45).
  if (!personalRead.ok) return { success: false, error: personalRead.failed };
  if (!payRead.ok) return { success: false, error: payRead.failed };
  if (!jobRead.ok) return { success: false, error: jobRead.failed };
  // getFormPicklists already logged it and carries the request id (D45).
  if (picklists.error) return { success: false, error: picklists.error };
  if (reasons.error) return { success: false, error: reasons.error };
  // D66 (PR 5e): without the published configuration no dialog is sent (its actions would refuse it); already logged.
  if (configs.error) return { success: false, error: configs.error };
  if (!empRes.data) return { success: false, error: "Empleado no encontrado" };

  const { label } = picklists;
  const code = (picklist: string, value: string | null | undefined): CurrentCode | undefined =>
    value ? { code: value, label: label(picklist, value) } : undefined;
  const pi = (column: BoundColumn<"ec_personal_information">) => picklistOf("ec_personal_information", column);
  const co = (column: BoundColumn<"ec_compensation">) => picklistOf("ec_compensation", column);
  // D73: a hidden field is absent from the values, so nothing below reads it.
  const personal = seenInForce(personalRead.fields);
  const comp = seenInForce(payRead.fields);
  // D66 (PR 5e): a personal field the published configuration hides is not in the dialog, which sends
  // nothing for it (the record keeps its value), so its value does not go to the browser either.
  const personalShown = (field: string) => ecFieldView(configs.byObject.ec_personal_information, field).visible;
  const current: EcCurrentCodes = {
    gender: personalShown("gender") ? code(pi("gender"), personal?.gender) : undefined,
    maritalStatus: personalShown("marital_status") ? code(pi("marital_status"), personal?.marital_status) : undefined,
    nationality:
      personalShown("nationality") && personal?.nationality
        ? { code: personal.nationality, label: nationalityLabel(label, personal.nationality) }
        : undefined,
    country: personalShown("country") ? code(pi("country"), personal?.country) : undefined,
    currency: code(co("currency"), comp?.currency),
    payGroup: code(co("pay_group"), comp?.pay_group),
  };

  const job = seenInForce(jobRead.fields);
  const departments = (deptRes.data ?? []).map((d) => ({ id: d.id, label: d.name }));
  const locations = (locRes.data ?? []).map((l) => ({ id: l.id, label: l.name }));
  const managers = (mgrRes.data ?? []).map((m) => ({ id: m.id, label: `${m.first_name} ${m.last_name}` }));
  const jobClassifications = (jcRes.data ?? []).map((j) => ({ id: j.id, label: j.title }));
  // PR 127: a value in force that the lists leave out (a department or location no longer current, a manager no
  // longer active; PR 5d: a job classification no longer current) is still offered, so the prefilled form keeps it rather than clearing it.
  const missing = (options: SelectOption[], id: string | null | undefined): id is string => !!id && !options.some((o) => o.id === id);
  const deptId = job?.department_id;
  const locId = job?.location_id;
  const mgrId = job?.manager_id;
  const jcId = job?.job_classification_id;
  const [deptNow, locNow, mgrNow, jcNow] = await Promise.all([
    missing(departments, deptId) ? supabase.from("departments").select("id, name").eq("id", deptId).maybeSingle() : null,
    missing(locations, locId) ? supabase.from("locations").select("id, name").eq("id", locId).maybeSingle() : null,
    missing(managers, mgrId) ? supabase.from("users").select("id, first_name, last_name").eq("id", mgrId).maybeSingle() : null,
    missing(jobClassifications, jcId) ? supabase.from("job_classifications").select("id, title").eq("id", jcId).maybeSingle() : null,
  ]);
  const nowError = firstError(deptNow?.error, locNow?.error, mgrNow?.error, jcNow?.error);
  if (nowError) return { success: false, error: await safeError("ec.action_options.current", nowError, messages.common.sectionLoadError) };
  if (deptNow?.data) departments.unshift({ id: deptNow.data.id, label: deptNow.data.name });
  if (locNow?.data) locations.unshift({ id: locNow.data.id, label: locNow.data.name });
  if (mgrNow?.data) managers.unshift({ id: mgrNow.data.id, label: `${mgrNow.data.first_name} ${mgrNow.data.last_name}` });
  if (jcNow?.data) jobClassifications.unshift({ id: jcNow.data.id, label: jcNow.data.title });
  const positions = (posRes.data ?? []).map((p) => ({ id: p.id, label: `${p.title} (${p.position_code})` }));
  // A value in force the caller cannot read at all (RLS hides it) is still offered, by a label of
  // its own: an option missing from a select would send it empty and clear the field.
  const keep = (options: SelectOption[], id: string | null | undefined) => {
    if (missing(options, id)) options.unshift({ id, label: messages.ecFields.currentNotListed });
  };
  keep(positions, job?.position_id);
  keep(departments, job?.department_id);
  keep(jobClassifications, job?.job_classification_id);
  keep(managers, job?.manager_id);
  keep(locations, job?.location_id);

  const text = (value: string | null | undefined) => value ?? undefined;
  const shown = (field: string, value: string | null | undefined) => (personalShown(field) ? text(value) : undefined);
  return {
    success: true,
    data: {
      positions,
      departments,
      jobClassifications,
      managers,
      locations,
      employeeName: `${empRes.data.first_name} ${empRes.data.last_name}`,
      picklists: { ...picklists.values, ...reasons.values },
      current,
      currentJob: job
        ? {
            jobTitle: job.job_title,
            positionId: job.position_id,
            departmentId: job.department_id,
            jobClassificationId: job.job_classification_id,
            managerId: job.manager_id,
            locationId: job.location_id,
          }
        : null,
      currentPay: comp ? { baseSalary: comp.base_salary, frequency: comp.frequency, bonusTargetPct: comp.bonus_target } : null,
      currentPersonal: personal
        ? {
            firstName: text(personal.first_name),
            lastName: text(personal.last_name),
            middleName: shown("middle_name", personal.middle_name),
            dateOfBirth: shown("date_of_birth", personal.date_of_birth),
            nationalId: shown("national_id", personal.national_id),
            taxId: shown("tax_id", personal.tax_id),
            phone: shown("phone", personal.phone),
            personalEmail: shown("personal_email", personal.personal_email),
            addressLine1: shown("address_line1", personal.address_line1),
            addressLine2: shown("address_line2", personal.address_line2),
            city: shown("city", personal.city),
            state: shown("state", personal.state),
            postalCode: shown("postal_code", personal.postal_code),
            country: shown("country", personal.country),
            emergencyContactName: shown("emergency_contact_name", personal.emergency_contact_name),
            emergencyContactPhone: shown("emergency_contact_phone", personal.emergency_contact_phone),
          }
        : null,
      access: {
        job: accessOf(jobRead.fields),
        compensation: accessOf(payRead.fields),
        personal: accessOf(personalRead.fields),
      },
      configs: {
        job: configs.byObject.ec_job_information,
        compensation: configs.byObject.ec_compensation,
        personal: configs.byObject.ec_personal_information,
      },
      periods: {
        job: periodOf(jobRead.fields),
        compensation: periodOf(payRead.fields),
        personal: periodOf(personalRead.fields),
      },
    },
  };
}

/**
 * PR B of PR 127: until when a change on the date applies (the day before the next record starts; the
 * records after it keep their values) and whether the date is before the person's first record.
 */
function periodOf(fields: { startDate: string | null; until: string | null } | null): RecordPeriod | null {
  if (!fields) return null;
  if (fields.until === null) return { beforeFirst: false, until: null };
  const lastDay = new Date(`${fields.until}T00:00:00Z`);
  lastDay.setUTCDate(lastDay.getUTCDate() - 1);
  const until = { lastDay: formatDateOnly(lastDay.toISOString().slice(0, 10)), nextStart: formatDateOnly(fields.until) };
  return fields.startDate === null ? { beforeFirst: true, until } : { beforeFirst: false, until };
}

/**
 * D73: the values in force the actor sees; nothing when no record is in force or they see none of its
 * fields (PR B: then they edit none either), so the form starts empty.
 */
function seenInForce<T extends EcTable>(fields: FieldsInForce<T> | null): EcValues<T> | undefined {
  return fields && fields.startDate !== null && fields.visible.size > 0 ? fields.values : undefined;
}

/** D73: what a form may show and send, as plain lists for the browser. */
function accessOf(fields: { visible: ReadonlySet<string>; editable: ReadonlySet<string> } | null): FieldAccess | null {
  return fields ? { visible: [...fields.visible].sort(), editable: [...fields.editable].sort() } : null;
}

// ─── Job Change ────────────────────────────────────────────────────

const JOB_TITLE_REQUIRED = "Título de puesto requerido";

const jobChangeSchema = z.object({
  userId: userIdSchema,
  startDate: dateSchema,
  // D73: required of whoever may edit it (below); anyone else's value is ignored and the one in force stays.
  jobTitle: z.string().min(1, JOB_TITLE_REQUIRED).optional(),
  // PR 127: left out, a field keeps the value in force on startDate; null clears it.
  positionId: idSchema.nullable().optional(),
  departmentId: idSchema.nullable().optional(),
  jobClassificationId: idSchema.nullable().optional(),
  managerId: idSchema.nullable().optional(),
  locationId: idSchema.nullable().optional(),
  eventReason: picklistCode("Motivo requerido"),
}).strict();

/** D73: the person's message when they may not write the block at all (ec_fields_in_force() is NULL). */
const BLOCK_NOT_PERMITTED: Record<EcTable, string> = {
  ec_job_information: "Sin permiso para gestionar empleados",
  ec_compensation: "Sin permiso para gestionar sueldos",
  ec_personal_information: "Sin permiso para gestionar empleados",
};

/**
 * PR 127 / D73: the record the change writes: the one in force on its start date, read with only the
 * fields the actor sees, and which of them they may edit (lib/ec/fields-in-force.ts), with the change on top in the fields
 * they may edit (lib/ec/effective-record.ts). A value for any other field is ignored, and its name (never
 * its value) is logged. The person's message when it cannot be built.
 */
async function effectiveRecord<T extends EcTable>(
  table: T,
  userId: z.infer<typeof userIdSchema>,
  startDate: string,
  changes: EcChanges<T>,
  eventReason: string,
  event: string,
): Promise<{ record: EffectiveRecord<T>; error?: never } | { record?: never; error: string }> {
  const read = await readFieldsInForce(table, userId, startDate, event);
  if (!read.ok) return { error: read.failed };
  if (!read.fields) return { error: BLOCK_NOT_PERMITTED[table] };
  const record = buildEffectiveRecord(table, read.fields, changes, eventReason);
  // Ids and names only, never a value: who was written and what was left out.
  if (record.ignored.size > 0) {
    log("warn", `${event}.fields_ignored`, { userId, fields: [...record.ignored].sort() }, await requestContext());
  }
  return { record };
}

/** Each job input field's column. */
const JOB_COLUMNS = {
  jobTitle: "job_title",
  positionId: "position_id",
  departmentId: "department_id",
  jobClassificationId: "job_classification_id",
  managerId: "manager_id",
  locationId: "location_id",
} as const satisfies Record<string, EcColumn<"ec_job_information">>;

// D59 (PR 7): no change revalidates the profile's path. Rendering the
// profile again in the action's response went through Next's router, which now
// and then left a segment without data and waited forever (the modal's
// transition never ended); the modal says the change is saved and then loads
// the page in full (components/action-modal.tsx).
export async function createJobChange(
  input: z.input<typeof jobChangeSchema>
): Promise<ActionResult<EcWritten>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };

  const parsed = jobChangeSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }

  const ctx = await getActorContext();
  if (typeof ctx === "string") return { success: false, error: ctx };

  const mfa = await needsMfa();
  if (mfa) return { success: false, error: mfa };

  if (!(await isModuleEnabled(ctx.tenantId, "ec"))) return { success: false, error: messages.common.moduleInactive };

  const { allowed } = await can(ctx.actorId, "ec.manage_employees", "edit", parsed.data.userId);
  if (!allowed) return { success: false, error: "Sin permiso para gestionar empleados" };

  const { userId, startDate, eventReason, ...fields } = parsed.data;
  const reasonCheck = await reasonRefusal(ctx.supabase, "job", eventReason);
  if (reasonCheck.kind === "failed") return { success: false, error: reasonCheck.userMessage };
  if (reasonCheck.kind === "refused") return { success: false, error: reasonCheck.userMessage, field: "eventReason" };

  const built = await effectiveRecord("ec_job_information", userId, startDate, {
    job_title: fields.jobTitle,
    position_id: fields.positionId,
    department_id: fields.departmentId,
    job_classification_id: fields.jobClassificationId,
    manager_id: fields.managerId,
    location_id: fields.locationId,
  }, eventReason, "ec.job_change");
  if (built.error !== undefined) return { success: false, error: built.error };
  const { record } = built;
  if (record.editable.has("job_title") && fields.jobTitle === undefined) return { success: false, error: JOB_TITLE_REQUIRED };
  const jobRequired = await requiredIssues("ec_job_information", "ec.job_change", record);
  if ("failed" in jobRequired) return { success: false, error: jobRequired.failed };
  // The text names the field; the dialog says it in its alert (the browser's «required» asks first).
  if (jobRequired.issues[0]) return { success: false, error: jobRequired.issues[0].message };

  const written = await writeOrSubmit(ctx, {
    table: "ec_job_information",
    userId,
    data: record.data,
    startDate,
    workflowCode: reasonCheck.workflowCode,
    event: "ec.job_change",
  });

  if (!written.ok) {
    if ("userMessage" in written) return { success: false, error: written.userMessage };
    const error = written.refusal;
    const refused = refusedColumns("ec_job_information", error);
    if (refused) return { success: false, error: fieldsNotPermittedMessage("ec_job_information", refused) };
    if (startsBeforeARecord(error)) return { success: false, error: messages.ecFields.startsBeforeARecord };
    const reason = refusedReason(error);
    if (reason) return { success: false, error: reason, field: "eventReason" };
    const field = refusedPicklistField(error);
    if (field) return { success: false, error: pf.notOfferedIn(PICKLIST_FIELD_LABEL[field]) };
    const missing = await refusedRequired("ec_job_information", error);
    if (missing) return { success: false, error: await safeError("ec.job_change.mdf.field_required", error, missing.message) };
    if (isReferenceRefusal(error)) return { success: false, error: await safeError("ec.job_change.reference", error, messages.mdf.referenceNotCurrent) };
    return { success: false, error: await safeError("ec.job_change", error) };
  }

  // A change that waits was audited by the database, in its transaction (EC_PENDING_CHANGE_SUBMITTED).
  if (!written.written.pending) {
    await writeAuditLog({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      action: "ec.job_change",
      entity: "ec_job_information",
      entityId: written.written.id,
      // D73: what was sent, never a value the server ignored; the database's entry names what changed and what was carried.
      diff: { userId, startDate, ...sentInput(fields, JOB_COLUMNS, record.ignored), eventReason },
    });
  }

  return { success: true, data: written.written };
}

// ─── Compensation Change ───────────────────────────────────────────

const compensationSchema = z.object({
  userId: userIdSchema,
  startDate: dateSchema,
  // D73: required of whoever may edit them (below); anyone else's value is ignored and the one in force stays.
  baseSalary: z.number().positive("Salario debe ser positivo").optional(),
  currency: picklistCode().optional(),
  // PR 127: left out, a field keeps the value in force on startDate (no default of its own); null clears it.
  payFrequency: z.enum(["monthly", "biweekly", "weekly", "annual"]).optional(),
  bonusTargetPct: z.number().min(0).max(100).nullable().optional(),
  payGroup: picklistCode().nullable().optional(),
  eventReason: picklistCode("Motivo requerido"),
}).strict();

/** Each pay input field's column. */
const PAY_COLUMNS = {
  baseSalary: "base_salary",
  currency: "currency",
  payFrequency: "frequency",
  bonusTargetPct: "bonus_target",
  payGroup: "pay_group",
} as const satisfies Record<string, EcColumn<"ec_compensation">>;

export async function createCompensationChange(
  input: z.input<typeof compensationSchema>
): Promise<ActionResult<EcWritten>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };

  const parsed = compensationSchema.safeParse(input);
  if (!parsed.success) {
    return { success: false, error: parsed.error.issues[0].message };
  }

  const ctx = await getActorContext();
  if (typeof ctx === "string") return { success: false, error: ctx };

  const mfa = await needsMfa();
  if (mfa) return { success: false, error: mfa };

  if (!(await isModuleEnabled(ctx.tenantId, "ec"))) return { success: false, error: messages.common.moduleInactive };

  const { allowed } = await can(ctx.actorId, "ec.manage_compensation", "edit", parsed.data.userId);
  if (!allowed) return { success: false, error: "Sin permiso para gestionar sueldos" };

  const { userId, startDate, eventReason, ...fields } = parsed.data;
  const reasonCheck = await reasonRefusal(ctx.supabase, "compensation", eventReason);
  if (reasonCheck.kind === "failed") return { success: false, error: reasonCheck.userMessage };
  if (reasonCheck.kind === "refused") return { success: false, error: reasonCheck.userMessage, field: "eventReason" };

  const built = await effectiveRecord("ec_compensation", userId, startDate, {
    base_salary: fields.baseSalary,
    currency: fields.currency,
    frequency: fields.payFrequency,
    bonus_target: fields.bonusTargetPct,
    pay_group: fields.payGroup,
  }, eventReason, "ec.comp_change");
  if (built.error !== undefined) return { success: false, error: built.error };
  const { record } = built;
  if (record.editable.has("base_salary") && fields.baseSalary === undefined) {
    return { success: false, error: messages.mdfConfig.fieldRequired(messages.fields.baseSalary) };
  }
  if (record.editable.has("currency") && fields.currency === undefined) {
    return { success: false, error: messages.mdfConfig.fieldRequired(messages.fields.currency) };
  }
  const payRequired = await requiredIssues("ec_compensation", "ec.comp_change", record);
  if ("failed" in payRequired) return { success: false, error: payRequired.failed };
  if (payRequired.issues[0]) return { success: false, error: payRequired.issues[0].message };

  const written = await writeOrSubmit(ctx, {
    table: "ec_compensation",
    userId,
    data: record.data,
    startDate,
    workflowCode: reasonCheck.workflowCode,
    event: "ec.comp_change",
  });

  if (!written.ok) {
    if ("userMessage" in written) return { success: false, error: written.userMessage };
    const error = written.refusal;
    const refused = refusedColumns("ec_compensation", error);
    if (refused) return { success: false, error: fieldsNotPermittedMessage("ec_compensation", refused) };
    if (startsBeforeARecord(error)) return { success: false, error: messages.ecFields.startsBeforeARecord };
    const reason = refusedReason(error);
    if (reason) return { success: false, error: reason, field: "eventReason" };
    const field = refusedPicklistField(error);
    if (field) return { success: false, error: pf.notOfferedIn(PICKLIST_FIELD_LABEL[field]) };
    const missing = await refusedRequired("ec_compensation", error);
    if (missing) return { success: false, error: await safeError("ec.comp_change.mdf.field_required", error, missing.message) };
    return { success: false, error: await safeError("ec.comp_change", error) };
  }

  if (!written.written.pending) {
    await writeAuditLog({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      action: "ec.comp_change",
      entity: "ec_compensation",
      entityId: written.written.id,
      // D73: what was sent, never a value the server ignored.
      diff: { userId, startDate, ...sentInput(fields, PAY_COLUMNS, record.ignored), eventReason },
    });
  }

  return { success: true, data: written.written };
}

// ─── Personal Information Change ───────────────────────────────────

// 9c PR 6d: the form sends this object at the end of its steps, and this
// schema validates all of it; its messages are shown next to each field.
const personalForm = messages.personalInfoForm;
const personalInfoSchema = z.object({
  userId: userIdSchema,
  startDate: dateSchema,
  // D73: required of whoever may edit them (below); anyone else's value is ignored and the one in force stays.
  firstName: z.string().min(1, personalForm.required).optional(),
  lastName: z.string().min(1, personalForm.required).optional(),
  // PR 127: left out, a field keeps the value in force on startDate; null (or an empty text) clears it.
  middleName: z.string().nullable().optional(),
  dateOfBirth: dateSchema.nullable().optional(),
  gender: picklistCode().nullable().optional(),
  maritalStatus: picklistCode().nullable().optional(),
  nationality: picklistCode().nullable().optional(),
  nationalId: z.string().nullable().optional(),
  taxId: z.string().nullable().optional(),
  phone: z.string().nullable().optional(),
  personalEmail: z.string().email(personalForm.invalidEmail).nullable().optional(),
  addressLine1: z.string().nullable().optional(),
  addressLine2: z.string().nullable().optional(),
  city: z.string().nullable().optional(),
  state: z.string().nullable().optional(),
  postalCode: z.string().nullable().optional(),
  // NOT NULL in the table with a default. D73: left out, the record keeps the country in force.
  country: picklistCode().optional(),
  emergencyContactName: z.string().nullable().optional(),
  emergencyContactPhone: z.string().nullable().optional(),
  eventReason: picklistCode("Motivo requerido"),
}).strict();

/** 9c PR 6d: a failed validation also says which fields failed, so the form can show them. */
export type PersonalInfoResult =
  | ActionResult<EcWritten>
  | { success: false; error: string; fieldErrors: PersonalInfoFieldErrors };

export async function createPersonalInfoChange(
  input: z.input<typeof personalInfoSchema>
): Promise<PersonalInfoResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };

  const parsed = personalInfoSchema.safeParse(input);
  if (!parsed.success) {
    const byField = toFieldErrors(parsed.error.issues);
    const fieldErrors: PersonalInfoFieldErrors = {};
    for (const [field, message] of Object.entries(byField)) if (isPersonalInfoField(field)) fieldErrors[field] = message;
    // An error the form cannot show next to a field (the employee's id, say) keeps the earlier answer.
    if (Object.keys(fieldErrors).length === 0) return { success: false, error: parsed.error.issues[0].message };
    return { success: false, error: personalForm.fixFields, fieldErrors };
  }

  const ctx = await getActorContext();
  if (typeof ctx === "string") return { success: false, error: ctx };

  const mfa = await needsMfa();
  if (mfa) return { success: false, error: mfa };

  if (!(await isModuleEnabled(ctx.tenantId, "ec"))) return { success: false, error: messages.common.moduleInactive };

  const { allowed } = await can(ctx.actorId, "ec.manage_employees", "edit", parsed.data.userId);
  if (!allowed) return { success: false, error: "Sin permiso para gestionar empleados" };

  const { userId, startDate, eventReason, ...fields } = parsed.data;
  const reasonCheck = await reasonRefusal(ctx.supabase, "personal", eventReason);
  if (reasonCheck.kind === "failed") return { success: false, error: reasonCheck.userMessage };
  if (reasonCheck.kind === "refused") return { success: false, error: personalForm.fixFields, fieldErrors: { eventReason: reasonCheck.userMessage } };

  const changes: Partial<Record<EcColumn<"ec_personal_information">, string | null | undefined>> = {};

  const optionalMap = {
    firstName: "first_name",
    lastName: "last_name",
    middleName: "middle_name",
    dateOfBirth: "date_of_birth",
    gender: "gender",
    maritalStatus: "marital_status",
    nationality: "nationality",
    nationalId: "national_id",
    taxId: "tax_id",
    phone: "phone",
    personalEmail: "personal_email",
    addressLine1: "address_line1",
    addressLine2: "address_line2",
    city: "city",
    state: "state",
    postalCode: "postal_code",
    country: "country",
    emergencyContactName: "emergency_contact_name",
    emergencyContactPhone: "emergency_contact_phone",
  } as const satisfies Partial<Record<keyof typeof fields, EcColumn<"ec_personal_information">>>;

  for (const [jsKey, dbKey] of Object.entries(optionalMap) as [keyof typeof optionalMap, EcColumn<"ec_personal_information">][]) {
    const val = fields[jsKey];
    // An empty text is a cleared field, as null is; left out, the field keeps its value.
    changes[dbKey] = val === "" ? null : val;
  }

  const built = await effectiveRecord("ec_personal_information", userId, startDate, changes, eventReason, "ec.personal_change");
  if (built.error !== undefined) return { success: false, error: built.error };
  const { record } = built;
  const missingBase: PersonalInfoFieldErrors = {};
  for (const key of ["firstName", "lastName", "country"] as const) {
    if (record.editable.has(optionalMap[key]) && fields[key] === undefined) missingBase[key] = personalForm.required;
  }
  if (Object.keys(missingBase).length > 0) return { success: false, error: personalForm.fixFields, fieldErrors: missingBase };
  const personalRequired = await requiredIssues("ec_personal_information", "ec.personal_change", record);
  if ("failed" in personalRequired) return { success: false, error: personalRequired.failed };
  if (personalRequired.issues.length > 0) {
    const fieldErrors: PersonalInfoFieldErrors = {};
    for (const issue of personalRequired.issues) if (isPersonalInfoField(issue.key)) fieldErrors[issue.key] = issue.message;
    // A field the form cannot show (none today: every personal field has its control) keeps the text in the alert.
    if (Object.keys(fieldErrors).length === 0) return { success: false, error: personalRequired.issues[0].message };
    return { success: false, error: personalForm.fixFields, fieldErrors };
  }

  const written = await writeOrSubmit(ctx, {
    table: "ec_personal_information",
    userId,
    data: record.data,
    startDate,
    workflowCode: reasonCheck.workflowCode,
    event: "ec.personal_change",
  });

  if (!written.ok) {
    if ("userMessage" in written) return { success: false, error: written.userMessage };
    const error = written.refusal;
    const refused = refusedColumns("ec_personal_information", error);
    if (refused) return { success: false, error: fieldsNotPermittedMessage("ec_personal_information", refused) };
    if (startsBeforeARecord(error)) return { success: false, error: messages.ecFields.startsBeforeARecord };
    // D65 (PR 4b): a code the database refused goes back to its field, like zod's errors.
    const reason = refusedReason(error);
    if (reason) return { success: false, error: personalForm.fixFields, fieldErrors: { eventReason: reason } };
    const field = refusedPicklistField(error);
    if (field && isPersonalInfoField(field)) return { success: false, error: personalForm.fixFields, fieldErrors: { [field]: pf.notOffered } };
    const missing = await refusedRequired("ec_personal_information", error);
    if (missing) {
      const message = await safeError("ec.personal_change.mdf.field_required", error, missing.message);
      if (isPersonalInfoField(missing.key)) return { success: false, error: personalForm.fixFields, fieldErrors: { [missing.key]: message } };
      return { success: false, error: message };
    }
    return { success: false, error: await safeError("ec.personal_change", error) };
  }

  if (!written.written.pending) {
    await writeAuditLog({
      tenantId: ctx.tenantId,
      actorId: ctx.actorId,
      action: "ec.personal_change",
      entity: "ec_personal_information",
      entityId: written.written.id,
      // D73: what was sent, never a value the server ignored.
      diff: { userId, startDate, ...sentInput(fields, optionalMap, record.ignored), eventReason },
    });
  }

  return { success: true, data: written.written };
}
