// D66 (Phase 11, PR 5b): a record in its portable form, the one D58's
// transport carries and the CSV export writes: the object's code, the
// record's code, its labels per locale, status and validity, and each field
// by its field code, a reference by the referenced record's code. Ids and
// tenant_id never travel. Simulating and applying a package between tenants
// is Phase 12's (D58); this is the shape both ends agree on.
import { z } from "zod";
import { MDF_OBJECT_CODES, MDF_STATUSES, mdfFields, type MdfLabels, type MdfObjectCode, type MdfStatus } from "./registry";
import { dateSchema, labelsSchema, storedCode, type FieldValues } from "./schema";

export interface PortableRecord {
  object: MdfObjectCode;
  code: string;
  labels: MdfLabels;
  status: MdfStatus;
  effectiveStart: string;
  effectiveEnd: string | null;
  fields: FieldValues;
}

/** What the framework read (references already by code) in its portable form: the id stays behind. */
export function toPortable(
  object: MdfObjectCode,
  record: { code: string; labels: MdfLabels; status: MdfStatus; effectiveStart: string; effectiveEnd: string | null; fields: FieldValues },
): PortableRecord {
  return {
    object,
    code: record.code,
    labels: record.labels["en-US"] === undefined ? { "es-MX": record.labels["es-MX"] } : { "es-MX": record.labels["es-MX"], "en-US": record.labels["en-US"] },
    status: record.status,
    effectiveStart: record.effectiveStart,
    effectiveEnd: record.effectiveEnd,
    fields: Object.fromEntries(mdfFields(object).map((f) => [f.code, record.fields[f.code] ?? null])),
  };
}

/** The record as a CSV row, in mdfCsvColumns(object)'s order. */
export function portableToCsvRow(record: PortableRecord): string[] {
  return [
    record.code,
    record.labels["es-MX"],
    record.labels["en-US"] ?? "",
    record.status,
    record.effectiveStart,
    record.effectiveEnd ?? "",
    ...mdfFields(record.object).map((f) => record.fields[f.code] ?? ""),
  ];
}

/** D58 (PR 5f): a record of a package that names a workflow with no published version in the target. */
export interface WorkflowGap {
  object: MdfObjectCode;
  code: string;
  field: string;
  workflow: string;
}

/** The package's records whose workflow fields name a code outside `published` (the target's published workflows). */
export function workflowGaps(records: readonly PortableRecord[], published: ReadonlySet<string>): WorkflowGap[] {
  return records.flatMap((record) =>
    mdfFields(record.object).flatMap((field) => {
      const workflow = field.type === "workflow" ? record.fields[field.code] : null;
      return workflow && !published.has(workflow) ? [{ object: record.object, code: record.code, field: field.code, workflow }] : [];
    }),
  );
}

const fieldValue = z.string().min(1).max(300).nullable();

function portableSchema(object: MdfObjectCode) {
  return z
    .object({
      object: z.literal(object),
      code: storedCode,
      labels: labelsSchema,
      status: z.enum(MDF_STATUSES),
      effectiveStart: dateSchema,
      effectiveEnd: dateSchema.nullable(),
      // Exactly the object's fields, each a value or a code: a package that names another field, or an id, is refused.
      fields: z.object(Object.fromEntries(mdfFields(object).map((f) => [f.code, fieldValue]))).strict(),
    })
    .strict();
}

export const PORTABLE_FORMAT = "scaliahr.mdf/1";

/** A package of foundation records (D58): its format and its records, nothing else (no ids, no tenant). */
export const MdfPackage = z
  .object({
    format: z.literal(PORTABLE_FORMAT),
    records: z.array(z.discriminatedUnion("object", MDF_OBJECT_CODES.map(portableSchema) as [ReturnType<typeof portableSchema>, ...ReturnType<typeof portableSchema>[]])).max(20_000),
  })
  .strict();
