import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import RateLimitSettings, { type RateLimitSetting } from "@/components/rate-limit-settings";
import { ToolPageHeader } from "@/components/admin-center/tool-page-header";
import { LoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { messages } from "@/lib/i18n/es-MX";
import { RATE_LIMITS } from "@/lib/rate-limit";
import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";

// D28 and D62: the tenant's write, API and CSV import (D65, PR 4c) limits, a tool of its own
// since the Admin Center became a hub. The layout asks for AAL2 and
// admin_center.access; this page needs admin.manage_config (edit), as before.
const t = messages.adminCenter;
const tool = t.tools["rate-limits"];

export const metadata: Metadata = { title: `${tool.name} · ${messages.app.name}` };

export default async function RateLimitsPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const { allowed } = await can(user.id, "admin.manage_config", "edit");
  if (!allowed) notFound();

  const supabase = await createClient();
  const limitsRes = await supabase.from("tenant_rate_limits").select("action, max_tokens, window_seconds");
  // D45: no defaults when the tenant's own values could not be read: the admin would save over them.
  const limitsError = await queryErrorMessage("admin_center.rate_limits", limitsRes.error);
  const rateLimits: RateLimitSetting[] = (
    [
      ["write", t.rateLimits.write],
      ["api", t.rateLimits.api],
      ["import", t.rateLimits.import],
    ] as const
  ).map(([action, label]) => {
    const own = (limitsRes.data ?? []).find((row) => row.action === action);
    return {
      action,
      label,
      maxTokens: own?.max_tokens ?? RATE_LIMITS[action].maxTokens,
      windowSeconds: own?.window_seconds ?? RATE_LIMITS[action].windowSeconds,
      isDefault: !own,
    };
  });

  return (
    <div className="mx-auto max-w-3xl space-y-section">
      <ToolPageHeader tool={tool} />
      <div data-glass-card className="rounded-xl border border-line bg-surface p-card">
        {limitsError ? <LoadError message={limitsError} /> : <RateLimitSettings settings={rateLimits} />}
      </div>
    </div>
  );
}
