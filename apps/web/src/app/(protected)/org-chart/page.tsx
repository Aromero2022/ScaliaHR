import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";
import { getModuleFlags } from "@/lib/tenant/get-module-flags";
import { isModuleRouteBlocked } from "@/lib/tenant/module-guards";
import { can } from "@/lib/authz/can";
import { redirect } from "next/navigation";
import AccessDenied from "@/components/access-denied";
import OrgTree from "@/components/org-tree";
import type { PositionNode } from "@/components/org-tree";
import { getCurrentUser } from "@/lib/auth/current-user";
import { messages } from "@/lib/i18n/es-MX";
import { PageLoadError } from "@/components/ui/load-error";
import { safeError } from "@/lib/errors/safe-error";

export default async function OrgChartPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/dashboard");

  const flags = await getModuleFlags(claims.tenantId);
  if (isModuleRouteBlocked("/org-chart", flags)) redirect("/dashboard");

  const supabase = await createClient();

  const bizUser = await getCurrentUser();

  if (!bizUser) redirect("/login");

  const { allowed } = await can(bizUser.id, "ec.view_org_chart", "view");
  if (!allowed) return <AccessDenied />;

  const { data: positions, error } = await supabase
    .from("positions")
    .select(
      "id, position_code, title, is_vacant, parent_position_id, departments(name), job_classifications(title), occupants:users(first_name, last_name, email)"
    )
    .order("title", { ascending: true });
  // D45: the positions are the page; a failed read is its error, not an empty chart.
  if (error) {
    return <PageLoadError title={messages.orgChart.heading} message={await safeError("org_chart.positions", error, messages.common.pageLoadError)} />;
  }

  const nodes: PositionNode[] = (positions ?? []).map((p) => {
    const dept = Array.isArray(p.departments)
      ? p.departments[0]
      : p.departments;
    const jc = Array.isArray(p.job_classifications)
      ? p.job_classifications[0]
      : p.job_classifications;
    const occ = Array.isArray(p.occupants) ? p.occupants[0] : p.occupants;

    return {
      id: p.id,
      position_code: p.position_code,
      title: p.title,
      is_vacant: p.is_vacant,
      parent_position_id: p.parent_position_id,
      department_name: (dept as Record<string, string> | null)?.name ?? null,
      occupant_name: occ
        ? `${(occ as Record<string, string>).first_name} ${(occ as Record<string, string>).last_name}`
        : null,
      occupant_email: (occ as Record<string, string> | null)?.email ?? null,
      job_classification_title:
        (jc as Record<string, string> | null)?.title ?? null,
    };
  });

  const totalPositions = nodes.length;
  const vacantCount = nodes.filter((n) => n.is_vacant).length;

  return (
    <div className="space-y-section">
      <div data-glass-strip>
        <h1 className="text-2xl font-bold text-fg">
          {messages.orgChart.heading}
        </h1>
        <p className="mt-1 text-sm text-fg-muted">
          {messages.orgChart.summary(totalPositions, vacantCount)}
        </p>
      </div>

      <div data-glass-card className="rounded-xl border border-line bg-surface p-8">
        <OrgTree positions={nodes} />
      </div>
    </div>
  );
}
