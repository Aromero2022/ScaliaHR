// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NAV_ITEMS } from "@/lib/navigation/nav-config";

/**
 * D41: the navigation in a DOM. One <nav> for every width, which CSS lays out
 * as the dock, the rail or the sidebar; jsdom applies no CSS, so these tests
 * read the classes that hide or show each part, and the e2e checks the layout
 * in Chrome. The "Más" dialog keeps the keyboard inside and gives the focus
 * back; icon-only links are named by hidden text, not by their tooltip; the
 * sidebar writes its cookie; and each module is listed once. 9c PR 6b: the
 * tooltips are popovers in the top layer that describe their control; jsdom
 * has no Popover API, so showPopover/hidePopover are stubbed here. jsdom has no
 * matchMedia either: it is stubbed with the window width of each test.
 */

let pathname = "/dashboard";
vi.mock("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...rest }, children),
}));
const signOut = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ auth: { signOut } }) }));

const fullNavigate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/navigation/full-reload", async () => ({
  ...(await vi.importActual<typeof import("@/lib/navigation/full-reload")>("@/lib/navigation/full-reload")),
  fullNavigate,
}));

import { AppNavigation, SignOutButton } from "@/components/navigation/app-navigation";
import { PENDING_NOTICE_KEY } from "@/lib/navigation/full-reload";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const items = NAV_ITEMS.map(({ href, label, shortLabel }) => ({ href, label, shortLabel }));
let container: HTMLElement;
let root: Root;

/** The window width that the matchMedia stub answers for (min-width queries in rem, 16 px each). */
let width = 360;
const mediaListeners = new Set<() => void>();
function setWidth(next: number) {
  width = next;
  for (const listener of mediaListeners) listener();
}

const nativeMatches = Element.prototype.matches;
beforeEach(() => {
  width = 360;
  mediaListeners.clear();
  window.matchMedia = (query: string) => {
    const rem = /\(min-width: ([\d.]+)rem\)/.exec(query);
    if (!rem) throw new Error(`unexpected media query: ${query}`);
    return {
      get matches() {
        return width >= Number(rem[1]) * 16;
      },
      addEventListener: (_: string, listener: () => void) => mediaListeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => mediaListeners.delete(listener),
    } as unknown as MediaQueryList;
  };
  // jsdom has no :focus-visible heuristics; here any focus counts as keyboard focus.
  Element.prototype.matches = function (this: Element, selector: string) {
    return selector === ":focus-visible" ? this === document.activeElement : nativeMatches.call(this, selector);
  };
  HTMLElement.prototype.showPopover = function (this: HTMLElement) {
    this.dataset.open = "1";
  };
  HTMLElement.prototype.hidePopover = function (this: HTMLElement) {
    delete this.dataset.open;
  };
  pathname = "/dashboard";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  Element.prototype.matches = nativeMatches;
  act(() => root.unmount());
  container.remove();
});

const render = (element: React.ReactElement) => act(() => root.render(element));
const key = (target: Element, init: KeyboardEventInit) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
/** Text a screen reader reads for an element: everything but aria-hidden subtrees. */
const accessibleText = (el: Element): string =>
  [...el.childNodes]
    .map((n) => (n.nodeType === 3 ? n.textContent : n instanceof Element && n.getAttribute("aria-hidden") !== "true" ? accessibleText(n) : ""))
    .join("")
    .trim();

const nav = (props: { items?: typeof items; initialCollapsed?: boolean } = {}) =>
  createElement(AppNavigation, { items: props.items ?? items, initialCollapsed: props.initialCollapsed ?? false });
/** The list entries the dock shows: the rest carry max-md:hidden (they are in "Más"). */
const dockLinks = () => [...container.querySelectorAll("nav > ul > li:not(.max-md\\:hidden) > a")];

describe("one navigation for every width (D41)", () => {
  it("renders one <nav> with each module once, and no tooltip on the server", () => {
    const html = renderToString(nav());
    expect(html.match(/<nav[\s>]/g)).toHaveLength(1);
    expect(html.match(/aria-label="Principal"/g)).toHaveLength(1);
    for (const item of items) expect(html.split(`href="${item.href}"`)).toHaveLength(2);
    expect(html).not.toContain('role="tooltip"');
    expect(html).not.toContain("aria-describedby");
  });
});

describe("mobile dock and the Más dialog (D41)", () => {
  it("shows 4 modules and Más, and marks the current page", async () => {
    await render(nav());
    const links = dockLinks();
    expect(links.map((a) => a.getAttribute("href"))).toEqual(items.slice(0, 4).map((i) => i.href));
    expect(links[0].getAttribute("aria-current")).toBe("page");
    expect(links[1].hasAttribute("aria-current")).toBe(false);
    // The dock shows the short label; the full one is display:none under md.
    // Phase 11, PR 0 (WCAG 2.5.3): the soft hyphens that break the word are
    // only seen; the name a screen reader or voice control gets has none.
    const short = links[1].querySelector("span.md\\:hidden")!;
    expect(items[1].shortLabel).toContain("\u00AD");
    expect(short.querySelector("[aria-hidden='true']")!.textContent).toBe(items[1].shortLabel);
    expect(accessibleText(short)).toBe(items[1].shortLabel.replaceAll("\u00AD", ""));
    for (const a of links) expect(accessibleText(a)).not.toContain("\u00AD");
    expect(links[1].querySelector("span.max-md\\:hidden")!.textContent).toBe(items[1].label);
    expect(links.some((a) => a.hasAttribute("aria-describedby"))).toBe(false);
    const more = container.querySelector("button[aria-haspopup='dialog']")!;
    expect(more.closest("li")!.className).toContain("md:hidden");
    expect(accessibleText(more)).toBe("Más");
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens a modal dialog with the focus inside, wraps Tab and Shift+Tab, and Esc returns the focus to Más", async () => {
    await render(nav());
    const more = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    more.focus();
    await act(async () => more.click());

    const dialog = container.querySelector("[role='dialog']")!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe("Más secciones");
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(more.getAttribute("aria-controls")).toBe(dialog.id);

    const focusables = [...dialog.querySelectorAll<HTMLElement>("a[href], button")];
    expect(focusables.map((el) => el.getAttribute("href") ?? accessibleText(el))).toEqual([
      "Cerrar",
      ...items.slice(4).map((i) => i.href),
    ]);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    expect(document.activeElement).toBe(first);

    last.focus();
    await key(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    await key(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    await key(last, { key: "Escape" });
    expect(container.querySelector("[role='dialog']")).toBeNull();
    expect(document.activeElement).toBe(more);
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("closes with its button too, and highlights Más when the current page is inside it", async () => {
    pathname = "/admin-center";
    await render(nav());
    const more = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    expect(more.className).toContain("text-accent-fg");
    await act(async () => more.click());
    const dialog = container.querySelector("[role='dialog']")!;
    expect(dialog.querySelector("a[href='/admin-center']")!.getAttribute("aria-current")).toBe("page");
    const close = [...dialog.querySelectorAll("button")].find((b) => accessibleText(b) === "Cerrar")!;
    await act(async () => close.click());
    expect(container.querySelector("[role='dialog']")).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("closes when the window widens past the dock, and the page scrolls again", async () => {
    await render(nav());
    const more = container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!;
    await act(async () => more.click());
    expect(container.querySelector("[role='dialog']")).not.toBeNull();
    expect(document.body.style.overflow).toBe("hidden");
    await act(async () => setWidth(1024));
    expect(container.querySelector("[role='dialog']")).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.body.style.overflow).toBe("");
  });

  it("has no Más when 5 modules or fewer are visible", async () => {
    await render(nav({ items: items.slice(0, 5) }));
    expect(dockLinks()).toHaveLength(5);
    expect(container.querySelector("button[aria-haspopup='dialog']")).toBeNull();
  });
});

/** The tooltip that describes a control (aria-describedby). */
const tooltipOf = (el: Element) => document.getElementById(el.getAttribute("aria-describedby") ?? "")!;
/** The full label of a link: visible from xl, visually hidden text on the rail. */
const fullLabel = (link: Element) => link.querySelector("span.max-md\\:hidden")!;

describe("tablet rail (D41)", () => {
  it("names each link with hidden text; a popover tooltip in the top layer describes it (9c PR 6b)", async () => {
    width = 1024;
    await render(nav());
    for (const item of items) {
      const link = container.querySelector(`a[href='${item.href}']`)!;
      expect(link.hasAttribute("aria-label")).toBe(false);
      expect(fullLabel(link).textContent).toBe(item.label);
      expect(fullLabel(link).className).toContain("md:sr-only");
      const tooltip = tooltipOf(link);
      expect(tooltip.getAttribute("role")).toBe("tooltip");
      expect(tooltip.getAttribute("popover")).toBe("manual");
      expect(tooltip.textContent).toBe(item.label);
      expect(link.contains(tooltip)).toBe(false);
    }
    const signOut = [...container.querySelectorAll("nav button")].find((b) => accessibleText(b) === "Cerrar sesión")!;
    expect(signOut.closest("div")!.className).toContain("md:block");
    expect(tooltipOf(signOut).textContent).toBe("Cerrar sesión");
  });

  it("shows the tooltip on focus, hides it with Esc and shows it again on the next focus (WCAG 1.4.13)", async () => {
    width = 1024;
    await render(nav());
    const link = container.querySelector<HTMLAnchorElement>("a[href='/employees']")!;
    const tooltip = tooltipOf(link);
    expect(tooltip.dataset.open).toBeUndefined();
    await act(async () => link.focus());
    expect(tooltip.dataset.open).toBe("1");
    await key(document.body, { key: "Escape" });
    expect(tooltip.dataset.open).toBeUndefined();
    expect(document.activeElement).toBe(link);
    await act(async () => link.blur());
    await act(async () => link.focus());
    expect(tooltip.dataset.open).toBe("1");
  });

  it("drops the tooltips when the window narrows to the dock", async () => {
    width = 1024;
    await render(nav());
    expect(container.querySelector("a[href='/employees']")!.hasAttribute("aria-describedby")).toBe(true);
    await act(async () => setWidth(360));
    expect(container.querySelector("a[href='/employees']")!.hasAttribute("aria-describedby")).toBe(false);
    expect(container.querySelector("[role='tooltip']")).toBeNull();
  });
});

describe("header sign-out on mobile (D41)", () => {
  it("places its tooltip in the top layer inside the window, so it never widens a 320 px page (WCAG 1.4.10)", async () => {
    await render(createElement(SignOutButton, { iconOnly: true, tooltipSide: "below" }));
    const button = container.querySelector("button")!;
    expect(accessibleText(button)).toBe("Cerrar sesión");
    const tooltip = tooltipOf(button);
    expect(tooltip.className).toContain("fixed");
    await act(async () => button.focus());
    expect(tooltip.dataset.open).toBe("1");
    // jsdom lays out nothing (every box is 0): the position is clamped to 4 px inside the window.
    expect(tooltip.style.left).toBe("4px");
    expect(Number.parseFloat(tooltip.style.top)).toBeGreaterThanOrEqual(4);
  });
});

describe("sign-out (D70)", () => {
  beforeEach(() => void vi.clearAllMocks());

  it("drops a notice still waiting before Auth signs out, so whoever signs in next in this tab never sees it", async () => {
    window.sessionStorage.setItem(PENDING_NOTICE_KEY, JSON.stringify({ text: "Creamos Familia A.", path: "/dashboard", from: 1 }));
    let atSignOut: string | null | undefined;
    signOut.mockImplementationOnce(async () => {
      atSignOut = window.sessionStorage.getItem(PENDING_NOTICE_KEY);
      expect(fullNavigate).not.toHaveBeenCalled();
      return { error: null };
    });
    await render(createElement(SignOutButton));
    await act(async () => container.querySelector("button")!.click());
    expect(signOut).toHaveBeenCalledOnce();
    expect(atSignOut).toBeNull();
    // D18 (PR 7h-1): the login comes in full, so <html> keeps nothing of this person's theme and preferences.
    expect(fullNavigate).toHaveBeenCalledExactlyOnceWith("/login");
  });

  // signOut() answers with the error and keeps the session when Auth does not answer (auth-js); «local» removes it first.
  it.each([
    ["answers with an error", async () => ({ error: new Error("fetch failed") })],
    ["throws", async () => Promise.reject(new Error("lock"))],
  ])("signs this device out when Auth %s, before the login opens", async (_name, refuse) => {
    signOut.mockImplementationOnce(refuse).mockImplementationOnce(async () => {
      expect(fullNavigate).not.toHaveBeenCalled();
      return { error: new Error("fetch failed") };
    });
    await render(createElement(SignOutButton));
    await act(async () => container.querySelector("button")!.click());
    expect(signOut.mock.calls).toEqual([[], [{ scope: "local" }]]);
    expect(fullNavigate).toHaveBeenCalledExactlyOnceWith("/login");
  });
});

describe("desktop sidebar (D41)", () => {
  it("collapses, writes the cookie with Path, SameSite and no Secure on http, and expands again", async () => {
    width = 1440;
    const written: string[] = [];
    const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, "cookie")!;
    Object.defineProperty(document, "cookie", { configurable: true, set: (v: string) => written.push(v), get: () => "" });
    try {
      await render(nav());
      const toggle = container.querySelector<HTMLButtonElement>("button[aria-controls]")!;
      expect(toggle.closest("div")!.className).toContain("xl:flex");
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(toggle.getAttribute("aria-label")).toBe("Contraer menú");
      expect(document.getElementById(toggle.getAttribute("aria-controls")!)).not.toBeNull();
      // Expanded, the labels show and nothing needs a tooltip.
      expect(fullLabel(container.querySelector("a[href='/profile']")!).className).toContain("xl:not-sr-only");
      expect(container.querySelector("[role='tooltip']")).toBeNull();
      await act(async () => toggle.click());
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector("nav")!.getAttribute("data-collapsed")).toBe("1");
      await act(async () => toggle.click());
      expect(written).toEqual([
        "scalia_sidebar=1; Path=/; SameSite=Lax; Max-Age=31536000",
        "scalia_sidebar=0; Path=/; SameSite=Lax; Max-Age=31536000",
      ]);
    } finally {
      Object.defineProperty(document, "cookie", descriptor);
      delete (document as { cookie?: string }).cookie;
    }
  });

  it("starts collapsed when the server read the cookie as collapsed: icons named by hidden text, with tooltips", async () => {
    width = 1440;
    await render(nav({ initialCollapsed: true }));
    expect(container.querySelector("nav")!.getAttribute("data-collapsed")).toBe("1");
    const link = container.querySelector("a[href='/profile']")!;
    expect(fullLabel(link).textContent).toBe("Mi perfil");
    expect(fullLabel(link).className).not.toContain("xl:not-sr-only");
    expect(tooltipOf(link).textContent).toBe("Mi perfil");
  });
});

describe("each module once (D41)", () => {
  it("the navigation lists exactly the filtered items, and Más lists the ones the dock leaves out", async () => {
    const visible = items.filter((i) => i.href !== "/lms" && i.href !== "/skills-hub");
    const hrefs = (root: ParentNode) => [...root.querySelectorAll("a[href]")].map((a) => a.getAttribute("href"));
    await render(nav({ items: visible }));
    expect(hrefs(container)).toEqual(visible.map((i) => i.href));
    await act(async () => container.querySelector<HTMLButtonElement>("button[aria-haspopup='dialog']")!.click());
    expect(hrefs(container.querySelector("[role='dialog']")!)).toEqual(visible.slice(4).map((i) => i.href));
  });
});
