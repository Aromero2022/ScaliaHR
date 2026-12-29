import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { requireAuth } from "@/lib/supabase/claims";
import { getCurrentUser } from "@/lib/auth/current-user";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { loadRequest, requestView } from "@/lib/workflows/inbox";
import { PageLoadError } from "@/components/ui/load-error";
import { BackIcon } from "@/components/ui/icons";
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

  // D59 (PR 7): the request, its actions and its log render on the client from this view, which an action
  // replaces with the one it answers with (actOnRequest revalidates no path); key: another request starts afresh.
  return (
    <div className="space-y-section">
      <Link href="/inbox" data-glass-strip className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <BackIcon className="mr-1 h-3.5 w-3.5" />
        {t.back}
      </Link>
      <RequestActions key={request.id} initial={requestView(request, timeZone)} />
    </div>
  );
}
