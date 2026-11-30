import type { Metadata } from "next";
import { z } from "zod";
import { isCriticalNotification, NOTIFICATION_EVENTS } from "@scaliahr/email/notification-events";
import { ButtonLink } from "@/components/ui/button";
import { messages } from "@/lib/i18n/es-MX";
import { InvalidLink, UnsubscribeShell } from "../shell";

// D59 (PR 4): the result of confirming an unsubscribe link. The event names
// the notice that was turned off; without one, the link did not hold.
const t = messages.notifications.unsubscribe;
const Event = z.enum(NOTIFICATION_EVENTS);

export const metadata: Metadata = { title: `${t.title} · ${messages.app.name}` };

export default async function UnsubscribeDonePage({ searchParams }: { searchParams: Promise<{ e?: string | string[] }> }) {
  const event = Event.safeParse((await searchParams).e);
  if (!event.success || isCriticalNotification(event.data)) return <InvalidLink />;
  return (
    <UnsubscribeShell heading={t.doneHeading}>
      <p className="text-sm text-fg-muted">{t.doneBody(messages.notifications.events[event.data].name)}</p>
      {/* No prefetch: without a session the protected page answers with a redirect to the login. */}
      <ButtonLink href="/profile/notifications" prefetch={false}>
        {messages.notifications.profileLink}
      </ButtonLink>
    </UnsubscribeShell>
  );
}
