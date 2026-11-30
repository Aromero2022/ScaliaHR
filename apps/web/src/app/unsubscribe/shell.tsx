import type { ReactNode } from "react";
import { ButtonLink } from "@/components/ui/button";
import { messages } from "@/lib/i18n/es-MX";

// D59 (PR 4): the frame of the unsubscribe pages, opened from an email
// without a session: the app's name, a heading and what follows.
export function UnsubscribeShell({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-12">
      <div className="w-full max-w-md space-y-6 rounded-xl border border-line bg-surface p-6 sm:p-8">
        <p className="text-sm font-semibold text-fg-muted">{messages.app.name}</p>
        <h1 className="text-2xl font-bold text-fg">{heading}</h1>
        {children}
      </div>
    </main>
  );
}

/** The same answer for any link that does not hold: forged, expired, used or another tenant's (D21). */
export function InvalidLink() {
  const t = messages.notifications.unsubscribe;
  return (
    <UnsubscribeShell heading={t.invalidHeading}>
      <p className="text-sm text-fg-muted">{t.invalidBody}</p>
      {/* Secondary: the views that render this have a primary of their own (D43). */}
      <ButtonLink href="/login" variant="secondary">
        {t.signIn}
      </ButtonLink>
    </UnsubscribeShell>
  );
}
