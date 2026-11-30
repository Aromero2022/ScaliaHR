import type { Metadata } from "next";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { readUnsubscribeLink } from "@/lib/notifications/unsubscribe";
import { InvalidLink, UnsubscribeShell } from "./shell";
import UnsubscribeForm from "./unsubscribe-form";

// D59 (PR 4): an email's unsubscribe link lands here. Opening it changes
// nothing (mail scanners and link previews open links too): the page only
// checks the link and asks to confirm, and the confirmation does the write.
const t = messages.notifications.unsubscribe;

export const metadata: Metadata = { title: `${t.title} · ${messages.app.name}` };

export default async function UnsubscribePage({ searchParams }: { searchParams: Promise<{ t?: string | string[] }> }) {
  const { t: token } = await searchParams;
  let link;
  try {
    link = readUnsubscribeLink(token);
  } catch (error) {
    return (
      <UnsubscribeShell heading={t.heading}>
        <p role="alert" className="text-sm text-danger-fg">
          {await safeError("unsubscribe.read", error, t.failed)}
        </p>
      </UnsubscribeShell>
    );
  }
  if (!link || typeof token !== "string") return <InvalidLink />;
  return (
    <UnsubscribeShell heading={t.heading}>
      <p className="text-sm text-fg-muted">{t.body(messages.notifications.events[link.eventType].name)}</p>
      <UnsubscribeForm token={token} />
    </UnsubscribeShell>
  );
}
