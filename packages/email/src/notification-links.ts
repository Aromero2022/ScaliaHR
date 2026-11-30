// D59 (Phase 10, PR 4): the signed unsubscribe link of a non-critical
// notice by email. The worker signs it when it renders the email; the web
// checks it before calling public.notification_unsubscribe, which checks it
// all again against the database. Server code only: it needs the secret.
//
// A token is "v1.<payload>.<signature>", both base64url; the signature is an
// HMAC-SHA256 of "v1.<payload>" with NOTIFICATION_LINK_SECRET. The payload
// names the outbox row, its event, the person's unsubscribe version and the
// expiry. Everything in it comes from the row, so a retry of the same row
// signs the same bytes and resends the same email.
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { NOTIFICATION_EVENTS, type NotificationEvent } from "./notification-events.js";

/** How long a link lives after its notice was written. */
export const UNSUBSCRIBE_LINK_DAYS = 30;

/** At least 32 random bytes, base64url without padding. */
export const NotificationLinkSecret = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43,256}$/, "must be at least 32 random bytes in base64url");

/** Bounded before any decoding: a longer value is not a token. */
export const UnsubscribeToken = z.string().min(20).max(512).regex(/^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

const Payload = z
  .object({
    o: z.guid(),
    e: z.enum(NOTIFICATION_EVENTS),
    n: z.number().int().min(0).max(2_147_483_647),
    x: z.number().int().positive(),
  })
  .strict();

export interface UnsubscribeLink {
  outboxId: string;
  eventType: NotificationEvent;
  version: number;
  /** Seconds since the epoch. */
  expiresAt: number;
}

function sign(body: string, secret: string): Buffer {
  return createHmac("sha256", Buffer.from(secret, "base64url")).update(body).digest();
}

/** The expiry of a link for a notice written at createdAt. */
export function unsubscribeExpiry(createdAt: Date): number {
  return Math.floor(createdAt.getTime() / 1000) + UNSUBSCRIBE_LINK_DAYS * 24 * 60 * 60;
}

export function signUnsubscribeToken(link: UnsubscribeLink, secret: string): string {
  const payload = Payload.parse({ o: link.outboxId, e: link.eventType, n: link.version, x: link.expiresAt });
  const body = `v1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${body}.${sign(body, secret).toString("base64url")}`;
}

/**
 * The link's content if the token is well formed, signed with this secret and
 * not expired; null otherwise, without saying why.
 */
export function verifyUnsubscribeToken(token: unknown, secret: string, now: Date = new Date()): UnsubscribeLink | null {
  const shaped = UnsubscribeToken.safeParse(token);
  if (!shaped.success) return null;
  const [version, payload, signature] = shaped.data.split(".");
  const body = `${version}.${payload}`;
  const expected = sign(body, secret);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const parsed = Payload.safeParse(decoded);
  if (!parsed.success) return null;
  if (parsed.data.x <= Math.floor(now.getTime() / 1000)) return null;
  return { outboxId: parsed.data.o, eventType: parsed.data.e, version: parsed.data.n, expiresAt: parsed.data.x };
}
