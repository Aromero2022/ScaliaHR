// D65 (Phase 11, PR 4a): what the Picklist Center shows, read with the
// session's Supabase client under RLS (every member of the tenant reads its
// picklists; the page itself asks admin.manage_picklists). The page reads it
// to render, and the Server Actions read it again to return what was saved
// (rule of PR 103: no revalidation of the mounted page).
import "server-only";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";
import { z } from "zod";
import { PICKLIST_STATUSES, labelIn, type PicklistRow } from "./model";
import { PICKLIST_SELECT, toPicklistRows } from "./read";

const t = messages.picklistsPage.errors;

export interface PicklistSummary {
  id: string;
  code: string;
  name: string;
  status: PicklistRow["status"];
  isSystem: boolean;
  parentName: string | null;
  valueCount: number;
}

export interface PicklistListRead {
  picklists: PicklistSummary[];
  error: string | null;
}

/**
 * The list's columns: the picklist and its names, and of its values only their
 * ids, to count them. PostgREST's `count` embed needs table-wide SELECT, which
 * the column grants of D47 deliberately do not give.
 */
const LIST_SELECT =
  "id, code, status, is_system, parent_picklist_id, picklist_labels(locale, label), picklist_values!picklist_values_picklist_fkey(id)";

const listRow = z.object({
  id: z.string(),
  code: z.string(),
  status: z.enum(PICKLIST_STATUSES),
  is_system: z.boolean(),
  parent_picklist_id: z.string().nullable(),
  picklist_labels: z.array(z.object({ locale: z.string(), label: z.string() })),
  picklist_values: z.array(z.object({ id: z.string() })),
});

/** Every picklist of the tenant, by name, with its parent's name and its number of values. */
export async function loadPicklistList(): Promise<PicklistListRead> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("picklists").select(LIST_SELECT).order("code");
  if (error) return { picklists: [], error: await queryErrorMessage("picklists.list", error, t.loadError) };
  const parsed = z.array(listRow).safeParse(data);
  if (!parsed.success) return { picklists: [], error: await queryErrorMessage("picklists.list_shape", parsed.error, t.loadError) };
  const rows = parsed.data;
  const nameOf = new Map(
    rows.map((r) => [r.id, labelIn(Object.fromEntries(r.picklist_labels.map((l) => [l.locale, l.label])), "es-MX", r.code)]),
  );
  const missingParent = rows.find((r) => r.parent_picklist_id && !nameOf.has(r.parent_picklist_id));
  if (missingParent) {
    // Every picklist of the tenant is read: a parent that is not among them is not a «no parent».
    return { picklists: [], error: await queryErrorMessage("picklists.list_parent", new Error(`parent of ${missingParent.code} not read`), t.loadError) };
  }
  const picklists = rows
    .map((r) => ({
      id: r.id,
      code: r.code,
      name: nameOf.get(r.id) ?? r.code,
      status: r.status,
      isSystem: r.is_system,
      parentName: r.parent_picklist_id ? (nameOf.get(r.parent_picklist_id) ?? null) : null,
      valueCount: r.picklist_values.length,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, "es-MX"));
  return { picklists, error: null };
}

export interface PicklistDetailRead {
  /** null: no picklist with that code in the tenant. */
  picklist: PicklistRow | null;
  /** The parent picklist, for the parent values a child value chooses from. */
  parent: PicklistRow | null;
  error: string | null;
}

/** One picklist by code with its values, and its parent picklist when it has one. */
export async function loadPicklistDetail(code: string): Promise<PicklistDetailRead> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("picklists").select(PICKLIST_SELECT).eq("code", code);
  if (error) return { picklist: null, parent: null, error: await queryErrorMessage("picklists.detail", error, t.loadError) };
  let picklist: PicklistRow | undefined;
  try {
    picklist = toPicklistRows(data)[0];
  } catch (parseError) {
    return { picklist: null, parent: null, error: await queryErrorMessage("picklists.detail_shape", parseError, t.loadError) };
  }
  if (!picklist) return { picklist: null, parent: null, error: null };
  if (!picklist.parentPicklistId) return { picklist, parent: null, error: null };
  const parentRead = await supabase.from("picklists").select(PICKLIST_SELECT).eq("id", picklist.parentPicklistId);
  if (parentRead.error) {
    return { picklist, parent: null, error: await queryErrorMessage("picklists.detail_parent", parentRead.error, t.loadError) };
  }
  try {
    const parent = toPicklistRows(parentRead.data)[0] ?? null;
    if (!parent) {
      // The picklist names a parent the session cannot read: shown as an error, never as «no parent».
      return { picklist, parent: null, error: await queryErrorMessage("picklists.detail_parent_missing", new Error(`parent of ${code} not read`), t.loadError) };
    }
    // Read again with the parent's values, so each child value carries its parent's code.
    return { picklist: toPicklistRows(data, [parent])[0] ?? picklist, parent, error: null };
  } catch (parseError) {
    return { picklist, parent: null, error: await queryErrorMessage("picklists.detail_parent_shape", parseError, t.loadError) };
  }
}

export interface PicklistValuesInUseRead {
  /** Ids of the picklist's values a current record uses; null when the read failed. */
  ids: string[] | null;
  error: string | null;
}

/**
 * D65 (PR 4b, decision 12): the values of one picklist a current record uses,
 * so the screen warns before deactivating one. The database refuses the
 * deactivation anyway (picklist.value_in_use); this only says so beforehand.
 */
export async function loadPicklistValuesInUse(picklistId: string): Promise<PicklistValuesInUseRead> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("picklist_values_in_use", { p_picklist_id: picklistId });
  if (error) return { ids: null, error: await queryErrorMessage("picklists.values_in_use", error, t.loadError) };
  const parsed = z.array(z.guid()).safeParse(data);
  if (!parsed.success) return { ids: null, error: await queryErrorMessage("picklists.values_in_use_shape", parsed.error, t.loadError) };
  return { ids: parsed.data, error: null };
}
