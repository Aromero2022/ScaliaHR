// D66 (Phase 11, PR 5b): what «Gestionar datos» shows, read with the
// session's Supabase client under RLS, per request (D64's option A, as D65):
// React's cache() shares one read between the page and its parts within a
// request and never across requests. The pages read it to render, and the
// Server Actions read it again to return what was saved (rule of PR 103: no
// revalidation of the mounted page). Table and column names come from the
// registry, never from the URL.
import "server-only";
import { cache } from "react";
import { z } from "zod";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { messages } from "@/lib/i18n/es-MX";
import { getFormPicklists } from "@/lib/picklists/read";
import type { FormPicklists } from "@/lib/picklists/form";
import { createClient } from "@/lib/supabase/server";
import type { ObjectConfig } from "./config";
import { loadPublishedConfig } from "./config-read";
import { isCurrent, mdfToday } from "./current";
import { MDF_STATUSES, mdfFields, mdfObject, refObject, type MdfLabels, type MdfObjectCode, type MdfStatus } from "./registry";
import type { FieldValues } from "./schema";

const t = messages.mdf.errors;

export interface MdfRecordSummary {
  id: string;
  code: string;
  labels: MdfLabels;
  status: MdfStatus;
  effectiveStart: string;
  effectiveEnd: string | null;
  /** Active and valid today. */
  current: boolean;
  /**
   * D66 (PR 5c, marked since 5e): a reason left inactive without its event (a legacy or tenant reason, as the
   * migration of 5c left it); activating it asks for one. False for every other object.
   */
  noEvent: boolean;
  /** The version read, to the microsecond, for the optimistic check of a write. */
  updatedAt: string;
}

export interface MdfRecordView extends MdfRecordSummary {
  /** Each field by its code; a reference as the referenced record's code (D58). */
  fields: FieldValues;
}

/** A record another one can point at, for a reference field's select. */
export interface MdfOption {
  code: string;
  name: string;
  current: boolean;
}

export interface MdfListRead {
  records: MdfRecordSummary[];
  error: string | null;
}

const labelRow = z.object({ locale: z.string(), label: z.string() });
const baseRow = z.object({
  id: z.string(),
  code: z.string(),
  status: z.enum(MDF_STATUSES),
  effective_start: z.string(),
  effective_end: z.string().nullable(),
  updated_at: z.string(),
});

function labelsOf(rows: readonly { locale: string; label: string }[], code: string): MdfLabels {
  const es = rows.find((l) => l.locale === "es-MX")?.label ?? code;
  const en = rows.find((l) => l.locale === "en-US")?.label;
  return en === undefined ? { "es-MX": es } : { "es-MX": es, "en-US": en };
}

/** The base columns and the labels' embed (PostgREST names it by the labels table). */
function baseSelect(object: MdfObjectCode): string {
  const o = mdfObject(object);
  return `id, code:${o.codeColumn}, status, effective_start, effective_end, updated_at, ${o.labelsTable}(locale, label)`;
}

function summaryOf(object: MdfObjectCode, row: z.infer<typeof baseRow> & Record<string, unknown>, today: string): MdfRecordSummary {
  const labels = z.array(labelRow).parse(row[mdfObject(object).labelsTable] ?? []);
  return {
    id: row.id,
    code: row.code,
    labels: labelsOf(labels, row.code),
    status: row.status,
    effectiveStart: row.effective_start,
    effectiveEnd: row.effective_end,
    current: isCurrent(row, today),
    updatedAt: row.updated_at,
    noEvent: object === "event_reason" && row.status === "inactive" && (row.event ?? null) === null,
  };
}

/** The list's columns: the base ones, and a reason's event, for its «Sin evento» mark. */
function listSelect(object: MdfObjectCode): string {
  return object === "event_reason" ? `${baseSelect(object)}, event` : baseSelect(object);
}

/** Every record of the object in the tenant, by name. */
export const loadMdfList = cache(async (object: MdfObjectCode): Promise<MdfListRead> => {
  const supabase = await createClient();
  const { data, error } = await supabase.from(mdfObject(object).table).select(listSelect(object)).order(mdfObject(object).codeColumn);
  if (error) return { records: [], error: await queryErrorMessage(`mdf.list.${object}`, error, t.loadError) };
  const parsed = z.array(baseRow.passthrough()).safeParse(data);
  if (!parsed.success) return { records: [], error: await queryErrorMessage(`mdf.list_shape.${object}`, parsed.error, t.loadError) };
  const today = mdfToday();
  try {
    const records = parsed.data.map((row) => summaryOf(object, row, today)).sort((a, b) => a.labels["es-MX"].localeCompare(b.labels["es-MX"], "es-MX"));
    return { records, error: null };
  } catch (shapeError) {
    return { records: [], error: await queryErrorMessage(`mdf.list_shape.${object}`, shapeError, t.loadError) };
  }
});

/** The number of records of each object, for the tool's first page: counted by the database, no rows read. */
export async function loadMdfCounts(objects: readonly MdfObjectCode[]): Promise<{ counts: Partial<Record<MdfObjectCode, number>>; error: string | null }> {
  const supabase = await createClient();
  const countOf = async (object: MdfObjectCode) => {
    const { count, error } = await supabase.from(mdfObject(object).table).select("id", { count: "exact", head: true });
    return { object, count, error: error ?? (count === null ? new Error(`no count for ${object}`) : null) };
  };
  const reads = await Promise.all(objects.map(countOf));
  const failed = reads.find((r) => r.error !== null);
  if (failed) return { counts: {}, error: await queryErrorMessage(`mdf.counts.${failed.object}`, failed.error, t.loadError) };
  return { counts: Object.fromEntries(reads.map((r) => [r.object, r.count ?? 0])), error: null };
}

export interface MdfRecordRead {
  /** null: no record with that id in the tenant. */
  record: MdfRecordView | null;
  error: string | null;
}

/** The options of each reference field, by field code: every record of the referenced object, by name. */
export type MdfReferenceOptions = Record<string, MdfOption[]>;

/** D66 (PR 5f): a workflow a field may name: the tenant's published workflows, by name. */
export interface MdfWorkflowOption {
  code: string;
  name: string;
}

export interface MdfFormRead {
  references: MdfReferenceOptions;
  /** The object's picklist fields' values, by picklist code (D65's form read). */
  picklists: FormPicklists;
  /** D66 (PR 5e): the object's published configuration: each field's label, visible, required and order. */
  config: ObjectConfig;
  /** D66 (PR 5f): the tenant's published workflows, for a field of type workflow (empty when the object has none). */
  workflows: MdfWorkflowOption[];
  error: string | null;
}

const workflowOptions = z.array(z.object({ code: z.string(), name: z.string() }).strict());

/** The tenant's published workflows, read through workflow_published_codes() (the configuration's policies ask admin.manage_workflows). */
async function loadPublishedWorkflows(): Promise<{ workflows: MdfWorkflowOption[]; error: string | null }> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("workflow_published_codes");
  if (error) return { workflows: [], error: await queryErrorMessage("mdf.workflows", error, t.loadError) };
  const parsed = workflowOptions.safeParse(data);
  if (!parsed.success) return { workflows: [], error: await queryErrorMessage("mdf.workflows_shape", parsed.error, t.loadError) };
  return { workflows: parsed.data, error: null };
}

/** What a form of the object offers: the referenced objects' records, the picklists' values and the published workflows. */
export const loadMdfForm = cache(async (object: MdfObjectCode): Promise<MdfFormRead> => {
  const fields = mdfFields(object);
  const refs = fields.filter((f) => f.type === "object");
  const picklistCodes = [...new Set(fields.flatMap((f) => (f.type === "picklist" && f.picklist ? [f.picklist] : [])))];
  const [lists, picklists, published, workflows] = await Promise.all([
    Promise.all(refs.map((f) => loadMdfList(refObject(f)))),
    picklistCodes.length > 0 ? getFormPicklists(picklistCodes) : Promise.resolve({ values: {} as FormPicklists, error: null }),
    loadPublishedConfig(object),
    fields.some((f) => f.type === "workflow") ? loadPublishedWorkflows() : Promise.resolve({ workflows: [], error: null }),
  ]);
  const references: MdfReferenceOptions = {};
  refs.forEach((f, i) => {
    references[f.code] = (lists[i]?.records ?? []).map((r) => ({ code: r.code, name: r.labels["es-MX"], current: r.current }));
  });
  // Without the published configuration the forms would ask for less than the writes do: the page says it could not load.
  const error = lists.find((l) => l.error)?.error ?? picklists.error ?? published.error ?? workflows.error ?? null;
  return { references, picklists: picklists.values, config: published.config, workflows: workflows.workflows, error };
});

/** One record by id, with its fields (references by code). */
export const loadMdfRecord = cache(async (object: MdfObjectCode, id: string): Promise<MdfRecordRead> => {
  const supabase = await createClient();
  const fields = mdfFields(object);
  const columns = fields.map((f) => f.column).join(", ");
  const { data, error } = await supabase
    .from(mdfObject(object).table)
    .select(`${baseSelect(object)}${columns ? `, ${columns}` : ""}`)
    .eq("id", id)
    .maybeSingle();
  if (error) return { record: null, error: await queryErrorMessage(`mdf.record.${object}`, error, t.loadError) };
  if (!data) return { record: null, error: null };
  const parsed = baseRow.passthrough().safeParse(data);
  if (!parsed.success) return { record: null, error: await queryErrorMessage(`mdf.record_shape.${object}`, parsed.error, t.loadError) };
  const row = parsed.data as z.infer<typeof baseRow> & Record<string, unknown>;

  // A reference is stored by id and shown and sent by code: the referenced records' ids, read once per object.
  const refFields = fields.filter((f) => f.type === "object");
  const codeOf = new Map<string, string>();
  const targets = [...new Set(refFields.map(refObject))].flatMap((target) => {
    const ids = refFields.filter((f) => refObject(f) === target).map((f) => row[f.column]).filter((v): v is string => typeof v === "string");
    return ids.length > 0 ? [{ target, ids }] : [];
  });
  const codesOf = async ({ target, ids }: { target: MdfObjectCode; ids: string[] }) => {
    const { data: rows, error: readError } = await supabase.from(mdfObject(target).table).select(`id, code:${mdfObject(target).codeColumn}`).in("id", ids);
    return { rows, error: readError };
  };
  const reads = await Promise.all(targets.map(codesOf));
  for (const read of reads) {
    if (read.error) return { record: null, error: await queryErrorMessage(`mdf.record_refs.${object}`, read.error, t.loadError) };
    const pairs = z.array(z.object({ id: z.string(), code: z.string() })).safeParse(read.rows);
    if (!pairs.success) return { record: null, error: await queryErrorMessage(`mdf.record_refs_shape.${object}`, pairs.error, t.loadError) };
    for (const r of pairs.data) codeOf.set(r.id, r.code);
  }
  const values: FieldValues = {};
  for (const f of fields) {
    const raw = row[f.column];
    if (raw === null || raw === undefined) values[f.code] = null;
    else if (f.type === "object") {
      const code = codeOf.get(String(raw));
      // A reference the session cannot read is an error, never shown as «none».
      if (code === undefined) {
        return { record: null, error: await queryErrorMessage(`mdf.record_ref_missing.${object}`, new Error(`${object}.${f.code} not readable`), t.loadError) };
      }
      values[f.code] = code;
    } else values[f.code] = String(raw);
  }
  try {
    return { record: { ...summaryOf(object, row, mdfToday()), fields: values }, error: null };
  } catch (shapeError) {
    return { record: null, error: await queryErrorMessage(`mdf.record_shape.${object}`, shapeError, t.loadError) };
  }
});

export interface MdfInUseRead {
  /** Ids of the object's records something current uses; null when the read failed. */
  ids: string[] | null;
  error: string | null;
}

/**
 * D66: the records of the object that something current uses, so the screen
 * warns before deactivating one. The database refuses the deactivation
 * anyway (mdf.record_in_use); this only says so beforehand.
 */
export const loadMdfInUse = cache(async (object: MdfObjectCode): Promise<MdfInUseRead> => {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("mdf_records_in_use", { p_object_code: object });
  if (error) return { ids: null, error: await queryErrorMessage(`mdf.in_use.${object}`, error, t.loadError) };
  const parsed = z.array(z.guid()).safeParse(data);
  if (!parsed.success) return { ids: null, error: await queryErrorMessage(`mdf.in_use_shape.${object}`, parsed.error, t.loadError) };
  return { ids: parsed.data, error: null };
});
