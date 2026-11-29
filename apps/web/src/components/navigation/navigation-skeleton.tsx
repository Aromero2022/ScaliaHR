"use client";

import { useEffect, useState, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { SkeletonPage, type SkeletonShape } from "@/components/ui/skeleton";
import { messages } from "@/lib/i18n/es-MX";
import { SKELETON_DELAY_MS } from "@/lib/navigation/skeleton-delay";

// D36 and D44 (the user's decision of 2026-11-29): the page skeleton is drawn
// here, on the client, instead of by a server loading.tsx, so it costs the
// server nothing per request. A click on an in-app link starts the wait; if
// the next page has not arrived after SKELETON_DELAY_MS, the skeleton of that
// page's shape takes the place of the content and "Cargando…" is announced in
// a live region that is always in the page. Navigations without a link (the
// command palette) start the wait with startNavigation. A full load (F5)
// starts no wait, so it never shows. The shimmer stops with
// prefers-reduced-motion (globals.css).

/** The skeleton's shape for the page a navigation is going to. */
export function skeletonShape(pathname: string): SkeletonShape {
  if (pathname === "/employees") return "list";
  if (pathname === "/dashboard") return "dashboard";
  if (pathname === "/profile" || /^\/employees\/[^/]+$/.test(pathname)) return "profile";
  return "generic";
}

const NAVIGATION_START = "scalia:navigation-start";

/** The path an href leads to when it is another page of this app, or null. */
function otherPage(href: string, current: Location): string | null {
  const url = new URL(href, current.href);
  if (url.origin !== current.origin) return null;
  if (url.pathname === current.pathname && url.search === current.search) return null;
  return url.pathname;
}

/** The page a click goes to when it starts an in-app navigation, or null. */
export function navigationTarget(event: MouseEvent, current: Location): string | null {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!(link instanceof HTMLAnchorElement) || (link.target !== "" && link.target !== "_self") || link.hasAttribute("download")) return null;
  return otherPage(link.href, current);
}

/** For navigations without a link (router.push): call it right before navigating. */
export function startNavigation(href: string): void {
  window.dispatchEvent(new CustomEvent<string>(NAVIGATION_START, { detail: href }));
}

export function NavigationMain({ className, children }: { className: string; children: ReactNode }) {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const [target, setTarget] = useState<string | null>(null);
  const [shown, setShown] = useState(false);

  useEffect(() => {
    // Capture phase: Next's <Link> handles the same click and prevents the browser's navigation.
    const onClick = (event: MouseEvent) => {
      const next = navigationTarget(event, window.location);
      if (next !== null) setTarget(next);
    };
    const onStart = (event: Event) => {
      const next = otherPage((event as CustomEvent<string>).detail, window.location);
      if (next !== null) setTarget(next);
    };
    document.addEventListener("click", onClick, true);
    window.addEventListener(NAVIGATION_START, onStart);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener(NAVIGATION_START, onStart);
    };
  }, []);

  // The URL changed: the page arrived (or the navigation went somewhere else).
  useEffect(() => {
    setTarget(null);
    setShown(false);
  }, [pathname, search]);

  useEffect(() => {
    if (target === null) return;
    const timer = setTimeout(() => setShown(true), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, [target]);

  const skeleton = shown && target !== null;
  return (
    <main id="contenido" tabIndex={-1} aria-busy={target !== null || undefined} className={className}>
      <p aria-live="polite" className="sr-only">
        {skeleton ? messages.common.loading : ""}
      </p>
      <div hidden={skeleton || undefined}>{children}</div>
      {skeleton && (
        // Hidden from assistive technology: the live region above announces it once.
        <div aria-hidden="true" className="skeleton-now">
          <SkeletonPage shape={skeletonShape(target)} />
        </div>
      )}
    </main>
  );
}
