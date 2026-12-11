import { z } from "zod";
import type { NotificationEvent } from "./notification-events.js";

// D66 (Phase 11, PR 5g): the texts of the notices a tenant may edit, per event
// and locale, and how the worker fills them. Shared by the worker (delivery)
// and the web (the editor and its preview). No React here.
//
// Rules, the same in zod (here) and in the CHECKs of public.notification_templates
// (a test keeps them equal): plain text, so no `<` or `>`, no control
// character and no web address (the one link is the platform's, {{liga}});
// only the placeholders below; the subject is one line. Lengths count UTF-16
// code units, as JavaScript, an HTML maxlength and the email contract do; the
// database counts the same (char_length plus one per character outside the
// Basic Multilingual Plane).

export const TEMPLATE_LOCALES = ["es-MX", "en-US"] as const;
export type TemplateLocale = (typeof TEMPLATE_LOCALES)[number];

/** The worker's language (system_configurations platform.locale) as a template locale; anything else is es-MX. */
export function templateLocaleOf(locale: string | null | undefined): TemplateLocale {
  return locale === "en" ? "en-US" : "es-MX";
}

/** The fixed placeholders: the company, the workflow's name and (body only) the link to the request. */
export const SUBJECT_PLACEHOLDERS = ["empresa", "workflow"] as const;
export const BODY_PLACEHOLDERS = ["empresa", "workflow", "liga"] as const;
export type TemplatePlaceholder = (typeof BODY_PLACEHOLDERS)[number];

/**
 * The limits. The worst case must still fit the email contract (title ≤ 150,
 * body ≤ 5000): a body of 2000 units with 8 links of at most 320 units is
 * 2000 + 8 × (320 − 8) = 4496, plus the notice's date line (≤ 60) is 4556; the
 * subject is cut to 150 after it is filled. A test checks this arithmetic.
 */
export const TEMPLATE_LIMITS = {
  subjectMax: 120,
  bodyMax: 2000,
  subjectTokensMax: 2,
  bodyTokensMax: 8,
  /** A filled-in company or workflow name, at most. */
  valueMax: 120,
  /** The link {{liga}} becomes, at most. */
  linkMax: 320,
  /** What the worker appends after the body: two line breaks and the notice's date. */
  noticeReserve: 60,
  titleMax: 150,
} as const;

export type TemplateRuleReason =
  | "empty"
  | "too_long"
  | "forbidden_char"
  | "link"
  | "unknown_placeholder"
  | "too_many_placeholders";

const SUBJECT_TOKEN = /\{\{(empresa|workflow)\}\}/g;
const BODY_TOKEN = /\{\{(empresa|workflow|liga)\}\}/g;
const STRAY_BRACES = /\{\{|\}\}/;
const WEB_ADDRESS = /:\/\/|www\./i;
// \p{Cc} is U+0000\u2013U+001F and U+007F\u2013U+009F; the body keeps its line breaks (\n).
const SUBJECT_FORBIDDEN = /[\p{Cc}\u2028\u2029<>]/u;
const BODY_FORBIDDEN = /(?!\n)[\p{Cc}\u2028\u2029<>]/u;

/** The subject is one line: every run of white space (line breaks included) becomes one space. */
export function normalizeTemplateSubject(raw: string): string {
  return raw.replace(/\s+/g, " ").replace(/^ +| +$/g, "");
}

/** The body keeps its line breaks (as \n); a tab becomes a space; spaces and line breaks at the ends go. */
export function normalizeTemplateBody(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/^[ \n]+|[ \n]+$/g, "");
}

interface RuleSet {
  max: number;
  tokensMax: number;
  token: RegExp;
  forbidden: RegExp;
}

const SUBJECT_RULES: RuleSet = {
  max: TEMPLATE_LIMITS.subjectMax,
  tokensMax: TEMPLATE_LIMITS.subjectTokensMax,
  token: SUBJECT_TOKEN,
  forbidden: SUBJECT_FORBIDDEN,
};
const BODY_RULES: RuleSet = {
  max: TEMPLATE_LIMITS.bodyMax,
  tokensMax: TEMPLATE_LIMITS.bodyTokensMax,
  token: BODY_TOKEN,
  forbidden: BODY_FORBIDDEN,
};

/** The first rule a normalized text breaks, or null; the placeholder it does not know, if that is the reason. */
export function templateRuleBroken(text: string, part: "subject" | "body"): { reason: TemplateRuleReason; token?: string } | null {
  const rules = part === "subject" ? SUBJECT_RULES : BODY_RULES;
  if (text.length === 0) return { reason: "empty" };
  if (text.length > rules.max) return { reason: "too_long" };
  if (rules.forbidden.test(text)) return { reason: "forbidden_char" };
  if (WEB_ADDRESS.test(text)) return { reason: "link" };
  const rest = text.replace(rules.token, "");
  if (STRAY_BRACES.test(rest)) {
    const unknown = /\{\{([^{}]{0,40})\}\}/.exec(rest);
    return { reason: "unknown_placeholder", token: unknown ? `{{${unknown[1]}}}` : undefined };
  }
  if ((text.match(rules.token) ?? []).length > rules.tokensMax) return { reason: "too_many_placeholders" };
  return null;
}

function templateText(part: "subject" | "body") {
  const normalize = part === "subject" ? normalizeTemplateSubject : normalizeTemplateBody;
  return z
    .string()
    .max(4 * TEMPLATE_LIMITS.bodyMax)
    .transform(normalize)
    .superRefine((text, ctx) => {
      const broken = templateRuleBroken(text, part);
      if (broken) ctx.addIssue({ code: "custom", message: broken.reason, params: broken });
    });
}

/** A subject as the tenant typed it: normalized to one line, then checked. */
export const NotificationTemplateSubject = templateText("subject");
/** A body as the tenant typed it: line breaks normalized, then checked. */
export const NotificationTemplateBody = templateText("body");

export interface TemplateText {
  subject: string;
  body: string;
}

/**
 * The platform's texts (the default es-MX and en-US), sent while the tenant
 * has no published version for the event and locale, and shown by «Volver al
 * texto de la plataforma». They carry the event and nothing of the change
 * (D59).
 */
export const PLATFORM_TEMPLATES: Readonly<Record<TemplateLocale, Readonly<Record<NotificationEvent, TemplateText>>>> = {
  "es-MX": {
    "workflow.assigned": { subject: "Tienes una solicitud por aprobar", body: "Una solicitud de workflow espera tu aprobación." },
    "workflow.contributor": { subject: "Te invitaron a opinar en una solicitud", body: "Puedes comentar una solicitud de workflow." },
    "workflow.cc": { subject: "Se aprobó un paso de una solicitud", body: "Se aprobó un paso de una solicitud de workflow en la que estás con copia." },
    "workflow.approved": { subject: "Tu solicitud fue aprobada", body: "Tu solicitud de workflow fue aprobada." },
    "workflow.rejected": { subject: "Tu solicitud fue rechazada", body: "Tu solicitud de workflow fue rechazada." },
    "workflow.sent_back": { subject: "Tu solicitud fue devuelta", body: "Tu solicitud de workflow fue devuelta para que la revises." },
    "workflow.cancelled": { subject: "Se canceló una solicitud", body: "Se canceló una solicitud de workflow que esperaba tu aprobación." },
    "workflow.commented": { subject: "Hay un comentario en tu solicitud", body: "Alguien comentó tu solicitud de workflow." },
  },
  "en-US": {
    "workflow.assigned": { subject: "You have a request to approve", body: "A workflow request is waiting for your approval." },
    "workflow.contributor": { subject: "You were asked for input on a request", body: "You can comment on a workflow request." },
    "workflow.cc": { subject: "A step of a request was approved", body: "A step was approved on a workflow request you are copied on." },
    "workflow.approved": { subject: "Your request was approved", body: "Your workflow request was approved." },
    "workflow.rejected": { subject: "Your request was rejected", body: "Your workflow request was rejected." },
    "workflow.sent_back": { subject: "Your request was sent back", body: "Your workflow request was sent back for you to review." },
    "workflow.cancelled": { subject: "A request was cancelled", body: "A workflow request that was waiting for your approval was cancelled." },
    "workflow.commented": { subject: "There is a comment on your request", body: "Someone commented on your workflow request." },
  },
};

/** What {{workflow}} becomes when the notice has no request (or its workflow is gone). */
export const WORKFLOW_FALLBACK: Readonly<Record<TemplateLocale, string>> = { "es-MX": "una solicitud", "en-US": "a request" };

/** The values the worker (or the preview) fills in. Nothing of the change: the company, a workflow's name and a link. */
export interface TemplateValues {
  companyName: string;
  workflowName: string | null;
  link: string;
}

/** Cuts a text to `max` UTF-16 units, ending with «…», without splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** A name filled into a text: one line, no control characters, at most valueMax units. */
function cleanValue(value: string): string {
  return cut(value.replace(/[\p{Cc}\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim(), TEMPLATE_LIMITS.valueMax);
}

/**
 * Fills a template (the tenant's published version or the platform's): one
 * pass, so a filled-in name is never read as a placeholder. The names lose
 * line breaks and control characters and are cut to valueMax; the subject
 * becomes one line of at most 150 units (no header injection). Escaping
 * belongs to the email's renderer (React Email writes text, never HTML).
 */
export function fillNotificationTemplate(template: TemplateText, values: TemplateValues, locale: TemplateLocale): { title: string; body: string } {
  if (values.link.length > TEMPLATE_LIMITS.linkMax) throw new Error("notification link is too long");
  const company = cleanValue(values.companyName);
  const workflow = cleanValue(values.workflowName ?? "") || WORKFLOW_FALLBACK[locale];
  const value = (name: string): string => (name === "empresa" ? company : name === "workflow" ? workflow : values.link);
  const title = cut(normalizeTemplateSubject(template.subject.replace(SUBJECT_TOKEN, (_, name: string) => value(name))), TEMPLATE_LIMITS.titleMax);
  const body = template.body.replace(BODY_TOKEN, (_, name: string) => value(name));
  return { title, body };
}
