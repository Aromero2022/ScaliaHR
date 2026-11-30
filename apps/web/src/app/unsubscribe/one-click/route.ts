import { z } from "zod";
import { UnsubscribeToken } from "@scaliahr/email/notification-links";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { unsubscribe } from "@/lib/notifications/unsubscribe";
import { limitUnsubscribe, tooManyRequests } from "@/lib/rate-limit";

// D59 (PR 4): the email's List-Unsubscribe link (RFC 8058). A mail client
// POSTs `List-Unsubscribe=One-Click` here, with no session and no Origin
// (D38's same-origin check does not apply): the signed token in the URL is
// what authorizes it, and the route reads no cookie. A GET (a person opening
// the address) goes to the page, which asks to confirm.

export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY_BYTES = 256;
const OneClickBody = z.literal("List-Unsubscribe=One-Click");
const Token = UnsubscribeToken.nullable();

export async function GET(request: Request): Promise<Response> {
  const limited = await limitUnsubscribe();
  if (!limited.allowed) return tooManyRequests(limited);
  const token = Token.safeParse(new URL(request.url).searchParams.get("t"));
  const location = token.success && token.data ? `/unsubscribe?t=${encodeURIComponent(token.data)}` : "/unsubscribe";
  return new Response(null, { status: 303, headers: { Location: location, ...NO_STORE } });
}

export async function POST(request: Request): Promise<Response> {
  const limited = await limitUnsubscribe();
  if (!limited.allowed) return tooManyRequests(limited);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return new Response(null, { status: 413, headers: NO_STORE });
  }
  const body = OneClickBody.safeParse((await request.text()).trim());
  const token = Token.safeParse(new URL(request.url).searchParams.get("t"));
  if (!body.success || !token.success || !token.data) return new Response(null, { status: 400, headers: NO_STORE });
  try {
    // Done or not, the same answer: the response never tells whether a link held.
    await unsubscribe(token.data);
    return new Response(null, { status: 200, headers: NO_STORE });
  } catch (error) {
    const message = await safeError("unsubscribe.one_click", error, messages.notifications.unsubscribe.failed);
    return Response.json({ error: message }, { status: 500, headers: NO_STORE });
  }
}
