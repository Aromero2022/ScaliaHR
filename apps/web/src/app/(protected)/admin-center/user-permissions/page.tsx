import { requireAuth } from "@/lib/supabase/claims";
import { redirect, notFound } from "next/navigation";
import { can } from "@/lib/authz/can";
import Link from "next/link";
import UserPermissionsViewer from "@/components/user-permissions-viewer";
import { getCurrentUser } from "@/lib/auth/current-user";
import { messages } from "@/lib/i18n/es-MX";

// D63 (Phase 11, PR 2b): «Ver permisos de usuario». The page is its own guard
// (D41): admin.view_user_permissions (view), asked on the server, or a 404.
export default async function UserPermissionsPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");

  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");

  const { allowed } = await can(bizUser.id, "admin.view_user_permissions", "view");
  if (!allowed) notFound();

  const p = messages.userPermissions;
  return (
    <div className="space-y-section">
      <div data-glass-strip>
        <nav aria-label={p.breadcrumb} className="flex items-center gap-2">
          <Link href="/admin-center" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {messages.adminCenter.heading}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <span aria-current="page" className="text-sm text-fg-muted">{p.current}</span>
        </nav>
        <h1 className="mt-2 text-2xl font-bold text-fg">{p.heading}</h1>
        <p className="mt-1 text-sm text-fg-muted">{p.subheading}</p>
      </div>
      <UserPermissionsViewer />
    </div>
  );
}
