import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";
import { notFound, redirect } from "next/navigation";
import { can } from "@/lib/authz/can";
import { z } from "zod";
import ArcoPanel from "./arco-panel";
import { calendarDateIn } from "@/lib/format/dates";
import { ARCO_COLUMNS, arcoRow } from "@/lib/arco/rows";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { getCurrentUser } from "@/lib/auth/current-user";
import { PageLoadError } from "@/components/ui/load-error";
import { BackIcon, ForwardIcon } from "@/components/ui/icons";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { ToolPageHeader } from "@/components/admin-center/tool-page-header";

// D62: an Admin Center tool, with the way back to the hub and its name from the registry.
const tool = messages.adminCenter.tools.arco;

export const metadata: Metadata = { title: `${tool.name} · ${messages.app.name}` };

// D38: the request list is paged; the subject is searched, not listed.
const ARCO_PAGE_SIZE = 20;
const Params = z.object({ page: z.coerce.number().int().min(1).max(10_000).catch(1) });

export default async function ArcoPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { page } = Params.parse(await searchParams);
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");

  const currentUser = await getCurrentUser();
  if (!currentUser) redirect("/login");

  const { allowed } = await can(currentUser.id, "arco.manage", "view");
  // D62: without the permission the tool answers 404, like every Admin Center tool, so its existence is not told.
  if (!allowed) notFound();

  const supabase = await createClient();
  const { data: requests, count, error } = await supabase
    .from("arco_requests")
    .select(ARCO_COLUMNS, { count: "exact" })
    .order("created_at", { ascending: false })
    .range((page - 1) * ARCO_PAGE_SIZE, page * ARCO_PAGE_SIZE - 1);
  // D45: the request list is the page; if it cannot be read, nothing else is shown.
  if (error) {
    return <PageLoadError title="Derechos ARCO" message={await safeError("arco.requests", error, messages.common.pageLoadError)} />;
  }
  const pages = Math.max(1, Math.ceil((count ?? 0) / ARCO_PAGE_SIZE));

  // D42: due_date is a calendar date; created_at and completed_at are moments in the tenant's zone.
  // A request is overdue once its due date has passed in that zone.
  const { timeZone } = await getTenantTimeZone(claims.tenantId);
  const today = calendarDateIn(timeZone);
  const rows = (requests ?? []).map((r) => arcoRow(r, timeZone, today));

  return (
    <div className="space-y-section">
      <ToolPageHeader tool={tool} />
      <ArcoPanel requests={rows} />
      {/* D59 (PR 7): the pages are full loads, not the client router: going to this same route with another query,
          Next 15.5's router sometimes never commits (on main, /employees' «Siguiente →» 5 of 10). */}
      {pages > 1 && (
        <div data-glass-strip className="flex items-center justify-between text-sm text-fg-muted">
          {page > 1 ? <a href={`/admin-center/arco?page=${page - 1}`} className="inline-flex items-center hover:text-fg"><BackIcon className="mr-1 h-3.5 w-3.5" />Anteriores</a> : <span />}
          <span>
            {page} / {pages}
          </span>
          {page < pages ? <a href={`/admin-center/arco?page=${page + 1}`} className="inline-flex items-center hover:text-fg">Siguientes<ForwardIcon className="ml-1 h-3.5 w-3.5" /></a> : <span />}
        </div>
      )}
    </div>
  );
}
