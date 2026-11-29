// @vitest-environment jsdom
import { Fragment, createElement, act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** D36 and D44: the page skeleton of a slow in-app navigation, drawn on the client. */

const nav = vi.hoisted(() => ({ pathname: "/dashboard", search: "" }));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
}));

import { NavigationMain, navigationTarget, skeletonShape, startNavigation } from "@/components/navigation/navigation-skeleton";
import { SkeletonPage, type SkeletonShape } from "@/components/ui/skeleton";
import { SKELETON_DELAY_MS } from "@/lib/navigation/skeleton-delay";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const render = (element: React.ReactElement) => act(() => root.render(element));

beforeEach(() => {
  nav.pathname = "/dashboard";
  nav.search = "";
  window.history.replaceState(null, "", "/dashboard");
  container = document.createElement("div");
  document.body.appendChild(container);
  // Like Next's <Link>: the router navigates, not the browser (jsdom cannot).
  container.addEventListener("click", (e) => e.preventDefault());
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("skeletonShape (D36)", () => {
  it("draws the shape of the page the navigation goes to", () => {
    expect(skeletonShape("/employees")).toBe("list");
    expect(skeletonShape("/dashboard")).toBe("dashboard");
    expect(skeletonShape("/profile")).toBe("profile");
    expect(skeletonShape("/employees/0b4c0a52-1d2e-4c55-9f5e-3a1f8c7e9d10")).toBe("profile");
    expect(skeletonShape("/org-chart")).toBe("generic");
    expect(skeletonShape("/employees/x/history")).toBe("generic");
  });
});

describe("SkeletonPage shapes (D36)", () => {
  it.each(["generic", "list", "dashboard", "profile"] as SkeletonShape[])("%s announces loading once and draws decorative blocks", async (shape) => {
    await render(createElement(SkeletonPage, { shape }));
    const region = container.querySelector("[role='status']")!;
    expect(region.getAttribute("data-shape")).toBe(shape);
    expect(region.querySelectorAll(".sr-only")).toHaveLength(1);
    expect(region.querySelector(".sr-only")!.textContent).toBe("Cargando…");
    expect(region.querySelectorAll(".skeleton-block[aria-hidden='true']").length).toBeGreaterThan(3);
  });
});

describe("navigationTarget (D36)", () => {
  const at = new URL("/dashboard?x=1", window.location.origin) as unknown as Location;
  const click = (link: Partial<HTMLAnchorElement> & { href: string }, init: MouseEventInit = {}) => {
    const a = Object.assign(document.createElement("a"), link);
    const span = a.appendChild(document.createElement("span"));
    container.appendChild(a);
    const event = new MouseEvent("click", { button: 0, ...init });
    Object.defineProperty(event, "target", { value: span });
    return navigationTarget(event, at);
  };

  it("is the path of an in-app link, also when the click lands on a child", () => {
    expect(click({ href: "/employees" })).toBe("/employees");
    expect(click({ href: "/dashboard?x=2" })).toBe("/dashboard");
  });

  it("is null for clicks that do not navigate in the app", () => {
    expect(click({ href: "/dashboard?x=1" }), "the same page").toBeNull();
    expect(click({ href: "/dashboard?x=1#goals" }), "a fragment of the same page").toBeNull();
    expect(click({ href: "https://example.com/employees" }), "another site").toBeNull();
    expect(click({ href: "/employees", target: "_blank" }), "a new tab").toBeNull();
    expect(click({ href: "/employees" }, { ctrlKey: true }), "ctrl+click").toBeNull();
    expect(click({ href: "/employees" }, { metaKey: true }), "cmd+click").toBeNull();
    expect(click({ href: "/employees" }, { button: 1 }), "middle button").toBeNull();
  });
});

describe("NavigationMain (D36)", () => {
  // createElement takes children as arguments; the layout passes them as JSX.
  const Main = NavigationMain as (props: { className: string; children?: ReactNode }) => React.ReactElement;
  const mainWith = (...nodes: ReactNode[]) => createElement(Main, { className: "main" }, createElement(Fragment, null, ...nodes));
  const page = () =>
    mainWith(
      createElement("h1", null, "Inicio"),
      createElement("a", { href: "/employees" }, "Empleados"),
      createElement("a", { href: "/dashboard" }, "Inicio"),
    );
  const main = () => container.querySelector("main")!;
  const live = () => main().querySelector("[aria-live='polite']")!;
  const skeleton = () => main().querySelector("[data-shape]");
  const content = () => main().querySelector("h1")!.parentElement!;
  const go = (name: string) => act(() => [...main().querySelectorAll("a")].find((a) => a.textContent === name)!.click());

  it("draws the destination's skeleton after SKELETON_DELAY_MS, announces it, and removes it when the page arrives", async () => {
    vi.useFakeTimers();
    await render(page());
    expect(main().id).toBe("contenido");
    expect(main().hasAttribute("aria-busy")).toBe(false);
    expect(live().textContent).toBe("");

    go("Empleados");
    expect(main().getAttribute("aria-busy")).toBe("true");
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS - 1));
    expect(skeleton(), "not before the delay").toBeNull();
    expect(content().hidden).toBe(false);

    act(() => vi.advanceTimersByTime(1));
    expect(skeleton()!.getAttribute("data-shape")).toBe("list");
    expect(skeleton()!.closest("[aria-hidden='true']"), "announced by the live region, not twice").not.toBeNull();
    expect(live().textContent).toBe("Cargando…");
    expect(content().hidden).toBe(true);

    nav.pathname = "/employees";
    await render(page());
    expect(skeleton()).toBeNull();
    expect(main().hasAttribute("aria-busy")).toBe(false);
    expect(live().textContent).toBe("");
    expect(content().hidden).toBe(false);
  });

  it("never shows when the page arrives before the delay", async () => {
    vi.useFakeTimers();
    await render(page());
    go("Empleados");
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS - 50));
    nav.pathname = "/employees";
    await render(page());
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS * 4));
    expect(skeleton()).toBeNull();
    expect(live().textContent).toBe("");
    expect(main().hasAttribute("aria-busy")).toBe(false);
  });

  it("ends the wait when only the query changes (another page of the list)", async () => {
    vi.useFakeTimers();
    nav.pathname = "/employees";
    window.history.replaceState(null, "", "/employees");
    await render(mainWith(createElement("h1", null, "Empleados"), createElement("a", { href: "/employees?page=2" }, "Siguiente")));
    go("Siguiente");
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS));
    expect(skeleton()!.getAttribute("data-shape")).toBe("list");
    nav.search = "page=2";
    await render(mainWith(createElement("h1", null, "Empleados"), createElement("a", { href: "/employees?page=3" }, "Siguiente")));
    expect(skeleton()).toBeNull();
  });

  it("waits for navigations without a link too (the command palette's startNavigation)", async () => {
    vi.useFakeTimers();
    await render(page());
    act(() => startNavigation("/profile"));
    expect(main().getAttribute("aria-busy")).toBe("true");
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS));
    expect(skeleton()!.getAttribute("data-shape")).toBe("profile");
    act(() => startNavigation("/dashboard"));
    nav.pathname = "/profile";
    await render(page());
    expect(skeleton()).toBeNull();
  });

  it("starts no wait for a link to the page already open", async () => {
    vi.useFakeTimers();
    await render(page());
    go("Inicio");
    act(() => vi.advanceTimersByTime(SKELETON_DELAY_MS * 4));
    expect(skeleton()).toBeNull();
    expect(main().hasAttribute("aria-busy")).toBe(false);
  });
});
