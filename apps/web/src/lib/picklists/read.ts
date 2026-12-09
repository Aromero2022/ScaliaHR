// D65 (Phase 11, PR 4a): reading the tenant's picklists, per request (D65,
// decision 11, as D64's option A): no cache between requests, React's cache()
// within one. A form asks once for every picklist it shows; that is one
// PostgREST request and one indexed query (picklists by (tenant_id, code),
// their values by (tenant_id, picklist_id, sort_order), the labels by their
// primary keys), under RLS: every member of the tenant reads its picklists.
//
// Two answers from the same read: the options a form offers on a date
// (active and valid, labelled in the locale with es-MX as the fallback) and
// the label of a stored code whatever its status (an unknown code as it is).
import "server-only";
import { cache } from "react";
import { z } from "zod";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { createClient } from "@/lib/supabase/server";
import {
  PICKLIST_CODE,
  PICKLIST_LOCALES,
  PICKLIST_STATUSES,
  labelIn,
  labelOf,
  optionsOn,
  toPicklistLocale,
  type Labels,
  type PicklistOption,
  type PicklistRow,
} from "./model";
import type { FormPicklists } from "./form";

/**
 * The columns of one read: a picklist, its name, its values with their
 * labels. A value's parent is a value of another picklist; its code is
 * resolved from the picklists of the same read (a cascading form reads the
 * parent and the child together: it shows both fields).
 */
export const PICKLIST_SELECT =
  "id, code, status, is_system, values_closed, parent_picklist_id, " +
  "picklist_labels(locale, label), " +
  "picklist_values!picklist_values_picklist_fkey(id, external_code, sort_order, status, effective_start, effective_end, " +
  "parent_value_id, is_locked, picklist_value_labels(locale, label))";

const labelRow = z.object({ locale: z.string(), label: z.string() });

const valueRow = z.object({
  id: z.string(),
  external_code: z.string(),
  sort_order: z.number(),
  status: z.enum(PICKLIST_STATUSES),
  // A date column as PostgREST sends it: isOfferedOn compares these as YYYY-MM-DD strings.
  effective_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  effective_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  parent_value_id: z.string().nullable(),
  is_locked: z.boolean(),
  picklist_value_labels: z.array(labelRow),
});

const picklistRow = z.object({
  id: z.string(),
  code: z.string(),
  status: z.enum(PICKLIST_STATUSES),
  is_system: z.boolean(),
  values_closed: z.boolean(),
  parent_picklist_id: z.string().nullable(),
  picklist_labels: z.array(labelRow),
  picklist_values: z.array(valueRow),
});

function toLabels(rows: readonly { locale: string; label: string }[]): Labels {
  const labels: Labels = {};
  for (const row of rows) {
    if ((PICKLIST_LOCALES as readonly string[]).includes(row.locale)) labels[row.locale as keyof Labels] = row.label;
  }
  return labels;
}

/**
 * The database's rows as the model's; a row of another shape is an error,
 * never a guess. A parent value's code comes from the rows read with it, or
 * from `parents` (the admin page reads a picklist's parent on its own); not
 * read, it is null.
 */
export function toPicklistRows(data: unknown, parents: readonly PicklistRow[] = []): PicklistRow[] {
  const rows = z.array(picklistRow).parse(data);
  const codeOf = new Map<string, string>(parents.flatMap((p) => p.values.map((v) => [v.id, v.externalCode] as [string, string])));
  for (const p of rows) for (const v of p.picklist_values) codeOf.set(v.id, v.external_code);
  return rows.map((p) => ({
    id: p.id,
    code: p.code,
    status: p.status,
    isSystem: p.is_system,
    valuesClosed: p.values_closed,
    parentPicklistId: p.parent_picklist_id,
    labels: toLabels(p.picklist_labels),
    values: p.picklist_values.map((v) => ({
      id: v.id,
      externalCode: v.external_code,
      sortOrder: v.sort_order,
      status: v.status,
      effectiveStart: v.effective_start,
      effectiveEnd: v.effective_end,
      parentValueId: v.parent_value_id,
      parentCode: v.parent_value_id ? (codeOf.get(v.parent_value_id) ?? null) : null,
      isLocked: v.is_locked,
      labels: toLabels(v.picklist_value_labels),
    })),
  }));
}

export interface PicklistsRead {
  picklists: Map<string, PicklistRow>;
  /** D45: the request id message when they could not be read. */
  error: string | null;
}

/** One read per request and set of codes (the key is the sorted codes, so cache() can compare it). */
const readByKey = cache(async (key: string): Promise<PicklistsRead> => {
  const codes = key.split(",").filter(Boolean);
  if (codes.length === 0) return { picklists: new Map(), error: null };
  const supabase = await createClient();
  const { data, error } = await supabase.from("picklists").select(PICKLIST_SELECT).in("code", codes);
  if (error) return { picklists: new Map(), error: await queryErrorMessage("picklists.read", error) };
  let rows: PicklistRow[];
  try {
    rows = toPicklistRows(data);
  } catch (parseError) {
    return { picklists: new Map(), error: await queryErrorMessage("picklists.read_shape", parseError) };
  }
  return { picklists: new Map(rows.map((r) => [r.code, r])), error: null };
});

/**
 * The picklists with these codes, read once per request. A code outside the
 * picklist format (it could not exist) is left out, so the key's commas and
 * the PostgREST filter only ever carry valid codes.
 */
export function readPicklists(codes: readonly string[]): Promise<PicklistsRead> {
  return readByKey([...new Set(codes.filter((code) => PICKLIST_CODE.test(code)))].sort().join(","));
}

export interface PicklistOptionsRead {
  /** By picklist code: the options offered on the date, in order. A missing picklist offers none. */
  options: Record<string, PicklistOption[]>;
  error: string | null;
}

/** What a form offers: the active values valid on `date` (YYYY-MM-DD), labelled in the locale (es-MX as the fallback). */
export async function getPicklistOptions(codes: readonly string[], date: string, locale?: string | null): Promise<PicklistOptionsRead> {
  const { picklists, error } = await readPicklists(codes);
  const loc = toPicklistLocale(locale);
  const options: Record<string, PicklistOption[]> = {};
  for (const code of codes) {
    const picklist = picklists.get(code);
    options[code] = picklist ? optionsOn(picklist, date, loc) : [];
  }
  return { options, error };
}

/**
 * What a page that shows stored codes reads: a function from (picklist code,
 * stored code) to its label, whatever the value's status or validity; an
 * unknown code (or a picklist that could not be read) shows as it is.
 */
export async function getPicklistLabeler(
  codes: readonly string[],
  locale?: string | null,
): Promise<{ label: (picklistCode: string, code: string) => string; error: string | null }> {
  const { picklists, error } = await readPicklists(codes);
  const loc = toPicklistLocale(locale);
  return { label: (picklistCode, code) => labelOf(picklists.get(picklistCode), code, loc), error };
}

export interface FormPicklistsRead {
  /** By picklist code: its active values with their validity, in order (FormPicklistValue). */
  values: FormPicklists;
  /** The label of any stored code of these picklists, from the same read. */
  label: (picklistCode: string, code: string) => string;
  error: string | null;
}

/**
 * D65 (PR 4b): what a form reads, in one query. The form's date can change
 * while it is open, so the server sends every active value with its validity
 * and the form offers those valid on the chosen date (choicesOn); the labels
 * of the record's current codes come from the same read.
 */
export async function getFormPicklists(codes: readonly string[], locale?: string | null): Promise<FormPicklistsRead> {
  const { picklists, error } = await readPicklists(codes);
  const loc = toPicklistLocale(locale);
  const values: FormPicklists = {};
  for (const code of codes) {
    const picklist = picklists.get(code);
    values[code] = picklist
      ? [...picklist.values]
          .filter((v) => v.status === "active")
          .sort((a, b) => a.sortOrder - b.sortOrder || a.externalCode.localeCompare(b.externalCode))
          .map((v) => ({ code: v.externalCode, label: labelIn(v.labels, loc, v.externalCode), start: v.effectiveStart, end: v.effectiveEnd }))
      : [];
  }
  return { values, label: (picklistCode, code) => labelOf(picklists.get(picklistCode), code, loc), error };
}

/**
 * D65 (PR 4b): one picklist's labels by code (every value, whatever its
 * status), for a client component that labels codes itself. A picklist that
 * could not be read gives {} and its error (already logged).
 */
export async function getPicklistLabelMap(code: string, locale?: string | null): Promise<{ labels: Record<string, string>; error: string | null }> {
  const { picklists, error } = await readPicklists([code]);
  const loc = toPicklistLocale(locale);
  const labels: Record<string, string> = {};
  for (const v of picklists.get(code)?.values ?? []) labels[v.externalCode] = labelIn(v.labels, loc, v.externalCode);
  return { labels, error };
}
