import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { isCriticalNotification, isNotificationEvent } from "@scaliahr/email/notification-events";
import { PLATFORM_TEMPLATES, TEMPLATE_LOCALES, type TemplateLocale } from "@scaliahr/email/notification-templates";
import TemplateEditor from "@/components/notifications/template-editor";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { messages } from "@/lib/i18n/es-MX";
import { loadTemplateEditor, type TemplateEditorRead } from "@/lib/notifications/templates-read";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";

// D66 (Phase 11, PR 5g): one notice's text in one locale: its published
// version and its draft. The event and the locale come from the URL and are
// checked against the closed lists (a 404 otherwise); the page is its own
// guard (D41), as the list: admin.manage_notifications at view or edit.
const t = messages.notificationTemplates;

export const metadata: Metadata = { title: `${t.heading} · ${messages.app.name}` };

function isTemplateLocale(value: string): value is TemplateLocale {
  return (TEMPLATE_LOCALES as readonly string[]).includes(value);
}

export default async function NotificationTemplatePage({ params }: { params: Promise<{ event: string; locale: string }> }) {
  const { event, locale } = await params;
  if (!isNotificationEvent(event) || !isTemplateLocale(locale)) notFound();
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const [view, edit] = await Promise.all([
    can(user.id, "admin.manage_notifications", "view"),
    can(user.id, "admin.manage_notifications", "edit"),
  ]);
  if (!view.allowed && !edit.allowed) notFound();
  const limited = await limitRead();
  const read: TemplateEditorRead = limited ? { published: null, draft: null, error: limited } : await loadTemplateEditor(event, locale);

  const eventName = messages.notifications.events[event].name;
  const language = t.localeNames[locale];

  return (
    <div className="mx-auto max-w-3xl space-y-section">
      <div data-glass-strip>
        <nav aria-label={messages.mdf.page.breadcrumb} className="flex flex-wrap items-center gap-2">
          <Link href="/admin-center" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {messages.adminCenter.heading}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <Link href="/admin-center/notifications" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {t.editor.breadcrumb}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <span aria-current="page" className="text-sm text-fg-muted">
            {eventName} · {language}
          </span>
        </nav>
        <h1 className="mt-2 text-2xl font-bold text-fg">{t.editor.heading(eventName, language)}</h1>
      </div>
      <TemplateEditor
        event={event}
        locale={locale}
        eventName={eventName}
        platform={PLATFORM_TEMPLATES[locale][event]}
        initial={read}
        canEdit={edit.allowed}
        critical={isCriticalNotification(event)}
      />
    </div>
  );
}
