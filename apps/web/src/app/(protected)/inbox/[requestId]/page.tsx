import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { requireAuth } from "@/lib/supabase/claims";
import { getCurrentUser } from "@/lib/auth/current-user";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { formatInstant } from "@/lib/format/dates";
import { safeError } from "@/lib/errors/safe-error";
import { enumLabel, messages } from "@/lib/i18n/es-MX";
import { loadRequest } from "@/lib/workflows/inbox";
import { Badge } from "@/components/ui/badge";
import { PageLoadError } from "@/components/ui/load-error";
import RequestActions from "./request-actions";

const t = messages.inbox;

// WCAG 2.4.2: each page has its own title.
export const metadata = { title: `${t.detailTitle} · ${t.heading} · ${messages.app.name}` };

// D46: the id is a guid; anything else is a page that does not exist.
const Params = z.object({ requestId: z.guid() });

// D59 (PR 3): one request, its log and what the person may do on it. A
// request RLS does not show them (missing, or not theirs) is the same 404.
export default async function InboxRequestPage({ params }: { params: Promise<{ requestId: string }> }) {
  const parsed = Params.safeParse(await params);
  if (!parsed.success) notFound();
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/dashboard");
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const read = await loadRequest(user.id, parsed.data.requestId);
  if (read.failure) {
    return <PageLoadError title={t.heading} message={await safeError(read.failure.event, read.failure.error, messages.common.pageLoadError)} />;
  }
  const request = read.data;
  if (!request) notFound();

  const { timeZone } = await getTenantTimeZone(claims.tenantId);
  const d = t.detail;

  return (
    <div className="space-y-6">
      <Link href="/inbox" className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <span aria-hidden="true">←&nbsp;</span>
        {t.back}
      </Link>

      <div className="rounded-xl border border-line bg-surface p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-2xl font-bold text-fg">{request.title}</h1>
            <p className="mt-1 text-sm text-fg-muted">{t.about(request.subjectName)}</p>
          </div>
          <Badge enumName="workflow_request_status" value={request.status} />
        </div>
        <dl className="mt-6 grid grid-cols-1 gap-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-fg-subtle">{d.subject}</dt>
            <dd className="mt-1 text-fg">{request.subjectName}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{d.initiator}</dt>
            <dd className="mt-1 text-fg">{request.initiatorName}</dd>
          </div>
          <div>
            <dt className="text-fg-subtle">{d.started}</dt>
            <dd className="mt-1 text-fg">{formatInstant(request.createdAt, timeZone)}</dd>
          </div>
        </dl>
      </div>

      <section aria-labelledby="request-actions" className="rounded-xl border border-line bg-surface p-6">
        {/* tabIndex -1: after an action the dialog's opener may be gone; the focus lands here (request-actions.tsx). */}
        <h2 id="request-actions" tabIndex={-1} className="text-lg font-semibold text-fg focus:outline-none">{d.actionsHeading}</h2>
        {/* Always mounted, also with no action left: after an action it puts the focus back on this section. */}
        <RequestActions requestId={request.id} actions={request.actions} />
      </section>

      <section aria-labelledby="request-log" className="rounded-xl border border-line bg-surface p-6">
        <h2 id="request-log" className="text-lg font-semibold text-fg">{d.log}</h2>
        {request.ccOnly ? (
          <p className="mt-2 text-sm text-fg-muted">{d.ccNote}</p>
        ) : request.log.length === 0 ? (
          <p className="mt-2 text-sm text-fg-muted">{d.logEmpty}</p>
        ) : (
          // role="list": Safari drops the list semantics of a list without markers.
          <ol role="list" className="mt-4 space-y-4">
            {request.log.map((entry) => (
              <li key={entry.id} className="border-l-2 border-line pl-4">
                <p className="text-sm text-fg">
                  <span className="font-medium">{entry.actorName}</span>
                  {" · "}
                  {enumLabel("workflow_action_type", entry.action)}
                  {entry.delegateName ? ` · ${d.delegatedTo(entry.delegateName)}` : null}
                </p>
                <p className="text-xs text-fg-subtle">
                  <time dateTime={entry.createdAt}>{formatInstant(entry.createdAt, timeZone)}</time>
                </p>
                {entry.comment ? (
                  <p className="mt-1 whitespace-pre-line break-words text-sm text-fg-muted">
                    <span className="sr-only">{d.commentLabel} </span>
                    {entry.comment}
                  </p>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
