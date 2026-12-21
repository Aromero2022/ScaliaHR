// D18 (Phase 11, PR 7e-1): what the first route that writes asks of its
// request before it reads the body (the user's answer 2).
// - The browser says the request came from this page: Sec-Fetch-Site is
//   exactly same-origin (absent, same-site, cross-site and none are refused),
//   and the Origin's host is the Host header D21 reads. A route has no Server
//   Action's own origin check, and its cookie would go with a form posted from
//   another site.
// - The body is read up to the length the request declared (Content-Length,
//   already checked against the purpose's limit): a body that goes past it is
//   cut there and refused, and one that ends short is refused, so the buffer
//   never holds more than declared. The whole body has UPLOAD_READ_MS to come:
//   one sent drop by drop, or not at all, does not keep the buffer and the
//   connection (the limiter counts uploads, not the ones still open).
import "server-only";

/** Why the request did not come from this page, or null when it did. */
export function sameOriginRefusal(request: Request): string | null {
  if (request.headers.get("sec-fetch-site") !== "same-origin") return "sec-fetch-site";
  const origin = request.headers.get("origin");
  if (!origin) return "missing origin";
  const host = request.headers.get("host")?.toLowerCase();
  try {
    return host && new URL(origin).host === host ? null : "foreign origin";
  } catch {
    return "foreign origin";
  }
}

export type CappedBody = { bytes: Uint8Array<ArrayBuffer>; error?: never } | { bytes?: never; error: "too_large" | "incomplete" };

/** How long a body has to arrive whole: 4 MB at about 70 kB/s. */
export const UPLOAD_READ_MS = 60_000;

/** Reads exactly `declared` bytes of the body: more is cut and refused (too_large); fewer, or not within `readMs`, refused (incomplete). */
export async function readCappedBody(request: Request, declared: number, readMs = UPLOAD_READ_MS): Promise<CappedBody> {
  const reader = request.body?.getReader();
  if (!reader) return { error: "incomplete" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), readMs);
  });
  // Stopping a body is best effort: what is answered does not wait on it.
  const stop = () => reader.cancel().catch(() => undefined);
  const bytes = new Uint8Array(declared);
  let read = 0;
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), late]);
      if (chunk === "late") {
        void stop();
        return { error: "incomplete" };
      }
      if (chunk.done) break;
      if (read + chunk.value.byteLength > declared) {
        await stop();
        return { error: "too_large" };
      }
      bytes.set(chunk.value, read);
      read += chunk.value.byteLength;
    }
  } catch {
    // The client went away while sending: nothing to answer, nothing stored.
    return { error: "incomplete" };
  } finally {
    clearTimeout(timer);
  }
  return read === declared ? { bytes } : { error: "incomplete" };
}
