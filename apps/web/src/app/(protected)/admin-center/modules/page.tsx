import type { Metadata } from "next";
import { requireAuth } from "@/lib/supabase/claims";
import { redirect, notFound } from "next/navigation";
import { can } from "@/lib/authz/can";
import Link from "next/link";
import ModuleManager from "@/components/module-manager";
import { getCurrentUser } from "@/lib/auth/current-user";
import { messages } from "@/lib/i18n/es-MX";
import { loadModulesView } from "@/lib/tenant/modules-view";
import { NAV_ITEMS } from "@/lib/navigation/nav-config";
import { TENANT_MODULES, moduleFlagKey, type TenantModule } from "@/lib/tenant/module-flags";

// D64 (Phase 11, PR 3b): «Módulos activos». The page is its own guard (D41):
// admin.manage_modules, view to see the list and edit to switch, asked on the
// server, or a 404 (D62).
export const metadata: Metadata = { title: `${messages.adminCenter.tools.modules.name} · ${messages.app.name}` };

export default async function ModulesPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");

  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");

  const [view, edit] = await Promise.all([
    can(bizUser.id, "admin.manage_modules", "view"),
    can(bizUser.id, "admin.manage_modules", "edit"),
  ]);
  if (!view.allowed && !edit.allowed) notFound();

  const { modules, error } = await loadModulesView();
  const p = messages.modulesPage;
  // What each module's switch hides from the menu, by the nav's own labels (D43).
  const screens = Object.fromEntries(
    TENANT_MODULES.map((m) => [m, NAV_ITEMS.filter((item) => item.moduleFlag === moduleFlagKey(m)).map((item) => item.label)]),
  ) as Record<TenantModule, string[]>;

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

      <ModuleManager initialModules={modules} loadError={error} canEdit={edit.allowed} screens={screens} />
    </div>
  );
}
