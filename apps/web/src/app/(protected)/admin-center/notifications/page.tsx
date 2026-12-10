import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PreferencesForm } from "@/components/notifications/preferences-form";
import { PageLoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { loadPreferences } from "@/lib/notifications/preferences";
import { requireAuth } from "@/lib/supabase/claims";
import { saveNotificationDefaults } from "../actions";

// D59 (PR 4): the company's default for each notice and channel, what a
// person gets until they choose. The Admin Center's layout already asks for
// AAL2; this page needs admin.manage_notifications (edit), the key D66's PR 5f
// split from admin.manage_config.
const t = messages.notifications;

export const metadata: Metadata = { title: `${t.companyHeading} · ${messages.app.name}` };

export default async function NotificationDefaultsPage() {
  await requireAuth();
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const { allowed } = await can(user.id, "admin.manage_notifications", "edit");
  if (!allowed) notFound();

  const { data, error } = await loadPreferences(user.id);
  if (error || !data) {
    return <PageLoadError title={t.companyHeading} message={await safeError("notifications.load_company", error, t.loadError)} />;
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <Link href="/admin-center" className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <span aria-hidden="true">←&nbsp;</span>
        {t.adminBack}
      </Link>
      <div>
        <h1 className="text-2xl font-bold text-fg">{t.companyHeading}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.companySubheading}</p>
      </div>
      <PreferencesForm target="company" company={data.company} save={saveNotificationDefaults} />
    </div>
  );
}
