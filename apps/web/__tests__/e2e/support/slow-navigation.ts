// D70 (Phase 11): a slow navigation, forced. The page a saved change goes to
// answers only after SLOW_NAVIGATION_MS: longer than a toast lives (TOAST_MS,
// 5 s, components/ui/toast.tsx), so a notice shown before the navigation, or by
// the page that is leaving, is gone when the destination arrives. The notice
// has to be said by the destination itself, once it has loaded.
import type { Page, Request, Route } from "@playwright/test";

export const SLOW_NAVIGATION_MS = 6_000;

/**
 * Holds every answer for the pages whose pathname `destination` accepts:
 *   - the full load's document, always;
 *   - with `router`, also the router's fetch of the page (RSC), so a soft
 *     navigation is as slow as a full one.
 * Returns the function that stops holding.
 */
export async function slowNavigation(
  page: Page,
  destination: (pathname: string) => boolean,
  { router }: { router: boolean },
): Promise<() => Promise<void>> {
  const held = (request: Request) =>
    request.resourceType() === "document" || (router && request.headers()["rsc"] === "1");
  const match = (url: URL) => destination(url.pathname);
  const hold = async (route: Route) => {
    if (held(route.request())) await new Promise((resolve) => setTimeout(resolve, SLOW_NAVIGATION_MS));
    // A test that failed meanwhile has closed its page: the answer has nowhere to go.
    await route.continue().catch((error: unknown) => {
      if (!page.isClosed()) throw error;
    });
  };
  await page.route(match, hold);
  return () => page.unroute(match, hold);
}
