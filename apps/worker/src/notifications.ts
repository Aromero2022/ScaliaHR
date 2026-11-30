import { EmailJobSchema, renderEmail, type EmailTransport } from "@scaliahr/email";
import { z } from "zod";
import type { BrandingLookup } from "./email.js";
import { log } from "./log.js";

/**
 * D59: delivery of one notification_outbox row. The relay hands each pending
 * row to the notification.deliver queue with the row's id as the job id;
 * this module delivers it. The worker reads the outbox only through
 * public.notification_delivery and closes a row only through
 * public.notification_outbox_mark (both for worker_app only).
 *
 * Delivery is at least once: if the process dies after the SMTP server
 * accepted the message and before the row is marked, the retry sends it
 * again. A row that is no longer pending is never sent again.
 */

export const NotificationJob = z.object({ outboxId: z.guid() }).strict();

/** The event types the engine writes (notification_outbox_event_type_known). */
export const NOTIFICATION_EVENTS = [
  "workflow.assigned",
  "workflow.contributor",
  "workflow.cc",
  "workflow.approved",
  "workflow.rejected",
  "workflow.sent_back",
  "workflow.cancelled",
  "workflow.commented",
] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

/** Safe codes stored in notification_outbox.error_code; never a raw message (D27). */
export type DeliveryFailure =
  | "tenant.suspended"
  | "recipient.inactive"
  | "recipient.missing"
  | "event.unknown"
  | "render.error"
  | "smtp.error"
  | "push.error"
  | "db.error";

export class DeliveryError extends Error {
  constructor(readonly code: DeliveryFailure) {
    super(code);
    this.name = "DeliveryError";
  }
}

export interface SqlRunner {
  executeSql(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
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
}

type Locale = "es" | "en";

// Until the inbox (PR 3) decides what assignees may read (D47), a notification
// carries the event and a link, never data of the change (D59).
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
const SENT_ON: Record<Locale, (when: string) => string> = {
  es: (when) => `Solicitud enviada el ${when}.`,
  en: (when) => `Request sent on ${when}.`,
};

/** The tenant's time zone (D42) if it is a valid IANA zone, otherwise the platform's default. */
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

/** The tenant's own subdomain of the app (D21), the only place a link may point (D20). */
export function tenantUrl(appBaseUrl: string, slug: string): string {
  const url = new URL(appBaseUrl);
  url.hostname = `${slug}.${url.hostname}`;
  url.pathname = "/";
  return url.toString();
}

interface DeliveryRow {
  outcome: "deliver" | "skip" | "tenant.suspended" | "recipient.inactive";
  tenant_id: string;
  tenant_slug: string;
  channel: "email" | "push";
  event_type: string;
  recipient_user_id: string;
  recipient_email: string | null;
  time_zone: string | null;
  created_at: Date;
}

function isEvent(value: string): value is NotificationEvent {
  return (NOTIFICATION_EVENTS as readonly string[]).includes(value);
}

export async function markOutbox(db: SqlRunner, outboxId: string, status: "sent" | "failed", code: DeliveryFailure | null): Promise<boolean> {
  const { rows } = await db.executeSql("SELECT public.notification_outbox_mark($1, $2, $3) AS marked", [outboxId, status, code]);
  return (rows[0] as { marked: boolean } | undefined)?.marked === true;
}

export type DeliveryOutcome = "sent" | "skipped" | "missing" | `failed:${DeliveryFailure}`;

/**
 * Delivers one outbox row. A permanent failure (suspended tenant, inactive
 * recipient) closes the row as failed at once; any other error is thrown as a
 * DeliveryError so the queue retries it.
 */
export async function deliverNotification(outboxId: string, deps: NotificationDeps): Promise<DeliveryOutcome> {
  let row: DeliveryRow | undefined;
  try {
    const { rows } = await deps.db.executeSql("SELECT * FROM public.notification_delivery($1)", [outboxId]);
    row = rows[0] as DeliveryRow | undefined;
  } catch {
    throw new DeliveryError("db.error");
  }
  if (!row) return "missing";
  if (row.outcome === "skip") return "skipped";
  if (row.outcome !== "deliver") {
    await markOutbox(deps.db, outboxId, "failed", row.outcome);
    return `failed:${row.outcome}`;
  }
  if (!isEvent(row.event_type)) {
    await markOutbox(deps.db, outboxId, "failed", "event.unknown");
    return "failed:event.unknown";
  }

  const branding = await deps.branding(row.tenant_id).catch(() => {
    throw new DeliveryError("db.error");
  });
  if (!branding) {
    await markOutbox(deps.db, outboxId, "failed", "tenant.suspended");
    return "failed:tenant.suspended";
  }
  const locale: Locale = branding.locale === "en" ? "en" : "es";
  const text = TEXTS[locale][row.event_type];
  const url = tenantUrl(deps.appBaseUrl, row.tenant_slug);

  if (row.channel === "push") {
    try {
      await deps.push.send({ tenantId: row.tenant_id, recipientUserId: row.recipient_user_id, eventType: row.event_type, title: text.title, url });
    } catch {
      throw new DeliveryError("push.error");
    }
  } else {
    if (!row.recipient_email) {
      await markOutbox(deps.db, outboxId, "failed", "recipient.missing");
      return "failed:recipient.missing";
    }
    let email: Awaited<ReturnType<typeof renderEmail>>;
    try {
      const job = EmailJobSchema.parse({
        tenantId: row.tenant_id,
        to: row.recipient_email,
        locale,
        template: "notification",
        data: {
          title: text.title,
          body: `${text.body}\n\n${SENT_ON[locale](formatMoment(new Date(row.created_at), row.time_zone ?? DEFAULT_TIME_ZONE, locale))}`,
          actionUrl: url,
          actionLabel: ACTION_LABEL[locale],
        },
      });
      email = await renderEmail(job, branding, { appBaseUrl: deps.appBaseUrl });
    } catch {
      throw new DeliveryError("render.error");
    }
    try {
      await deps.transport.send({ from: deps.from, to: row.recipient_email, ...email });
    } catch {
      throw new DeliveryError("smtp.error");
    }
  }

  await markOutbox(deps.db, outboxId, "sent", null);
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
 * as failed with its code; before that the error goes back to pg-boss, which
 * retries with backoff. Only ids, the outcome and the code are logged.
 */
export async function handleNotificationJob(job: NotificationJobLike, deps: NotificationDeps, queue: string): Promise<DeliveryOutcome> {
  const parsed = NotificationJob.safeParse(job.data);
  if (!parsed.success) {
    log("error", "job.failed", { queue, jobId: job.id, code: "job.invalid" });
    throw new Error("job.invalid");
  }
  const { outboxId } = parsed.data;
  try {
    const outcome = await deliverNotification(outboxId, deps);
    log("info", "job.completed", { queue, jobId: job.id, outboxId, outcome });
    return outcome;
  } catch (error) {
    const code: DeliveryFailure = error instanceof DeliveryError ? error.code : "db.error";
    const lastAttempt = job.retryCount >= job.retryLimit;
    if (lastAttempt) await markOutbox(deps.db, outboxId, "failed", code).catch(() => false);
    log("error", "job.failed", { queue, jobId: job.id, outboxId, code, retryCount: job.retryCount, lastAttempt });
    // The code only: a raw error (an SMTP reply quotes the address) would reach the job's output.
    throw new Error(code);
  }
}
