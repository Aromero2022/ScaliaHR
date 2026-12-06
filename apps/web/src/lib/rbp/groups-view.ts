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

export async function loadGroupsView(): Promise<GroupsViewRead> {
  const supabase = await createClient();
  const [groups, members, criteria, departments, locations, positions, legalEntities] = await Promise.all([
    supabase
      .from("permission_groups")
      .select("id, name, description, kind, is_system, updated_at")
      .is("deleted_at", null)
      .order("name"),
    supabase.from("group_members").select("group_id, user_id").is("deleted_at", null),
    supabase
      .from("permission_group_criteria")
      .select("group_id, department_id, location_id, position_id, legal_entity_id, has_direct_reports")
      .is("deleted_at", null)
      .returns<CriterionRow[]>(),
    supabase.from("departments").select("id, name").order("name"),
    supabase.from("locations").select("id, name").order("name"),
    supabase.from("positions").select("id, name:title").order("title"),
    supabase.from("legal_entities").select("id, name").order("name"),
  ]);

  // The names of the static groups' people only: a dynamic group shows a count.
  const staticIds = new Set((groups.data ?? []).filter((g) => g.kind === "static").map((g) => g.id));
  const memberRows = members.data ?? [];
  const staticUserIds = [...new Set(memberRows.filter((m) => staticIds.has(m.group_id)).map((m) => m.user_id))];
  const people = await supabase.from("users").select("id, first_name, last_name").in("id", staticUserIds);

  const [groupsError, optionsError] = await Promise.all([
    queryErrorMessage("manage_groups.groups", firstError(groups.error, members.error, criteria.error, people.error)),
    queryErrorMessage("manage_groups.options", firstError(departments.error, locations.error, positions.error, legalEntities.error)),
  ]);

  const names = new Map((people.data ?? []).map((p) => [p.id, `${p.first_name} ${p.last_name}`]));
  const groupList: ManagedGroupView[] = (groups.data ?? []).map((g) => {
    const own = memberRows.filter((m) => m.group_id === g.id);
    const c: GroupCriteria = { departmentIds: [], locationIds: [], positionIds: [], legalEntityIds: [], hasDirectReports: false };
    for (const row of (criteria.data ?? []).filter((r) => r.group_id === g.id)) {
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
      memberCount: own.length,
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
        departments: departments.data ?? [],
        locations: locations.data ?? [],
        positions: positions.data ?? [],
        legalEntities: legalEntities.data ?? [],
      },
    },
    groupsError,
    optionsError,
  };
}
