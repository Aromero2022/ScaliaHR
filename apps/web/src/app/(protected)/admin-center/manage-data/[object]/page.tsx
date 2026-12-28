import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { MdfCsv } from "@/components/mdf-csv";
import MdfList from "@/components/mdf-list";
import { LoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { calendarDateIn } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { mdfObjectAccess } from "@/lib/mdf/access";
import { loadMdfForm, loadMdfInUse, loadMdfList } from "@/lib/mdf/admin-view";
import { mdfObjectName } from "@/lib/mdf/labels";
import { isMdfObjectCode } from "@/lib/mdf/registry";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";

// D66 (Phase 11, PR 5b): one object's records. The object comes from the URL
// and is checked against the registry (an unknown one is a 404); its key from
// the registry is the page's guard (D41, D62). Read per request (option A),
// behind a read token.
export const metadata: Metadata = { title: `${messages.adminCenter.tools["manage-data"].name} · ${messages.app.name}` };

export default async function ManageDataObjectPage({ params }: { params: Promise<{ object: string }> }) {
  const { object } = await params;
  if (!isMdfObjectCode(object)) notFound();
  // Its own guard (D41): the object's key from the registry, asked on the server, or a 404 (D62).
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");
  // D66 (PR 5c): the object's key at view or edit reads its records; at edit (the registry's action) writes them.
  // The Admin Center too, as the export route asks (every key of «Gestionar datos» requires it, safeguard 4).
  const [center, access] = await Promise.all([can(bizUser.id, "admin_center.access", "view"), mdfObjectAccess(bizUser.id, object)]);
  if (!center.allowed || !access.read) notFound();
  // Any session of the tenant reads the records (RLS); writing asks the key and AAL2 again, in the action and in RLS.
  const canWrite = access.write && claims.aal === "aal2";
  // A new record starts today by default: the tenant's day, not the browser's nor UTC's (D42).
  const today = calendarDateIn((await getTenantTimeZone(claims.tenantId)).timeZone);
  const p = messages.mdf.page;
  const name = mdfObjectName(object).many;

  const limited = await limitRead();
  const [list, form, inUse] = limited
    ? [null, null, null]
    : await Promise.all([loadMdfList(object), loadMdfForm(object), loadMdfInUse(object)]);
  // A failed in-use read only loses the early warning (the database refuses anyway); a failed list or form read is the page's.
  const error = limited ?? list?.error ?? form?.error ?? null;

  return (
    <div className="space-y-section">
      <div data-glass-strip>
        <nav aria-label={p.breadcrumb} className="flex flex-wrap items-center gap-2">
          <Link href="/admin-center" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {messages.adminCenter.heading}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <Link href="/admin-center/manage-data" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {p.current}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <span aria-current="page" className="text-sm text-fg-muted">{name}</span>
        </nav>
        <h1 className="mt-2 text-2xl font-bold text-fg">{name}</h1>
      </div>
      {!canWrite && (
        // The key at view only: MFA would not help, so the page says it is read-only (D66, PR 5c).
        <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">
          {access.write ? messages.mdf.errors.needsMfa : messages.mdf.page.viewOnly}
        </p>
      )}
      {error || !list || !form ? (
        <LoadError message={error ?? messages.mdf.errors.loadError} />
      ) : (
        <>
          <MdfList
            key={object}
            object={object}
            records={list.records}
            inUseIds={inUse?.ids ?? null}
            canEdit={canWrite}
            options={{ references: form.references, picklists: form.picklists, config: form.config, workflows: form.workflows }}
            today={today}
          />
          <MdfCsv object={object} canEdit={canWrite} />
        </>
      )}
    </div>
  );
}
