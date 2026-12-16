import type { PendingNotice } from "./pending-notice";

// D59 (PR 7): a full page load, not Next's router. After a saved change to a
// person's profile the page reads many sections again (with effective dates);
// rendering it again in the action's response (revalidatePath) or after it
// (router.refresh) went through the router that now and then left a segment
// without data and waited forever. A full load reads everything fresh: a full
// navigation, as mfa/enroll does after enrolling (D44). Its own module, so tests replace it.
//
// What the person did is said after the load, not before it: a message shown
// for a moment and then torn down by the reload may not be read out, and the
// load puts the focus at the top. So the notice goes through sessionStorage and
// ReloadNotice (in the protected layout, and since D68 PR 6e-3 in the
// password-change step's page) shows it as the toast and puts the
// focus on the page's content. Storage that is blocked loses only the notice.
//
// D70 (Phase 11): every saved change that then goes to another page does it
// this way, and the notice is the destination's own (a pending notice): it
// carries the destination's pathname, so only that page says it, and the
// document that left it, which never says it (it is about to unload, even when
// it renders the destination itself first). This module only writes it, and
// carries no zod: every component that saves, and the login form, imports it.
// The check of what is read back (pending-notice.ts) loads only when a notice
// waits. It imports only types (static/notice-before-navigation.test.ts).
export const PENDING_NOTICE_KEY = "scalia:pending-notice";

/**
 * The longest notice the check accepts (D70). Today's are one sentence with at most one label, and labels are at
 * most 200 characters (D65, D66), so none comes near it.
 */
export const NOTICE_MAX_LENGTH = 500;

/** Leaves `notice` for the page at `href` (blocked storage loses only the notice). */
function keepNotice(notice: string | undefined, href: string): void {
  if (!notice) return;
  const pending: PendingNotice = {
    text: notice,
    path: new URL(href, window.location.href).pathname,
    from: performance.timeOrigin,
  };
  try {
    window.sessionStorage.setItem(PENDING_NOTICE_KEY, JSON.stringify(pending));
  } catch {
    // Blocked storage: the page still loads with the change, without the toast.
  }
}

/** Loads the page again in full; `notice` is said once it has loaded. */
export function fullReload(notice?: string): void {
  keepNotice(notice, window.location.href);
  window.location.reload();
}

/** D70: whether something waits under the notice's key, unchecked; only then does ReloadNotice load the check. */
export function hasPendingNotice(): boolean {
  try {
    return window.sessionStorage.getItem(PENDING_NOTICE_KEY) !== null;
  } catch {
    return false;
  }
}

/** D70: a notice still waiting is dropped when the person signs out, so whoever signs in next never sees it. */
export function dropPendingNotice(): void {
  try {
    window.sessionStorage.removeItem(PENDING_NOTICE_KEY);
  } catch {
    // Blocked storage holds no notice.
  }
}

/**
 * A full navigation to `href`, not Next's router: for a link to the page that
 * is already open with another query (D59, PR 7: Next 15.5's router sometimes
 * never commits it), after a sign-in or a change of password that renewed the
 * session, so the next page reads it from the start (D68, PR 6b-2), and (D70)
 * after any saved change that goes to another page. `notice` is said once that
 * page has loaded (by ReloadNotice, in the protected layout and the password-change step's page).
 */
export function fullNavigate(href: string, notice?: string): void {
  keepNotice(notice, href);
  window.location.assign(href);
}
