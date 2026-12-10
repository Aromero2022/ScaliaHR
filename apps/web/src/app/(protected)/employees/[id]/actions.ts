"use server";

import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { getClaims } from "@/lib/supabase/claims";
import { writeAuditLog } from "@/lib/audit/log";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { isReferenceRefusal, mdfToday, validityEndsOnOrAfter } from "@/lib/mdf/current";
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
 * D66 (PR 5c, decision 10): a form offers only the reasons of its events (job
 * change: JOB_CHANGE, PROMOTION, TRANSFER, DATA_CHANGE; pay: PAY_CHANGE,
 * PROMOTION, JOB_CHANGE, DATA_CHANGE; personal data: DATA_CHANGE), and the
 * action refuses any other, read under the caller's RLS: the database only
 * knows each table's events, which are more (HIRE, REHIRE, TERMINATION).
 * Null when the reason fits; `refused` when it does not (the field's text: a
 * code that is no reason, or a reason of another event); `failed` when it
 * could not be read (logged, with the request id; never shown as the field's).
 * Whether it is active and valid on the date is the database's check
 * (mdf.reference_not_valid, refusedReason).
 */
/** Our own text for the person (a message of es-MX or safeError's), never a raw error. */
type ReasonCheck = null | { kind: "refused"; userMessage: string } | { kind: "failed"; userMessage: string };
const ReasonRow = z.object({ event: z.enum(EC_EVENTS).nullable() }).nullable();

async function reasonRefusal(supabase: Awaited<ReturnType<typeof createClient>>, form: EventReasonForm, code: string): Promise<ReasonCheck> {
  const { data, error } = await supabase.from("event_reasons").select("event").eq("code", code).maybeSingle();
  if (error) return { kind: "failed", userMessage: await safeError(`ec.${form}.reason`, error) };
  const row = ReasonRow.safeParse(data);
  if (!row.success) return { kind: "failed", userMessage: await safeError(`ec.${form}.reason_shape`, row.error) };
  if (!row.data) return { kind: "refused", userMessage: messages.eventReasons.notCurrent };
  return eventFitsForm(form, row.data.event) ? null : { kind: "refused", userMessage: messages.eventReasons.notForThisChange };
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
};

export type EcCurrentCodes = Partial<Record<"gender" | "maritalStatus" | "nationality" | "country" | "currency" | "payGroup", CurrentCode>>;

const actionOptionsSchema = z.object({ employeeId: idSchema });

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

  const { allowed } = await can(ctx.actorId, "ec.manage_employees", "edit", parsed.data.employeeId);
  if (!allowed) return { success: false, error: "Sin permiso para gestionar empleados" };

  const { supabase } = ctx;
  const employeeId = parsed.data.employeeId;
  // D66 (PR 5b): only the departments and locations current today are offered; PR 5d: the job classifications too.
  const today = mdfToday();
  const [posRes, deptRes, jcRes, mgrRes, locRes, empRes, personalRes, compRes, picklists, reasons] = await Promise.all([
    supabase.from("positions").select("id, title, position_code").order("title"),
    supabase.from("departments").select("id, name").eq("status", "active").lte("effective_start", today).or(validityEndsOnOrAfter(today)).order("name"),
    supabase.from("job_classifications").select("id, title").eq("status", "active").lte("effective_start", today).or(validityEndsOnOrAfter(today)).order("title"),
    supabase.from("users").select("id, first_name, last_name").eq("status", "ACTIVE").is("deleted_at", null).order("last_name"),
    supabase.from("locations").select("id, name").eq("status", "active").lte("effective_start", today).or(validityEndsOnOrAfter(today)).order("name"),
    // maybeSingle: an employee the caller cannot see is "not found", not a failure.
    supabase.from("users").select("first_name, last_name").eq("id", employeeId).maybeSingle(),
    // D65 (PR 4b): the current records' picklist codes (RLS may hide them: then the forms start empty, as before).
    supabase.from("ec_personal_information").select("gender, marital_status, nationality, country").eq("user_id", employeeId).is("end_date", null).maybeSingle(),
    supabase.from("ec_compensation").select("currency, pay_group").eq("user_id", employeeId).is("end_date", null).maybeSingle(),
    getFormPicklists(EC_PICKLIST_CODES),
    getOfferedEventReasons(),
  ]);

  const error = firstError(posRes.error, deptRes.error, jcRes.error, mgrRes.error, locRes.error, empRes.error, personalRes.error, compRes.error);
  if (error) return { success: false, error: await safeError("ec.action_options", error, messages.common.sectionLoadError) };
  // getFormPicklists already logged it and carries the request id (D45).
  if (picklists.error) return { success: false, error: picklists.error };
  if (reasons.error) return { success: false, error: reasons.error };
  if (!empRes.data) return { success: false, error: "Empleado no encontrado" };

  const { label } = picklists;
  const code = (picklist: string, value: string | null | undefined): CurrentCode | undefined =>
    value ? { code: value, label: label(picklist, value) } : undefined;
  const pi = (column: BoundColumn<"ec_personal_information">) => picklistOf("ec_personal_information", column);
  const co = (column: BoundColumn<"ec_compensation">) => picklistOf("ec_compensation", column);
  const personal = personalRes.data;
  const comp = compRes.data;
  const current: EcCurrentCodes = {
    gender: code(pi("gender"), personal?.gender),
    maritalStatus: code(pi("marital_status"), personal?.marital_status),
    nationality: personal?.nationality ? { code: personal.nationality, label: nationalityLabel(label, personal.nationality) } : undefined,
    country: code(pi("country"), personal?.country),
    currency: code(co("currency"), comp?.currency),
    payGroup: code(co("pay_group"), comp?.pay_group),
  };

  return {
    success: true,
    data: {
      positions: (posRes.data ?? []).map((p) => ({ id: p.id, label: `${p.title} (${p.position_code})` })),
      departments: (deptRes.data ?? []).map((d) => ({ id: d.id, label: d.name })),
      jobClassifications: (jcRes.data ?? []).map((j) => ({ id: j.id, label: j.title })),
      managers: (mgrRes.data ?? []).map((m) => ({ id: m.id, label: `${m.first_name} ${m.last_name}` })),
      locations: (locRes.data ?? []).map((l) => ({ id: l.id, label: l.name })),
      employeeName: `${empRes.data.first_name} ${empRes.data.last_name}`,
      picklists: { ...picklists.values, ...reasons.values },
      current,
    },
  };
}

// ─── Job Change ────────────────────────────────────────────────────

const jobChangeSchema = z.object({
  userId: idSchema,
  startDate: dateSchema,
  jobTitle: z.string().min(1, "Título de puesto requerido"),
  positionId: idSchema.optional(),
  departmentId: idSchema.optional(),
  jobClassificationId: idSchema.optional(),
  managerId: idSchema.optional(),
  locationId: idSchema.optional(),
  eventReason: picklistCode("Motivo requerido"),
});

// D59 (PR 7): no change revalidates the profile's path. Rendering the
// profile again in the action's response went through Next's router, which now
// and then left a segment without data and waited forever (the modal's
// transition never ended); the modal says the change is saved and then loads
// the page in full (components/action-modal.tsx).
export async function createJobChange(
  input: z.input<typeof jobChangeSchema>
): Promise<ActionResult<{ id: string }>> {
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

  const { allowed } = await can(ctx.actorId, "ec.manage_employees", "edit", parsed.data.userId);
  if (!allowed) return { success: false, error: "Sin permiso para gestionar empleados" };

  const { userId, startDate, eventReason, jobTitle, ...optionalFields } = parsed.data;
  const reasonCheck = await reasonRefusal(ctx.supabase, "job", eventReason);
  if (reasonCheck?.kind === "failed") return { success: false, error: reasonCheck.userMessage };
  if (reasonCheck) return { success: false, error: reasonCheck.userMessage, field: "eventReason" };

  const recordData: Record<string, unknown> = { job_title: jobTitle, event_reason: eventReason };
  if (optionalFields.positionId) recordData.position_id = optionalFields.positionId;
  if (optionalFields.departmentId) recordData.department_id = optionalFields.departmentId;
  if (optionalFields.jobClassificationId) recordData.job_classification_id = optionalFields.jobClassificationId;
  if (optionalFields.managerId) recordData.manager_id = optionalFields.managerId;
  if (optionalFields.locationId) recordData.location_id = optionalFields.locationId;

  const { data, error } = await ctx.supabase.rpc("insert_effective_record", {
    p_table: "ec_job_information",
    p_user_id: userId,
    p_data: recordData,
    p_start: startDate,
  });

  if (error) {
    const reason = refusedReason(error);
    if (reason) return { success: false, error: reason, field: "eventReason" };
    const field = refusedPicklistField(error);
    if (field) return { success: false, error: pf.notOfferedIn(PICKLIST_FIELD_LABEL[field]) };
    if (isReferenceRefusal(error)) return { success: false, error: await safeError("ec.job_change.reference", error, messages.mdf.referenceNotCurrent) };
    return { success: false, error: await safeError("ec.job_change", error) };
  }

  await writeAuditLog({
    tenantId: ctx.tenantId,
    actorId: ctx.actorId,
    action: "ec.job_change",
    entity: "ec_job_information",
    entityId: data as string,
    diff: { userId, startDate, jobTitle, ...optionalFields, eventReason },
  });

  return { success: true, data: { id: data as string } };
}

// ─── Compensation Change ───────────────────────────────────────────

const compensationSchema = z.object({
  userId: idSchema,
  startDate: dateSchema,
  baseSalary: z.number().positive("Salario debe ser positivo"),
  currency: picklistCode(),
  payFrequency: z.enum(["monthly", "biweekly", "weekly", "annual"]).default("monthly"),
  bonusTargetPct: z.number().min(0).max(100).optional(),
  payGroup: picklistCode().optional(),
  eventReason: picklistCode("Motivo requerido"),
});

export async function createCompensationChange(
  input: z.input<typeof compensationSchema>
): Promise<ActionResult<{ id: string }>> {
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

  const { allowed } = await can(ctx.actorId, "ec.manage_compensation", "edit", parsed.data.userId);
  if (!allowed) return { success: false, error: "Sin permiso para gestionar sueldos" };

  const { userId, startDate, baseSalary, currency, payFrequency, bonusTargetPct, payGroup, eventReason } = parsed.data;
  const reasonCheck = await reasonRefusal(ctx.supabase, "compensation", eventReason);
  if (reasonCheck?.kind === "failed") return { success: false, error: reasonCheck.userMessage };
  if (reasonCheck) return { success: false, error: reasonCheck.userMessage, field: "eventReason" };

  const recordData: Record<string, unknown> = {
    base_salary: baseSalary,
    currency,
    frequency: payFrequency,
    event_reason: eventReason,
  };
  if (bonusTargetPct !== undefined) recordData.bonus_target = bonusTargetPct;
  if (payGroup) recordData.pay_group = payGroup;

  const { data, error } = await ctx.supabase.rpc("insert_effective_record", {
    p_table: "ec_compensation",
    p_user_id: userId,
    p_data: recordData,
    p_start: startDate,
  });

  if (error) {
    const reason = refusedReason(error);
    if (reason) return { success: false, error: reason, field: "eventReason" };
    const field = refusedPicklistField(error);
    if (field) return { success: false, error: pf.notOfferedIn(PICKLIST_FIELD_LABEL[field]) };
    return { success: false, error: await safeError("ec.comp_change", error) };
  }

  await writeAuditLog({
    tenantId: ctx.tenantId,
    actorId: ctx.actorId,
    action: "ec.comp_change",
    entity: "ec_compensation",
    entityId: data as string,
    diff: { userId, startDate, baseSalary, currency, payFrequency, bonusTargetPct, payGroup, eventReason },
  });

  return { success: true, data: { id: data as string } };
}

// ─── Personal Information Change ───────────────────────────────────

// 9c PR 6d: the form sends this object at the end of its steps, and this
// schema validates all of it; its messages are shown next to each field.
const personalForm = messages.personalInfoForm;
const personalInfoSchema = z.object({
  userId: idSchema,
  startDate: dateSchema,
  firstName: z.string().min(1, personalForm.required),
  lastName: z.string().min(1, personalForm.required),
  middleName: z.string().optional(),
  dateOfBirth: dateSchema.optional(),
  gender: picklistCode().optional(),
  maritalStatus: picklistCode().optional(),
  nationality: picklistCode().optional(),
  nationalId: z.string().optional(),
  taxId: z.string().optional(),
  phone: z.string().optional(),
  personalEmail: z.string().email(personalForm.invalidEmail).optional(),
  addressLine1: z.string().optional(),
  addressLine2: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postalCode: z.string().optional(),
  // NOT NULL in the table with a default: left out, a record would get «MX» whatever it held.
  country: picklistCode(),
  emergencyContactName: z.string().optional(),
  emergencyContactPhone: z.string().optional(),
  eventReason: picklistCode("Motivo requerido"),
});

/** 9c PR 6d: a failed validation also says which fields failed, so the form can show them. */
export type PersonalInfoResult =
  | ActionResult<{ id: string }>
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

  const { allowed } = await can(ctx.actorId, "ec.manage_employees", "edit", parsed.data.userId);
  if (!allowed) return { success: false, error: "Sin permiso para gestionar empleados" };

  const { userId, startDate, eventReason, ...fields } = parsed.data;
  const reasonCheck = await reasonRefusal(ctx.supabase, "personal", eventReason);
  if (reasonCheck?.kind === "failed") return { success: false, error: reasonCheck.userMessage };
  if (reasonCheck) return { success: false, error: personalForm.fixFields, fieldErrors: { eventReason: reasonCheck.userMessage } };

  const recordData: Record<string, unknown> = {
    first_name: fields.firstName,
    last_name: fields.lastName,
    event_reason: eventReason,
  };

  const optionalMap: Record<string, string> = {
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
  };

  for (const [jsKey, dbKey] of Object.entries(optionalMap)) {
    const val = fields[jsKey as keyof typeof fields];
    if (val !== undefined && val !== "") {
      recordData[dbKey] = val;
    }
  }

  const { data, error } = await ctx.supabase.rpc("insert_effective_record", {
    p_table: "ec_personal_information",
    p_user_id: userId,
    p_data: recordData,
    p_start: startDate,
  });

  if (error) {
    // D65 (PR 4b): a code the database refused goes back to its field, like zod's errors.
    const reason = refusedReason(error);
    if (reason) return { success: false, error: personalForm.fixFields, fieldErrors: { eventReason: reason } };
    const field = refusedPicklistField(error);
    if (field && isPersonalInfoField(field)) return { success: false, error: personalForm.fixFields, fieldErrors: { [field]: pf.notOffered } };
    return { success: false, error: await safeError("ec.personal_change", error) };
  }

  await writeAuditLog({
    tenantId: ctx.tenantId,
    actorId: ctx.actorId,
    action: "ec.personal_change",
    entity: "ec_personal_information",
    entityId: data as string,
    diff: { userId, startDate, ...fields, eventReason },
  });

  return { success: true, data: { id: data as string } };
}
