// D65 (Phase 11, PR 4b): what a form needs of a picklist, safe for the
// browser (no zod, no server-only). The server reads each form's picklists in
// one query and sends their active values with their validity; the form
// offers the ones valid on the date the person chose, and the database checks
// the code again on save (picklist_codes_check).
import { messages } from "@/lib/i18n/es-MX";
import { legacyPicklistOf, picklistOf } from "./bindings";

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

/**
 * The picklists the EC forms read (one query for all of them) and the profile
 * labels with: PR 4c derives them from the bindings (lib/picklists/bindings.ts).
 */
export { EC_PICKLIST_CODES } from "./bindings";

/**
 * What a select offers on `date`: the values valid then, in order; and the
 * record's current code first when it is not among them (a value since
 * deactivated, or a legacy text), labelled as the earlier value, so saving
 * it unchanged keeps it (the database never re-checks an unchanged code).
 *
 * `chosen`, the code the person picked, stays listed when a new date leaves it
 * out, marked as not valid then: the select keeps it instead of falling back
 * to blank without a word, and saving it gets the database's refusal on that
 * field.
 */
export function choicesOn(
  values: readonly FormPicklistValue[] | undefined,
  date: string,
  current?: CurrentCode | null,
  chosen?: string,
): FormChoice[] {
  const offered = (values ?? [])
    .filter((v) => v.start <= date && (v.end === null || date <= v.end))
    .map((v) => ({ code: v.code, label: v.label }));
  const kept: FormChoice[] = [];
  if (current && !offered.some((o) => o.code === current.code)) {
    kept.push({ code: current.code, label: messages.picklistFields.previousValue(current.label) });
  }
  if (chosen && chosen !== current?.code && !offered.some((o) => o.code === chosen)) {
    const value = values?.find((v) => v.code === chosen);
    if (value) kept.push({ code: chosen, label: messages.picklistFields.notValidOnDate(value.label) });
  }
  return [...kept, ...offered];
}

/**
 * D65 decision 5: a nationality is a country code; the free texts stored
 * before live in nationality_legacy. `label(picklist, code)` returns the code
 * itself when it does not know it, so this asks country first, then the
 * legacy list, and an unknown code shows as it is.
 */
export function nationalityLabel(label: (picklistCode: string, code: string) => string, code: string): string {
  const asCountry = label(picklistOf("ec_personal_information", "nationality"), code);
  const legacy = legacyPicklistOf("ec_personal_information", "nationality");
  return asCountry !== code || legacy === null ? asCountry : label(legacy, code);
}
