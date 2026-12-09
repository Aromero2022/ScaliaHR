// D63, Phase 11 PR 2b: what «Gestionar grupos» shows, read with the session's
// Supabase client under RLS (admin.manage_permission_groups reads the groups,
// their criteria and their members). The page reads it to render, and every
// Server Action reads it again to return the state as saved (rule of PR 103:
// no revalidation of the mounted page). Only live rows are read.
//
// A static group's people are listed by name; a dynamic group shows its
// criteria and how many members the refresh gave it (a count, not a list).
import "server-only";
import { firstError, queryErrorMessage } from "@/lib/errors/query-error";
import { createClient } from "@/lib/supabase/server";
import { isCurrent, mdfToday, type FoundationWindow } from "@/lib/mdf/current";
import type { GroupCriteria } from "./groups";

export interface GroupMemberView {
  userId: string;
  name: string;
}

export interface ManagedGroupView {
  id: string;
  name: string;
  description: string | null;
  kind: "static" | "dynamic";
  /** «Todos los empleados»: kept by the system, never edited. */
  isSystem: boolean;
  /** The version the editor saw, to the microsecond, for the optimistic check of an edit. */
  updatedAt: string;
  memberCount: number;
  /** A static group's people; empty for a dynamic one. */
  members: GroupMemberView[];
  criteria: GroupCriteria;
}

export interface CriteriaOption {
  id: string;
  name: string;
  /** D66 (PR 5b): active and valid today. A record that is not stays listed, to name a criterion that holds it, and is not offered. */
  current: boolean;
}

export interface CriteriaOptions {
  departments: CriteriaOption[];
  locations: CriteriaOption[];
  positions: CriteriaOption[];
  legalEntities: CriteriaOption[];
}

export interface GroupsView {
  groups: ManagedGroupView[];
  options: CriteriaOptions;
}

/** D45: the list and the options each carry their own error. */
export interface GroupsViewRead {
  view: GroupsView;
  groupsError: string | null;
  optionsError: string | null;
}

interface CriterionRow {
  group_id: string;
  department_id: string | null;
  location_id: string | null;
  position_id: string | null;
  legal_entity_id: string | null;
  has_direct_reports: boolean | null;
}

// PostgREST answers at most 1000 rows a request: every list that can be longer
// is read by pages, and ids go in the URL in chunks.
const PAGE = 1000;
const ID_CHUNK = 100;

type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string; code?: string } | null }>;

async function readAll<T>(page: (from: number, to: number) => Page<T>): Promise<{ data: T[]; error: { message: string; code?: string } | null }> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) return { data: rows, error };
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE) return { data: rows, error: null };
  }
}

function chunks<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += ID_CHUNK) out.push(items.slice(i, i + ID_CHUNK));
  return out;
}

const FOUNDATION_OPTION = "id, name, status, effective_start, effective_end";
type FoundationOptionRow = FoundationWindow & { id: string; name: string };

function foundationOptions(rows: FoundationOptionRow[] | null, today: string): CriteriaOption[] {
  return (rows ?? []).map((r) => ({ id: r.id, name: r.name, current: isCurrent(r, today) }));
}

export async function loadGroupsView(): Promise<GroupsViewRead> {
  const supabase = await createClient();
  const today = mdfToday();
  const [groups, criteria, departments, locations, positions, legalEntities] = await Promise.all([
    supabase
      .from("permission_groups")
      .select("id, name, description, kind, is_system, updated_at")
      .is("deleted_at", null)
      .order("name"),
    readAll<CriterionRow>(async (from, to) => {
      const { data, error } = await supabase
        .from("permission_group_criteria")
        .select("group_id, department_id, location_id, position_id, legal_entity_id, has_direct_reports")
        .is("deleted_at", null)
        .order("id")
        .range(from, to)
        .returns<CriterionRow[]>();
      return { data, error };
    }),
    supabase.from("departments").select(FOUNDATION_OPTION).order("name").returns<FoundationOptionRow[]>(),
    supabase.from("locations").select(FOUNDATION_OPTION).order("name").returns<FoundationOptionRow[]>(),
    supabase.from("positions").select("id, name:title").order("title"),
    supabase.from("legal_entities").select(FOUNDATION_OPTION).order("name").returns<FoundationOptionRow[]>(),
  ]);

  // A static group's people are listed (at most MAX_MEMBERS each); a dynamic
  // group, «Todos los empleados» included, only counted, never read row by row.
  const groupRows = groups.data ?? [];
  const staticIds = groupRows.filter((g) => g.kind === "static").map((g) => g.id);
  const [members, counts] = await Promise.all([
    staticIds.length === 0
      ? Promise.resolve({ data: [] as { group_id: string; user_id: string }[], error: null })
      : Promise.all(
          chunks(staticIds).map((ids) =>
            readAll<{ group_id: string; user_id: string }>(async (from, to) => {
              const { data, error } = await supabase
                .from("group_members")
                .select("group_id, user_id")
                .in("group_id", ids)
                .is("deleted_at", null)
                .order("id")
                .range(from, to);
              return { data, error };
            }),
          ),
        ).then((parts) => ({ data: parts.flatMap((p) => p.data), error: firstError(...parts.map((p) => p.error)) })),
    Promise.all(
      groupRows
        .filter((g) => g.kind === "dynamic")
        .map(async (g) => {
          const { count, error } = await supabase
            .from("group_members")
            .select("id", { count: "exact", head: true })
            .eq("group_id", g.id)
            .is("deleted_at", null);
          return { id: g.id, count: count ?? 0, error };
        }),
    ),
  ]);
  const memberRows = members.data;
  const staticUserIds = [...new Set(memberRows.map((m) => m.user_id))];
  const people = await Promise.all(
    chunks(staticUserIds).map(async (ids) => {
      const { data, error } = await supabase.from("users").select("id, first_name, last_name").in("id", ids);
      return { data, error };
    }),
  );

  const [groupsError, optionsError] = await Promise.all([
    queryErrorMessage(
      "manage_groups.groups",
      firstError(groups.error, members.error, criteria.error, ...counts.map((c) => c.error), ...people.map((p) => p.error)),
    ),
    queryErrorMessage("manage_groups.options", firstError(departments.error, locations.error, positions.error, legalEntities.error)),
  ]);

  const names = new Map(people.flatMap((p) => p.data ?? []).map((p) => [p.id, `${p.first_name} ${p.last_name}`]));
  const dynamicCounts = new Map(counts.map((c) => [c.id, c.count]));
  const membersByGroup = new Map<string, { group_id: string; user_id: string }[]>();
  for (const m of memberRows) membersByGroup.set(m.group_id, [...(membersByGroup.get(m.group_id) ?? []), m]);
  const criteriaByGroup = new Map<string, CriterionRow[]>();
  for (const r of criteria.data) criteriaByGroup.set(r.group_id, [...(criteriaByGroup.get(r.group_id) ?? []), r]);

  const groupList: ManagedGroupView[] = groupRows.map((g) => {
    const own = membersByGroup.get(g.id) ?? [];
    const c: GroupCriteria = { departmentIds: [], locationIds: [], positionIds: [], legalEntityIds: [], hasDirectReports: false };
    for (const row of criteriaByGroup.get(g.id) ?? []) {
      if (row.department_id) c.departmentIds.push(row.department_id);
      else if (row.location_id) c.locationIds.push(row.location_id);
      else if (row.position_id) c.positionIds.push(row.position_id);
      else if (row.legal_entity_id) c.legalEntityIds.push(row.legal_entity_id);
      else if (row.has_direct_reports) c.hasDirectReports = true;
    }
    return {
      id: g.id,
      name: g.name,
      description: g.description,
      kind: g.kind,
      isSystem: g.is_system,
      updatedAt: g.updated_at,
      memberCount: g.kind === "static" ? own.length : (dynamicCounts.get(g.id) ?? 0),
      members:
        g.kind === "static"
          ? own
              .map((m) => ({ userId: m.user_id, name: names.get(m.user_id) ?? "—" }))
              .sort((a, b) => a.name.localeCompare(b.name, "es"))
          : [],
      criteria: c,
    };
  });

  return {
    view: {
      groups: groupList,
      options: {
        departments: foundationOptions(departments.data, today),
        locations: foundationOptions(locations.data, today),
        // Positions are not a foundation object yet (Phase 14): all of them are offered, as before.
        positions: (positions.data ?? []).map((p) => ({ ...p, current: true })),
        legalEntities: foundationOptions(legalEntities.data, today),
      },
    },
    groupsError,
    optionsError,
  };
}
