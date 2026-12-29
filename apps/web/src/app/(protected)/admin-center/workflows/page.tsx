import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { LoadError } from "@/components/ui/load-error";
import { Table, type Column } from "@/components/ui/table";
import { CreateWorkflow } from "@/components/workflows/create-workflow";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { formatInstant } from "@/lib/format/dates";
import { enumLabel, messages } from "@/lib/i18n/es-MX";
import { requireAuth } from "@/lib/supabase/claims";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { loadWorkflowList, type WorkflowSummary } from "@/lib/workflows/config";
import { BADGE_TONES, badgeTone } from "@/components/ui/badge";
import { BackIcon } from "@/components/ui/icons";
import { createWorkflow } from "./actions";

// D59 (Phase 10, PR 6): the tenant's workflows, one row per code with its
// versions. The Admin Center's layout already asks for AAL2; this page needs
// admin.manage_workflows (D66, PR 5f: view reads, edit also creates), and
// answers 404 without it.
const t = messages.workflowConfig;

export const metadata: Metadata = { title: `${t.heading} · ${messages.app.name}` };

export default async function WorkflowsPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/dashboard");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const [view, edit] = await Promise.all([can(user.id, "admin.manage_workflows", "view"), can(user.id, "admin.manage_workflows", "edit")]);
  if (!view.allowed && !edit.allowed) notFound();

  const [list, { timeZone }] = await Promise.all([loadWorkflowList(), getTenantTimeZone(claims.tenantId)]);
  const c = t.columns;
  const columns: Column<WorkflowSummary>[] = [
    {
      key: "name",
      header: c.name,
      className: "px-card py-row font-medium text-fg",
      cell: (row) => (
        <Link href={`/admin-center/workflows/${row.href}`} className="inline-flex min-h-11 items-center text-accent-fg underline-offset-4 hover:underline">
          {row.name}
        </Link>
      ),
    },
    { key: "code", header: c.code, className: "px-card py-row font-mono text-fg-muted", cell: (row) => row.code },
    {
      key: "versions",
      header: c.versions,
      cell: (row) => (
        <ul className="flex flex-wrap gap-2">
          {row.versions.map((v) => (
            <li key={v.id} className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES[badgeTone("workflow_definition_status", v.status)].className}`}>
              {t.versionStatus(v.version, enumLabel("workflow_definition_status", v.status))}
            </li>
          ))}
        </ul>
      ),
    },
    {
      key: "updated",
      header: c.updated,
      cell: (row) => <time dateTime={row.updatedAt}>{formatInstant(row.updatedAt, timeZone)}</time>,
    },
  ];

  return (
    <div className="space-y-section">
      <Link href="/admin-center" data-glass-strip className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <BackIcon className="mr-1 h-3.5 w-3.5" />
        {t.adminBack}
      </Link>
      <div data-glass-strip className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 max-w-3xl">
          <h1 className="text-2xl font-bold text-fg">{t.heading}</h1>
          <p className="mt-1 text-sm text-fg-muted">{t.subheading}</p>
          {/* D66 (PR 5f): the pending requests whose step nobody can approve. */}
          <Link
            href="/admin-center/workflows/stalled"
            className="mt-2 inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline"
          >
            {t.stalled.link}
          </Link>
        </div>
        {edit.allowed && <CreateWorkflow create={createWorkflow} />}
      </div>
      {list.error !== null ? (
        <LoadError message={list.error} />
      ) : (
        <div data-glass-card className="rounded-xl border border-line bg-surface">
          <Table caption={t.caption} columns={columns} rows={list.data} rowKey={(row) => row.code} empty={t.empty} />
        </div>
      )}
    </div>
  );
}
