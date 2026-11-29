// D36 and D44 (the user's decision of 2026-11-29): the page skeleton is drawn on
// the client during an in-app navigation, and only once the navigation has
// taken longer than this. The one place to tune it; the e2e reads it too.
export const SKELETON_DELAY_MS = 300;

// A navigation that never changes the URL (a redirect back to the page already
// open, a cancelled click) would leave the skeleton up for good: after this
// long without a new page, the content comes back.
export const SKELETON_GIVE_UP_MS = 10_000;
