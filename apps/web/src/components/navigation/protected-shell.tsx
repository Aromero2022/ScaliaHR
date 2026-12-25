"use client";

import type { CSSProperties, ReactNode } from "react";
import type { BarBrand } from "@/lib/theme/bar-brand-view";
import { cssUrl } from "@/lib/theme/css-url";
import { AppNavigation, SignOutButton, type ShellNavItem } from "./app-navigation";
import { BrandMark } from "./brand-mark";
import { CommandPalette, type PaletteTool } from "./command-palette";

/**
 * D41: the protected pages' shell (skip link, header with ⌘K, navigation and
 * <main>), drawn on the client from the layout's data.
 *
 * Why it is one client component: once a row of the RSC payload passes about
 * 3,200 characters, React Flight sends each later element as a lazy reference
 * in a row of its own, which the HTML stream carries after the markup. An
 * administrator's ⌘K tools (D62) take the layout's row past that size. On a
 * slow network the browser can start hydrating before the later row arrives;
 * the HTML element whose child it is suspends, and the React that Next.js 15
 * bundles replays that element without moving its hydration cursor back. It
 * reports a mismatch (React error 418) and renders the whole page again on the
 * client, which deletes the streamed segments still waiting (their script then
 * fails on parentNode). So the layout sends only components with plain data
 * (this one, under ToastProvider), and the page sits under PageSlot, never
 * directly under an HTML element: a component is replayed without claiming
 * any DOM node. children is optional only as any React children are.
 *
 * PR 7e-2a (D18): `brand`, the tenant's logo for the bar, is plain data too,
 * and optional: without it the bar keeps Scalia's mark (BrandMark).
 *
 * PR 7f-2 (D18, D40): `glassImage`, the path of the image behind Glass's
 * layer (/api/brand, glass-background.ts), plain data as well. The layout
 * gives it only while the published preset is Glass and the version has an
 * image; without it the layer keeps the theme's gradient.
 */
export function ProtectedShell({
  items,
  tools,
  people,
  initialCollapsed,
  brand,
  glassImage = null,
  children,
}: {
  items: ShellNavItem[];
  tools: readonly PaletteTool[];
  people: boolean;
  initialCollapsed: boolean;
  brand?: BarBrand | null;
  glassImage?: string | null;
  children?: ReactNode;
}) {
  return (
    <div className="min-h-dvh bg-canvas">
      {/* PR 7f-1 (D18, D40): Glass's background and its veil (globals.css). It is the shell's first box and has no
          z-index, so it paints over the shell's canvas and under the bar, the navigation and <main>, which come
          later and are positioned; neither the shell nor <main> becomes a stacking context, so the skip link stays
          above the notices. No other preset shows it, and Glass does not with reduced transparency, high contrast
          or forced colors. */}
      <GlassBackdrop image={glassImage} />
      {/* PR 7d-2: shown under the bar (--app-header-height, PR 7e-2a), so its ring (the preset's focus token) rests on the page's surfaces,
          where it reaches 3:1; over a dark brand header it did not (a11y-focus-presets.spec.ts). There it shares
          the notices' top (toast.tsx), so it sits above them while it has the focus (static/skip-link.test.ts).
          PR 7e-2a: it shows on a box of the surface's color, wider than its ring, so the ring rests on that color
          also when the page is scrolled and the link shows over whatever is there (the focus sweep found it
          under 3:1 over the editor's previews and buttons). */}
      <div
        data-skip-link
        className="focus-within:fixed focus-within:top-[calc(var(--app-header-height)+0.5rem)] focus-within:left-3 focus-within:z-(--z-skip-link) focus-within:rounded-xl focus-within:bg-surface focus-within:p-1.5 focus-within:shadow-lg"
      >
        <a href="#contenido" className="sr-only focus:not-sr-only focus:block focus:rounded-lg focus:px-4 focus:py-3 focus:text-sm focus:font-semibold focus:text-fg">
          Saltar al contenido
        </a>
      </div>
      <header data-app-header className="sticky top-0 z-(--z-app-header) flex h-(--app-header-height) items-center gap-3 border-b border-line bg-header px-4 md:px-6">
        <BrandMark brand={brand} />
        <div className="ml-auto flex items-center gap-2">
          {/* 9c PR 6b: ⌘K over the menu's destinations; people only for who can open the directory. */}
          <CommandPalette items={items} tools={tools} people={people} />
          {/* Under 768 px the dock has no room for it; from md the navigation carries it. */}
          <div className="md:hidden">
            <SignOutButton iconOnly tooltipSide="below" />
          </div>
        </div>
      </header>
      <div className="flex">
        {/* D41: one navigation; under md the CSS fixes it to the bottom as the dock. */}
        <AppNavigation
          items={items}
          initialCollapsed={initialCollapsed}
          // PR 7f-2: Glass's frost under the sidebar (globals.css): a third copy of the background, blurred as the
          // one under <main>'s pane, and over it the sidebar's pane.
          frost={
            <div data-glass-nav-frost aria-hidden="true">
              <GlassBackdrop image={glassImage} />
              <div data-glass-nav-pane />
            </div>
          }
        />
        <main
          id="contenido"
          tabIndex={-1}
          className="relative min-h-[calc(100dvh-var(--app-header-height))] min-w-0 flex-1 px-4 pt-6 pb-[calc(5.5rem+env(safe-area-inset-bottom))] focus:outline-none md:px-6 md:pb-8 xl:px-8"
        >
          {/* PR 7f-1: Glass's pane under the page's content, inside main's padding, over a copy of the background
              that is blurred once (the frost, globals.css). main fills the window under the bar, so a short page
              has the pane under all of it at 360 px too. The page comes after the frost and is positioned as
              well, so it paints over it without a z-index. */}
          <div data-glass-frost aria-hidden="true">
            <GlassBackdrop image={glassImage} />
            <div data-glass-pane />
          </div>
          <div className="relative">
            <PageSlot>{children}</PageSlot>
          </div>
        </main>
      </div>
    </div>
  );
}

/**
 * PR 7f-1: Glass's background, its image under its veil (globals.css). Decorative: it holds nothing of the page.
 * PR 7f-2: with `image`, the company's picture lies over the gradient (--glass-photo); it is a CSS background, so
 * it has no text alternative to give and is asked for only where the layer is drawn.
 */
function GlassBackdrop({ image }: { image: string | null }) {
  return (
    <div data-glass-backdrop aria-hidden="true">
      <div data-glass-image style={image === null ? undefined : ({ "--glass-photo": cssUrl(image) } as CSSProperties)} />
      <div data-glass-veil />
    </div>
  );
}

/** The page under <main>: a component between them, so a page that arrives later never suspends an HTML element (see above). */
function PageSlot({ children }: { children: ReactNode }) {
  return children;
}
