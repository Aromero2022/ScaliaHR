import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import MdfRecord from "@/components/mdf-record";
import { LoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { calendarDateIn } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { mdfObjectAccess } from "@/lib/mdf/access";
import { loadMdfForm, loadMdfInUse, loadMdfRecord } from "@/lib/mdf/admin-view";
import { mdfObjectName } from "@/lib/mdf/labels";
import { isMdfObjectCode } from "@/lib/mdf/registry";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";

// D66 (Phase 11, PR 5b): one record. The object is checked against the
// registry and the id is a uuid (else a 404); a record the tenant does not
// have is a 404 too (RLS hides another tenant's). Same guard as the list.
export const metadata: Metadata = { title: `${messages.adminCenter.tools["manage-data"].name} · ${messages.app.name}` };

const RecordId = z.guid();

export default async function ManageDataRecordPage({ params }: { params: Promise<{ object: string; id: string }> }) {
  const { object, id } = await params;
  if (!isMdfObjectCode(object) || !RecordId.safeParse(id).success) notFound();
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
  const many = mdfObjectName(object).many;

  const limited = await limitRead();
  const [read, form, inUse] = limited
    ? [null, null, null]
    : await Promise.all([loadMdfRecord(object, id), loadMdfForm(object), loadMdfInUse(object)]);
  const error = limited ?? read?.error ?? form?.error ?? null;
  if (!error && read && !read.record) notFound();
  const record = read?.record ?? null;
  const name = record?.labels["es-MX"] ?? many;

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
          <Link href={`/admin-center/manage-data/${object}`} className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {many}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <span aria-current="page" className="text-sm text-fg-muted">{name}</span>
        </nav>
        <h1 className="mt-2 text-2xl font-bold text-fg">{name}</h1>
        <p className="mt-1 text-sm text-fg-muted">{mdfObjectName(object).one}</p>
      </div>
      {!canWrite && (
        // The key at view only: MFA would not help, so the page says it is read-only (D66, PR 5c).
        <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">
          {access.write ? messages.mdf.errors.needsMfa : messages.mdf.page.viewOnly}
        </p>
      )}
      {error || !record || !form ? (
        <LoadError message={error ?? messages.mdf.errors.loadError} />
      ) : (
        <MdfRecord
          key={record.id}
          object={object}
          initialRecord={record}
          canEdit={canWrite}
          inUse={inUse?.ids ? inUse.ids.includes(record.id) : null}
          options={{ references: form.references, picklists: form.picklists, config: form.config, workflows: form.workflows }}
          today={today}
        />
      )}
    </div>
  );
}
