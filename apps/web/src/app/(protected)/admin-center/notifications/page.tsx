import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { isCriticalNotification, NOTIFICATION_CHANNELS, NOTIFICATION_EVENTS, type NotificationEvent } from "@scaliahr/email/notification-events";
import { TEMPLATE_LOCALES, type TemplateLocale } from "@scaliahr/email/notification-templates";
import { PreferencesForm } from "@/components/notifications/preferences-form";
import { LoadError, PageLoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { loadPreferences, type Preferences } from "@/lib/notifications/preferences";
import { loadEmailLocale, loadTemplateOverview, type TemplateStatus } from "@/lib/notifications/templates-read";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";
import { saveNotificationDefaults } from "../actions";

// D59 (PR 4) and D66 (PR 5g): the company's notices. The text of each notice
// per event and locale (its published version and its draft), and the
// company's default for each notice and channel, what a person gets until
// they choose. The Admin Center's layout already asks for AAL2; this page is
// its own guard (D41): admin.manage_notifications at view reads both, edit
// changes them.
const n = messages.notifications;
const t = messages.notificationTemplates;

export const metadata: Metadata = { title: `${t.heading} · ${messages.app.name}` };

export default async function NotificationsPage() {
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
  if (limited) return <PageLoadError title={t.heading} message={limited} />;

  const [overview, emailLocale, preferences] = await Promise.all([
    loadTemplateOverview(),
    loadEmailLocale(claims.tenantId),
    loadPreferences(user.id),
  ]);
  const defaultsError = preferences.data ? null : await safeError("notifications.load_company", preferences.error, n.loadError);

  return (
    <div className="mx-auto max-w-3xl space-y-8">
      <div data-glass-strip>
        <nav aria-label={messages.mdf.page.breadcrumb} className="flex items-center gap-2">
          <Link href="/admin-center" className="inline-flex min-h-11 items-center text-sm text-fg-muted transition hover:text-fg">
            {messages.adminCenter.heading}
          </Link>
          <span aria-hidden="true" className="text-fg-subtle">/</span>
          <span aria-current="page" className="text-sm text-fg-muted">{t.heading}</span>
        </nav>
        <h1 className="mt-2 text-2xl font-bold text-fg">{t.heading}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.subheading}</p>
      </div>
      {!edit.allowed && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{t.viewOnly}</p>}

      <section aria-labelledby="notice-texts" className="space-y-3">
        <div data-glass-strip>
          <h2 id="notice-texts" className="text-lg font-semibold text-fg">
            {t.textsHeading}
          </h2>
          <p className="mt-1 text-sm text-fg-muted">{t.textsSubheading}</p>
          <p className="mt-1 text-sm text-fg-muted">{emailLocale ? t.emailLocale(t.localeNames[emailLocale]) : t.emailLocaleUnknown}</p>
        </div>
        {overview.error ? (
          <LoadError message={overview.error} />
        ) : (
          <ul aria-labelledby="notice-texts" className="grid gap-4">
            {NOTIFICATION_EVENTS.map((event) => (
              <EventTexts key={event} event={event} states={overview.byEvent[event]} canEdit={edit.allowed} />
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="notice-defaults" className="space-y-3">
        <div data-glass-strip>
          <h2 id="notice-defaults" className="text-lg font-semibold text-fg">
            {t.defaultsHeading}
          </h2>
          <p className="mt-1 text-sm text-fg-muted">{n.companySubheading}</p>
        </div>
        {preferences.data === null ? (
          <LoadError message={defaultsError ?? n.loadError} />
        ) : edit.allowed ? (
          <PreferencesForm target="company" company={preferences.data.company} save={saveNotificationDefaults} />
        ) : (
          <DefaultsSummary company={preferences.data.company} />
        )}
      </section>
    </div>
  );
}

function statusText(state: TemplateStatus): string {
  const published = state.published === null ? t.platform : t.publishedVersion(state.published);
  return state.draft === null ? published : `${published} · ${t.draftVersion(state.draft)}`;
}

function EventTexts({ event, states, canEdit }: { event: NotificationEvent; states: Readonly<Record<TemplateLocale, TemplateStatus>>; canEdit: boolean }) {
  const name = n.events[event].name;
  return (
    <li data-glass-card className="rounded-xl border border-line bg-surface p-4">
      <h3 className="font-medium text-fg">{name}</h3>
      <p className="mt-1 text-sm text-fg-muted">{n.events[event].description}</p>
      {isCriticalNotification(event) && <p className="mt-1 text-sm text-fg-muted">{n.alwaysOnNoteCompany}</p>}
      <ul className="mt-3 grid gap-2 sm:grid-cols-2">
        {TEMPLATE_LOCALES.map((locale) => (
          <li key={locale}>
            <Link
              href={`/admin-center/notifications/${event}/${locale}`}
              className="flex min-h-11 flex-col gap-1 rounded-lg border border-control px-3 py-2 transition hover:border-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
              <span className="text-sm font-medium text-accent-fg">
                {(canEdit ? t.edit : t.view)(name, t.localeNames[locale])}
              </span>
              <span className="text-sm text-fg-muted">{statusText(states[locale])}</span>
            </Link>
          </li>
        ))}
      </ul>
    </li>
  );
}

/** What a person gets until they choose, read only (admin.manage_notifications at view). */
function DefaultsSummary({ company }: { company: Preferences["company"] }) {
  return (
    <div data-glass-card className="overflow-x-auto rounded-xl border border-line bg-surface">
      <table className="w-full text-left text-sm">
        <caption className="sr-only">{t.defaultsCaption}</caption>
        <thead>
          <tr className="border-b border-line">
            <th scope="col" className="px-4 py-2 font-medium text-fg">
              {t.columns.event}
            </th>
            {NOTIFICATION_CHANNELS.map((channel) => (
              <th key={channel} scope="col" className="px-4 py-2 font-medium text-fg">
                {n.channels[channel]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {NOTIFICATION_EVENTS.map((event) => (
            <tr key={event} className="border-b border-line last:border-0">
              <th scope="row" className="px-4 py-2 font-normal text-fg">
                {n.events[event].name}
              </th>
              {NOTIFICATION_CHANNELS.map((channel) => (
                <td key={channel} className="px-4 py-2 text-fg-muted">
                  {isCriticalNotification(event) ? n.alwaysOn : company[event][channel] ? t.on : t.off}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
