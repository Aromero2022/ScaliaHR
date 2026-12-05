import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ToolPageHeader } from "@/components/admin-center/tool-page-header";
import { LoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";

// D61 (PR 1): the tenant's system configurations, the list the Admin Center
// page showed before it became a hub. The layout asks for AAL2 and
// admin_center.access; this page needs admin.manage_config (edit), as before.
const t = messages.adminCenter;
const tool = t.tools["system-configuration"];

export const metadata: Metadata = { title: `${tool.name} · ${messages.app.name}` };

interface ConfigRow {
  key: string;
  value_json: unknown;
}

export default async function SystemConfigurationPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const { allowed } = await can(user.id, "admin.manage_config", "edit");
  if (!allowed) notFound();

  const supabase = await createClient();
  const configsRes = await supabase.from("system_configurations").select("key, value_json").order("key");
  const configError = await queryErrorMessage("admin_center.config", configsRes.error);
  const configs = (configsRes.data ?? []) as ConfigRow[];

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <ToolPageHeader tool={tool} />
      <div className="rounded-xl border border-line bg-surface p-6">
        {configError ? (
          <LoadError message={configError} />
        ) : configs.length === 0 ? (
          <p className="text-sm text-fg-subtle">{t.noConfig}</p>
        ) : (
          <dl className="space-y-3">
            {configs.map((c) => (
              <div
                key={c.key}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-lg bg-surface-muted px-4 py-3"
              >
                <dt className="text-sm font-medium text-fg-muted">{c.key}</dt>
                <dd className="min-w-0 break-all text-sm text-fg-muted">
                  {typeof c.value_json === "string" ? c.value_json : JSON.stringify(c.value_json)}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </div>
    </div>
  );
}
