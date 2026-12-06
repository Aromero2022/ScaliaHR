import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";
import { redirect, notFound } from "next/navigation";
import { can } from "@/lib/authz/can";
import Link from "next/link";
import RoleManager from "@/components/role-manager";
import { getCurrentUser } from "@/lib/auth/current-user";
import { messages } from "@/lib/i18n/es-MX";
import { queryErrorMessage } from "@/lib/errors/query-error";

export interface RoleGrantRow {
  id: string;
  granted_group: { name: string } | null;
  target_population: string;
}

export interface PermissionRoleRow {
  id: string;
  name: string;
  description: string | null;
  is_admin_role: boolean;
  permissions: { permission_key: string; action: string }[];
  grants: RoleGrantRow[];
}

export default async function ManageRolesPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");

  const supabase = await createClient();
  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");

  const { allowed } = await can(bizUser.id, "admin.manage_roles", "edit");
  if (!allowed) notFound();

  const { data: roles, error: rolesError } = await supabase
    .from("permission_roles")
    .select(
      `id, name, description, is_admin_role,
       permissions:role_permissions(permission_key, action),
       grants:role_grants(id, target_population, granted_group:permission_groups!role_grants_granted_group_id_fkey(name))`
    )
    // D63: a deactivated role, permission or grant is not shown.
    .is("deleted_at", null)
    .is("permissions.deleted_at", null)
    .is("grants.deleted_at", null)
    .order("name");

  const { data: groups, error: groupsError } = await supabase
    .from("permission_groups")
    .select("id, name, description")
    .is("deleted_at", null)
    .order("name");

  // D45: the two lists are independent; each shows its own error.
  const [rolesMessage, groupsMessage] = await Promise.all([
    queryErrorMessage("manage_roles.roles", rolesError),
    queryErrorMessage("manage_roles.groups", groupsError),
  ]);

  const roleRows: PermissionRoleRow[] = (roles ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    is_admin_role: r.is_admin_role,
    permissions: Array.isArray(r.permissions) ? r.permissions : [],
    grants: (Array.isArray(r.grants) ? r.grants : []).map(
      (g: Record<string, unknown>) => ({
        id: g.id as string,
        granted_group: Array.isArray(g.granted_group)
          ? (g.granted_group[0] as { name: string } | null)
          : (g.granted_group as { name: string } | null),
        target_population: (g.target_population as string) ?? "self",
      })
    ),
  }));

  const groupList = (groups ?? []).map((g) => ({
    id: g.id as string,
    name: g.name as string,
    description: g.description as string | null,
  }));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <nav aria-label={messages.rolesPage.breadcrumb} className="flex items-center gap-2">
            <Link
              href="/admin-center"
              className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg"
            >
              {messages.adminCenter.heading}
            </Link>
            <span aria-hidden="true" className="text-fg-subtle">/</span>
            <span aria-current="page" className="text-sm text-fg-muted">{messages.rolesPage.current}</span>
          </nav>
          <h1 className="mt-2 text-2xl font-bold text-fg">
            {messages.rolesPage.heading}
          </h1>
          <p className="mt-1 text-sm text-fg-muted">
            {messages.rolesPage.subheading}
          </p>
        </div>
      </div>

      <RoleManager roles={roleRows} groups={groupList} rolesError={rolesMessage} groupsError={groupsMessage} />
    </div>
  );
}
