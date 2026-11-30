import type { Metadata } from "next";
import { z } from "zod";
import { isCriticalNotification, NOTIFICATION_EVENTS } from "@scaliahr/email/notification-events";
import { ButtonLink } from "@/components/ui/button";
import { messages } from "@/lib/i18n/es-MX";
import { InvalidLink, UnsubscribeShell } from "../shell";

// D59 (PR 4): where confirming an unsubscribe link lands. Display only: the
// action sends `?e=` with the event it turned off, and no event when the link
// did not hold. The URL proves nothing (anyone can type it); the write and
// its audit entry are the record.
const t = messages.notifications.unsubscribe;
const Event = z.enum(NOTIFICATION_EVENTS);
type Props = { searchParams: Promise<{ e?: string | string[] }> };

async function turnedOff(searchParams: Props["searchParams"]) {
  const event = Event.safeParse((await searchParams).e);
  return event.success && !isCriticalNotification(event.data) ? event.data : null;
}

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const heading = (await turnedOff(searchParams)) ? t.doneHeading : t.invalidHeading;
  return { title: `${heading} · ${messages.app.name}`, robots: { index: false, follow: false } };
}

export default async function UnsubscribeDonePage({ searchParams }: Props) {
  const event = await turnedOff(searchParams);
  if (!event) return <InvalidLink />;
  return (
    <UnsubscribeShell heading={t.doneHeading}>
      <p className="text-sm text-fg-muted">{t.doneBody(messages.notifications.events[event].name)}</p>
      {/* No prefetch: without a session the protected page answers with a redirect to the login. */}
      <ButtonLink href="/profile/notifications" prefetch={false}>
        {messages.notifications.profileLink}
      </ButtonLink>
    </UnsubscribeShell>
  );
}
