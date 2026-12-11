// D66 (Phase 11, PR 5g): reading a tenant's notice texts with the session's
// Supabase client under RLS, per request (React's cache(), never across
// requests): only holders of admin.manage_notifications (view or edit) read
// them, drafts and published versions alike. A read that fails is logged
// with the request id and said. The language the worker writes in
// (platform.locale) is read as D42 reads the time zone: prisma_app runs
// public.tenant_email_locale() with the tenant id of the verified token.
import "server-only";
import { cache } from "react";
import { z } from "zod";
import { NOTIFICATION_EVENTS, type NotificationEvent } from "@scaliahr/email/notification-events";
import { TEMPLATE_LOCALES, templateLocaleOf, type TemplateLocale } from "@scaliahr/email/notification-templates";
import { prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";

const t = messages.notificationTemplates.errors;

const versionRow = z.object({
  id: z.string(),
  event_type: z.enum(NOTIFICATION_EVENTS),
  locale: z.enum(TEMPLATE_LOCALES),
  version: z.number().int(),
  status: z.enum(["draft", "published"]),
  subject: z.string(),
  body: z.string(),
  updated_at: z.string(),
  published_at: z.string().nullable(),
});
type VersionRow = z.infer<typeof versionRow>;

export interface TemplateVersionView {
  id: string;
  version: number;
  subject: string;
  body: string;
  /** To the microsecond, as the database wrote it: what a draft's write and its publishing compare. */
  updatedAt: string;
  publishedAt: string | null;
}

function versionView(row: VersionRow): TemplateVersionView {
  return {
    id: row.id,
    version: row.version,
    subject: row.subject,
    body: row.body,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
  };
}

export interface TemplateStatus {
  published: number | null;
  draft: number | null;
}

export interface TemplateOverview {
  /** Per event and locale: the published version's number and the live draft's. */
  byEvent: Readonly<Record<NotificationEvent, Readonly<Record<TemplateLocale, TemplateStatus>>>>;
  error: string | null;
}

function emptyOverview(): Record<NotificationEvent, Record<TemplateLocale, TemplateStatus>> {
  return Object.fromEntries(
    NOTIFICATION_EVENTS.map((event) => [event, Object.fromEntries(TEMPLATE_LOCALES.map((locale) => [locale, { published: null, draft: null }]))]),
  ) as Record<NotificationEvent, Record<TemplateLocale, TemplateStatus>>;
}

/** The list: each event's published version and live draft per locale. */
export const loadTemplateOverview = cache(async (): Promise<TemplateOverview> => {
  const byEvent = emptyOverview();
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("notification_templates")
      .select("event_type, locale, version, status")
      .in("status", ["draft", "published"])
      .is("deleted_at", null);
    if (error) throw error;
    const rows = z.array(versionRow.pick({ event_type: true, locale: true, version: true, status: true })).parse(data);
    for (const row of rows) {
      const entry = byEvent[row.event_type][row.locale];
      byEvent[row.event_type][row.locale] = row.status === "draft" ? { ...entry, draft: row.version } : { ...entry, published: row.version };
    }
    return { byEvent, error: null };
  } catch (error) {
    return { byEvent: emptyOverview(), error: await safeError("notifications.template.read_overview", error, t.readFailed) };
  }
});

export interface TemplateEditorRead {
  published: TemplateVersionView | null;
  draft: TemplateVersionView | null;
  error: string | null;
}

/** One event's published text and live draft in one locale, for its editor. */
/**
 * The pair's published version and live draft. `after`: read again after a
 * write the person made, so a failure says the change went through and asks
 * for a reload, instead of reading as if nothing could be read.
 */
export const loadTemplateEditor = cache(async (event: NotificationEvent, locale: TemplateLocale, after: "open" | "write" = "open"): Promise<TemplateEditorRead> => {
  try {
    const supabase = await createClient();
    const { data, error } = await supabase
      .from("notification_templates")
      .select("id, event_type, locale, version, status, subject, body, updated_at, published_at")
      .eq("event_type", event)
      .eq("locale", locale)
      .in("status", ["draft", "published"])
      .is("deleted_at", null);
    if (error) throw error;
    const rows = z.array(versionRow).parse(data);
    const published = rows.find((r) => r.status === "published");
    const draft = rows.find((r) => r.status === "draft");
    return { published: published ? versionView(published) : null, draft: draft ? versionView(draft) : null, error: null };
  } catch (error) {
    return { published: null, draft: null, error: await safeError("notifications.template.read_editor", error, after === "write" ? t.rereadFailed : t.readFailed) };
  }
});

/** The language the worker writes the tenant's notices in; null when it could not be read (logged). */
export const loadEmailLocale = cache(async (tenantId: string): Promise<TemplateLocale | null> => {
  try {
    const rows = await prisma.$queryRaw<{ locale: string | null }[]>`
      SELECT public.tenant_email_locale(${tenantId}::uuid) AS locale`;
    return templateLocaleOf(rows[0]?.locale ?? null);
  } catch (error) {
    await safeError("notifications.template.read_locale", error, t.readFailed);
    return null;
  }
});

const tenantRow = z.object({ name: z.string(), slug: z.string() });

/** The session's company, for the preview: its name ({{empresa}}) and its slug (the link's subdomain). */
export async function loadPreviewTenant(): Promise<{ name: string; slug: string }> {
  const supabase = await createClient();
  const { data, error } = await supabase.from("tenants").select("name, slug").single();
  if (error) throw error;
  return tenantRow.parse(data);
}
