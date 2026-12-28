import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ToolPageHeader } from "@/components/admin-center/tool-page-header";
import { CompanySettingsForm } from "@/components/company-settings-form";
import { LoadError, PageLoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { messages } from "@/lib/i18n/es-MX";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";
import { companyTimeZones } from "@/lib/tenant/company-settings";
import { loadCompanySettings } from "@/lib/tenant/company-settings-read";

// D68 (Phase 11, PR 6a): «Configuración de la empresa», the tenant's time zone
// and language. The Admin Center's layout already asks for AAL2 and
// admin_center.access; this page is its own guard (D41):
// admin.manage_company_settings at view reads it, edit saves it. Every read
// spends a read token (limitRead, D28).
const tool = messages.adminCenter.tools["company-settings"];
const t = messages.companySettings;

export const metadata: Metadata = { title: `${tool.name} · ${messages.app.name}` };

export default async function CompanySettingsPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const [view, edit] = await Promise.all([
    can(user.id, "admin.manage_company_settings", "view"),
    can(user.id, "admin.manage_company_settings", "edit"),
  ]);
  if (!view.allowed && !edit.allowed) notFound();
  const limited = await limitRead();
  if (limited) return <PageLoadError title={tool.name} message={limited} />;

  const read = await loadCompanySettings();

  return (
    <div className="mx-auto max-w-3xl space-y-section">
      <ToolPageHeader tool={tool} />
      {!edit.allowed && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{t.viewOnly}</p>}
      <div data-glass-card className="rounded-xl border border-line bg-surface p-card">
        {read.error !== null ? (
          <LoadError message={read.error} />
        ) : (
          // The list of zones goes to the browser only for a form that can change them.
          <CompanySettingsForm settings={read.settings} zones={edit.allowed ? companyTimeZones() : []} canEdit={edit.allowed} />
        )}
      </div>
    </div>
  );
}
