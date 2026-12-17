// D73 (PR 127): how a dialog shows each field of an EC record, from what the database says the actor may
// see and edit over the person (ec_fields_in_force()). An editable field is a control; a field they may
// see but not edit shows its value in force, read only, and is never sent; a field they may not see is
// not in the dialog at all (its value never reaches the browser). The database carries both.

export type FieldMode = "edit" | "read" | "hidden";

/** The columns the actor sees over the person, and the ones of those they may edit. */
export interface FieldAccess {
  visible: readonly string[];
  editable: readonly string[];
}

/** Each form's access; null: the actor may not write the person's records of that block. */
export interface EcFormAccess {
  job: FieldAccess | null;
  compensation: FieldAccess | null;
  personal: FieldAccess | null;
}

export const NO_FORM_ACCESS: EcFormAccess = { job: null, compensation: null, personal: null };

export function fieldMode(access: FieldAccess | null, column: string): FieldMode {
  if (!access) return "hidden";
  if (access.editable.includes(column)) return "edit";
  return access.visible.includes(column) ? "read" : "hidden";
}
