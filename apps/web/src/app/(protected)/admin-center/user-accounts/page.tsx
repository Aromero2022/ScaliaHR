import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ToolPageHeader } from "@/components/admin-center/tool-page-header";
import { ResetLinkForm } from "@/components/reset-link-form";
import { TemporaryPasswordForm } from "@/components/temporary-password-form";
import { MfaResetForm } from "@/components/mfa-reset-form";
import { LoadError, PageLoadError } from "@/components/ui/load-error";
import { UserAccountsList, type LockedAccountView } from "@/components/user-accounts-list";
import { getCurrentUser } from "@/lib/auth/current-user";
import { loadRecentResetLinks } from "@/lib/auth/reset-link-admin";
import { loadLockedAccounts, type LockedAccount } from "@/lib/auth/user-accounts-admin";
import { can } from "@/lib/authz/can";
import { formatInstant } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";
import { getTenantTimeZone } from "@/lib/tenant/get-tenant-time-zone";

// D68 (Phase 11 PR 6d-1, item 7b): «Cuentas de usuario», the accounts locked
// after failed sign-ins. The middleware already asks for AAL2 on every Admin
// Center path and the layout for admin_center.access; this page is its own
// guard (D41): admin.manage_user_accounts at view lists the locks, edit
// unlocks them. The list is read as prisma_app with the session's claims
// (locked_accounts() asks the key and AAL2 again), with a read token
// (limitRead, D28). Times are shown in the tenant's time zone.
// D68 (PR 6e-1): admin.reset_user_access opens the page too, for its own
// section «Contraseña temporal» (edit creates one); each section shows only
// with its own key, and neither key gives a 404.
// D68 (PR 6e-2): the same key's «Enlace de restablecimiento», for a person
// with an address of their own (edit asks for one), with the requests of the
// last 24 hours and their status (view reads them; reset_links_recent() asks
// the key and AAL2 again).
// D68 (PR 6e-3): the same key's «Restablecer MFA» (edit removes a person's
// factors; view shows the section without the form).
const tool = messages.adminCenter.tools["user-accounts"];
const t = messages.userAccounts;

export const metadata: Metadata = { title: `${tool.name} · ${messages.app.name}` };

function toView(account: LockedAccount, timeZone: string): LockedAccountView {
  const lockedUntil =
    account.accountLockedUntil !== null
      ? t.wholeAccount(formatInstant(account.accountLockedUntil, timeZone))
      : t.addresses(formatInstant(account.addressLockedUntil, timeZone), account.lockedAddresses);
  return {
    userId: account.userId,
    name: `${account.firstName} ${account.lastName}`.trim(),
    employeeId: account.employeeId,
    lockedUntil,
  };
}

export default async function UserAccountsPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const [view, edit, resetView, resetEdit] = await Promise.all([
    can(user.id, "admin.manage_user_accounts", "view"),
    can(user.id, "admin.manage_user_accounts", "edit"),
    can(user.id, "admin.reset_user_access", "view"),
    can(user.id, "admin.reset_user_access", "edit"),
  ]);
  const locks = view.allowed || edit.allowed;
  const reset = resetView.allowed || resetEdit.allowed;
  if (!locks && !reset) notFound();
  const limited = await limitRead();
  if (limited) return <PageLoadError title={tool.name} message={limited} />;

  const scope = { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" as const };
  const zone = getTenantTimeZone(claims.tenantId);
  const [read, recentLinks, { timeZone }] = await Promise.all([
    !locks
      ? Promise.resolve(null)
      : claims.aal === "aal2"
        ? loadLockedAccounts(scope)
        : Promise.resolve({ accounts: null, error: t.errors.needsMfa }),
    !reset
      ? Promise.resolve(null)
      : claims.aal === "aal2"
        ? zone.then(({ timeZone: tz }) => loadRecentResetLinks(scope, tz))
        : Promise.resolve({ links: null, error: messages.resetLink.errors.needsMfa }),
    zone,
  ]);

  return (
    <div className="mx-auto max-w-4xl space-y-section">
      <ToolPageHeader tool={tool} />
      {locks && !edit.allowed && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{t.viewOnly}</p>}
      {read === null ? null : read.error !== null ? (
        <div data-glass-card className="rounded-xl border border-line bg-surface p-card">
          <LoadError message={read.error} />
        </div>
      ) : (
        <UserAccountsList accounts={read.accounts.map((account) => toView(account, timeZone))} canEdit={edit.allowed} />
      )}
      {reset && <TemporaryPasswordForm canEdit={resetEdit.allowed} />}
      {recentLinks && <ResetLinkForm canEdit={resetEdit.allowed} recent={recentLinks} />}
      {reset && <MfaResetForm canEdit={resetEdit.allowed} />}
    </div>
  );
}
