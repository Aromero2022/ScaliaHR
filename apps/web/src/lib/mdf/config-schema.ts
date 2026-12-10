// D66 (Phase 11, PR 5e): what «Configurar objetos» sends, built from the
// registry (D31): an object the registry does not list as foundation or
// element, or a field it does not list for that object, is refused before
// any table is named. The bounds are the tables' CHECKs: a label is trimmed
// and 1 to 120 characters (empty is the platform's), the order 1 to 10000, a
// field the platform requires stays required and a required field is visible.
import { z } from "zod";
import { messages } from "@/lib/i18n/es-MX";
import {
  MDF_CONFIGURABLE_CODES,
  configLabel,
  configurableFields,
  missingRequired,
  type FieldSetting,
  type MdfConfigurableCode,
  type ObjectConfig,
} from "./config";
import { mdfFieldLabel } from "./labels";

const t = messages.mdfConfig.errors;

const versionId = z.guid();
// The draft's updated_at exactly as the database wrote it (to the microsecond): the version the administrator saw.
const updatedAt = z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/);

// Trimmed; empty means the platform's label. No control characters.
const label = z
  .string()
  .trim()
  .max(120, t.invalidLabel)
  .refine((value) => !/\p{Cc}/u.test(value), t.invalidLabel)
  .transform((value) => (value === "" ? null : value))
  .nullable();

// Annotated: zod's output of a field's setting is FieldSetting, checked by the compiler.
const setting: z.ZodType<FieldSetting> = z
  .object({
    required: z.boolean(),
    visible: z.boolean(),
    sortOrder: z.number().int(t.invalidOrder).min(1, t.invalidOrder).max(10_000, t.invalidOrder),
    labelEs: label,
    labelEn: label,
  })
  .strict();

export const ConfigObject = z.enum(MDF_CONFIGURABLE_CODES);

export interface ConfigDraftRef {
  object: MdfConfigurableCode;
  versionId: string;
  updatedAt: string;
}

export interface SaveConfigDraftInput extends ConfigDraftRef {
  /** Every field of the object, by its code. */
  fields: Record<string, FieldSetting>;
}

export const CreateConfigDraft = z.object({ object: ConfigObject }).strict();

export const ConfigDraftRef: z.ZodType<ConfigDraftRef> = z.object({ object: ConfigObject, versionId, updatedAt }).strict();

function draftSchema(object: MdfConfigurableCode) {
  const fields = configurableFields(object);
  return z
    .object({
      object: z.literal(object),
      versionId,
      updatedAt,
      // Exactly the object's fields: one more, or one missing, is refused.
      fields: z.object(Object.fromEntries(fields.map((f) => [f.code, setting]))).strict(),
    })
    .strict()
    .superRefine((input, ctx) => {
      for (const field of fields) {
        const s = (input.fields as Record<string, z.infer<typeof setting>>)[field.code];
        if (field.baseRequired && !s.required) ctx.addIssue({ code: "custom", message: t.baseRequired, path: ["fields", field.code, "required"] });
        if (s.required && !s.visible) ctx.addIssue({ code: "custom", message: t.requiredHidden, path: ["fields", field.code, "visible"] });
      }
    });
}

const [firstCode, ...restCodes] = MDF_CONFIGURABLE_CODES;
// Annotated, not cast: each object's draft is a SaveConfigDraftInput, checked by the compiler.
export const SaveConfigDraft: z.ZodType<SaveConfigDraftInput> = z.discriminatedUnion("object", [
  draftSchema(firstCode),
  ...restCodes.map(draftSchema),
]);

// zod's own messages (English) for a wrong type, an unknown key or object: the screen never sends those.
const GENERIC_ISSUES = new Set([
  "invalid_type",
  "unrecognized_keys",
  "invalid_union",
  "invalid_value",
  "invalid_key",
  "invalid_element",
  "invalid_format",
]);

/** The first input error and where it belongs («fields.<code>.<setting>»; none: the form). */
export function configInputError(error: z.ZodError): { error: string; field?: string } {
  const issue = error.issues[0];
  if (!issue || GENERIC_ISSUES.has(issue.code)) return { error: t.invalidInput };
  // Every other issue carries one of this file's texts (each check above names its message).
  const text = issue.message;
  const field = issue.path.map(String).join(".");
  return field ? { error: text, field } : { error: text };
}

/**
 * D66 (decision 5): the zod check of the fields a published configuration
 * makes required, over a record's values by field code. Each empty field is an
 * issue on its own path, named with its label (the tenant's, else the
 * platform's). «Gestionar datos» (form and import, per row) and the EC
 * actions run it when they save, against the version published then; the
 * database's mdf_required_fields_check() refuses the same when a write skips
 * the app.
 */
export function requiredFieldsSchema(config: ObjectConfig) {
  return z.record(z.string(), z.unknown()).superRefine((values, ctx) => {
    for (const code of missingRequired(config, (f) => values[f.code])) {
      const label = configLabel(config, code, mdfFieldLabel(config.object, code));
      ctx.addIssue({ code: "custom", path: [code], message: messages.mdfConfig.fieldRequired(label) });
    }
  });
}
