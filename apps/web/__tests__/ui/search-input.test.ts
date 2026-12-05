// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Phase 11, PR 0: /employees' search field. It has a label of its own (not only
 * the placeholder), and a search of the person's that reaches the URL late
 * never overwrites what they typed after it; a change of the URL from outside
 * (back, forward, a link) still shows in the field. One search is in flight at
 * a time: Next's router can mix two to the same path, and the older answer
 * could land last (table.spec.ts sees it in a real browser).
 */

const push = vi.fn<(href: string) => void>();
let params = new URLSearchParams();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push }),
  usePathname: () => "/employees",
  useSearchParams: () => params,
}));

import SearchInput from "@/components/search-input";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

function render() {
  act(() => root.render(createElement(SearchInput, { label: "Buscar empleados", placeholder: "Buscar por nombre…" })));
}

const input = () => container.querySelector<HTMLInputElement>("input[type=search]")!;

/** What the person types: the field's whole value, as the browser leaves it. */
function type(value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** The URL changes (one of the field's own searches arriving, or a change from outside): the router's new params. */
function urlBecomes(query: string) {
  params = new URLSearchParams(query);
  render();
}

async function wait(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  push.mockReset();
  params = new URLSearchParams();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("SearchInput (Phase 11, PR 0)", () => {
  it("has a visible label of its own, tied to the field, besides the placeholder", () => {
    render();
    const label = container.querySelector("label");
    expect(label?.textContent).toBe("Buscar empleados");
    expect(input().id).not.toBe("");
    expect(label?.htmlFor).toBe(input().id);
    expect(input().placeholder).toBe("Buscar por nombre…");
  });

  it("keeps what was typed when an earlier search of the field arrives late", async () => {
    render();
    type("Tor");
    await wait(400);
    expect(push).toHaveBeenLastCalledWith("/employees?q=Tor");

    // The person goes on typing before «Tor» reaches the URL, and then it does.
    type("Torres");
    urlBecomes("q=Tor");
    expect(input().value).toBe("Torres");

    await wait(400);
    expect(push).toHaveBeenLastCalledWith("/employees?q=Torres");
    urlBecomes("q=Torres");
    expect(input().value).toBe("Torres");
  });

  it("keeps the newest term when an older one it sent arrives after the newest left", async () => {
    render();
    type("Ana");
    await wait(400);
    type("Ana M");
    await wait(400);
    expect(push.mock.calls.map(([href]) => href)).toEqual(["/employees?q=Ana", "/employees?q=Ana+M"]);

    urlBecomes("q=Ana");
    expect(input().value).toBe("Ana M");
    urlBecomes("q=Ana+M");
    expect(input().value).toBe("Ana M");
  });

  it("shows a change of the URL from outside the field (back, forward, a link)", async () => {
    render();
    type("Ana");
    await wait(400);
    urlBecomes("q=Ana");
    expect(input().value).toBe("Ana");

    urlBecomes("");
    expect(input().value).toBe("");
    urlBecomes("q=Isabel");
    expect(input().value).toBe("Isabel");
  });

  it("sends one search at a time: what is typed while one is in flight waits for it, and only the newest goes out", async () => {
    // The navigation as an async transition: in flight until it lands.
    let land = () => {};
    push.mockImplementationOnce(() => new Promise<void>((resolve) => (land = resolve)));
    render();
    type("Tor");
    await wait(400);
    type("Torr");
    await wait(400);
    type("Torres");
    await wait(400);
    expect(push.mock.calls.map(([href]) => href), "both wait for «Tor»").toEqual(["/employees?q=Tor"]);

    await act(async () => land());
    urlBecomes("q=Tor");
    expect(push.mock.calls.map(([href]) => href)).toEqual(["/employees?q=Tor", "/employees?q=Torres"]);
    expect(input().value).toBe("Torres");
    urlBecomes("q=Torres");
    expect(input().value).toBe("Torres");
  });

  it("drops a term waiting for a search when the URL changes from outside", async () => {
    let land = () => {};
    push.mockImplementationOnce(() => new Promise<void>((resolve) => (land = resolve)));
    render();
    type("Ana");
    await wait(400);
    type("Ana M");
    await wait(400);
    // Back, while «Ana M» waits for «Ana».
    urlBecomes("q=Isabel");
    expect(input().value).toBe("Isabel");
    await act(async () => land());
    expect(push.mock.calls.map(([href]) => href)).toEqual(["/employees?q=Ana"]);
  });

  it("sends nothing for a term the URL already has, and the next search still goes out", async () => {
    urlBecomes("q=Ana");
    type("Ana M");
    type("Ana");
    await wait(400);
    expect(push).not.toHaveBeenCalled();
    type("Isa");
    await wait(400);
    expect(push).toHaveBeenLastCalledWith("/employees?q=Isa");
  });

  it("sends an empty field as no term, and the first page", async () => {
    urlBecomes("q=Ana&page=2");
    expect(input().value).toBe("Ana");
    type("");
    await wait(400);
    expect(push).toHaveBeenLastCalledWith("/employees?");
  });

  it("sends nothing after it unmounts", async () => {
    render();
    type("Ana");
    act(() => root.unmount());
    root = createRoot(container);
    await wait(400);
    expect(push).not.toHaveBeenCalled();
  });
});
