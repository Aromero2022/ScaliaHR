// @vitest-environment jsdom
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * D41 (Phase 11, PR 5e): the protected shell hydrates when the page arrives
 * after the markup. React Flight sends any element past 3,200 bytes of a row as
 * a lazy reference in a later row; the browser can start hydrating before it
 * arrives. The React that Next.js 15 bundles for the App Router (the one that
 * hydrates the app, loaded here as it is) replays an HTML element that suspended
 * on such a child without moving its hydration cursor back, and reports a
 * mismatch. ProtectedShell keeps the page under a component (PageSlot). The
 * first test shows the failure with the page directly under <main>, so the
 * second cannot pass for lack of a late child.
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
 * whose chunk is pending when React first reads it, and that arrives a moment
 * later (here, in the next microtask, while the hydration has yielded).
 */
function latePage(page: React.ReactElement): React.ReactNode {
  const chunk: Chunk = {
    status: "pending",
    value: undefined,
    listeners: [],
    then(resolve) {
      if (chunk.status === "fulfilled") resolve(chunk.value);
      else chunk.listeners.push(resolve);
    },
  };
  let scheduled = false;
  const init = (payload: Chunk) => {
    if (payload.status === "fulfilled") return payload.value;
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        chunk.status = "fulfilled";
        chunk.value = page;
        for (const listener of chunk.listeners) listener(page);
      });
    }
    throw payload;
  };
  return { $$typeof: Symbol.for("react.lazy"), _payload: chunk, _init: init } as unknown as React.ReactNode;
}

const page = () => createElement("section", null, createElement("h1", null, "Mi perfil"), createElement("p", null, "Contenido de la página"));
const props = { items: [{ href: "/dashboard", label: "Inicio", shortLabel: "Inicio" }], tools: [], people: false, initialCollapsed: false };

let container: HTMLElement | null = null;
afterEach(() => {
  container?.remove();
  container = null;
});

/** Server HTML with the page in place, then the browser's hydration (in a transition, as Next.js starts it) with the page late. */
async function hydrateWithLatePage(shell: (children: React.ReactNode) => React.ReactElement): Promise<{ errors: string[]; main: string }> {
  container = document.createElement("div");
  container.innerHTML = renderToString(shell(page()));
  document.body.appendChild(container);
  const errors: string[] = [];
  React.startTransition(() => {
    hydrateRoot(container!, shell(latePage(page())), {
      onRecoverableError: (error) => errors.push(error instanceof Error ? error.message : String(error)),
    });
  });
  for (let i = 0; i < 100 && !container.querySelector("main h1"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { errors, main: container.querySelector("main")?.textContent ?? "" };
}

describe("the protected shell's hydration with a page that arrives later (D41)", () => {
  it("fails with the page directly under an HTML element: the bundled React's replay claims it again", async () => {
    const { errors } = await hydrateWithLatePage((children) => createElement("div", { className: "min-h-dvh" }, createElement("main", { id: "contenido" }, children)));
    expect(errors.some((message) => message.includes("Hydration failed"))).toBe(true);
  });

  it("hydrates ProtectedShell without a mismatch, with the page in its <main>", async () => {
    const { errors, main } = await hydrateWithLatePage((children) => createElement(ProtectedShell, props, children));
    expect(errors).toEqual([]);
    expect(main).toBe("Mi perfilContenido de la página");
  });
});
