// D66 (PR 5b): which foundation records a form offers. A record is offered
// while it is active and its validity window holds today; the database checks
// it again on save (mdf_reference_check, mdf_ec_reference_check and
// mdf_criteria_reference_check, the record locked FOR SHARE).

/** Today as the database's current_date: its TimeZone is UTC (Supabase's default); the database checks again on save. */
export function mdfToday(): string {
  return new Date().toISOString().slice(0, 10);
}

/** PostgREST `or` filter: no end, or an end on or after the day. The day is built here, never input. */
export function validityEndsOnOrAfter(day: string): string {
  return `effective_end.is.null,effective_end.gte.${day}`;
}

export interface FoundationWindow {
  status: string;
  effective_start: string;
  effective_end: string | null;
}

/** The same rule in code, for a list read whole (the group editor keeps a chosen record that stopped being current). */
export function isCurrent(row: FoundationWindow, day: string): boolean {
  return row.status === "active" && row.effective_start <= day && (row.effective_end === null || row.effective_end >= day);
}

/** The refusal the reference triggers raise (23514, the field in the details). */
export function isReferenceRefusal(error: { message?: string } | null | undefined): boolean {
  return error?.message === "mdf.reference_not_valid";
}
