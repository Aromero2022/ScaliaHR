// D36 and D44 (the user's decision of 2026-11-29): the page skeleton is drawn on
// the client during an in-app navigation, and only once the navigation has
// taken longer than this. The one place to tune it; the e2e reads it too.
export const SKELETON_DELAY_MS = 300;
