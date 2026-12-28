import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";
import { getModuleFlags } from "@/lib/tenant/get-module-flags";
import { isModuleRouteBlocked } from "@/lib/tenant/module-guards";
import { redirect } from "next/navigation";
import SearchInput from "@/components/search-input";
import AccessDenied from "@/components/access-denied";
import { can } from "@/lib/authz/can";
import { Suspense, type ReactNode } from "react";
import { safeError } from "@/lib/errors/safe-error";
import { ilikeAnyOf } from "@/lib/postgrest/filters";
import { EmployeeListParams } from "@/lib/validations/employees";
import { getCurrentUser } from "@/lib/auth/current-user";
import { PageLoadError } from "@/components/ui/load-error";
import { BackIcon, ForwardIcon } from "@/components/ui/icons";
import { messages } from "@/lib/i18n/es-MX";
import { EmployeesTable, type EmployeeListRow } from "./employees-table";

const t = messages.employees;

const PAGE_SIZE = 20;

export default async function EmployeesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { q: search, page, person } = EmployeeListParams.parse(await searchParams);
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/dashboard");

  const flags = await getModuleFlags(claims.tenantId);
  if (isModuleRouteBlocked("/employees", flags)) redirect("/dashboard");

  const supabase = await createClient();
  const bizUser = await getCurrentUser();

  if (!bizUser) redirect("/login");

  const { allowed } = await can(bizUser.id, "ec.view_org_chart", "view");
  if (!allowed) return <AccessDenied />;

  const from = (page - 1) * PAGE_SIZE;
  const to = from + PAGE_SIZE - 1;

  let query = supabase
    .from("users")
    .select(
      "id, first_name, last_name, email, employee_id, status, positions(title)",
      { count: "exact" }
    )
    .eq("status", "ACTIVE")
    .is("deleted_at", null)
    // D59 (PR 7): a total order. By last name alone, two people with the same one at the page's edge came in either
    // order on each read, so one showed on both pages and the other on none (table.spec.ts, ?page=2).
    .order("last_name", { ascending: true })
    .order("first_name", { ascending: true })
    .order("id", { ascending: true })
    .range(from, to);

  // 9c PR 6c: ⌘K opens the list on one person by id, inside the caller's tenant (RLS too);
  // the search does not apply then. An invalid id (null) is an empty id list: no one.
  if (person !== undefined) {
    query = query.in("id", person ? [person] : []).eq("tenant_id", bizUser.tenant_id);
  } else if (search) {
    query = query.or(ilikeAnyOf(["first_name", "last_name", "email", "employee_id"], search));
  }

  const { data: employees, count, error: queryError } = await query;

  if (queryError) {
    return <PageLoadError title={t.heading} message={await safeError("employees.list", queryError, t.loadError)} />;
  }

  // D47: job records are no longer readable by the whole tenant; the current
  // title and department of the listed people come from directory_entries(),
  // which only answers those columns and only with ec.view_org_chart.
  const { data: directory, error: directoryError } = await supabase.rpc("directory_entries", {
    p_user_ids: (employees ?? []).map((emp) => emp.id as string),
  });
  if (directoryError) {
    return <PageLoadError title={t.heading} message={await safeError("employees.directory", directoryError, t.loadError)} />;
  }
  type DirectoryEntry = { user_id: string; job_title: string | null; department_name: string | null };
  const directoryById = new Map<string, DirectoryEntry>(
    ((directory ?? []) as DirectoryEntry[]).map((entry) => [entry.user_id, entry]),
  );

  const total = count ?? 0;
  const totalPages = Math.ceil(total / PAGE_SIZE);

  const isAdmin = (await can(bizUser.id, "ec.manage_employees", "view")).allowed;

  let viewableIds: Set<string> | null = null;
  if (!isAdmin) {
    const ids = new Set<string>();
    ids.add(bizUser.id);

    const { data: reports, error: reportsError } = await supabase
      .from("ec_job_information")
      .select("user_id")
      .eq("manager_id", bizUser.id)
      .is("end_date", null);

    // D45: without the direct reports the list cannot tell which rows open a
    // profile; it shows the list's error instead of rows that do not open.
    if (reportsError) {
      return <PageLoadError title={t.heading} message={await safeError("employees.reports", reportsError, t.loadError)} />;
    }
    for (const r of reports) ids.add(r.user_id as string);

    viewableIds = ids;
  }

  const rows: EmployeeListRow[] = (employees ?? []).map((emp) => {
    const pos = Array.isArray(emp.positions)
      ? emp.positions[0]
      : emp.positions;
    const entry = directoryById.get(emp.id as string);

    return {
      id: emp.id as string,
      firstName: emp.first_name as string,
      lastName: emp.last_name as string,
      email: emp.email as string,
      employeeId: emp.employee_id as string | null,
      status: emp.status as string,
      job: entry?.job_title ?? (pos as { title: string } | null)?.title ?? null,
      department: entry?.department_name ?? null,
      canView: viewableIds === null || viewableIds.has(emp.id as string),
    };
  });

  const showingFrom = total === 0 ? 0 : from + 1;
  const showingTo = Math.min(from + PAGE_SIZE, total);

  return (
    <div className="space-y-section">
      <div data-glass-strip className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold text-fg">{t.heading}</h1>
          <p className="mt-1 text-sm text-fg-muted">
            {t.subheading}
          </p>
        </div>
        <Suspense>
          <SearchInput label={t.searchLabel} placeholder={t.searchPlaceholder} />
        </Suspense>
      </div>
      {/* Phase 11, PR 0 (WCAG 4.1.3): how many results the list has. A search goes through the client router, so this
          element stays and only its text changes, in the same commit as the table: a reader says it once, after the
          table changed. The full load of the first visit is not announced. One string, so one text node changes. */}
      <p role="status" className="sr-only">
        {t.results(total, person !== undefined ? "" : search)}
      </p>

      {person !== undefined && (
        <p data-glass-strip className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-muted">
          <span>{t.filteredByPerson}</span>
          {/* D59 (PR 7): a full load, as the pagination below: the same route with another query. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a full load on purpose: see above. */}
          <a href="/employees" className="inline-flex min-h-11 items-center font-medium text-accent-fg underline-offset-4 hover:underline">
            {t.clearPersonFilter}
          </a>
        </p>
      )}

      <div data-glass-card className="overflow-hidden rounded-xl border border-line bg-surface">
        <EmployeesTable
          rows={rows}
          empty={person !== undefined ? t.personNotFound : search ? t.noResultsFor(search) : t.none}
        />

        {total > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2 md:px-card">
            <p className="text-xs text-fg-subtle">
              {t.showing(showingFrom, showingTo, total)}
            </p>
            <div className="flex gap-2">
              {page > 1 ? (
                <PaginationLink
                  page={page - 1}
                  search={search}
                >
                  <PreviousPage />
                </PaginationLink>
              ) : (
                <span className="inline-flex min-h-11 items-center rounded-lg px-3 text-xs text-fg-subtle">
                  <PreviousPage />
                </span>
              )}
              <span className="rounded-lg px-3 py-1.5 text-xs text-fg-muted">
                {page} / {totalPages}
              </span>
              {page < totalPages ? (
                <PaginationLink
                  page={page + 1}
                  search={search}
                >
                  <NextPage />
                </PaginationLink>
              ) : (
                <span className="inline-flex min-h-11 items-center rounded-lg px-3 text-xs text-fg-subtle">
                  <NextPage />
                </span>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function PreviousPage() {
  return (
    <>
      <BackIcon className="mr-1 h-3 w-3" />
      {t.previous}
    </>
  );
}

function NextPage() {
  return (
    <>
      {t.next}
      <ForwardIcon className="ml-1 h-3 w-3" />
    </>
  );
}

function PaginationLink({
  page,
  search,
  children,
}: {
  page: number;
  search: string;
  children: ReactNode;
}) {
  const params = new URLSearchParams();
  if (search) params.set("q", search);
  if (page > 1) params.set("page", String(page));
  const href = `/employees${params.toString() ? `?${params.toString()}` : ""}`;

  // D59 (PR 7): a full load, not the client router. Next 15.5's router, going to this same route with another query,
  // sometimes never commits (on main: «Siguiente →» 5 of 10; PR 6b's «Quitar filtro» in the inbox the same way).
  return (
    <a
      href={href}
      className="inline-flex min-h-11 items-center rounded-lg border border-control px-3 text-xs text-fg-muted transition hover:border-accent hover:text-fg"
    >
      {children}
    </a>
  );
}
