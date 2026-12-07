import {
  EmailJobSchema,
  isCriticalNotification,
  NOTIFICATION_EVENTS,
  renderEmail,
  signUnsubscribeToken,
  unsubscribeExpiry,
  type EmailTransport,
  type NotificationEvent,
} from "@scaliahr/email";
import { z } from "zod";
import type { SqlRunner } from "./backup.js";
import type { BrandingLookup } from "./email.js";
import { errorFields, log } from "./log.js";

/**
 * D59: delivery of one notification_outbox row. The relay hands each pending
 * row to the notification.deliver queue with the row's id as the job id;
 * this module delivers it. The worker reads the outbox only through
 * public.notification_delivery, releases a frozen row only through
 * public.notification_outbox_freeze (D64) and closes a row only through
 * public.notification_outbox_mark (all for worker_app only).
 *
 * Delivery is at least once: if the process dies after the SMTP server
 * accepted the message and before the row is marked, the retry sends it
 * again, with the same Message-ID (the row's id), so the receiving side can
 * drop the copy; the bytes are the same too unless the person's unsubscribe
 * version moved in between. A row that is no longer pending is never sent
 * again.
 *
 * D59 (PR 4): a row the person turned off (preference.off), or an assignment
 * or contributor notice whose assignment is no longer live (request.closed), is closed as
 * suppressed and not sent. The critical notice, workflow.assigned, is never
 * turned off.
 */

export const NotificationDeliverJob = z.object({ outboxId: z.guid() }).strict();

/** The event types the engine writes (notification_outbox_event_type_known), from @scaliahr/email. */
export { NOTIFICATION_EVENTS, type NotificationEvent };

/** Why a row was not sent on purpose (status suppressed). */
export type SuppressCode = "preference.off" | "request.closed";

/**
 * The worker's safe codes for notification_outbox.error_code, never a raw
 * message (D27). The claim writes one more, outbox.expired.
 */
export type DeliveryFailure =
  | "tenant.suspended"
  | "recipient.inactive"
  | "recipient.missing"
  | "event.unknown"
  | "render.error"
  | "smtp.error"
  | "push.error"
  | "db.error";

/** A failure with its safe code; the original error, if any, is its cause. */
export class DeliveryError extends Error {
  constructor(
    readonly code: DeliveryFailure,
    options?: { cause?: unknown },
  ) {
    super(code, options);
    this.name = "DeliveryError";
  }
}

/** What a push carries: ids, the event and a link; no personal data. */
export interface PushMessage {
  tenantId: string;
  recipientUserId: string;
  eventType: NotificationEvent;
  title: string;
  url: string;
}

/**
 * Push goes through an adapter (Roadmap Principle 8): the local one only logs
 * ids, tests record the messages, and the real provider plugs in in Phase 23.
 */
export interface PushAdapter {
  send(message: PushMessage): Promise<void>;
}

export const localPushAdapter: PushAdapter = {
  async send(message) {
    log("info", "push.local", { tenantId: message.tenantId, recipientUserId: message.recipientUserId, eventType: message.eventType });
  },
};

export interface NotificationDeps {
  db: SqlRunner;
  branding: BrandingLookup;
  transport: EmailTransport;
  push: PushAdapter;
  from: string;
  appBaseUrl: string;
  /** NOTIFICATION_LINK_SECRET: signs the unsubscribe links. */
  linkSecret: string;
}

type Locale = "es" | "en";

// A notification carries the event and a link, never data of the change: the
// inbox (D59, PR 3) shows the request to whoever may read it (D47).
const TEXTS: Record<Locale, Record<NotificationEvent, { title: string; body: string }>> = {
  es: {
    "workflow.assigned": { title: "Tienes una solicitud por aprobar", body: "Una solicitud de workflow espera tu aprobación." },
    "workflow.contributor": { title: "Te invitaron a opinar en una solicitud", body: "Puedes comentar una solicitud de workflow." },
    "workflow.cc": { title: "Se aprobó un paso de una solicitud", body: "Se aprobó un paso de una solicitud de workflow en la que estás con copia." },
    "workflow.approved": { title: "Tu solicitud fue aprobada", body: "Tu solicitud de workflow fue aprobada." },
    "workflow.rejected": { title: "Tu solicitud fue rechazada", body: "Tu solicitud de workflow fue rechazada." },
    "workflow.sent_back": { title: "Tu solicitud fue devuelta", body: "Tu solicitud de workflow fue devuelta para que la revises." },
    "workflow.cancelled": { title: "Se canceló una solicitud", body: "Se canceló una solicitud de workflow que esperaba tu aprobación." },
    "workflow.commented": { title: "Hay un comentario en tu solicitud", body: "Alguien comentó tu solicitud de workflow." },
  },
  en: {
    "workflow.assigned": { title: "You have a request to approve", body: "A workflow request is waiting for your approval." },
    "workflow.contributor": { title: "You were asked for input on a request", body: "You can comment on a workflow request." },
    "workflow.cc": { title: "A step of a request was approved", body: "A step was approved on a workflow request you are copied on." },
    "workflow.approved": { title: "Your request was approved", body: "Your workflow request was approved." },
    "workflow.rejected": { title: "Your request was rejected", body: "Your workflow request was rejected." },
    "workflow.sent_back": { title: "Your request was sent back", body: "Your workflow request was sent back for you to review." },
    "workflow.cancelled": { title: "A request was cancelled", body: "A workflow request that was waiting for your approval was cancelled." },
    "workflow.commented": { title: "There is a comment on your request", body: "Someone commented on your workflow request." },
  },
};

const ACTION_LABEL: Record<Locale, string> = { es: "Abrir ScaliaHR", en: "Open ScaliaHR" };
// The moment of the event that produced the notice (the outbox row), not of the submission.
const NOTICE_ON: Record<Locale, (when: string) => string> = {
  es: (when) => `Fecha del aviso: ${when}.`,
  en: (when) => `Notice date: ${when}.`,
};

/** The tenant's time zone (D42) if it is a valid IANA zone, otherwise the seed's default (America/Mexico_City). */
export const DEFAULT_TIME_ZONE = "America/Mexico_City";
export function tenantTimeZone(value: string | null | undefined): string {
  if (!value) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("es-MX", { timeZone: value });
    return value;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

/** A moment in the tenant's zone, in the email's language (D42: moments convert, dates do not). */
export function formatMoment(at: Date, timeZone: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === "en" ? "en-US" : "es-MX", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: tenantTimeZone(timeZone),
  }).format(at);
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The pages a notice links to (D59): the inbox, the person's preferences and unsubscribing. */
export type TenantPath = "/inbox" | "/profile/notifications" | "/unsubscribe" | "/unsubscribe/one-click";

/**
 * A page on the tenant's own subdomain of the app (D21), the only place a
 * link may point (D20): by default the inbox «Mis pendientes» (D59, PR 3). A
 * slug that is not one DNS label is refused, so it can never move the link
 * to another host. The link names no request: the inbox lists what is the
 * person's.
 */
export function tenantUrl(appBaseUrl: string, slug: string, path: TenantPath = "/inbox"): string {
  if (!SLUG.test(slug)) throw new Error("tenant slug is not a DNS label");
  const url = new URL(appBaseUrl);
  const base = url.hostname;
  url.hostname = `${slug}.${base}`;
  if (url.hostname !== `${slug}.${base}`) throw new Error("tenant link left the app's domain");
  url.pathname = path;
  url.search = "";
  url.hash = "";
  return url.toString();
}

const DeliveryRowSchema = z.object({
  outcome: z.enum(["deliver", "skip", "tenant.suspended", "recipient.inactive", "module.inactive"]),
  tenant_id: z.guid(),
  tenant_slug: z.string(),
  channel: z.enum(["email", "push"]),
  event_type: z.string(),
  recipient_user_id: z.guid(),
  recipient_email: z.string().nullable(),
  time_zone: z.string().nullable(),
  created_at: z.coerce.date(),
  suppress_code: z.enum(["preference.off", "request.closed"]).nullable(),
  unsubscribe_version: z.number().int().min(0),
});
type DeliveryRow = z.infer<typeof DeliveryRowSchema>;

function isEvent(value: string): value is NotificationEvent {
  return (NOTIFICATION_EVENTS as readonly string[]).includes(value);
}

export async function markOutbox(
  db: SqlRunner,
  outboxId: string,
  status: "sent" | "failed" | "suppressed",
  code: DeliveryFailure | SuppressCode | null,
): Promise<boolean> {
  const { rows } = await db.executeSql("SELECT public.notification_outbox_mark($1, $2, $3) AS marked", [outboxId, status, code]);
  return (rows[0] as { marked: boolean } | undefined)?.marked === true;
}

export type DeliveryOutcome = "sent" | "skipped" | "frozen" | "missing" | `failed:${DeliveryFailure}` | `suppressed:${SuppressCode}`;

/** The Message-ID of a row's email: its id, at the sender's domain (stable across retries). */
export function messageIdFor(outboxId: string, from: string): string {
  const domain = from.slice(from.lastIndexOf("@") + 1);
  return `<${outboxId}@${domain}>`;
}

/** The person's links in a non-critical notice: unsubscribing (page and one-click, RFC 8058). */
function unsubscribeLinks(deps: NotificationDeps, row: DeliveryRow & { event_type: NotificationEvent }, outboxId: string) {
  const token = signUnsubscribeToken(
    { outboxId, eventType: row.event_type, version: row.unsubscribe_version, expiresAt: unsubscribeExpiry(row.created_at) },
    deps.linkSecret,
  );
  const page = new URL(tenantUrl(deps.appBaseUrl, row.tenant_slug, "/unsubscribe"));
  page.searchParams.set("t", token);
  const oneClick = new URL(tenantUrl(deps.appBaseUrl, row.tenant_slug, "/unsubscribe/one-click"));
  oneClick.searchParams.set("t", token);
  return { page: page.toString(), oneClick: oneClick.toString() };
}

/**
 * Delivers one outbox row. A row the person turned off, or an assignment
 * notice whose assignment ended, closes as suppressed without being sent.
 * Permanent failures (tenant.suspended, recipient.inactive, recipient.missing,
 * event.unknown) close the row as failed at once; any other error is thrown
 * as a DeliveryError so the queue retries it. A row of a module that is off
 * (D64, PR 3c) is neither sent nor closed: it is released, frozen.
 */
export async function deliverNotification(outboxId: string, deps: NotificationDeps): Promise<DeliveryOutcome> {
  let found: unknown;
  try {
    const { rows } = await deps.db.executeSql("SELECT * FROM public.notification_delivery($1)", [outboxId]);
    found = rows[0];
  } catch (error) {
    throw new DeliveryError("db.error", { cause: error });
  }
  if (found === undefined) return "missing";
  const parsedRow = DeliveryRowSchema.safeParse(found);
  if (!parsedRow.success) throw new DeliveryError("db.error", { cause: parsedRow.error });
  const row: DeliveryRow = parsedRow.data;
  if (row.outcome === "skip") return "skipped";
  // D64 (PR 3c): its module is off. Not sent and not closed: the row is released and its job ends
  // here, so no retry is counted; the claim relays it again, with a new job id, once the module is on.
  // A row that is no longer pending was closed elsewhere: nothing is left to release.
  if (row.outcome === "module.inactive") {
    let released: unknown;
    try {
      const { rows } = await deps.db.executeSql("SELECT public.notification_outbox_freeze($1) AS released", [outboxId]);
      released = (rows[0] as { released?: unknown } | undefined)?.released;
    } catch (error) {
      throw new DeliveryError("db.error", { cause: error });
    }
    if (typeof released !== "boolean") throw new DeliveryError("db.error");
    return released ? "frozen" : "skipped";
  }
  if (row.outcome !== "deliver") {
    await markOutbox(deps.db, outboxId, "failed", row.outcome);
    return `failed:${row.outcome}`;
  }
  if (!isEvent(row.event_type)) {
    await markOutbox(deps.db, outboxId, "failed", "event.unknown");
    return "failed:event.unknown";
  }
  const event: NotificationEvent = row.event_type;
  if (row.suppress_code !== null) {
    const marked = await markOutbox(deps.db, outboxId, "suppressed", row.suppress_code);
    if (!marked) log("warn", "outbox.mark_skipped", { outboxId, status: "suppressed" });
    return `suppressed:${row.suppress_code}`;
  }

  const branding = await deps.branding(row.tenant_id).catch((error: unknown) => {
    throw new DeliveryError("db.error", { cause: error });
  });
  if (!branding) {
    await markOutbox(deps.db, outboxId, "failed", "tenant.suspended");
    return "failed:tenant.suspended";
  }
  const locale: Locale = branding.locale === "en" ? "en" : "es";
  const text = TEXTS[locale][event];
  let url: string;
  let preferencesUrl: string;
  try {
    url = tenantUrl(deps.appBaseUrl, row.tenant_slug);
    preferencesUrl = tenantUrl(deps.appBaseUrl, row.tenant_slug, "/profile/notifications");
  } catch (error) {
    throw new DeliveryError("render.error", { cause: error });
  }

  if (row.channel === "push") {
    try {
      await deps.push.send({ tenantId: row.tenant_id, recipientUserId: row.recipient_user_id, eventType: event, title: text.title, url });
    } catch (error) {
      throw new DeliveryError("push.error", { cause: error });
    }
  } else {
    if (!row.recipient_email) {
      await markOutbox(deps.db, outboxId, "failed", "recipient.missing");
      return "failed:recipient.missing";
    }
    let email: Awaited<ReturnType<typeof renderEmail>>;
    let unsubscribe: { page: string; oneClick: string } | null;
    try {
      // The critical notice carries no unsubscribe link: it can never be turned off.
      unsubscribe = isCriticalNotification(event) ? null : unsubscribeLinks(deps, { ...row, event_type: event }, outboxId);
      const job = EmailJobSchema.parse({
        tenantId: row.tenant_id,
        to: row.recipient_email,
        locale,
        template: "notification",
        data: {
          title: text.title,
          body: `${text.body}\n\n${NOTICE_ON[locale](formatMoment(new Date(row.created_at), row.time_zone ?? DEFAULT_TIME_ZONE, locale))}`,
          actionUrl: url,
          actionLabel: ACTION_LABEL[locale],
          preferencesUrl,
          ...(unsubscribe && { unsubscribeUrl: unsubscribe.page }),
        },
      });
      email = await renderEmail(job, branding, { appBaseUrl: deps.appBaseUrl });
    } catch (error) {
      throw new DeliveryError("render.error", { cause: error });
    }
    try {
      await deps.transport.send({
        from: deps.from,
        to: row.recipient_email,
        ...email,
        messageId: messageIdFor(outboxId, deps.from),
        ...(unsubscribe && {
          headers: {
            "List-Unsubscribe": `<${unsubscribe.oneClick}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
        }),
      });
    } catch {
      // No cause: an SMTP reply can quote the address.
      throw new DeliveryError("smtp.error");
    }
  }

  let marked: boolean;
  try {
    marked = await markOutbox(deps.db, outboxId, "sent", null);
  } catch (error) {
    throw new DeliveryError("db.error", { cause: error });
  }
  // Sent, but the row was no longer pending (it expired or was closed meanwhile).
  if (!marked) log("warn", "outbox.mark_skipped", { outboxId, status: "sent" });
  return "sent";
}

export interface NotificationJobLike {
  id: string;
  data: unknown;
  retryCount: number;
  retryLimit: number;
}

/**
 * One notification.deliver job. On its last attempt a failure closes the row
 * as failed with its code (if that mark fails too, the row stays pending
 * until the claim expires it); before that the error goes back to pg-boss,
 * which retries with backoff. Only ids, the outcome, the code and the masked
 * cause (D53) are logged.
 */
export async function handleNotificationJob(job: NotificationJobLike, deps: NotificationDeps, queue: string): Promise<DeliveryOutcome> {
  const parsed = NotificationDeliverJob.safeParse(job.data);
  if (!parsed.success) {
    log("error", "job.failed", { queue, jobId: job.id, code: "job.invalid" });
    throw new Error("job.invalid");
  }
  const { outboxId } = parsed.data;
  try {
    const outcome = await deliverNotification(outboxId, deps);
    log(outcome === "missing" ? "warn" : "info", "job.completed", { queue, jobId: job.id, outboxId, outcome });
    return outcome;
  } catch (error) {
    const code: DeliveryFailure = error instanceof DeliveryError ? error.code : "db.error";
    const cause = error instanceof DeliveryError ? error.cause : error;
    const lastAttempt = job.retryCount >= job.retryLimit;
    if (lastAttempt) {
      await markOutbox(deps.db, outboxId, "failed", code).catch((markError: unknown) => {
        log("error", "outbox.mark_failed", { queue, jobId: job.id, outboxId, code, error: errorFields(markError) });
        return false;
      });
    }
    log("error", "job.failed", {
      queue,
      jobId: job.id,
      outboxId,
      code,
      retryCount: job.retryCount,
      lastAttempt,
      ...(cause !== undefined && { error: errorFields(cause) }),
    });
    // The code only: a raw error (an SMTP reply quotes the address) would reach the job's output.
    throw new Error(code);
  }
}
