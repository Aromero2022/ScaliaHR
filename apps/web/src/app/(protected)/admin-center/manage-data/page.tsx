import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { LoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { messages } from "@/lib/i18n/es-MX";
import { mdfObjectsAccess } from "@/lib/mdf/access";
import { loadMdfCounts } from "@/lib/mdf/admin-view";
import { mdfObjectName } from "@/lib/mdf/labels";
import { MDF_OBJECT_CODES } from "@/lib/mdf/registry";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";

// D66 (Phase 11, PR 5b): «Gestionar datos», the foundation objects of the
// registry with how many records each has. The page is its own guard (D41):
// the tool's permission (ec.manage_org_structure, edit), asked on the server,
// or a 404 (D62). Read per request (D64's option A), behind a read token.
// PR 5c: each object has its own key (the registry's rbp_key), read at view or
// edit; the page lists the objects the person can read, and is a 404 when
// there is none. PR 5d: ec.manage_job_structure opens it too, for the job
// structures.
export const metadata: Metadata = { title: `${messages.adminCenter.tools["manage-data"].name} · ${messages.app.name}` };

export default async function ManageDataPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");
  // The Admin Center too, as the export route asks (every key of «Gestionar datos» requires it, safeguard 4).
  const [center, access] = await Promise.all([can(bizUser.id, "admin_center.access", "view"), mdfObjectsAccess(bizUser.id, MDF_OBJECT_CODES)]);
  const objects = center.allowed ? MDF_OBJECT_CODES.filter((object) => access.get(object)?.read) : [];
  if (objects.length === 0) notFound();
  const p = messages.mdf.page;
  const limited = await limitRead();
  const { counts, error } = limited ? { counts: {}, error: limited } : await loadMdfCounts(objects);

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
      {error ? (
        <LoadError message={error} />
      ) : (
        <ul aria-label={p.objectsLabel} className="grid gap-4 sm:grid-cols-2">
          {objects.map((object) => {
            const name = mdfObjectName(object).many;
            return (
              <li key={object}>
                <Link
                  href={`/admin-center/manage-data/${object}`}
                  data-glass-card className="flex min-h-11 flex-col gap-1 rounded-xl border border-control bg-surface p-4 transition hover:border-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                  <span className="font-medium text-accent-fg">{name}</span>
                  <span className="text-sm text-fg-muted">{p.recordsCount(counts[object] ?? 0)}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
