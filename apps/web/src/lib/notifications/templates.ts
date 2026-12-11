// D66 (Phase 11, PR 5g): what the notice editor sends, and the package a
// tenant's published texts travel in (D58). The text rules are
// @scaliahr/email's (NotificationTemplateSubject and NotificationTemplateBody,
// which normalize first: the subject to one line, the body's line breaks to
// \n), the same as the CHECKs of public.notification_templates; an
// integration test runs one corpus through both. Every schema is .strict():
// an event, a locale or a key the editor does not send is refused before any
// table is named.
import { z } from "zod";
import { NOTIFICATION_EVENTS, type NotificationEvent } from "@scaliahr/email/notification-events";
import {
  NotificationTemplateBody,
  NotificationTemplateSubject,
  TEMPLATE_LOCALES,
  type TemplateLocale,
  type TemplateRuleReason,
} from "@scaliahr/email/notification-templates";
import { messages } from "@/lib/i18n/es-MX";

const t = messages.notificationTemplates.errors;

export const TemplateEvent = z.enum(NOTIFICATION_EVENTS);
export const TemplateLocaleSchema = z.enum(TEMPLATE_LOCALES);

const id = z.guid();
// The draft's updated_at exactly as the database wrote it (to the microsecond): the version the administrator saw.
const updatedAt = z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/);

/** One event's text in one locale. */
export interface TemplatePair {
  event: NotificationEvent;
  locale: TemplateLocale;
}

/** The live draft the administrator reviewed. */
export interface TemplateDraftRef extends TemplatePair {
  id: string;
  updatedAt: string;
}

export interface SaveTemplateDraftInput extends TemplatePair {
  /** Normalized: the subject one line, the body's line breaks \n. */
  subject: string;
  body: string;
  /** The live draft the editor showed; null starts one. */
  draft: { id: string; updatedAt: string } | null;
}

export interface ResetTemplateInput extends TemplatePair {
  /** The published version the editor showed. */
  publishedId: string;
}

export interface PreviewTemplateInput extends TemplatePair {
  subject: string;
  body: string;
}

export const SaveTemplateDraft: z.ZodType<SaveTemplateDraftInput> = z
  .object({
    event: TemplateEvent,
    locale: TemplateLocaleSchema,
    subject: NotificationTemplateSubject,
    body: NotificationTemplateBody,
    draft: z.object({ id, updatedAt }).strict().nullable(),
  })
  .strict();

export const TemplateDraftRef: z.ZodType<TemplateDraftRef> = z
  .object({ event: TemplateEvent, locale: TemplateLocaleSchema, id, updatedAt })
  .strict();

export const ResetTemplate: z.ZodType<ResetTemplateInput> = z
  .object({ event: TemplateEvent, locale: TemplateLocaleSchema, publishedId: id })
  .strict();

export const PreviewTemplate: z.ZodType<PreviewTemplateInput> = z
  .object({ event: TemplateEvent, locale: TemplateLocaleSchema, subject: NotificationTemplateSubject, body: NotificationTemplateBody })
  .strict();

export type TemplateField = "subject" | "body";

const REASONS: ReadonlySet<string> = new Set<TemplateRuleReason>([
  "empty",
  "too_long",
  "forbidden_char",
  "link",
  "unknown_placeholder",
  "too_many_placeholders",
]);

function ruleText(field: TemplateField, reason: TemplateRuleReason, token: string | undefined): string {
  const rules = t.rules[field];
  return reason === "unknown_placeholder" ? rules.unknown_placeholder(token ?? t.rules.unknownToken) : rules[reason];
}

/** The first input error, and the field it belongs to when it is the subject's or the body's. */
export function templateInputError(error: z.ZodError): { error: string; field?: TemplateField } {
  const issue = error.issues[0];
  const field = issue?.path.length === 1 ? issue.path[0] : undefined;
  if (!issue || (field !== "subject" && field !== "body")) return { error: t.invalidInput };
  // The rules' own issue: its message is the reason, its params the unknown placeholder.
  if (issue.code === "custom" && REASONS.has(issue.message)) {
    const token = (issue.params as { token?: unknown } | undefined)?.token;
    return { error: ruleText(field, issue.message as TemplateRuleReason, typeof token === "string" ? token : undefined), field };
  }
  // Longer than any text could be before it is normalized.
  if (issue.code === "too_big") return { error: ruleText(field, "too_long", undefined), field };
  return { error: t.invalidInput, field };
}

/**
 * D58: the tenant's notice texts as they travel to another instance, by
 * (event, locale), the published version only. No id and no version number
 * travels: the receiving tenant publishes its own (Phase 12 simulates and
 * applies packages). A pair with no published version is not in the package:
 * the platform's text applies there.
 */
export interface PortableNotificationTemplate {
  event: NotificationEvent;
  locale: TemplateLocale;
  subject: string;
  body: string;
}

export interface StoredTemplateVersion {
  event: NotificationEvent;
  locale: TemplateLocale;
  status: "draft" | "published" | "retired";
  subject: string;
  body: string;
}

export function toPortableTemplates(versions: readonly StoredTemplateVersion[]): PortableNotificationTemplate[] {
  const rank = (v: StoredTemplateVersion) => NOTIFICATION_EVENTS.indexOf(v.event) * TEMPLATE_LOCALES.length + TEMPLATE_LOCALES.indexOf(v.locale);
  return versions
    .filter((v) => v.status === "published")
    .sort((a, b) => rank(a) - rank(b))
    .map(({ event, locale, subject, body }) => ({ event, locale, subject, body }));
}
