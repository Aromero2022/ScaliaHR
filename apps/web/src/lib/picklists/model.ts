// D65 (Phase 11, PR 4a): the Picklist Center's shapes, its input schemas and
// the pure rules of reading (which values a form offers on a date, which
// label a stored code shows). No I/O here: read.ts and admin-view.ts read,
// admin.ts writes.
import { z } from "zod";
import { messages } from "@/lib/i18n/es-MX";
import { FALLBACK_LOCALE, PICKLIST_LOCALES, labelIn, type Labels, type PicklistLocale } from "./labels";

export { FALLBACK_LOCALE, PICKLIST_LOCALES, labelIn, type Labels, type PicklistLocale };

export const PICKLIST_STATUSES = ["active", "inactive"] as const;
export type PicklistStatus = (typeof PICKLIST_STATUSES)[number];

export interface PicklistValueRow {
  id: string;
  externalCode: string;
  sortOrder: number;
  status: PicklistStatus;
  /** YYYY-MM-DD. */
  effectiveStart: string;
  /** YYYY-MM-DD, inclusive, or null for open-ended. */
  effectiveEnd: string | null;
  parentValueId: string | null;
  /** The parent value's external code, read with the value (the cascade). */
  parentCode: string | null;
  isLocked: boolean;
  labels: Labels;
}

export interface PicklistRow {
  id: string;
  code: string;
  status: PicklistStatus;
  isSystem: boolean;
  /** D66 (PR 5c): a closed list's values are the platform's (ec_event): the tenant relabels them, never adds one. */
  valuesClosed: boolean;
  parentPicklistId: string | null;
  labels: Labels;
  values: PicklistValueRow[];
}

/** An option a form offers: the code it stores and the label it shows. */
export interface PicklistOption {
  code: string;
  label: string;
  /** The parent value's external code, for a child picklist's cascade. */
  parentCode: string | null;
}

/** D42's tenant locale («es») and anything unknown read as es-MX. */
export function toPicklistLocale(locale: string | null | undefined): PicklistLocale {
  return (PICKLIST_LOCALES as readonly string[]).includes(locale ?? "") ? (locale as PicklistLocale) : FALLBACK_LOCALE;
}

/** A value is offered on `date` when it is active and the date is inside its validity window. */
export function isOfferedOn(value: Pick<PicklistValueRow, "status" | "effectiveStart" | "effectiveEnd">, date: string): boolean {
  return value.status === "active" && value.effectiveStart <= date && (value.effectiveEnd === null || date <= value.effectiveEnd);
}

const byOrder = (a: PicklistValueRow, b: PicklistValueRow) => a.sortOrder - b.sortOrder || a.externalCode.localeCompare(b.externalCode);

/** The options a form offers on `date`, in order, labelled in the locale. */
export function optionsOn(picklist: PicklistRow, date: string, locale: PicklistLocale): PicklistOption[] {
  return picklist.values
    .filter((v) => isOfferedOn(v, date))
    .sort(byOrder)
    .map((v) => ({
      code: v.externalCode,
      label: labelIn(v.labels, locale, v.externalCode),
      parentCode: v.parentCode,
    }));
}

/** The label a stored code shows, whatever its status or validity; an unknown code shows as it is. */
export function labelOf(picklist: PicklistRow | undefined, code: string, locale: PicklistLocale): string {
  const value = picklist?.values.find((v) => v.externalCode === code);
  return value ? labelIn(value.labels, locale, code) : code;
}

// ─── Input (the Server Actions' zod, D31) ──────────────────────────────────

const t = messages.picklistsPage.errors;

// z.guid(): any 8-4-4-4-12 hex id, as Postgres takes it (the seed's fixed ids carry no RFC version).
const uuid = z.guid({ message: t.invalidInput });
// A real calendar day: Date.parse rolls 2026-02-31 over to March 3, so the date must read back as itself.
export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { message: t.invalidDate })
  .refine((s) => {
    const time = Date.parse(`${s}T00:00:00Z`);
    return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === s;
  }, { message: t.invalidDate });
// A label is plain text: 1–200 characters, no control characters (the database's CHECK too).
export const labelSchema = z.string().trim().min(1, { message: t.labelRequired }).max(200, { message: t.labelTooLong }).regex(/^[^\u0000-\u001f\u007f]*$/, { message: t.labelInvalid });
// An empty or blank optional label is no label; anything else is checked as a label, with its own message.
export const optionalLabelSchema = z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), labelSchema.optional());

export const PICKLIST_CODE = /^[a-z][a-z0-9_]{1,62}$/;
/** The strict format of a new external code (legacy codes of 4b may differ; the database only bounds them). */
export const VALUE_CODE = /^[A-Z0-9][A-Z0-9_-]{0,63}$/;

const labelsInput = z.object({ "es-MX": labelSchema, "en-US": optionalLabelSchema } satisfies Record<PicklistLocale, z.ZodType>).strict();

export const CreatePicklist = z
  .object({
    code: z.string().regex(PICKLIST_CODE, { message: t.invalidPicklistCode }),
    labels: labelsInput,
    parentPicklistId: uuid.nullable(),
  })
  .strict();

export const UpdatePicklist = z
  .object({ picklistId: uuid, labels: labelsInput, status: z.enum(PICKLIST_STATUSES, { message: t.invalidInput }) })
  .strict();

const valueFields = {
  labels: labelsInput,
  sortOrder: z.number({ message: t.invalidSortOrder }).int({ message: t.invalidSortOrder }).min(0, { message: t.invalidSortOrder }).max(100000, { message: t.invalidSortOrder }),
  effectiveStart: dateSchema,
  effectiveEnd: dateSchema.nullable(),
  parentValueId: uuid.nullable(),
};

const validWindow = <T extends { effectiveStart: string; effectiveEnd: string | null }>(v: T) => v.effectiveEnd === null || v.effectiveEnd >= v.effectiveStart;

export const CreateValue = z
  .object({ picklistId: uuid, externalCode: z.string().regex(VALUE_CODE, { message: t.invalidValueCode }), ...valueFields })
  .strict()
  .refine(validWindow, { message: t.invalidWindow, path: ["effectiveEnd"] });

export const UpdateValue = z
  .object({ valueId: uuid, ...valueFields })
  .strict()
  .refine(validWindow, { message: t.invalidWindow, path: ["effectiveEnd"] });

export const SetValueStatus = z.object({ valueId: uuid, status: z.enum(PICKLIST_STATUSES, { message: t.invalidInput }) }).strict();

export type CreatePicklistInput = z.infer<typeof CreatePicklist>;
export type UpdatePicklistInput = z.infer<typeof UpdatePicklist>;
export type CreateValueInput = z.infer<typeof CreateValue>;
export type UpdateValueInput = z.infer<typeof UpdateValue>;
export type SetValueStatusInput = z.infer<typeof SetValueStatus>;

/** The form field a refusal belongs to, so the Dialog ties its message to that field (WCAG 3.3.1). */
export type PicklistField =
  | "code"
  | "externalCode"
  | "labelEs"
  | "labelEn"
  | "sortOrder"
  | "effectiveStart"
  | "effectiveEnd"
  | "parentValueId"
  | "parentPicklistId";

const FIELD_BY_PATH: Record<string, PicklistField> = {
  code: "code",
  externalCode: "externalCode",
  "labels.es-MX": "labelEs",
  "labels.en-US": "labelEn",
  sortOrder: "sortOrder",
  effectiveStart: "effectiveStart",
  effectiveEnd: "effectiveEnd",
  parentValueId: "parentValueId",
  parentPicklistId: "parentPicklistId",
};

/** The first message of a failed parse, for the person, with the field it belongs to when there is one. */
export function picklistInputError(error: z.ZodError): { error: string; field?: PicklistField } {
  const issue = error.issues[0];
  if (!issue) return { error: t.invalidInput };
  const field = FIELD_BY_PATH[issue.path.join(".")];
  // Zod's messages here are this module's own texts (t.*), never a library's.
  const text: string = issue.message;
  return field ? { error: text, field } : { error: text };
}
