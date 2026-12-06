// D63, Phase 11 PR 2a: what «Gestionar roles» shows and what its editor checks
// against, read with the session's Supabase client under the RBP tables' RLS
// (admin.manage_roles reads every row of the tenant, D47). The page reads it
// to render, and every Server Action reads it again to return the state as
// saved (rule of PR 103: no revalidation of the mounted page).
//
// What the writer holds is worked out from the same rows: their live
// memberships, the live grants to those groups and the live permissions of
// those roles (rbp_person_holds in the database). Only live rows are read.
import "server-only";
import { queryErrorMessage, firstError } from "@/lib/errors/query-error";
import { createClient } from "@/lib/supabase/server";
import type { RbpAction } from "./catalog";
import type { Holding, Population, Writer } from "./rules";

export interface RolePermissionView {
  id: string;
  key: string;
  action: RbpAction;
  /** A permission on one field (none is written from the editor); NULL is the whole key. */
  fieldKey: string | null;
}

export interface RoleGrantView {
  id: string;
  groupId: string;
  population: Population;
}

export interface RoleView {
  id: string;
  name: string;
  description: string | null;
  isAdminRole: boolean;
  /** The version the editor saw, to the microsecond, for the optimistic check of an edit. */
  updatedAt: string;
  permissions: RolePermissionView[];
  grants: RoleGrantView[];
}

export interface GroupView {
  id: string;
  name: string;
  description: string | null;
  /** «Todos los empleados». */
  isSystem: boolean;
}

export interface RolesView {
  roles: RoleView[];
  groups: GroupView[];
  writer: Writer;
}

/** D45: each list carries its own error; the roles' covers what the editor checks against too. */
export interface RolesViewRead {
  view: RolesView;
  rolesError: string | null;
  groupsError: string | null;
}

interface RoleRow {
  id: string;
  name: string;
  description: string | null;
  is_admin_role: boolean;
  updated_at: string;
  permissions: { id: string; permission_key: string; action: RbpAction; field_key: string | null }[] | null;
  grants: { id: string; granted_group_id: string; target_population: Population }[] | null;
}

/** The roles, the groups and what `userId` (users.id) holds, as the session reads them. */
export async function loadRolesView(userId: string): Promise<RolesViewRead> {
  const supabase = await createClient();
  const [roles, groups, memberships] = await Promise.all([
    supabase
      .from("permission_roles")
      .select(
        `id, name, description, is_admin_role, updated_at,
         permissions:role_permissions(id, permission_key, action, field_key),
         grants:role_grants(id, granted_group_id, target_population)`,
      )
      .is("deleted_at", null)
      .is("permissions.deleted_at", null)
      .is("grants.deleted_at", null)
      .order("name")
      .returns<RoleRow[]>(),
    supabase
      .from("permission_groups")
      .select("id, name, description, is_system")
      .is("deleted_at", null)
      .order("name"),
    supabase.from("group_members").select("group_id").eq("user_id", userId).is("deleted_at", null),
  ]);

  const [rolesError, groupsError] = await Promise.all([
    queryErrorMessage("manage_roles.roles", firstError(roles.error, memberships.error)),
    queryErrorMessage("manage_roles.groups", groups.error),
  ]);

  const groupList: GroupView[] = (groups.data ?? []).map((g) => ({
    id: g.id,
    name: g.name,
    description: g.description,
    isSystem: g.is_system,
  }));
  // Only a list that was read says which groups are live: when it failed, no grant is dropped as if its group were gone
  // (the roles would read as granted to no one, and an edit would revoke what it did not show).
  const liveGroups = groups.error ? null : new Set(groupList.map((g) => g.id));

  const roleList: RoleView[] = (roles.data ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    isAdminRole: r.is_admin_role,
    updatedAt: r.updated_at,
    permissions: (r.permissions ?? [])
      .map((p) => ({ id: p.id, key: p.permission_key, action: p.action, fieldKey: p.field_key }))
      .sort((a, b) => `${a.key}:${a.action}`.localeCompare(`${b.key}:${b.action}`)),
    // A grant to a deactivated group grants nothing (the readers join the group, 20261207000300).
    grants: (r.grants ?? [])
      .filter((g) => !liveGroups || liveGroups.has(g.granted_group_id))
      .map((g) => ({ id: g.id, groupId: g.granted_group_id, population: g.target_population })),
  }));

  const mine = new Set((memberships.data ?? []).map((m) => m.group_id));
  const holdings: Holding[] = [];
  let isTenantAdmin = false;
  for (const role of roleList) {
    for (const grant of role.grants.filter((g) => mine.has(g.groupId))) {
      if (role.isAdminRole) isTenantAdmin = true;
      for (const permission of role.permissions) {
        holdings.push({ key: permission.key, action: permission.action, fieldKey: permission.fieldKey, population: grant.population });
      }
    }
  }

  return {
    view: { roles: roleList, groups: groupList, writer: { holdings, isTenantAdmin } },
    rolesError,
    groupsError,
  };
}
