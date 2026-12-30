import { Suspense } from "react";
import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";
import { can } from "@/lib/authz/can";
import { isModuleEnabled } from "@/lib/tenant/module-enabled";
import { getCurrentUser } from "@/lib/auth/current-user";
import { enumLabel, messages } from "@/lib/i18n/es-MX";
import { formatDateOnly } from "@/lib/format/dates";
import { StatCard } from "@/components/ui/stat-card";
import { Badge } from "@/components/ui/badge";
import { LoadError, PageLoadError } from "@/components/ui/load-error";
import { safeError } from "@/lib/errors/safe-error";
import { firstError, queryErrorMessage } from "@/lib/errors/query-error";
import { TakeActionCard } from "@/components/workflows/take-action-card";
import { listMyTakeAction } from "@/app/(protected)/inbox/actions";
import { TakeActionSkeleton } from "@/components/workflows/take-action-frame";

const t = messages.dashboard;
const fields = messages.fields;

export default async function DashboardPage() {
  const claims = await requireAuth();
  // D59 (PR 6b): the «Tomar acción» card's read starts now and runs beside the Home's own reads; the card awaits it in Suspense. It never rejects.
  const takeAction = listMyTakeAction();
  const supabase = await createClient();

  const bizUser = await getCurrentUser();

  // D45: the main query. maybeSingle: an account without an employee row is a
  // valid case and says so; a failed read is the page's error.
  const { data: profile, error: profileError } = await supabase
    .from("users")
    // D47: explicit columns; the talent scores come from talent_scores().
    .select("id, first_name, last_name, email, employee_id, status, hire_date, ec_job_information!ec_job_information_user_id_fkey(job_title, end_date), departments!users_department_id_fkey(name)")
    .eq("auth_uid", claims.userId)
    .maybeSingle();

  if (profileError) {
    return <PageLoadError title={messages.nav.dashboard.label} message={await safeError("dashboard.profile", profileError, messages.common.pageLoadError)} />;
  }
  if (!profile) {
    return (
      <div data-glass-strip className="text-fg-muted">
        {t.noProfile}
      </div>
    );
  }

  const ecJobs = Array.isArray(profile.ec_job_information)
    ? profile.ec_job_information
    : profile.ec_job_information ? [profile.ec_job_information] : [];
  const currentJob = ecJobs.find(
    (j: { end_date: string | null }) => j.end_date === null,
  ) as { job_title: string } | undefined;
  const dept = Array.isArray(profile.departments) ? profile.departments[0] : profile.departments;

  const canViewTenantKpis = bizUser
    ? (await can(bizUser.id, "ec.manage_employees", "view")).allowed
    : false;

  let totalEmployees: number | null = null;
  let totalDepts: number | null = null;
  let kpiError: string | null = null;
  if (canViewTenantKpis) {
    const [empRes, deptRes] = await Promise.all([
      supabase.from("users").select("id", { count: "exact", head: true }).eq("status", "ACTIVE"),
      supabase.from("departments").select("*", { count: "exact", head: true }),
    ]);
    kpiError = await queryErrorMessage("dashboard.kpis", firstError(empRes.error, deptRes.error));
    totalEmployees = empRes.count;
    totalDepts = deptRes.count;
  }

  // D64 (PR 3d): goals and scores are Desempeño's; with the module off they are neither read nor shown.
  // D47: performance_score and potential_score are only readable through
  // talent_scores() (own, or the population of ec.manage_employees).
  const showPerformance = claims.tenantId ? await isModuleEnabled(claims.tenantId, "pmgm") : false;

  let scoresError: string | null = null;
  let scores: { performance_score: number | null; potential_score: number | null } | undefined;
  let goalsError: string | null = null;
  let recentGoals: { id: string; title: string; status: string; period_start: string; period_end: string }[] = [];
  if (showPerformance) {
    const { data: scoreRows, error: scoresQueryError } = await supabase.rpc("talent_scores", { p_user_ids: [profile.id] });
    scoresError = await queryErrorMessage("dashboard.scores", scoresQueryError);
    scores = (scoreRows ?? [])[0];

    const { data: goals, error: goalsQueryError } = await supabase
      .from("performance_goals")
      .select("*")
      .eq("user_id", profile.id)
      .order("created_at", { ascending: false })
      .limit(5);
    goalsError = await queryErrorMessage("dashboard.goals", goalsQueryError);
    recentGoals = goals ?? [];
  }

  return (
    <div className="space-y-8">
      <div data-glass-strip>
        <h1 className="text-2xl font-bold text-fg">
          {t.welcome(profile.first_name)}
        </h1>
        <p className="mt-1 text-sm text-fg-muted">
          {currentJob?.job_title ?? messages.common.noJobAssigned} &middot;{" "}
          {dept?.name ?? messages.common.noDepartment}
        </p>
      </div>

      {/* D59 (PR 6b): «Tomar acción», what waits on the person's approval, first on the Home (SuccessFactors' «Take Action»).
          Its read streams in Suspense: the rest of the Home does not wait for it. */}
      <Suspense fallback={<TakeActionSkeleton />}>
        <TakeActionCard read={takeAction} />
      </Suspense>

      {/* KPI Cards */}
      {kpiError && <LoadError message={kpiError} />}
      {scoresError && <LoadError message={scoresError} />}
      {(canViewTenantKpis || showPerformance) && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-4">
          {canViewTenantKpis && !kpiError && (
            <>
              <StatCard label={t.activeEmployees} value={totalEmployees ?? 0} tone="accent" />
              <StatCard label={t.departments} value={totalDepts ?? 0} tone="success" />
            </>
          )}
          {showPerformance && !scoresError && (
            <>
              <StatCard label={t.performanceScore} value={scores?.performance_score ?? messages.common.empty} tone="warning" />
              <StatCard label={t.potentialScore} value={scores?.potential_score ?? messages.common.empty} tone="category-2" />
            </>
          )}
        </div>
      )}

      {/* 9c PR 6d: the dashboard grid. Information and goals side by side when
          two 26rem columns and the gap fit, one column below that (1.4.10).
          Columns in rem (D44). */}
      <div data-dashboard-grid="" className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,26rem),1fr))] items-start gap-section">
      {/* Profile Summary */}
      <section data-glass-card className="rounded-xl border border-line bg-surface p-card">
        <h2 className="mb-4 text-lg font-semibold text-fg">
          {t.myInformation}
        </h2>
        <dl className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-x-8 gap-y-4">
          <Field label={fields.fullName} value={`${profile.first_name} ${profile.last_name}`} />
          <Field label={fields.email} value={profile.email} />
          <Field label={fields.employeeNumber} value={profile.employee_id ?? messages.common.empty} />
          <Field label={fields.status} value={enumLabel("EmployeeStatus", profile.status)} />
          <Field label={fields.hireDate} value={formatDateOnly(profile.hire_date)} />
          <Field label={fields.jobTitle} value={currentJob?.job_title ?? messages.common.empty} />
          <Field label={fields.department} value={dept?.name ?? messages.common.empty} />
        </dl>
      </section>

      {/* Goals */}
      {showPerformance && (
        <section data-glass-card className="rounded-xl border border-line bg-surface p-card">
          <h2 className="mb-4 text-lg font-semibold text-fg">
            {t.myGoals}
          </h2>
          {goalsError ? (
            <LoadError message={goalsError} />
          ) : recentGoals.length > 0 ? (
            <div className="space-y-3">
              {recentGoals.map((g) => (
                <div
                  key={g.id}
                  className="flex items-center justify-between rounded-lg border border-line px-4 py-3"
                >
                  <div>
                    <p className="font-medium text-fg">{g.title}</p>
                    <p className="text-xs text-fg-subtle">
                      {formatDateOnly(g.period_start)} → {formatDateOnly(g.period_end)}
                    </p>
                  </div>
                  <Badge enumName="GoalStatus" value={g.status} />
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-fg-subtle">
              {t.noGoals}
            </p>
          )}
        </section>
      )}
      </div>
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wider text-fg-subtle">
        {label}
      </dt>
      <dd className="mt-1 text-sm wrap-anywhere text-fg">{value}</dd>
    </div>
  );
}
