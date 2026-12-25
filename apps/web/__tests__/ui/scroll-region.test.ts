// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScrollRegion } from "@/components/ui/scroll-region";

/**
 * D59 (PR 7): the box a table scrolls in is a focusable region named after the
 * table only while it overflows and holds nothing focusable; a change of size
 * (ResizeObserver) says again which it is. Layout is faked: jsdom has none.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let resized: () => void = () => {};
let width = { scroll: 900, client: 640 };

beforeEach(() => {
  width = { scroll: 900, client: 640 };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => width.scroll });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width.client });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
});

async function show(withLink: boolean) {
  const cell = withLink ? createElement("a", { href: "/employees/1" }, "Ver perfil") : createElement("span", null, "Activo");
  // The children go as createElement's own argument; the props' type asks for them too.
  const props = { label: "Empleados" } as Parameters<typeof ScrollRegion>[0];
  await act(() => root.render(createElement(ScrollRegion, props, createElement("div", { role: "table" }, cell))));
}
const box = () => container.firstElementChild as HTMLElement;

describe("the scroller of a table (D59, PR 7)", () => {
  it("overflowing with nothing focusable inside: a region named after the table that takes the focus", async () => {
    await show(false);
    expect(box().getAttribute("role")).toBe("region");
    expect(box().getAttribute("aria-label")).toBe("Empleados");
    expect(box().tabIndex).toBe(0);
  });

  it("with a link inside, or with nothing overflowing, it is no region and no tab stop", async () => {
    await show(true);
    expect(box().hasAttribute("role")).toBe(false);
    expect(box().hasAttribute("tabindex")).toBe(false);
    await act(() => root.unmount());
    root = createRoot(container);
    width = { scroll: 640, client: 640 };
    await show(false);
    expect(box().hasAttribute("tabindex")).toBe(false);
  });

  it("a control the keyboard reaches is brought whole into view, and one a click focuses stays under the pointer (PR 7f-3)", async () => {
    await show(true);
    const link = container.querySelector("a") as HTMLElement;
    const into = vi.fn();
    link.scrollIntoView = into;
    const visible = vi.spyOn(link, "matches").mockReturnValue(false);
    act(() => link.focus());
    expect(into).not.toHaveBeenCalled();
    act(() => link.blur());
    // A text field matches :focus-visible on a click too.
    visible.mockReturnValue(true);
    act(() => {
      link.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      link.focus();
    });
    expect(into).not.toHaveBeenCalled();
    act(() => link.blur());
    await new Promise((resolve) => setTimeout(resolve));
    act(() => link.focus());
    expect(visible).toHaveBeenLastCalledWith(":focus-visible");
    expect(into.mock.calls).toEqual([[{ block: "nearest", inline: "nearest" }]]);
  });

  it("a change of size says again which it is", async () => {
    width = { scroll: 640, client: 640 };
    await show(false);
    expect(box().hasAttribute("tabindex")).toBe(false);
    width = { scroll: 900, client: 640 };
    await act(async () => resized());
    expect(box().tabIndex).toBe(0);
  });
});
