import { z } from "zod/mini";
import { NOTICE_MAX_LENGTH, PENDING_NOTICE_KEY } from "./full-reload";

// D70 (Phase 11): the check of a pending notice read back from storage. A module of its own, loaded by ReloadNotice
// only when a notice waits (hasPendingNotice), so the pages that write one (the login form included) and the
// protected pages with none to say carry no zod. zod/mini, as safeNextPath (D69).

/** What a saved change leaves for the page it goes to (D70). */
const pendingNotice = z.strictObject({
  /** What the toast says: a short sentence, never personal data. */
  text: z.string().check(z.minLength(1), z.maxLength(NOTICE_MAX_LENGTH)),
  /**
   * The destination's pathname, as the writer takes it (URL.pathname: no query, no hash). Checked here only to start
   * with "/": it is said only where it equals this page's pathname.
   */
  path: z.string().check(z.startsWith("/")),
  /** The leaving document's performance.timeOrigin (finite), compared only for equality: that document never says it. */
  from: z.number(),
});
export type PendingNotice = z.infer<typeof pendingNotice>;

/**
 * The notice a saved change left for this page, taken once. Null when there is
 * none, when storage is blocked, when this document left it (kept for the page
 * about to load), or when it was left for another page or is not a notice (both
 * dropped: no other page ever says it).
 */
export function takePendingNotice(): string | null {
  try {
    const stored = window.sessionStorage.getItem(PENDING_NOTICE_KEY);
    if (stored === null) return null;
    const notice = pendingNotice.safeParse(parseJson(stored));
    if (notice.success && notice.data.from === performance.timeOrigin) return null;
    window.sessionStorage.removeItem(PENDING_NOTICE_KEY);
    if (!notice.success || notice.data.path !== window.location.pathname) return null;
    return notice.data.text;
  } catch {
    return null;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
