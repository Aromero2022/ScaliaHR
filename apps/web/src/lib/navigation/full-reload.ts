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
// ReloadNotice (in the protected layout) shows it as the toast and puts the
// focus on the page's content. Storage that is blocked loses only the notice.
export const RELOAD_NOTICE_KEY = "scalia:reload-notice";

/** Leaves `notice` for the page about to load (blocked storage loses only the notice). */
function keepNotice(notice: string | undefined): void {
  if (!notice) return;
  try {
    window.sessionStorage.setItem(RELOAD_NOTICE_KEY, notice);
  } catch {
    // Blocked storage: the page still loads with the change, without the toast.
  }
}

/** Loads the page again in full; `notice` is said once it has loaded. */
export function fullReload(notice?: string): void {
  keepNotice(notice);
  window.location.reload();
}

/** The notice a full reload left for this page, taken once (null if none, or if storage is blocked). */
export function takeReloadNotice(): string | null {
  try {
    const notice = window.sessionStorage.getItem(RELOAD_NOTICE_KEY);
    if (notice !== null) window.sessionStorage.removeItem(RELOAD_NOTICE_KEY);
    return notice;
  } catch {
    return null;
  }
}

/**
 * A full navigation to `href`, not Next's router: for a link to the page that
 * is already open with another query (D59, PR 7: Next 15.5's router sometimes
 * never commits it), and (D68, PR 6b-2) after a sign-in or a change of password
 * that renewed the session, so the next page reads it from the start. `notice`
 * is said once that page has loaded (by ReloadNotice, in the protected layout).
 */
export function fullNavigate(href: string, notice?: string): void {
  keepNotice(notice);
  window.location.assign(href);
}
