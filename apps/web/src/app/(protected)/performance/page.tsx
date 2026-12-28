import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";
import { getModuleFlags } from "@/lib/tenant/get-module-flags";
import { isModuleRouteBlocked } from "@/lib/tenant/module-guards";
import { can } from "@/lib/authz/can";
import { eqAnyOf } from "@/lib/postgrest/filters";
import { redirect } from "next/navigation";
import AccessDenied from "@/components/access-denied";
import PerformanceDashboard from "@/components/performance-dashboard";
import { getCurrentUser } from "@/lib/auth/current-user";
import { z } from "zod";
import { FEEDBACK_COLUMNS, GOAL_COLUMNS, feedbackRow, goalRow } from "@/lib/performance/rows";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { messages } from "@/lib/i18n/es-MX";
import { queryErrorMessage } from "@/lib/errors/query-error";

// D38: the feedback list is paged; the recipient is searched, not listed.
const FEEDBACK_PAGE_SIZE = 20;
const Params = z.object({ fb: z.coerce.number().int().min(1).max(10_000).catch(1) });

export default async function PerformancePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { fb: feedbackPage } = Params.parse(await searchParams);
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/dashboard");

  const flags = await getModuleFlags(claims.tenantId);
  if (isModuleRouteBlocked("/performance", flags)) redirect("/dashboard");

  const supabase = await createClient();

  const bizUser = await getCurrentUser();

  if (!bizUser) redirect("/login");

  const { allowed } = await can(bizUser.id, "pmgm.view_own_goals", "view");
  if (!allowed) return <AccessDenied />;

  const [goalsRes, feedbackRes] = await Promise.all([
    supabase
      .from("performance_goals")
      .select(GOAL_COLUMNS)
      .eq("user_id", bizUser.id)
      .order("period_end", { ascending: false }),
    supabase
      .from("continuous_feedbacks")
      .select(FEEDBACK_COLUMNS, { count: "exact" })
      .or(eqAnyOf(["author_id", "subject_id"], bizUser.id))
      .order("created_at", { ascending: false })
      .range((feedbackPage - 1) * FEEDBACK_PAGE_SIZE, feedbackPage * FEEDBACK_PAGE_SIZE - 1),
  ]);

  // D42: dates are formatted here, on the server; due_date is a calendar date, created_at a moment.
  const { timeZone } = await getTenantTimeZone(claims.tenantId);
  const goals = (goalsRes.data ?? []).map((g) => goalRow(g));

  const feedbacks = (feedbackRes.data ?? []).map((f) => feedbackRow(f, bizUser.id, timeZone));

  // D45: goals and feedback are independent; each tab shows its own error.
  const [goalsError, feedbackError] = await Promise.all([
    queryErrorMessage("performance.goals", goalsRes.error),
    queryErrorMessage("performance.feedback", feedbackRes.error),
  ]);

  return (
    <div className="space-y-section">
      <div data-glass-strip>
        <h1 className="text-2xl font-bold text-fg">{messages.performance.heading}</h1>
        <p className="mt-1 text-sm text-fg-muted">
          {messages.performance.subheading}
        </p>
      </div>
      <PerformanceDashboard
        goals={goals}
        feedbacks={feedbacks}
        feedbackTotal={feedbackRes.count ?? feedbacks.length}
        feedbackPage={feedbackPage}
        feedbackPageSize={FEEDBACK_PAGE_SIZE}
        goalsError={goalsError}
        feedbackError={feedbackError}
      />
    </div>
  );
}
