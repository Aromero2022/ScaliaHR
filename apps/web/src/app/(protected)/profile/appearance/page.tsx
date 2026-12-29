import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { DisplayPreferencesForm } from "@/components/display-preferences-form";
import { PageLoadError } from "@/components/ui/load-error";
import { BackIcon } from "@/components/ui/icons";
import { getCurrentUser, getDisplayPreferences } from "@/lib/auth/current-user";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { requireAuth } from "@/lib/supabase/claims";
import { getPageTheme } from "@/lib/theme/page-theme";
import { saveMyDisplayPreferences } from "./actions";

// D18, D40 (PR 7h-1): how the person sees the app, in this company's account.
// Their own setting, like «Mis avisos» (D59): no can(); RLS shows them only
// their row.
const t = messages.appearance;

export const metadata: Metadata = { title: `${t.heading} · ${messages.app.name}` };

export default async function AppearancePage() {
  await requireAuth();
  const user = await getCurrentUser();
  if (!user) redirect("/login");

  const preferences = await getDisplayPreferences();
  if (!preferences) {
    const unread = new Error("the stored display preferences could not be used");
    return <PageLoadError title={t.heading} message={await safeError("preferences.load_display", unread, t.loadError)} />;
  }
  // Only Glass has something transparent to reduce; with another preset the stored choice is kept, and not shown.
  const { presetId } = await getPageTheme();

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
      <DisplayPreferencesForm initial={preferences} showTransparency={presetId === "glass"} save={saveMyDisplayPreferences} />
    </div>
  );
}
