// D65 (Phase 11, PR 4a): what the Picklist Center shows, read with the
// session's Supabase client under RLS (every member of the tenant reads its
// picklists; the page itself asks admin.manage_picklists). The page reads it
// to render, and the Server Actions read it again to return what was saved
// (rule of PR 103: no revalidation of the mounted page).
import "server-only";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";
import { labelIn, type PicklistRow } from "./model";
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

/** Every picklist of the tenant, by name, with its parent's name and its number of values. */
export async function loadPicklistList(): Promise<PicklistListRead> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("picklists").select(PICKLIST_SELECT).order("code");
  if (error) return { picklists: [], error: await queryErrorMessage("picklists.list", error, t.loadError) };
  let rows: PicklistRow[];
  try {
    rows = toPicklistRows(data);
  } catch (parseError) {
    return { picklists: [], error: await queryErrorMessage("picklists.list_shape", parseError, t.loadError) };
  }
  const nameOf = new Map(rows.map((r) => [r.id, labelIn(r.labels, "es-MX", r.code)]));
  const picklists = rows
    .map((r) => ({
      id: r.id,
      code: r.code,
      name: nameOf.get(r.id) ?? r.code,
      status: r.status,
      isSystem: r.isSystem,
      parentName: r.parentPicklistId ? (nameOf.get(r.parentPicklistId) ?? null) : null,
      valueCount: r.values.length,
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
    // Read again with the parent's values, so each child value carries its parent's code.
    return { picklist: toPicklistRows(data, parent ? [parent] : [])[0] ?? picklist, parent, error: null };
  } catch (parseError) {
    return { picklist, parent: null, error: await queryErrorMessage("picklists.detail_parent_shape", parseError, t.loadError) };
  }
}
