import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PicklistCsv } from "@/components/picklist-csv";
import PicklistList from "@/components/picklist-list";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { messages } from "@/lib/i18n/es-MX";
import { loadPicklistList } from "@/lib/picklists/admin-view";
import { requireAuth } from "@/lib/supabase/claims";

// D65 (Phase 11, PR 4a): the Picklist Center. The page is its own guard
// (D41): admin.manage_picklists, view to see the lists and edit to change
// them, asked on the server, or a 404 (D62).
export const metadata: Metadata = { title: `${messages.adminCenter.tools.picklists.name} · ${messages.app.name}` };

export default async function PicklistsPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");

  const [view, edit] = await Promise.all([
    can(bizUser.id, "admin.manage_picklists", "view"),
    can(bizUser.id, "admin.manage_picklists", "edit"),
  ]);
  if (!view.allowed && !edit.allowed) notFound();

  const { picklists, error } = await loadPicklistList();
  const p = messages.picklistsPage;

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
      <PicklistList picklists={picklists} loadError={error} canEdit={edit.allowed} />
      {/* D65 (PR 4c): export for view or edit; import for edit only. */}
      {!error && <PicklistCsv canEdit={edit.allowed} />}
    </div>
  );
}
