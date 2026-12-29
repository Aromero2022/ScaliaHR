import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { PreferencesForm } from "@/components/notifications/preferences-form";
import { PageLoadError } from "@/components/ui/load-error";
import { BackIcon } from "@/components/ui/icons";
import { getCurrentUser } from "@/lib/auth/current-user";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { loadPreferences } from "@/lib/notifications/preferences";
import { requireAuth } from "@/lib/supabase/claims";
import { saveMyNotificationPreferences } from "./actions";

// D59 (PR 4): the person's notices, by event and channel. Their own setting,
// like their profile: no can(); RLS shows them only their rows and the
// company's defaults.
const t = messages.notifications;

export const metadata: Metadata = { title: `${t.heading} · ${messages.app.name}` };

export default async function NotificationPreferencesPage() {
  await requireAuth();
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const { data, error } = await loadPreferences(user.id);
  if (error || !data) {
    return <PageLoadError title={t.heading} message={await safeError("notifications.load_person", error, t.loadError)} />;
  }

  return (
    <div className="mx-auto max-w-3xl space-y-section">
      <Link href="/profile" data-glass-strip className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <BackIcon className="mr-1 h-3.5 w-3.5" />
        {t.back}
      </Link>
      <div data-glass-strip>
        <h1 className="text-2xl font-bold text-fg">{t.heading}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.subheading}</p>
      </div>
      <PreferencesForm target="person" company={data.company} initial={data.person} save={saveMyNotificationPreferences} />
    </div>
  );
}
