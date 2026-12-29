import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { PageLoadError } from "@/components/ui/load-error";
import { BackIcon } from "@/components/ui/icons";
import { WorkflowEditor } from "@/components/workflows/workflow-editor";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { messages } from "@/lib/i18n/es-MX";
import { requireAuth } from "@/lib/supabase/claims";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { loadWorkflowView } from "@/lib/workflows/config";

// D59 (Phase 10, PR 6): one version of a workflow: its details, its route
// and the code's versions. A draft is edited here; a published or retired
// version is read only. admin.manage_workflows (D66, PR 5f: view reads every
// version, a draft included; edit also changes a draft), or 404; a version that
// does not exist, is deleted or is another tenant's is the same 404. The view
// itself is the editor's (a client component): each edit returns the version
// as saved and the editor shows it.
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
  const [view, edit] = await Promise.all([can(user.id, "admin.manage_workflows", "view"), can(user.id, "admin.manage_workflows", "edit")]);
  if (!view.allowed && !edit.allowed) notFound();

  const { timeZone } = await getTenantTimeZone(claims.tenantId);
  const read = await loadWorkflowView(parsed.data.definitionId, timeZone);
  if (read.error !== null) return <PageLoadError title={t.heading} message={read.error} />;
  if (!read.data) notFound();

  return (
    <div className="mx-auto max-w-4xl space-y-section">
      <Link href="/admin-center/workflows" data-glass-strip className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <BackIcon className="mr-1 h-3.5 w-3.5" />
        {t.listBack}
      </Link>
      {/* A new editor per version and per read: what it shows starts from what this page read. */}
      <WorkflowEditor key={`${read.data.definition.id}:${read.data.definition.updatedAt}`} initial={read.data} canEdit={edit.allowed} />
    </div>
  );
}
