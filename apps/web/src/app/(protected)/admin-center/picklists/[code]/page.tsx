import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PicklistCsv } from "@/components/picklist-csv";
import PicklistDetail from "@/components/picklist-detail";
import { LoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { calendarDateIn } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { loadPicklistDetail, loadPicklistValuesInUse } from "@/lib/picklists/admin-view";
import { PICKLIST_CODE, labelIn } from "@/lib/picklists/model";
import { requireAuth } from "@/lib/supabase/claims";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";

// D65 (Phase 11, PR 4a): one picklist and its values. Same guard as the list:
// admin.manage_picklists, view or edit, or a 404; an unknown code is a 404 too.
export const metadata: Metadata = { title: `${messages.adminCenter.tools.picklists.name} · ${messages.app.name}` };

export default async function PicklistDetailPage({ params }: { params: Promise<{ code: string }> }) {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");

  const [view, edit] = await Promise.all([
    can(bizUser.id, "admin.manage_picklists", "view"),
    can(bizUser.id, "admin.manage_picklists", "edit"),
  ]);
  if (!view.allowed && !edit.allowed) notFound();

  const { code } = await params;
  if (!PICKLIST_CODE.test(code)) notFound();
  const [{ picklist, parent, error }, { timeZone }] = await Promise.all([loadPicklistDetail(code), getTenantTimeZone(claims.tenantId)]);
  // A new value starts today by default: the tenant's day, not the browser's nor UTC's (D42).
  const today = calendarDateIn(timeZone);
  if (!error && !picklist) notFound();
  // Which values a current record uses (D65, decision 12): a failed read only loses the early warning.
  const inUse = picklist ? await loadPicklistValuesInUse(picklist.id) : { ids: null, error: null };
  const p = messages.picklistsPage;
  const name = picklist ? labelIn(picklist.labels, "es-MX", picklist.code) : p.current;

  return (
    <div className="space-y-section">
      <div data-glass-strip>
        <nav aria-label={p.breadcrumb} className="flex flex-wrap items-center gap-2">
          <Link href="/admin-center" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {messages.adminCenter.heading}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <Link href="/admin-center/picklists" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {p.current}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <span aria-current="page" className="text-sm text-fg-muted">{name}</span>
        </nav>
        <h1 className="mt-2 text-2xl font-bold text-fg">{name}</h1>
      </div>
      {error || !picklist ? (
        <LoadError message={error ?? p.errors.loadError} />
      ) : (
        <>
          <PicklistDetail key={picklist.code} initialPicklist={picklist} initialParent={parent} canEdit={edit.allowed} today={today} inUseIds={inUse.ids} />
          {/* D65 (PR 4c): this picklist's export; the import (any picklists) is on the list. */}
          <PicklistCsv canEdit={false} picklist={{ code: picklist.code, name }} />
        </>
      )}
    </div>
  );
}
