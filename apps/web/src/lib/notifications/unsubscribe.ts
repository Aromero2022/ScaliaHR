// D59 (Phase 10, PR 4): unsubscribing from one notice by email, without a
// session. The link's token is checked here (signature, expiry and shape) with
// the secret the worker signs it with; public.notification_unsubscribe then
// checks it all again against the database and does the write. prisma_app is
// the only role that may call it; no privileged key, no admin client.
import "server-only";
import { headers } from "next/headers";
import { z } from "zod";
import {
  NotificationLinkSecret,
  verifyUnsubscribeToken,
  type UnsubscribeLink,
} from "@scaliahr/email/notification-links";
import { prisma } from "@/lib/db/tenant-client";
import { log } from "@/lib/log/logger";
import { requestContext } from "@/lib/log/request-context";
import { requestedTenant, TenantSlug } from "@/lib/tenant/host";

/** A deployment without the secret cannot check any link: an error, never "invalid link". */
export class UnsubscribeUnavailable extends Error {
  constructor() {
    super("NOTIFICATION_LINK_SECRET is missing or invalid");
    this.name = "UnsubscribeUnavailable";
  }
}

function linkSecret(): string {
  const parsed = NotificationLinkSecret.safeParse(process.env.NOTIFICATION_LINK_SECRET);
  if (!parsed.success) throw new UnsubscribeUnavailable();
  return parsed.data;
}

/** The link's content if the token is genuine and not expired; null otherwise. Throws UnsubscribeUnavailable. */
export function readUnsubscribeLink(token: unknown): UnsubscribeLink | null {
  return verifyUnsubscribeToken(token, linkSecret());
}

const Outcome = z.enum(["done", "invalid"]);

/**
 * Turns the notice off by email for the person the link was sent to. "invalid"
 * for anything that does not hold (a forged, expired or used link, another
 * tenant's host, the critical notice), the same answer for all (D21). Throws
 * on a database error or a missing secret.
 */
export async function unsubscribe(token: unknown): Promise<{ outcome: "done"; link: UnsubscribeLink } | { outcome: "invalid" }> {
  // The answer is the same for every refusal; the log keeps which step refused it, never the token or the host.
  const ctx = await requestContext();
  const link = readUnsubscribeLink(token);
  if (!link) {
    log("info", "unsubscribe.result", { outcome: "invalid", step: "token" }, ctx);
    return { outcome: "invalid" };
  }
  // The tenant comes from the host the link points to (D21), never from a cookie.
  const slug = TenantSlug.safeParse(requestedTenant((await headers()).get("host"), undefined));
  if (!slug.success) {
    // Every link points to a tenant's subdomain: a host without one is a deployment problem.
    log("warn", "unsubscribe.result", { outcome: "invalid", step: "host" }, ctx);
    return { outcome: "invalid" };
  }
  const rows = await prisma.$queryRaw<{ outcome: unknown }[]>`
    SELECT public.notification_unsubscribe(${slug.data}, ${link.outboxId}::uuid, ${link.eventType}, ${link.version}::int) AS outcome`;
  const outcome = Outcome.parse(rows[0]?.outcome);
  log("info", "unsubscribe.result", { outcome, step: "database", outboxId: link.outboxId, eventType: link.eventType }, ctx);
  return outcome === "done" ? { outcome: "done", link } : { outcome: "invalid" };
}
