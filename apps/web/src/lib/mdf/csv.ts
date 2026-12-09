// D66 (Phase 11, PR 5b): the CSV of a foundation object, on D65's engine (PR
// 4c): the pure part that the browser and the server share. The columns are
// the record's code, its labels per locale, its status and validity, then
// each field by its field code (references and picklist values by code).
import { mdfFields, type MdfObjectCode } from "./registry";

export const MDF_CSV_FIXED_COLUMNS = ["code", "label_es-MX", "label_en-US", "status", "effective_start", "effective_end"] as const;

/** An object's columns, in the order of an import and an export. */
export function mdfCsvColumns(object: MdfObjectCode): readonly string[] {
  const fields = mdfFields(object).map((f) => f.code as string);
  const clash = fields.find((f) => (MDF_CSV_FIXED_COLUMNS as readonly string[]).includes(f));
  if (clash) throw new Error(`mdf field ${object}.${clash} has the name of a fixed CSV column`);
  return [...MDF_CSV_FIXED_COLUMNS, ...fields];
}
