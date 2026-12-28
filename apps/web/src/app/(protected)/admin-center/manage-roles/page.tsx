import { requireAuth } from "@/lib/supabase/claims";
import { redirect, notFound } from "next/navigation";
import { can } from "@/lib/authz/can";
import Link from "next/link";
import RoleManager from "@/components/role-manager";
import { getCurrentUser } from "@/lib/auth/current-user";
import { messages } from "@/lib/i18n/es-MX";
import { loadRolesView } from "@/lib/rbp/view";

export default async function ManageRolesPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");

  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");

  const { allowed } = await can(bizUser.id, "admin.manage_roles", "edit");
  if (!allowed) notFound();

  // D63: live rows only (a deactivated role, permission, grant or group is not shown), and what the
  // person holds, which the editor checks a change against before saving. D45: each list shows its own error.
  const { view, rolesError, groupsError } = await loadRolesView(bizUser.id);

  return (
    <div className="space-y-section">
      <div data-glass-strip className="flex items-center justify-between">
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

      <RoleManager initialView={view} rolesError={rolesError} groupsError={groupsError} />
    </div>
  );
}
