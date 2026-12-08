// D65 (Phase 11, PR 4b): what a form needs of a picklist, safe for the
// browser (no zod, no server-only). The server reads each form's picklists in
// one query and sends their active values with their validity; the form
// offers the ones valid on the date the person chose, and the database checks
// the code again on save (picklist_codes_check).
import { messages } from "@/lib/i18n/es-MX";

/** An active value and its validity window (YYYY-MM-DD, end inclusive or null). */
export interface FormPicklistValue {
  code: string;
  label: string;
  start: string;
  end: string | null;
}

/** By picklist code. */
export type FormPicklists = Record<string, FormPicklistValue[]>;

/** A stored code and the label it shows (whatever its status), for a form's current value. */
export interface CurrentCode {
  code: string;
  label: string;
}

export interface FormChoice {
  code: string;
  label: string;
}

/** The picklists the EC forms read (one query for all of them) and the profile labels with. */
export const EC_PICKLIST_CODES = [
  "gender",
  "marital_status",
  "country",
  "nationality_legacy",
  "currency",
  "pay_group",
  "event_reason",
] as const;

/**
 * What a select offers on `date`: the values valid then, in order; and the
 * record's current code first when it is not among them (a value since
 * deactivated, or a legacy text), labelled as the earlier value, so saving
 * it unchanged keeps it (the database never re-checks an unchanged code).
 */
export function choicesOn(values: readonly FormPicklistValue[] | undefined, date: string, current?: CurrentCode | null): FormChoice[] {
  const offered = (values ?? [])
    .filter((v) => v.start <= date && (v.end === null || date <= v.end))
    .map((v) => ({ code: v.code, label: v.label }));
  if (current && !offered.some((o) => o.code === current.code)) {
    return [{ code: current.code, label: messages.picklistFields.previousValue(current.label) }, ...offered];
  }
  return offered;
}

/**
 * D65 decision 5: a nationality is a country code; the free texts stored
 * before live in nationality_legacy. `label(picklist, code)` returns the code
 * itself when it does not know it, so this asks country first, then the
 * legacy list, and an unknown code shows as it is.
 */
export function nationalityLabel(label: (picklistCode: string, code: string) => string, code: string): string {
  const asCountry = label("country", code);
  return asCountry !== code ? asCountry : label("nationality_legacy", code);
}
