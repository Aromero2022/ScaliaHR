// D66 (Phase 11, PR 5b): the input of «Gestionar datos», its CSV and its
// transport package, built from the registry: one .strict() schema per
// object, so a field the object does not have, or an object the registry does
// not list, is refused before any table is named. The database repeats every
// rule (CHECKs, the picklist and reference triggers, the guards).
import { z } from "zod";
import { messages } from "@/lib/i18n/es-MX";
import {
  MDF_OBJECT_CODES,
  MDF_STATUSES,
  mdfFields,
  type MdfField,
  type MdfLabels,
  type MdfObjectCode,
  type MdfStatus,
} from "./registry";

const t = messages.mdf.errors;

const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/;

/** A new record's code: upper-case letters, digits, «_» and «-», up to 64 (a stored one may be older and only bounded). */
export const RECORD_CODE = /^[A-Z0-9][A-Z0-9_-]{0,63}$/;

/** A stored code, as the database bounds it: 1–64 characters, no surrounding spaces, no control characters. */
export const storedCode = z
  .string()
  .min(1, { message: t.codeRequired })
  .max(64, { message: t.codeInvalid })
  .regex(NO_CONTROL, { message: t.codeInvalid })
  .refine((s) => s.trim() === s, { message: t.codeInvalid });

export const newCode = z.string().regex(RECORD_CODE, { message: t.codeInvalid });

/** A workflow's code, as workflow_definitions_code_check bounds it. */
export const WORKFLOW_CODE = /^[a-z][a-z0-9_-]{1,62}$/;

// A real calendar day: an engine may roll 2026-02-31 over to March 3 (V8 does) or refuse it, so the date must read back as itself.
export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { message: t.invalidDate })
  .refine((s) => {
    const time = Date.parse(`${s}T00:00:00Z`);
    return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === s;
  }, { message: t.invalidDate });

export const labelSchema = z.string().trim().min(1, { message: t.labelRequired }).max(200, { message: t.labelTooLong }).regex(NO_CONTROL, { message: t.labelInvalid });
export const optionalLabel = z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), labelSchema.optional());
export const labelsSchema = z.object({ "es-MX": labelSchema, "en-US": optionalLabel }).strict();

const emptyAsNull = (v: unknown) => (typeof v === "string" && v.trim() === "" ? null : v);

/**
 * An IANA time zone the database accepts (pg_timezone_names): the runtime's
 * list, «UTC» included. The database has the last word (mdf.timezone_invalid).
 */
function isIanaTimeZone(zone: string): boolean {
  if (/^(posix|right)\//.test(zone) || zone === "posixrules") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** One field's value: text as typed, a picklist value, a referenced record or a workflow by its code; null when empty. */
export function fieldSchema(field: MdfField): z.ZodType<string | null> {
  let value: z.ZodType<string>;
  switch (field.type) {
    case "text": {
      let text = z.string().trim().regex(NO_CONTROL, { message: t.textInvalid });
      if (field.minLength !== null) text = text.min(field.minLength, { message: t.textLength(field.minLength, field.maxLength) });
      if (field.maxLength !== null) text = text.max(field.maxLength, { message: t.textLength(field.minLength, field.maxLength) });
      value = field.textFormat === "iana_timezone" ? text.refine(isIanaTimeZone, { message: t.timezoneInvalid }) : text;
      break;
    }
    case "picklist":
      // The value's external code; the database checks it is active and valid on the record's date (picklist_codes_check).
      value = z.string().min(1, { message: t.codeInvalid }).max(128, { message: t.codeInvalid }).regex(NO_CONTROL, { message: t.codeInvalid });
      break;
    case "object":
      // The referenced record's code (D58: references travel by code); the server resolves it in the tenant.
      value = storedCode;
      break;
    case "workflow":
      // D66 (PR 5f): a workflow's code; the database checks it has a published version in the tenant (event_reasons_workflow_fkey).
      value = z.string().regex(WORKFLOW_CODE, { message: t.workflowInvalid });
      break;
  }
  const nullable = z.preprocess(emptyAsNull, value.nullable());
  return field.baseRequired ? nullable.refine((v) => v !== null, { message: t.fieldRequired }) : nullable;
}

function fieldsSchema(object: MdfObjectCode) {
  return z.object(Object.fromEntries(mdfFields(object).map((f) => [f.code, fieldSchema(f)]))).strict();
}

const recordId = z.guid({ message: t.invalidInput });
/** The version the editor saw, to the microsecond, for the optimistic check of an edit. */
const updatedAt = z.string().min(1).max(64);
const windowOk = (r: { effectiveStart: string; effectiveEnd: string | null }) => r.effectiveEnd === null || r.effectiveEnd >= r.effectiveStart;
const windowIssue = { message: t.invalidWindow, path: ["effectiveEnd"] };

export type FieldValues = Record<string, string | null>;

export interface CreateRecordInput {
  object: MdfObjectCode;
  code: string;
  labels: MdfLabels;
  effectiveStart: string;
  effectiveEnd: string | null;
  fields: FieldValues;
}

export interface UpdateRecordInput {
  object: MdfObjectCode;
  recordId: string;
  updatedAt: string;
  labels: MdfLabels;
  effectiveStart: string;
  effectiveEnd: string | null;
  fields: FieldValues;
}

export interface SetRecordStatusInput {
  object: MdfObjectCode;
  recordId: string;
  updatedAt: string;
  status: MdfStatus;
}

export interface EndRecordValidityInput {
  object: MdfObjectCode;
  recordId: string;
  updatedAt: string;
  effectiveEnd: string;
}

// One schema per object, chosen by `object`: an object the registry does not list is refused, and a field's issue keeps its path.
const perObject = (build: (object: MdfObjectCode) => z.ZodObject) => {
  const [first, ...rest] = MDF_OBJECT_CODES.map(build);
  return z.discriminatedUnion("object", [first!, ...rest]);
};

export const CreateRecord = perObject((object) =>
  z
    .object({
      object: z.literal(object),
      code: newCode,
      labels: labelsSchema,
      effectiveStart: dateSchema,
      effectiveEnd: z.preprocess(emptyAsNull, dateSchema.nullable()),
      fields: fieldsSchema(object),
    })
    .strict()
    .refine(windowOk, windowIssue),
) as unknown as z.ZodType<CreateRecordInput>;

export const UpdateRecord = perObject((object) =>
  z
    .object({
      object: z.literal(object),
      recordId,
      updatedAt,
      labels: labelsSchema,
      effectiveStart: dateSchema,
      effectiveEnd: z.preprocess(emptyAsNull, dateSchema.nullable()),
      fields: fieldsSchema(object),
    })
    .strict()
    .refine(windowOk, windowIssue),
) as unknown as z.ZodType<UpdateRecordInput>;

export const SetRecordStatus: z.ZodType<SetRecordStatusInput> = z
  .object({ object: z.enum(MDF_OBJECT_CODES), recordId, updatedAt, status: z.enum(MDF_STATUSES) })
  .strict();

export const EndRecordValidity: z.ZodType<EndRecordValidityInput> = z
  .object({ object: z.enum(MDF_OBJECT_CODES), recordId, updatedAt, effectiveEnd: dateSchema })
  .strict();

// zod's own messages (English) for a wrong type, an unknown key or object: the form never sends those, so they read as invalid input.
const GENERIC_ISSUES = new Set(["invalid_type", "unrecognized_keys", "invalid_union", "invalid_value", "invalid_key", "invalid_element"]);

/** The first input error and where it belongs: «code», «labels.es-MX», «effectiveEnd» or «fields.<field_code>» (none: the form). */
export function mdfInputError(error: z.ZodError): { error: string; field?: string } {
  const issue = error.issues[0];
  if (!issue || GENERIC_ISSUES.has(issue.code)) return { error: t.invalidInput };
  // Every other issue carries one of this file's texts (each check above names its message).
  const text = issue.message;
  const field = issue.path.map(String).join(".");
  return field ? { error: text, field } : { error: text };
}
