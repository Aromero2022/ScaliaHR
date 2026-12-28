import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ToolPageHeader } from "@/components/admin-center/tool-page-header";
import { LoginPolicyForm, type WithoutNumber } from "@/components/login-policy-form";
import { LoadError, PageLoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { loadLoginPolicy, readLoginPolicyCount } from "@/lib/auth/login-policy-admin";
import { can } from "@/lib/authz/can";
import { messages } from "@/lib/i18n/es-MX";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";

// D68 (Phase 11 PR 6b-3): «Contraseña e inicio de sesión», the tenant's
// password rules and who must use MFA. The middleware already asks for AAL2
// on every Admin Center path (mfa-policy.ts, AAL2_PATHS) and the Admin
// Center's layout for admin_center.access; this page is its own guard (D41):
// admin.manage_login_policy at view reads it, edit saves it and asks everyone
// to change their password. The row is read as prisma_app with the session's
// claims (the SELECT policy asks the key too). Every read spends a read token
// (limitRead, D28). For an editor the page also counts the active accounts
// without an employee number (PR 6c), which «Solo con su número de empleado»
// needs at 0; the function asks the key (edit) and AAL2 itself.
const tool = messages.adminCenter.tools["login-policy"];
const t = messages.loginPolicy;

export const metadata: Metadata = { title: `${tool.name} · ${messages.app.name}` };

export default async function LoginPolicyPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const [view, edit] = await Promise.all([
    can(user.id, "admin.manage_login_policy", "view"),
    can(user.id, "admin.manage_login_policy", "edit"),
  ]);
  if (!view.allowed && !edit.allowed) notFound();
  const limited = await limitRead();
  if (limited) return <PageLoadError title={tool.name} message={limited} />;

  const read = await loadLoginPolicy({
    userId: claims.userId,
    tenantId: claims.tenantId,
    ...(claims.aal === "aal2" ? { aal: "aal2" as const } : {}),
  });
  let withoutNumber: WithoutNumber | null = null;
  if (edit.allowed && read.error === null) {
    if (claims.aal !== "aal2") {
      withoutNumber = { error: t.errors.needsMfa };
    } else {
      const counted = await readLoginPolicyCount(
        { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" },
        "accounts_without_number",
      );
      withoutNumber = counted.success ? { count: counted.data.count } : { error: counted.error };
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-section">
      <ToolPageHeader tool={tool} />
      {!edit.allowed && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{t.viewOnly}</p>}
      {read.error !== null ? (
        <div data-glass-card className="rounded-xl border border-line bg-surface p-card">
          <LoadError message={read.error} />
        </div>
      ) : (
        <LoginPolicyForm settings={read.settings} canEdit={edit.allowed} withoutNumber={withoutNumber} />
      )}
    </div>
  );
}
