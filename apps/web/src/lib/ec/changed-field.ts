/**
 * PR 127: what a form sends for a field that starts from the record in force.
 * Left as it started, it sends nothing (undefined), and the server carries the
 * value in force, even one the form could not show (RLS hid the record, or a
 * field the person may not write); emptied, it is cleared (null); otherwise
 * it sends its value.
 */
export function changedField(form: FormData, name: string, initial: string | number | null | undefined): string | null | undefined {
  const raw = form.get(name);
  const value = typeof raw === "string" ? raw : "";
  if (value === (initial === null || initial === undefined ? "" : String(initial))) return undefined;
  return value === "" ? null : value;
}
