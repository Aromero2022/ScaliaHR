"use client";

// D41 — the navigation of the application shell, fed by the list the server
// already filtered by module flag (D12) and RBP (D14). One <nav>, laid out by
// CSS at three widths:
// - xl (1280 px and up): full sidebar that can be collapsed (cookie 1/0);
// - md to xl (768–1279 px): icon rail with tooltips;
// - under md: bottom dock with at most 5 entries, the last one "Más" when more
//   modules are enabled, which opens a modal dialog with the rest.
// What a width does not show is display:none (out of the accessibility tree
// too) or, for the names of icon-only entries, visually hidden text.
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { clsx } from "clsx";
import { createClient } from "@/lib/supabase/client";
import { focusableIn, trapTab } from "@/lib/navigation/focus-trap";
import { dropPendingNotice, fullNavigate } from "@/lib/navigation/full-reload";
import { isActivePath, sidebarCookie, splitDock } from "@/lib/navigation/shell";
import {
  AdminCenterIcon,
  CloseMenuIcon,
  CollapseMenuIcon,
  EmployeesIcon,
  ExpandMenuIcon,
  HomeIcon,
  InboxIcon,
  LearningIcon,
  MoreIcon,
  OrgChartIcon,
  PerformanceIcon,
  PersonIcon,
  SignOutIcon,
  SkillsIcon,
  type IconComponent,
} from "@/components/ui/icons";

export type ShellNavItem = { href: string; label: string; shortLabel: string };

const ICONS: Record<string, IconComponent> = {
  "/dashboard": HomeIcon,
  "/inbox": InboxIcon,
  "/employees": EmployeesIcon,
  "/profile": PersonIcon,
  "/org-chart": OrgChartIcon,
  "/performance": PerformanceIcon,
  "/lms": LearningIcon,
  "/skills-hub": SkillsIcon,
  "/admin-center": AdminCenterIcon,
};

const iconClass = (active: boolean) => clsx("h-5 w-5 shrink-0", active ? "text-accent-fg" : "text-fg-subtle");

function NavIcon({ href, active }: { href: string; active: boolean }) {
  const Icon = ICONS[href] ?? HomeIcon;
  return <Icon className={iconClass(active)} />;
}

const linkTone = (active: boolean) =>
  active ? "bg-accent-subtle text-accent-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg";

type TooltipSide = "right" | "below";

/**
 * 9c PR 6b: the tooltip of icon-only navigation, in the top layer (Popover
 * API), so a scrolling list never cuts it (D44 had to keep the collapsed list
 * from scrolling for that reason). WCAG 1.4.13: it shows on hover and on
 * keyboard focus, stays while the pointer moves onto it, and Esc hides it
 * without moving the pointer or the focus. It describes its control
 * (aria-describedby); the control's name is its visually hidden text.
 */
/** Keyboard focus (or any focus where :focus-visible is not supported). */
function focusVisible(el: Element): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return true;
  }
}

function useTooltip(side: TooltipSide) {
  const id = useId();
  const triggerRef = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLSpanElement | null>(null);
  const state = useRef({ hover: false, focus: false, dismissed: false, open: false });
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    const tip = tipRef.current;
    if (!trigger || !tip) return;
    const r = trigger.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    let left = side === "right" ? r.right + 8 : r.right - box.width;
    let top = side === "right" ? r.top + (r.height - box.height) / 2 : r.bottom + 8;
    left = Math.max(4, Math.min(left, window.innerWidth - box.width - 4));
    top = Math.max(4, Math.min(top, window.innerHeight - box.height - 4));
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }, [side]);

  // Esc hides it until the pointer comes back or the focus moves. A tooltip hidden under
  // the pointer gets no pointerleave, so the hover is cleared here too.
  const onEscape = useCallback((e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    state.current.dismissed = true;
    state.current.hover = false;
    if (state.current.open) tipRef.current?.hidePopover?.();
    state.current.open = false;
  }, []);

  const update = useCallback(() => {
    const tip = tipRef.current;
    if (!tip || typeof tip.showPopover !== "function") return;
    const { hover, focus, dismissed, open } = state.current;
    const visible = (hover || focus) && !dismissed;
    if (visible && !open) {
      tip.showPopover();
      state.current.open = true;
      place();
      document.addEventListener("keydown", onEscape);
      window.addEventListener("scroll", place, true);
    } else if (!visible && open) {
      tip.hidePopover();
      state.current.open = false;
    }
    if (!visible) {
      document.removeEventListener("keydown", onEscape);
      window.removeEventListener("scroll", place, true);
    }
  }, [onEscape, place]);

  useEffect(
    () => () => {
      clearTimeout(hideTimer.current);
      document.removeEventListener("keydown", onEscape);
      window.removeEventListener("scroll", place, true);
    },
    [onEscape, place],
  );

  const enter = () => {
    clearTimeout(hideTimer.current);
    state.current.hover = true;
    update();
  };
  // Pointing at the control again shows a tooltip that Esc had hidden.
  const enterTrigger = () => {
    state.current.dismissed = false;
    enter();
  };
  // A short grace period lets the pointer travel from the control onto the tooltip.
  const leave = () => {
    clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      state.current.hover = false;
      if (!state.current.focus) state.current.dismissed = false;
      update();
    }, 150);
  };

  return {
    trigger: {
      ref: (el: HTMLElement | null) => {
        triggerRef.current = el;
      },
      "aria-describedby": id,
      onPointerEnter: enterTrigger,
      onPointerLeave: leave,
      onFocus: (e: React.FocusEvent<HTMLElement>) => {
        state.current.focus = focusVisible(e.currentTarget);
        update();
      },
      onBlur: () => {
        state.current.focus = false;
        state.current.dismissed = false;
        update();
      },
    },
    tooltip: (text: string) => (
      <span
        ref={tipRef}
        id={id}
        popover="manual"
        role="tooltip"
        onPointerEnter={enter}
        onPointerLeave={leave}
        className="fixed inset-auto m-0 rounded-md border border-line bg-surface px-2 py-1 text-xs font-medium whitespace-nowrap text-fg shadow-md"
      >
        {text}
      </span>
    ),
  };
}

/**
 * One entry at every width: under md the dock's icon over the short label; from
 * md the icon, named by the full label, which shows from xl unless the sidebar
 * is collapsed and is visually hidden text otherwise.
 */
function NavLink({ item, collapsed, tooltip }: { item: ShellNavItem; collapsed: boolean; tooltip: boolean }) {
  const pathname = usePathname();
  const active = isActivePath(pathname, item.href);
  const tip = useTooltip("right");
  return (
    <>
      <Link
        href={item.href}
        aria-current={active ? "page" : undefined}
        {...(tooltip ? tip.trigger : {})}
        className={clsx(
          "flex min-h-16 w-full flex-col items-center justify-center gap-1 px-1 text-xs font-medium transition md:min-h-11 md:flex-row md:gap-3 md:rounded-lg md:px-0 md:text-sm",
          !collapsed && "xl:justify-start xl:px-3",
          active ? "text-accent-fg md:bg-accent-subtle" : "text-fg-muted hover:text-fg md:hover:bg-surface-hover",
        )}
      >
        <NavIcon href={item.href} active={active} />
        <span className="max-w-full text-center leading-tight hyphens-manual md:hidden">
          <ShortLabel text={item.shortLabel} />
        </span>
        <span className={clsx("max-md:hidden md:sr-only", !collapsed && "xl:not-sr-only")}>{item.label}</span>
      </Link>
      {tooltip && tip.tooltip(item.label)}
    </>
  );
}

/**
 * Phase 11, PR 0 (WCAG 2.5.3): the dock's short label. Its soft hyphens
 * (U+00AD, from es-MX.ts) break a long word at 320 px, but they stayed in the
 * link's name («Pendien­tes»), where control by voice may not find the word.
 * The hyphenated text is only seen; the name comes from the same word without
 * them, visually hidden.
 */
function ShortLabel({ text }: { text: string }) {
  const spoken = text.replaceAll("\u00AD", "");
  if (spoken === text) return text;
  return (
    <>
      <span aria-hidden="true">{text}</span>
      <span className="sr-only">{spoken}</span>
    </>
  );
}

function useSignOut() {
  return async () => {
    // D70: a notice still waiting for its page is not left to whoever signs in next in this tab.
    dropPendingNotice();
    const { auth } = createClient();
    // Without an answer from Auth, signOut() leaves the session in this browser: signing out of this device alone does not need one.
    const failed = await auth.signOut().then(({ error }) => error, (error: unknown) => error);
    if (failed) await auth.signOut({ scope: "local" });
    // D18 (PR 7h-1): a full load, so this person's theme and preferences do not stay on <html>.
    fullNavigate("/login");
  };
}

export function SignOutButton({ iconOnly = false, tooltipSide = "right" }: { iconOnly?: boolean; tooltipSide?: TooltipSide }) {
  const signOut = useSignOut();
  const tip = useTooltip(tooltipSide);
  return (
    <>
      <button
        type="button"
        onClick={signOut}
        {...(iconOnly ? tip.trigger : {})}
        className={clsx(
          // Only the page header holds it (PR 7d): its text and hover are the header bar's.
          "flex min-h-11 w-full items-center gap-3 rounded-lg text-sm font-medium text-on-header transition hover:bg-header-hover",
          iconOnly ? "min-w-11 justify-center" : "px-3",
        )}
      >
        <SignOutIcon className="h-5 w-5 shrink-0" />
        {iconOnly ? <span className="sr-only">Cerrar sesión</span> : <span>Cerrar sesión</span>}
      </button>
      {iconOnly && tip.tooltip("Cerrar sesión")}
    </>
  );
}

/** "Cerrar sesión" at the foot of the rail and the sidebar; under md it is in the header. */
function NavSignOut({ collapsed, tooltip }: { collapsed: boolean; tooltip: boolean }) {
  const signOut = useSignOut();
  const tip = useTooltip("right");
  return (
    <>
      <button
        type="button"
        onClick={signOut}
        {...(tooltip ? tip.trigger : {})}
        className={clsx(
          "flex min-h-11 w-full min-w-11 items-center justify-center gap-3 rounded-lg text-sm font-medium text-fg-muted transition hover:bg-surface-hover hover:text-danger-fg",
          !collapsed && "xl:justify-start xl:px-3",
        )}
      >
        <SignOutIcon className="h-5 w-5 shrink-0" />
        <span className={clsx("sr-only", !collapsed && "xl:not-sr-only")}>Cerrar sesión</span>
      </button>
      {tooltip && tip.tooltip("Cerrar sesión")}
    </>
  );
}

/** The layout the CSS shows at this width (Tailwind's md and xl). Only the tooltips depend on it. */
type NavLayout = "dock" | "rail" | "sidebar";
const RAIL_MEDIA = "(min-width: 48rem)";
const SIDEBAR_MEDIA = "(min-width: 80rem)";

function subscribeLayout(onChange: () => void) {
  const lists = [RAIL_MEDIA, SIDEBAR_MEDIA].map((query) => window.matchMedia(query));
  for (const list of lists) list.addEventListener("change", onChange);
  return () => {
    for (const list of lists) list.removeEventListener("change", onChange);
  };
}

function currentLayout(): NavLayout {
  if (window.matchMedia(SIDEBAR_MEDIA).matches) return "sidebar";
  return window.matchMedia(RAIL_MEDIA).matches ? "rail" : "dock";
}

// The server does not know the width: it renders the entries without tooltips,
// as the dock has none, and the browser adds them after hydration where the
// entries show icons only.
const serverLayout = (): NavLayout => "dock";

const dockItemClass = (active: boolean) =>
  clsx(
    "flex min-h-16 w-full flex-col items-center justify-center gap-1 px-1 text-xs font-medium transition",
    active ? "text-accent-fg" : "text-fg-muted hover:text-fg",
  );

/** The shell's navigation at every width (see the top of this file). PR 7f-2: `frost` is Glass's frost under the sidebar, which the shell draws. */
export function AppNavigation({ items, initialCollapsed, frost }: { items: ShellNavItem[]; initialCollapsed: boolean; frost?: ReactNode }) {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const [open, setOpen] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const dialogId = useId();
  const layout = useSyncExternalStore(subscribeLayout, currentLayout, serverLayout);
  const iconOnly = layout === "rail" || (layout === "sidebar" && collapsed);
  const { dock, more } = splitDock(items);
  const moreActive = more.some((item) => isActivePath(pathname, item.href));

  // A navigation from inside the dialog closes it.
  useEffect(() => setOpen(false), [pathname]);
  // The dialog is the dock's: from md it is display:none, and left open it would keep the
  // page from scrolling with the focus lost inside it. Widening the window closes it.
  useEffect(() => {
    if (layout !== "dock") setOpen(false);
  }, [layout]);

  function toggle() {
    const next = !collapsed;
    setCollapsed(next);
    document.cookie = sidebarCookie(next, window.location.protocol === "https:");
  }

  function closeMore() {
    setOpen(false);
    moreButton.current?.focus();
  }

  return (
    <nav
      aria-label="Principal"
      data-collapsed={collapsed ? "1" : "0"}
      className={clsx(
        "fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)]",
        "md:sticky md:inset-x-auto md:top-(--app-header-height) md:bottom-auto md:z-auto md:flex md:h-[calc(100dvh-var(--app-header-height))] md:w-20 md:shrink-0 md:flex-col md:border-t-0 md:border-r md:pb-0",
        !collapsed && "xl:w-64",
      )}
    >
      {/* PR 7f-2 (D18): in Glass, from 768 px, the frost under the sidebar (globals.css, [data-glass-nav-frost]):
          the shell's, drawn first; the boxes after it are positioned, so they paint over it without a z-index.
          The dock stays solid. */}
      {frost}
      <div className={clsx("relative hidden p-3 xl:flex", collapsed ? "justify-center" : "justify-end")}>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!collapsed}
          aria-controls={listId}
          aria-label={collapsed ? "Expandir menú" : "Contraer menú"}
          className="flex h-11 w-11 items-center justify-center rounded-lg text-fg-muted transition hover:bg-surface-hover hover:text-fg"
        >
          {collapsed ? <ExpandMenuIcon className={iconClass(false)} /> : <CollapseMenuIcon className={iconClass(false)} />}
        </button>
      </div>
      {/* D44: with large text the list can be taller than the window; from md it scrolls in its
          own box so the last modules and "Cerrar sesión" stay reachable. 9c PR 6b: collapsed
          too, now that the tooltips live in the top layer and no box can cut them. */}
      <ul id={listId} className="relative flex md:min-h-0 md:flex-1 md:flex-col md:gap-1 md:overflow-y-auto md:px-3 md:py-3 xl:py-0">
        {items.map((item, index) => (
          // Under md the dock keeps its first entries; the rest are in "Más".
          <li key={item.href} className={clsx("min-w-0 flex-1 md:flex-none", index >= dock.length && "max-md:hidden")}>
            <NavLink item={item} collapsed={collapsed} tooltip={iconOnly} />
          </li>
        ))}
        {more.length > 0 && (
          <li className="min-w-0 flex-1 md:hidden">
            <button
              ref={moreButton}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={open}
              aria-controls={open ? dialogId : undefined}
              onClick={() => setOpen(true)}
              className={dockItemClass(moreActive)}
            >
              <MoreIcon className={iconClass(moreActive)} />
              <span>Más</span>
            </button>
          </li>
        )}
      </ul>
      <div className="relative hidden border-t border-line p-3 md:block">
        <NavSignOut collapsed={collapsed} tooltip={iconOnly} />
      </div>
      {open && <MoreDialog id={dialogId} items={more} onClose={closeMore} />}
    </nav>
  );
}

/**
 * The rest of the modules, as a modal dialog: focus moves in and stays in
 * (Tab and Shift+Tab wrap), Esc or the close button closes it, and the focus
 * goes back to "Más".
 */
export function MoreDialog({ id, items, onClose }: { id: string; items: ShellNavItem[]; onClose: () => void }) {
  const pathname = usePathname();
  const panel = useRef<HTMLDivElement>(null);
  const titleId = `${id}-title`;

  useEffect(() => {
    if (panel.current) focusableIn(panel.current)[0]?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, []);

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (panel.current) trapTab(event, panel.current);
  }

  return (
    <div className="fixed inset-0 z-50 md:hidden">
      <div className="absolute inset-0 bg-overlay" aria-hidden="true" onClick={onClose} />
      <div
        ref={panel}
        id={id}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={onKeyDown}
        className="absolute inset-x-0 bottom-0 max-h-[80dvh] overflow-y-auto rounded-t-2xl border-t border-line bg-surface px-4 pt-2 pb-[calc(1rem+env(safe-area-inset-bottom))] shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <h2 id={titleId} className="text-base font-semibold text-fg">
            Más secciones
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="flex h-11 w-11 items-center justify-center rounded-lg text-fg-muted transition hover:bg-surface-hover hover:text-fg"
          >
            <CloseMenuIcon className={iconClass(false)} />
            <span className="sr-only">Cerrar</span>
          </button>
        </div>
        <ul className="mt-2 space-y-1">
          {items.map((item) => {
            const active = isActivePath(pathname, item.href);
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={clsx("flex min-h-11 items-center gap-3 rounded-lg px-3 text-sm font-medium transition", linkTone(active))}
                >
                  <NavIcon href={item.href} active={active} />
                  <span>{item.label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
