"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { SkeletonPage, type SkeletonShape } from "@/components/ui/skeleton";
import { messages } from "@/lib/i18n/es-MX";
import { SKELETON_DELAY_MS, SKELETON_GIVE_UP_MS } from "@/lib/navigation/skeleton-delay";

// D36 and D44 (the user's decision of 2026-11-29): the page skeleton is drawn
// here, on the client, instead of by a server loading.tsx, so it costs the
// server nothing per request. A click on an in-app link starts the wait; if
// the next page has not arrived after SKELETON_DELAY_MS, the skeleton of that
// page's shape takes the place of the content and "Cargando…" is announced in
// a live region that is always in the page, outside the aria-busy content.
// Navigations without a link (the command palette) start the wait with
// startNavigation. The wait ends when the URL changes, on back or forward, on
// a click on a link to the page already open, or after SKELETON_GIVE_UP_MS. A
// full load (F5) starts no wait, so it never shows. The shimmer stops with
// prefers-reduced-motion (globals.css).

/** The skeleton's shape for the page a navigation is going to. */
export function skeletonShape(pathname: string): SkeletonShape {
  if (pathname === "/employees") return "list";
  if (pathname === "/dashboard") return "dashboard";
  if (pathname === "/profile" || /^\/employees\/[^/]+$/.test(pathname)) return "profile";
  return "generic";
}

const NAVIGATION_START = "scalia:navigation-start";

/**
 * Where an href goes in this app: the path of another page, null for the page
 * already open, or undefined for another site or an href that is not a URL.
 */
function destination(href: string, current: Location): string | null | undefined {
  let url: URL;
  try {
    url = new URL(href, current.href);
  } catch {
    return undefined;
  }
  if (url.origin !== current.origin) return undefined;
  if (url.pathname === current.pathname && url.search === current.search) return null;
  return url.pathname;
}

/**
 * What a click means for the wait: the path of another page of this app, null
 * for a link to the page already open, or undefined when it is not a plain
 * click on an in-app link (a modifier key, another button, a new tab, a
 * download, another site).
 */
export function navigationTarget(event: MouseEvent, current: Location): string | null | undefined {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return undefined;
  const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
  if (!(link instanceof HTMLAnchorElement) || (link.target !== "" && link.target !== "_self") || link.hasAttribute("download")) return undefined;
  return destination(link.href, current);
}

/** For navigations without a link (router.push): call it right before navigating. */
export function startNavigation(href: string): void {
  window.dispatchEvent(new CustomEvent<string>(NAVIGATION_START, { detail: href }));
}

/** One wait per click, so that a second click restarts the delay. */
type Wait = { path: string };

export function NavigationMain({ className, children }: { className: string; children: ReactNode }) {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const mainRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [wait, setWait] = useState<Wait | null>(null);
  const [shownFor, setShownFor] = useState<Wait | null>(null);

  useEffect(() => {
    const begin = (path: string | null | undefined) => {
      if (path !== undefined) setWait(path === null ? null : { path });
    };
    // Capture phase: Next's <Link> handles the same click and prevents the browser's navigation.
    const onClick = (event: MouseEvent) => begin(navigationTarget(event, window.location));
    const onStart = (event: Event) => {
      const href: unknown = (event as CustomEvent<unknown>).detail;
      if (typeof href === "string") begin(destination(href, window.location));
    };
    const end = () => setWait(null);
    document.addEventListener("click", onClick, true);
    window.addEventListener(NAVIGATION_START, onStart);
    window.addEventListener("popstate", end);
    window.addEventListener("pageshow", end);
    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener(NAVIGATION_START, onStart);
      window.removeEventListener("popstate", end);
      window.removeEventListener("pageshow", end);
    };
  }, []);

  // The URL changed: the page arrived (or the navigation went somewhere else).
  useEffect(() => {
    setWait(null);
  }, [pathname, search]);

  useEffect(() => {
    if (wait === null) return;
    const show = setTimeout(() => {
      // Hiding the content would drop the focus on the body: keep it at the start of main.
      if (contentRef.current?.contains(document.activeElement)) mainRef.current?.focus({ preventScroll: true });
      setShownFor(wait);
    }, SKELETON_DELAY_MS);
    const giveUp = setTimeout(() => setWait(null), SKELETON_GIVE_UP_MS);
    return () => {
      clearTimeout(show);
      clearTimeout(giveUp);
    };
  }, [wait]);

  const skeleton = wait !== null && shownFor === wait;
  return (
    <main ref={mainRef} id="contenido" tabIndex={-1} className={className}>
      <p aria-live="polite" className="sr-only">
        {skeleton ? messages.common.loading : ""}
      </p>
      <div ref={contentRef} data-navigation-content="" aria-busy={wait !== null || undefined} hidden={skeleton || undefined}>
        {children}
      </div>
      {skeleton && (
        // Hidden from assistive technology: the live region above announces it once.
        <div aria-hidden="true" className="skeleton-now">
          <SkeletonPage shape={skeletonShape(wait.path)} />
        </div>
      )}
    </main>
  );
}
