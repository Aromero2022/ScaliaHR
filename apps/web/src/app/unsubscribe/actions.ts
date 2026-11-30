"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import { UnsubscribeToken } from "@scaliahr/email/notification-links";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { unsubscribe } from "@/lib/notifications/unsubscribe";
import { limitUnsubscribe, rateLimitMessage } from "@/lib/rate-limit";

const Form = z.object({ t: UnsubscribeToken });

/**
 * D59 (PR 4): the confirmation of an email's unsubscribe link, without a
 * session. One token of the per-IP bucket first (it fails closed), then the
 * token's shape (zod), its signature and expiry, and the database's own
 * checks. A link that held or did not redirects to the result, which never
 * says why a link did not hold; a refused attempt (rate limit) or a failure
 * returns its message, the failure with the request id.
 */
export async function confirmUnsubscribe(_previous: { error: string | null }, formData: FormData): Promise<{ error: string | null }> {
  const limited = await limitUnsubscribe();
  if (!limited.allowed) return { error: rateLimitMessage(limited) };
  const parsed = Form.safeParse({ t: formData.get("t") });
  if (!parsed.success) redirect("/unsubscribe/done");

  let result: Awaited<ReturnType<typeof unsubscribe>>;
  try {
    result = await unsubscribe(parsed.data.t);
  } catch (error) {
    return { error: await safeError("unsubscribe.confirm", error, messages.notifications.unsubscribe.failed) };
  }
  redirect(result.outcome === "done" ? `/unsubscribe/done?e=${encodeURIComponent(result.link.eventType)}` : "/unsubscribe/done");
}
