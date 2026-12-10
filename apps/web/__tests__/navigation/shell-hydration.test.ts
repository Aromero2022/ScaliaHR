// @vitest-environment jsdom
import { createRequire } from "node:module";
import type { ReactElement, ReactNode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * D41 (Phase 11, PR 5e): the protected shell hydrates when the page arrives
 * after the markup. Once a row of the RSC payload passes about 3,200
 * characters, React Flight sends each later element as a lazy reference in a
 * row of its own; the browser can start hydrating before that row arrives. The
 * React that Next.js 15 bundles for the App Router (the one that hydrates the
 * app, loaded here as it is) replays an HTML element that suspended on such a
 * child without moving its hydration cursor back, and reports a mismatch.
 * ProtectedShell keeps the page under a component (PageSlot).
 */

vi.mock("react", async () => {
  const { createRequire } = await import("node:module");
  const react = createRequire(import.meta.url)("next/dist/compiled/react");
  return { ...react, default: react };
});
vi.mock("react/jsx-runtime", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(import.meta.url)("next/dist/compiled/react/jsx-runtime");
});
vi.mock("react/jsx-dev-runtime", async () => {
  const { createRequire } = await import("node:module");
  return createRequire(import.meta.url)("next/dist/compiled/react/jsx-dev-runtime");
});
// Their own behaviour has its tests (navigation-dom, command-palette); here they are plain markup.
vi.mock("@/components/navigation/command-palette", async () => {
  const { createRequire } = await import("node:module");
  const { createElement } = createRequire(import.meta.url)("next/dist/compiled/react");
  return { CommandPalette: () => createElement("button", { type: "button" }, "Buscar") };
});
vi.mock("@/components/navigation/app-navigation", async () => {
  const { createRequire } = await import("node:module");
  const { createElement } = createRequire(import.meta.url)("next/dist/compiled/react");
  return {
    AppNavigation: () => createElement("nav", { "aria-label": "Principal" }),
    SignOutButton: () => createElement("button", { type: "button" }, "Cerrar sesión"),
  };
});

import { ProtectedShell } from "@/components/navigation/protected-shell";

const nodeRequire = createRequire(import.meta.url);
const React = nodeRequire("next/dist/compiled/react") as typeof import("react");
const { hydrateRoot } = nodeRequire("next/dist/compiled/react-dom/client") as typeof import("react-dom/client");
const { renderToString } = nodeRequire("next/dist/compiled/react-dom/server.node") as typeof import("react-dom/server");
const { createElement } = React;

type Chunk = { status: "pending" | "fulfilled"; value: unknown; listeners: ((value: unknown) => void)[]; then: (resolve: (value: unknown) => void) => void };

/**
 * A page as React Flight's client hands over an element of a later row: a lazy
 * whose chunk is pending when React first reads it. The chunk is filled in a
 * microtask, so it is there when React's work loop resumes after yielding.
 * `reads` counts the times React found it pending.
 */
function latePage(page: ReactElement): { node: ReactNode; reads: () => number } {
  const chunk: Chunk = {
    status: "pending",
    value: undefined,
    listeners: [],
    then(resolve) {
      if (chunk.status === "fulfilled") resolve(chunk.value);
      else chunk.listeners.push(resolve);
    },
  };
  let pendingReads = 0;
  const init = (payload: Chunk) => {
    if (payload.status === "fulfilled") return payload.value;
    if (pendingReads++ === 0) {
      queueMicrotask(() => {
        chunk.status = "fulfilled";
        chunk.value = page;
        for (const listener of chunk.listeners) listener(page);
      });
    }
    throw payload;
  };
  // React's lazy element, as Flight's createLazyChunkWrapper builds it.
  const node = { $$typeof: Symbol.for("react.lazy"), _payload: chunk, _init: init } as unknown as ReactNode;
  return { node, reads: () => pendingReads };
}

/** The page: its effect runs once React has committed it, hydrated or rendered again on the client. */
function Page({ onCommitted }: { onCommitted: () => void }) {
  React.useEffect(onCommitted, [onCommitted]);
  return createElement("section", null, createElement("h1", null, "Mi perfil"), createElement("p", null, "Contenido de la página"));
}

const props = { items: [{ href: "/dashboard", label: "Inicio", shortLabel: "Inicio" }], tools: [], people: false, initialCollapsed: false };

let container: HTMLElement | null = null;
let root: Root | null = null;
afterEach(() => {
  root?.unmount();
  root = null;
  container?.remove();
  container = null;
});

/**
 * Server HTML with the page in place, then the browser's hydration (in a
 * transition, as Next.js starts it) with the page late. Waits until the page
 * has committed and returns every error React reported, whether the late page
 * was read while pending, and whether the server's <h1> is still the node in
 * the document (a mismatch renders the tree again on the client).
 */
async function hydrateWithLatePage(shell: (children: ReactNode) => ReactElement) {
  let committed = false;
  const onCommitted = () => {
    committed = true;
  };
  container = document.createElement("div");
  container.innerHTML = renderToString(shell(createElement(Page, { onCommitted })));
  document.body.appendChild(container);
  const serverHeading = container.querySelector("main h1");
  expect(serverHeading).not.toBeNull();
  const late = latePage(createElement(Page, { onCommitted }));
  const errors: string[] = [];
  const report = (error: unknown) => errors.push(error instanceof Error ? error.message : String(error));
  React.startTransition(() => {
    root = hydrateRoot(container!, shell(late.node), { onRecoverableError: report, onCaughtError: report, onUncaughtError: report });
  });
  for (let i = 0; i < 200 && !committed; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  // A little longer, so an error React reports after the commit is counted too.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return {
    committed,
    errors,
    pendingReads: late.reads(),
    sameHeading: container.querySelector("main h1") === serverHeading,
    main: container.querySelector("main")?.textContent ?? "",
  };
}

describe("the protected shell's hydration with a page that arrives later (D41)", () => {
  // This one shows the harness reproduces the bug. If it fails after Next.js updates the React it
  // bundles, that React no longer has the bug, and PageSlot is no longer needed for it.
  it("fails with the page directly under an HTML element: the bundled React's replay claims it again", async () => {
    const result = await hydrateWithLatePage((children) => createElement("div", { className: "min-h-dvh" }, createElement("main", { id: "contenido" }, children)));
    expect(result.committed).toBe(true);
    expect(result.pendingReads).toBeGreaterThan(0);
    expect(result.errors.some((message) => message.includes("Hydration failed"))).toBe(true);
    expect(result.sameHeading).toBe(false);
  });

  it("hydrates ProtectedShell without a mismatch, keeping the server's page in its <main>", async () => {
    const result = await hydrateWithLatePage((children) => createElement(ProtectedShell, props, children));
    expect(result.committed).toBe(true);
    expect(result.pendingReads).toBeGreaterThan(0);
    expect(result.errors).toEqual([]);
    expect(result.sameHeading).toBe(true);
    expect(result.main).toBe("Mi perfilContenido de la página");
  });
});
