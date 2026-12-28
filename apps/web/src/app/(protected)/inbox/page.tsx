import { redirect } from "next/navigation";
import { requireAuth } from "@/lib/supabase/claims";
import { getCurrentUser } from "@/lib/auth/current-user";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { formatInstant } from "@/lib/format/dates";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { INBOX_LIMIT, loadInbox } from "@/lib/workflows/inbox";
import { knownRequestType } from "@/lib/workflows/take-action";
import { InboxListParams } from "@/lib/validations/inbox";
import { PageLoadError } from "@/components/ui/load-error";
import { InboxTable } from "./inbox-table";

const t = messages.inbox;

// WCAG 2.4.2: each page has its own title.
export const metadata = { title: `${t.heading} · ${messages.app.name}` };

// D59 (PR 3): «Mis pendientes». Everyone may have pending requests, so no RBP
// key guards the page: RLS decides which requests each person reads, and the
// engine whether a step is theirs. PR 6b: `?type=` (validated with zod) shows
// one request type, from a group of the Home's «Tomar acción».
export default async function InboxPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { type } = InboxListParams.parse(await searchParams);
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/dashboard");
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const inbox = await loadInbox(user.id);
  // D45: a failed read is the page's error, never the empty "nothing pending".
  if (inbox.failure) {
    return <PageLoadError title={t.heading} message={await safeError(inbox.failure.event, inbox.failure.error, t.loadError)} />;
  }

  // D42: moments in the tenant's zone, formatted here (the server).
  const { timeZone } = await getTenantTimeZone(claims.tenantId);
  const all = inbox.data.rows.map((row) => ({
    id: row.id,
    title: row.title,
    subjectName: row.subjectName,
    status: row.status,
    role: row.role,
    objectType: row.objectType,
    updatedLabel: formatInstant(row.updatedAt, timeZone),
  }));
  // A filter that is not a valid type (null) matches nothing, never the whole list.
  const rows = type === undefined ? all : all.filter((row) => row.objectType === type);
  // The filter has three states: none (undefined), not a valid type (null) and a type; each branch below names its own.
  const filterNote =
    type === undefined ? null : type === null ? t.typeInvalid : t.filteredByType(knownRequestType(type)?.label ?? rows[0]?.title ?? type);

  return (
    <div className="space-y-section">
      <div data-glass-strip>
        <h1 className="text-2xl font-bold text-fg">{t.heading}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.subheading}</p>
        {inbox.data.truncated && <p className="mt-2 text-sm text-fg-muted">{t.truncated(INBOX_LIMIT)}</p>}
      </div>

      {filterNote !== null && (
        <p data-glass-strip className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-muted">
          <span className="wrap-anywhere">{filterNote}</span>
          {/* A full load, not the client router: from /inbox?… back to /inbox, with rows on the page, Next 15.5's router applies
              the server's patch and still never commits (reproduced on main from the menu; D59, PR 6b, observation for PR 7). */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a full load on purpose: see above. */}
          <a href="/inbox" className="inline-flex min-h-11 items-center font-medium text-accent-fg underline underline-offset-4">
            {t.clearTypeFilter}
          </a>
        </p>
      )}

      <div data-glass-card className="overflow-hidden rounded-xl border border-line bg-surface">
        {/* D59 (PR 7): a client table, so an action from ⌘K on this page shows in its rows (inbox-table.tsx). */}
        <InboxTable
          caption={filterNote === null ? t.caption : `${t.caption} · ${filterNote}`}
          rows={rows.map(({ objectType: _type, ...row }) => row)}
          // Past INBOX_LIMIT the list holds the most recent only: an empty filtered list then says so, never that none exist.
          empty={type === undefined ? t.none : type !== null && inbox.data.truncated ? t.noneOfTypeRecent : t.noneOfType}
        />
      </div>
    </div>
  );
}
