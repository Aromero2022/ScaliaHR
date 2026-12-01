import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { Badge } from "@/components/ui/badge";
import { PageLoadError } from "@/components/ui/load-error";
import { Table, type Column } from "@/components/ui/table";
import { WorkflowEditor } from "@/components/workflows/workflow-editor";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { formatInstant } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { requireAuth } from "@/lib/supabase/claims";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { loadWorkflow, type DefinitionRow } from "@/lib/workflows/config";

// D59 (Phase 10, PR 6): one version of a workflow: its details, its route
// and the code's versions. A draft is edited here; a published or retired
// version is read only. admin.manage_config (edit), or 404; a version that
// does not exist, is deleted or is another tenant's is the same 404.
const t = messages.workflowConfig;

export const metadata: Metadata = { title: `${t.heading} · ${messages.app.name}` };

// D46: the id is a guid; anything else is a page that does not exist.
const Params = z.object({ definitionId: z.guid() });

export default async function WorkflowVersionPage({ params }: { params: Promise<{ definitionId: string }> }) {
  const parsed = Params.safeParse(await params);
  if (!parsed.success) notFound();
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/dashboard");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const { allowed } = await can(user.id, "admin.manage_config", "edit");
  if (!allowed) notFound();

  const [read, { timeZone }] = await Promise.all([loadWorkflow(parsed.data.definitionId), getTenantTimeZone(claims.tenantId)]);
  if (read.error !== null) return <PageLoadError title={t.heading} message={read.error} />;
  if (!read.data) notFound();
  const { definition, versions, steps, roles, groups } = read.data;
  const draft = versions.find((v) => v.status === "draft" && v.id !== definition.id) ?? null;
  const published = versions.find((v) => v.status === "published" && v.id !== definition.id) ?? null;
  const f = t.fields;

  const versionColumns: Column<DefinitionRow>[] = [
    {
      key: "version",
      header: t.versions.columns.version,
      className: "px-6 py-4 font-medium text-fg",
      cell: (v) =>
        v.id === definition.id ? (
          <span>
            {t.versionLabel(v.version)} <span className="text-fg-muted">({t.versions.current})</span>
          </span>
        ) : (
          <Link href={`/admin-center/workflows/${v.id}`} className="inline-flex min-h-11 items-center text-accent-fg underline-offset-4 hover:underline">
            {t.versionLabel(v.version)}
          </Link>
        ),
    },
    { key: "status", header: t.versions.columns.status, cell: (v) => <Badge enumName="workflow_definition_status" value={v.status} /> },
    { key: "published", header: t.versions.columns.publishedAt, cell: (v) => formatInstant(v.publishedAt, timeZone) },
    { key: "retired", header: t.versions.columns.retiredAt, cell: (v) => formatInstant(v.retiredAt, timeZone) },
  ];

  const details = (
    <dl className="grid grid-cols-1 gap-4 rounded-xl border border-line bg-surface p-6 text-sm sm:grid-cols-2">
      <div>
        <dt className="text-fg-subtle">{f.code}</dt>
        <dd className="mt-1 font-mono text-fg wrap-anywhere">{definition.code}</dd>
      </div>
      <div>
        <dt className="text-fg-subtle">{f.objectType}</dt>
        <dd className="mt-1 font-mono text-fg wrap-anywhere">{definition.objectType}</dd>
      </div>
      <div className="sm:col-span-2">
        <dt className="text-fg-subtle">{f.description}</dt>
        <dd className="mt-1 whitespace-pre-line text-fg wrap-anywhere">{definition.description ?? <span className="text-fg-muted">{f.noDescription}</span>}</dd>
      </div>
      {definition.publishedAt && (
        <div>
          <dt className="text-fg-subtle">{f.publishedAt}</dt>
          <dd className="mt-1 text-fg">
            <time dateTime={definition.publishedAt}>{formatInstant(definition.publishedAt, timeZone)}</time>
          </dd>
        </div>
      )}
      {definition.retiredAt && (
        <div>
          <dt className="text-fg-subtle">{f.retiredAt}</dt>
          <dd className="mt-1 text-fg">
            <time dateTime={definition.retiredAt}>{formatInstant(definition.retiredAt, timeZone)}</time>
          </dd>
        </div>
      )}
      <div>
        <dt className="text-fg-subtle">{f.updatedAt}</dt>
        <dd className="mt-1 text-fg">
          <time dateTime={definition.updatedAt}>{formatInstant(definition.updatedAt, timeZone)}</time>
        </dd>
      </div>
    </dl>
  );

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <Link href="/admin-center/workflows" className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <span aria-hidden="true">←&nbsp;</span>
        {t.listBack}
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-fg wrap-anywhere">{definition.name}</h1>
          <p className="mt-1 text-sm text-fg-muted">{t.versionLabel(definition.version)}</p>
        </div>
        <Badge enumName="workflow_definition_status" value={definition.status} />
      </div>
      <WorkflowEditor
        data={{
          definition: {
            id: definition.id,
            code: definition.code,
            version: definition.version,
            name: definition.name,
            description: definition.description,
            status: definition.status,
            updatedAt: definition.updatedAt,
          },
          draft: draft && { id: draft.id, version: draft.version },
          published: published && { id: published.id, version: published.version },
          steps,
          roles,
          groups,
        }}
        details={details}
      />
      <section aria-labelledby="workflow-versions-heading" className="space-y-3">
        <h2 id="workflow-versions-heading" className="text-lg font-semibold text-fg">
          {t.versions.heading}
        </h2>
        <div className="rounded-xl border border-line bg-surface">
          <Table caption={t.versions.caption} columns={versionColumns} rows={versions} rowKey={(v) => v.id} empty={t.versions.heading} />
        </div>
      </section>
    </div>
  );
}
