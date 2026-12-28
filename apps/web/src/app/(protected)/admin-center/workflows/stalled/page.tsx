import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { LoadError } from "@/components/ui/load-error";
import { BackIcon } from "@/components/ui/icons";
import { StalledRequests } from "@/components/workflows/stalled-requests";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { messages } from "@/lib/i18n/es-MX";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { STALLED_LIMIT, loadStalledRequests } from "@/lib/workflows/config";
import { reassignWorkflowStep } from "../actions";

// D66 (PR 5f): the pending requests none of whose current step's approvers can
// act (on leave, inactive, terminated or without an account). The Admin
// Center's layout already asks for AAL2; this page needs admin.manage_workflows
// (view reads, edit also reassigns), and answers 404 without it.
const t = messages.workflowConfig.stalled;
const HEADING = "stalled-heading";

export const metadata: Metadata = { title: `${t.heading} · ${messages.app.name}` };

export default async function StalledRequestsPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/dashboard");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const [view, edit] = await Promise.all([can(user.id, "admin.manage_workflows", "view"), can(user.id, "admin.manage_workflows", "edit")]);
  if (!view.allowed && !edit.allowed) notFound();

  const { timeZone } = await getTenantTimeZone(claims.tenantId);
  const limited = await limitRead();
  const list = limited ? { data: null, error: limited } : await loadStalledRequests(timeZone);

  return (
    <div className="space-y-section">
      <Link href="/admin-center/workflows" data-glass-strip className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <BackIcon className="mr-1 h-3.5 w-3.5" />
        {t.back}
      </Link>
      <div data-glass-strip className="min-w-0 max-w-3xl">
        {/* tabIndex -1: the focus comes here after a reassignment, when its row is gone. */}
        <h1 id={HEADING} tabIndex={-1} className="text-2xl font-bold text-fg focus:outline-none">
          {t.heading}
        </h1>
        <p className="mt-1 text-sm text-fg-muted">{t.subheading}</p>
        {!edit.allowed && <p className="mt-2 text-sm text-fg-muted">{t.readOnly}</p>}
      </div>
      {list.error !== null ? (
        <LoadError message={list.error} />
      ) : (
        <StalledRequests initial={list.data} limit={STALLED_LIMIT} canEdit={edit.allowed} reassign={reassignWorkflowStep} headingId={HEADING} />
      )}
    </div>
  );
}
