import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { LoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { messages } from "@/lib/i18n/es-MX";
import { MDF_CONFIGURABLE_OBJECTS, type MdfConfigurable } from "@/lib/mdf/config";
import { loadConfigOverview, type ConfigOverview } from "@/lib/mdf/config-read";
import { mdfObjectName } from "@/lib/mdf/labels";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";

// D66 (Phase 11, PR 5e): «Configurar objetos» and «Configurar Employee
// Central», the field configuration of the foundation objects and of the EC
// elements, with each object's published version and its draft. The page is
// its own guard (D41): admin.manage_object_config, view to read (drafts
// included) and edit to change, asked on the server, or a 404 (D62). Read per
// request (D64's option A), behind a read token.
export const metadata: Metadata = { title: `${messages.adminCenter.tools["configure-objects"].name} · ${messages.app.name}` };

const p = messages.mdfConfig.page;

export default async function ConfigureObjectsPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");
  const [view, edit] = await Promise.all([
    can(bizUser.id, "admin.manage_object_config", "view"),
    can(bizUser.id, "admin.manage_object_config", "edit"),
  ]);
  if (!view.allowed && !edit.allowed) notFound();
  const limited = await limitRead();
  const overview: ConfigOverview = limited ? { byObject: {} as ConfigOverview["byObject"], error: limited } : await loadConfigOverview();

  const groups = [
    { id: "foundation", heading: p.foundationGroup, hint: p.foundationHint, objects: MDF_CONFIGURABLE_OBJECTS.filter((o) => o.kind === "foundation") },
    { id: "ec", heading: p.ecGroup, hint: p.ecHint, objects: MDF_CONFIGURABLE_OBJECTS.filter((o) => o.kind === "element") },
  ];

  return (
    <div className="space-y-section">
      <div data-glass-strip>
        <nav aria-label={messages.mdf.page.breadcrumb} className="flex items-center gap-2">
          <Link href="/admin-center" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {messages.adminCenter.heading}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <span aria-current="page" className="text-sm text-fg-muted">{p.current}</span>
        </nav>
        <h1 className="mt-2 text-2xl font-bold text-fg">{p.heading}</h1>
        <p className="mt-1 text-sm text-fg-muted">{p.subheading}</p>
      </div>
      {!edit.allowed && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{p.viewOnly}</p>}
      {overview.error ? (
        <LoadError message={overview.error} />
      ) : (
        groups.map((group) => (
          <section key={group.id} aria-labelledby={`config-group-${group.id}`} className="space-y-3">
            <div data-glass-strip>
              <h2 id={`config-group-${group.id}`} className="text-lg font-semibold text-fg">
                {group.heading}
              </h2>
              <p className="mt-1 text-sm text-fg-muted">{group.hint}</p>
            </div>
            <ul aria-labelledby={`config-group-${group.id}`} className="grid gap-4 sm:grid-cols-2">
              {group.objects.map((object) => (
                <ObjectLink key={object.code} object={object} state={overview.byObject[object.code]} />
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}

function ObjectLink({ object, state }: { object: MdfConfigurable; state: { published: number | null; draft: number | null } | undefined }) {
  const name = mdfObjectName(object.code).one;
  const published = state?.published ?? null;
  const draft = state?.draft ?? null;
  return (
    <li>
      <Link
        href={`/admin-center/configure-objects/${object.code}`}
        data-glass-card className="flex min-h-11 flex-col gap-1 rounded-xl border border-control bg-surface p-4 transition hover:border-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      >
        <span className="font-medium text-accent-fg">{name}</span>
        <span className="text-sm text-fg-muted">
          {p.columns.published}: {published === null ? p.platform : p.publishedVersion(published)}
        </span>
        <span className="text-sm text-fg-muted">{draft === null ? p.noDraft : p.draftVersion(draft)}</span>
      </Link>
    </li>
  );
}
