import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ToolPageHeader } from "@/components/admin-center/tool-page-header";
import { LoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { formatInstant } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";

// D62: the most recent audit entries, the block the Admin Center page
// showed before it became a hub (the full report is PR 11's). The layout asks
// for AAL2 and admin_center.access; this page needs admin.view_audit_logs
// (view), as before.
const t = messages.adminCenter;
const tool = t.tools["audit-log"];

export const metadata: Metadata = { title: `${tool.name} · ${messages.app.name}` };

interface AuditRow {
  action: string;
  created_at: string;
  entity: string | null;
  entity_id: string | null;
  diff: Record<string, unknown> | null;
  details_json: Record<string, unknown> | null;
  actor_kind: string;
  user: { first_name: string; last_name: string }[] | { first_name: string; last_name: string } | null;
}

export default async function AuditLogPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const { allowed } = await can(user.id, "admin.view_audit_logs", "view");
  if (!allowed) notFound();

  const supabase = await createClient();
  const [{ timeZone }, auditRes] = await Promise.all([
    getTenantTimeZone(claims.tenantId),
    supabase
      .from("audit_logs")
      .select("action, created_at, entity, entity_id, diff, details_json, actor_kind, user:users(first_name, last_name)")
      .order("created_at", { ascending: false })
      .limit(5),
  ]);
  const auditError = await queryErrorMessage("admin_center.audit", auditRes.error);
  const auditEntries = (auditRes.data ?? []) as AuditRow[];

  return (
    <div className="mx-auto max-w-3xl space-y-section">
      <ToolPageHeader tool={tool} />
      <section aria-labelledby="audit-heading" data-glass-card className="rounded-xl border border-line bg-surface p-card">
        <h2 id="audit-heading" className="mb-4 text-lg font-semibold text-fg">
          {t.auditHeading}
        </h2>
        {auditError ? (
          <LoadError message={auditError} />
        ) : (
          <div className="space-y-3">
            {auditEntries.map((a, i) => {
              const usr = Array.isArray(a.user) ? a.user[0] : a.user;
              return (
                <div key={i} className="rounded-lg bg-surface-muted px-4 py-3">
                  {/* A long action code (NOTIFICATION_TEMPLATE_DRAFT_DISCARDED) wraps, and the date goes below it, at 360 px. */}
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <span className="inline-block rounded-full bg-accent-subtle px-2.5 py-0.5 text-xs font-medium text-accent-fg wrap-anywhere">
                      {a.action}
                    </span>
                    <span className="text-xs text-fg-subtle">{formatInstant(a.created_at, timeZone)}</span>
                  </div>
                  {/* PR 7i-2: an id with no space in it (the 64 characters of an import's hash) wraps too, at 360 px. */}
                  <p className="mt-1 text-sm text-fg-muted wrap-anywhere">
                    {a.actor_kind === "platform" ? t.platform : usr ? `${usr.first_name} ${usr.last_name}` : t.system}
                    {a.entity ? ` — ${a.entity}` : ""}
                    {a.entity_id ? ` (${a.entity_id})` : ""}
                    {a.details_json && typeof a.details_json === "object" && "description" in a.details_json
                      ? ` — ${String(a.details_json.description)}`
                      : ""}
                  </p>
                  {a.diff && Object.keys(a.diff).length > 0 && (
                    // tabIndex: a long change (the notices' defaults, D59 PR 4) scrolls, and a scrolling region must be reachable by keyboard.
                    <pre tabIndex={0} className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-all rounded-sm bg-surface px-2 py-1 text-xs text-fg-subtle">
                      {JSON.stringify(a.diff, null, 2)}
                    </pre>
                  )}
                </div>
              );
            })}
            {auditEntries.length === 0 && <p className="text-sm text-fg-subtle">{t.noAudit}</p>}
          </div>
        )}
      </section>
    </div>
  );
}
