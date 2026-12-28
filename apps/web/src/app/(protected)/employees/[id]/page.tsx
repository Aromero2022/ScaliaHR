import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";
import { getModuleFlags } from "@/lib/tenant/get-module-flags";
import { isModuleRouteBlocked } from "@/lib/tenant/module-guards";
import { redirect, notFound } from "next/navigation";
import { can } from "@/lib/authz/can";
import { toUserId } from "@/lib/authz/user-id";
import AccessDenied from "@/components/access-denied";
import EmployeeHistory from "@/components/employee-history";
import ActionMenu from "./action-menu";
import { enumLabel, messages } from "@/lib/i18n/es-MX";
import { calendarDateIn, formatDateOnly } from "@/lib/format/dates";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import Link from "next/link";
import { Badge, BADGE_TONES } from "@/components/ui/badge";
import { LoadError, PageLoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { safeError } from "@/lib/errors/safe-error";
import { firstError, queryErrorMessage } from "@/lib/errors/query-error";
import { JOB_INFORMATION_SELECT, jobOrganization } from "@/lib/employees/job-information";
import { getPicklistLabeler } from "@/lib/picklists/read";
import { getEventReasonLabeler } from "@/lib/event-reasons/read";
import { EC_PICKLIST_CODES, nationalityLabel } from "@/lib/picklists/form";
import { picklistOf, type BoundColumn, type BoundTable } from "@/lib/picklists/bindings";
import { loadPendingBlocks, type PendingBlock } from "@/lib/ec/pending-change";

const t = messages.employeeDetail;
const fields = messages.fields;
const empty = messages.common.empty;

function fmtMoney(n: number | null | undefined, currency = "MXN"): string {
  if (n == null) return empty;
  try {
    return new Intl.NumberFormat("es-MX", {
      style: "currency",
      currency,
      minimumFractionDigits: 0,
    }).format(n);
  } catch {
    // D65 (PR 4b): a legacy currency text (not an ISO 4217 code) is not a currency Intl knows; the amount and the code.
    return `${new Intl.NumberFormat("es-MX", { minimumFractionDigits: 0 }).format(n)} ${currency}`;
  }
}

/** D42: the history shows calendar dates (start_date and end_date are `date`), formatted here on the server. */
function historyPeriod(start: string, end: string | null): { period: string; isCurrent: boolean } {
  return {
    period: end ? `${formatDateOnly(start)} → ${formatDateOnly(end)}` : formatDateOnly(start),
    isCurrent: end === null,
  };
}

export default async function EmployeeDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/dashboard");

  const flags = await getModuleFlags(claims.tenantId);
  if (isModuleRouteBlocked("/employees", flags)) redirect("/dashboard");

  // D45: the URL's id is external input; one that is not a uuid is not an
  // employee. guid, not uuid: the seed's ids (e0000000-…) are not RFC 4122.
  const targetId = toUserId(id);
  if (!targetId) notFound();

  const currentUser = await getCurrentUser();
  if (!currentUser) redirect("/login");

  const [ownProfile, teamView, adminView] = await Promise.all([
    can(currentUser.id, "ec.view_own_profile", "view", targetId),
    can(currentUser.id, "ec.view_team_profiles", "view", targetId),
    can(currentUser.id, "ec.manage_employees", "view", targetId),
  ]);

  if (!ownProfile.allowed && !teamView.allowed && !adminView.allowed) {
    return <AccessDenied />;
  }

  const supabase = await createClient();
  // D45: the main query. No row (it does not exist or RLS hides it) is a 404;
  // a failed read is the whole page's error, with its request id.
  const { data: employee, error: employeeError } = await supabase
    .from("users")
    // D47: explicit columns; the talent scores are not readable by authenticated.
    .select("id, first_name, last_name, email, status, departments!users_department_id_fkey(name)")
    .eq("id", id)
    .maybeSingle();

  if (employeeError) {
    return <PageLoadError title={t.heading} message={await safeError("employee_detail.employee", employeeError, messages.common.pageLoadError)} />;
  }
  if (!employee) notFound();

  // D45: maybeSingle on the current records: an employee may have no current
  // personal, job or compensation record yet, and the section says so.
  const [
    { data: personalCurrent, error: personalCurrentError },
    { data: personalHistory, error: personalHistoryError },
    { data: jobCurrent, error: jobCurrentError },
    { data: jobHistory, error: jobHistoryError },
    { data: compCurrent, error: compCurrentError },
    { data: compHistory, error: compHistoryError },
    picklists,
    reasons,
    pending,
  ] = await Promise.all([
    supabase
      .from("ec_personal_information")
      .select("*")
      .eq("user_id", id)
      .is("end_date", null)
      .maybeSingle(),
    supabase
      .from("ec_personal_information")
      .select("*")
      .eq("user_id", id)
      .order("start_date", { ascending: false }),
    supabase
      .from("ec_job_information")
      .select(JOB_INFORMATION_SELECT)
      .eq("user_id", id)
      .is("end_date", null)
      .maybeSingle(),
    supabase
      .from("ec_job_information")
      .select(JOB_INFORMATION_SELECT)
      .eq("user_id", id)
      .order("start_date", { ascending: false }),
    supabase
      .from("ec_compensation")
      .select("*")
      .eq("user_id", id)
      .is("end_date", null)
      .maybeSingle(),
    supabase
      .from("ec_compensation")
      .select("*")
      .eq("user_id", id)
      .order("start_date", { ascending: false }),
    // D65 (PR 4b): the labels of the stored codes, one read for every picklist field of the page.
    getPicklistLabeler(EC_PICKLIST_CODES),
    // D66 (PR 5c): the reasons' labels (object «Motivo del evento»), whatever their status.
    getEventReasonLabeler(),
    // D66 (PR 5h): the blocks with a change that waits for approval, as the database lets the caller see them.
    loadPendingBlocks(targetId),
  ]);

  // A stored code shows its label whatever its status; an unknown code (or one the read could not label) as it is.
  const label = picklists.label;
  // D65 (PR 4c): the picklist of each field is the bindings' (generated from picklist_field_bindings()).
  const coded = <T extends BoundTable>(table: T, column: BoundColumn<T>, code: string | null | undefined): string =>
    code ? label(picklistOf(table, column), code) : empty;
  const nationality = (code: string | null | undefined): string => (code ? nationalityLabel(label, code) : empty);
  const reason = (code: string | null | undefined): string => (code ? reasons.label(code) : empty);

  let managerName: string = empty;
  let managerError: unknown = null;
  if (jobCurrent?.manager_id) {
    // maybeSingle: the manager may be out of the caller's RLS view; the field shows "—".
    const { data: mgr, error } = await supabase
      .from("users")
      .select("first_name, last_name")
      .eq("id", jobCurrent.manager_id)
      .maybeSingle();
    managerError = error;
    if (mgr) managerName = `${mgr.first_name} ${mgr.last_name}`;
  }

  // D45: each section shows its own error; the others still render.
  const [personalError, jobError, compError] = await Promise.all([
    queryErrorMessage("employee_detail.personal", firstError(personalCurrentError, personalHistoryError)),
    queryErrorMessage("employee_detail.job", firstError(jobCurrentError, jobHistoryError, managerError)),
    queryErrorMessage("employee_detail.compensation", firstError(compCurrentError, compHistoryError)),
  ]);

  // D47: compensation has its own permission (Owner and HR Administrator for
  // everyone, Manager for direct reports), the same one its RLS policy reads.
  const canViewComp = (await can(currentUser.id, "ec.view_compensation", "view", targetId)).allowed;
  const today = calendarDateIn((await getTenantTimeZone(claims.tenantId)).timeZone);

  function rel(obj: unknown): Record<string, string> | null {
    if (!obj) return null;
    if (Array.isArray(obj)) return (obj[0] as Record<string, string>) ?? null;
    return obj as Record<string, string>;
  }

  const personalHistoryRecords = (personalHistory ?? []).map((r) => ({
    id: r.id as string,
    ...historyPeriod(r.start_date as string, r.end_date as string | null),
    eventReason: r.event_reason ? reasons.label(r.event_reason as string) : null,
    fields: [
      { label: fields.firstName, value: `${r.first_name} ${r.last_name}` },
      { label: fields.phone, value: r.phone ?? empty },
      { label: fields.personalEmail, value: r.personal_email ?? empty },
      { label: fields.nationality, value: nationality(r.nationality) },
      { label: fields.birth, value: formatDateOnly(r.date_of_birth) },
      { label: fields.gender, value: coded("ec_personal_information", "gender", r.gender) },
      { label: fields.maritalStatus, value: coded("ec_personal_information", "marital_status", r.marital_status) },
    ],
  }));

  const jobHistoryRecords = (jobHistory ?? []).map((r) => {
    const org = jobOrganization(r);
    return {
      id: r.id as string,
      ...historyPeriod(r.start_date as string, r.end_date as string | null),
      eventReason: r.event_reason ? reasons.label(r.event_reason as string) : null,
      fields: [
        { label: fields.jobTitle, value: r.job_title ?? empty },
        { label: fields.position, value: rel(r.positions)?.title ?? empty },
        { label: fields.department, value: org.department ?? empty },
        { label: fields.classification, value: rel(r.job_classifications)?.title ?? empty },
        { label: fields.location, value: rel(r.locations)?.name ?? empty },
        { label: fields.businessUnit, value: org.businessUnit ?? empty },
        { label: fields.legalEntity, value: org.legalEntity ?? empty },
      ],
    };
  });
  const jobCurrentOrg = jobCurrent ? jobOrganization(jobCurrent) : null;

  const compHistoryRecords = (compHistory ?? []).map((r) => ({
    id: r.id as string,
    ...historyPeriod(r.start_date as string, r.end_date as string | null),
    eventReason: r.event_reason ? reasons.label(r.event_reason as string) : null,
    fields: [
      { label: fields.baseSalary, value: fmtMoney(r.base_salary, r.currency) },
      { label: fields.currency, value: coded("ec_compensation", "currency", r.currency ?? "MXN") },
      { label: fields.frequency, value: enumLabel("pay_frequency", r.frequency) },
      { label: fields.bonusTarget, value: r.bonus_target != null ? `${r.bonus_target}%` : empty },
    ],
  }));

  const initials = `${(employee.first_name as string)?.[0] ?? ""}${(employee.last_name as string)?.[0] ?? ""}`.toUpperCase();

  return (
    <div className="space-y-section">
      <div data-glass-strip className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="flex h-14 w-14 items-center justify-center rounded-full bg-accent-subtle text-lg font-bold text-accent-fg">
            {initials}
          </div>
          <div>
            <h1 className="text-2xl font-bold text-fg">
              {employee.first_name} {employee.last_name}
            </h1>
            <p className="mt-0.5 text-sm text-fg-muted">
              {/* D45: without the job record the header does not claim "Sin puesto"; the section shows the error. */}
              {!jobError && (
                <>
                  {jobCurrent?.job_title ?? messages.common.noJob} &middot;{" "}
                </>
              )}
              {rel(employee.departments)?.name ?? messages.common.noDepartment}
            </p>
          </div>
          <Badge enumName="EmployeeStatus" value={employee.status as string} className="ml-2 self-start" />
        </div>
        {adminView.allowed && <ActionMenu employeeId={id} today={today} />}
      </div>

      {/* D45: the labels could not be read; the fields show their stored codes. */}
      {picklists.error && <LoadError message={picklists.error} />}
      {reasons.error && <LoadError message={reasons.error} />}
      {pending.error && <LoadError message={pending.error} />}

      <section data-glass-card className="rounded-xl border border-line bg-surface p-card">
        <h2 className="mb-4 text-lg font-semibold text-fg">
          {t.personalInformation}
        </h2>
        <PendingNotice block={pending.blocks.get("ec_personal_information")} />
        {personalError ? (
          <LoadError message={personalError} />
        ) : personalCurrent ? (
          <>
            <dl className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-x-8 gap-y-4">
              <Field label={fields.firstName} value={personalCurrent.first_name} />
              <Field label={fields.lastName} value={personalCurrent.last_name} />
              <Field label={fields.email} value={employee.email as string} />
              <Field label={fields.phone} value={personalCurrent.phone ?? empty} />
              <Field label={fields.personalEmail} value={personalCurrent.personal_email ?? empty} />
              <Field label={fields.nationality} value={nationality(personalCurrent.nationality)} />
              <Field label={fields.birthDate} value={formatDateOnly(personalCurrent.date_of_birth)} />
              <Field label={fields.gender} value={coded("ec_personal_information", "gender", personalCurrent.gender)} />
              <Field label={fields.maritalStatus} value={coded("ec_personal_information", "marital_status", personalCurrent.marital_status)} />
              <Field label={fields.nationalId} value={personalCurrent.national_id ?? empty} />
              <Field label={fields.taxId} value={personalCurrent.tax_id ?? empty} />
              <Field label={fields.imss} value={personalCurrent.imss_number ?? empty} />
            </dl>
            {(personalCurrent.address_line1 || personalCurrent.city) && (
              <div className="mt-4 border-t border-line pt-4">
                <h3 className="mb-3 text-sm font-medium text-fg-muted">
                  {t.address}
                </h3>
                <dl className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-x-8 gap-y-4">
                  <Field label={fields.street} value={personalCurrent.address_line1 ?? empty} />
                  <Field label={fields.street2} value={personalCurrent.address_line2 ?? empty} />
                  <Field label={fields.city} value={personalCurrent.city ?? empty} />
                  <Field label={fields.state} value={personalCurrent.state ?? empty} />
                  <Field label={fields.postalCode} value={personalCurrent.postal_code ?? empty} />
                  <Field label={fields.country} value={coded("ec_personal_information", "country", personalCurrent.country)} />
                </dl>
              </div>
            )}
            {personalCurrent.emergency_contact_name && (
              <div className="mt-4 border-t border-line pt-4">
                <h3 className="mb-3 text-sm font-medium text-fg-muted">
                  {t.emergencyContact}
                </h3>
                <dl className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-x-8 gap-y-4">
                  <Field label={fields.firstName} value={personalCurrent.emergency_contact_name ?? empty} />
                  <Field label={fields.phone} value={personalCurrent.emergency_contact_phone ?? empty} />
                </dl>
              </div>
            )}
            <EmployeeHistory
              records={personalHistoryRecords}
              label={t.historyOf.personal}
            />
          </>
        ) : (
          <p className="text-sm text-fg-subtle">
            {t.noPersonalInformation}
          </p>
        )}
      </section>

      <section data-glass-card className="rounded-xl border border-line bg-surface p-card">
        <h2 className="mb-4 text-lg font-semibold text-fg">
          {t.jobInformation}
        </h2>
        <PendingNotice block={pending.blocks.get("ec_job_information")} />
        {jobError ? (
          <LoadError message={jobError} />
        ) : jobCurrent ? (
          <>
            <dl className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-x-8 gap-y-4">
              <Field label={fields.jobTitle} value={jobCurrent.job_title ?? empty} />
              <Field
                label={fields.position}
                value={
                  rel(jobCurrent.positions)
                    ? `${rel(jobCurrent.positions)!.title} (${rel(jobCurrent.positions)!.position_code})`
                    : empty
                }
              />
              <Field label={fields.department} value={jobCurrentOrg?.department ?? empty} />
              <Field label={fields.classification} value={rel(jobCurrent.job_classifications)?.title ?? empty} />
              <Field label={fields.manager} value={managerName} />
              <Field label={fields.location} value={rel(jobCurrent.locations)?.name ?? empty} />
              <Field label={fields.businessUnit} value={jobCurrentOrg?.businessUnit ?? empty} />
              <Field label={fields.legalEntity} value={jobCurrentOrg?.legalEntity ?? empty} />
              <Field label={fields.effectiveDate} value={formatDateOnly(jobCurrent.start_date)} />
              <Field label={fields.reason} value={reason(jobCurrent.event_reason)} />
            </dl>
            <EmployeeHistory
              records={jobHistoryRecords}
              label={t.historyOf.job}
            />
          </>
        ) : (
          <p className="text-sm text-fg-subtle">
            {t.noJobInformation}
          </p>
        )}
      </section>

      {canViewComp && (
        <section data-glass-card className="rounded-xl border border-line bg-surface p-card">
          <h2 className="mb-4 text-lg font-semibold text-fg">
            {t.compensation}
          </h2>
          <PendingNotice block={pending.blocks.get("ec_compensation")} />
          {compError ? (
            <LoadError message={compError} />
          ) : compCurrent ? (
            <>
              <dl className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-x-8 gap-y-4">
                <Field
                  label={fields.baseSalary}
                  value={fmtMoney(compCurrent.base_salary, compCurrent.currency)}
                />
                <Field label={fields.currency} value={coded("ec_compensation", "currency", compCurrent.currency ?? "MXN")} />
                <Field
                  label={fields.payFrequency}
                  value={enumLabel("pay_frequency", compCurrent.frequency)}
                />
                <Field
                  label={fields.bonusTarget}
                  value={compCurrent.bonus_target != null ? `${compCurrent.bonus_target}%` : empty}
                />
                <Field label={fields.payGroup} value={coded("ec_compensation", "pay_group", compCurrent.pay_group)} />
                <Field label={fields.effectiveDate} value={formatDateOnly(compCurrent.start_date)} />
                <Field label={fields.reason} value={reason(compCurrent.event_reason)} />
              </dl>
              <EmployeeHistory
                records={compHistoryRecords}
                label={t.historyOf.compensation}
              />
            </>
          ) : (
            <p className="text-sm text-fg-subtle">
              {t.noCompensation}
            </p>
          )}
        </section>
      )}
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

/**
 * D66 (PR 5h): «Pendiente de aprobación» on a block with a change that waits, as SuccessFactors
 * shows it: its effective date, never its values, and the link to its request only for the
 * request's participants (the database decides both).
 */
function PendingNotice({ block }: { block: PendingBlock | undefined }) {
  if (!block) return null;
  const p = messages.ecPending;
  return (
    <p className="-mt-2 mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-muted">
      <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium ${BADGE_TONES.warning.className}`}>{p.badge}</span>
      <span>{p.effectiveOn(block.effectiveDate)}</span>
      {block.requestId && (
        <Link
          href={`/inbox/${block.requestId}`}
          className="inline-flex min-h-11 items-center font-medium text-accent-fg underline underline-offset-4"
        >
          {p.viewRequest}
        </Link>
      )}
    </p>
  );
}
