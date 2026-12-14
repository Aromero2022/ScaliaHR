// @vitest-environment jsdom
import { createElement, act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReloadNotice } from "@/components/navigation/reload-notice";
import { ToastProvider } from "@/components/ui/toast";
import { NOTICE_MAX_LENGTH, PENDING_NOTICE_KEY, dropPendingNotice } from "@/lib/navigation/full-reload";
import { takePendingNotice } from "@/lib/navigation/pending-notice";

// The check ReloadNotice loads on demand, watched: with nothing waiting it is never loaded.
vi.mock("@/lib/navigation/pending-notice", async (original) => {
  const actual = await original<typeof import("@/lib/navigation/pending-notice")>();
  return { ...actual, takePendingNotice: vi.fn(actual.takePendingNotice) };
});

/**
 * D59 (PR 7): a saved change that reloads the page (fullReload) leaves its
 * notice in sessionStorage; once the page has loaded, ReloadNotice takes it
 * once, puts the focus on the page's content and shows it as the toast.
 *
 * D70 (Phase 11): the notice is the destination's. It carries the page it was
 * left for and the document that left it: only that page says it, and the
 * leaving document never does (even when it renders that page itself before
 * it unloads). It is said once the destination's document has arrived. Its
 * check (zod) loads only when something waits.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const toastText = () => container.querySelector("[role='status']")?.textContent ?? "";
const toastCount = () => container.querySelectorAll("[role='status'] p").length;
const stored = () => window.sessionStorage.getItem(PENDING_NOTICE_KEY);

/** A notice as fullReload/fullNavigate leave it; by default for this page, from another document (the one that left). */
function leave(text: string, { path = window.location.pathname, from = performance.timeOrigin + 1 } = {}) {
  window.sessionStorage.setItem(PENDING_NOTICE_KEY, JSON.stringify({ text, path, from }));
}

function tree() {
  return createElement(ToastProvider, null, createElement("main", { id: "contenido", tabIndex: -1 }, createElement(ReloadNotice)));
}

/** The check ReloadNotice loads on demand has loaded and run. */
async function settle() {
  await act(async () => {
    await vi.dynamicImportSettled();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function load(strict = false) {
  await act(() => root.render(strict ? createElement(StrictMode, null, tree()) : tree()));
  await settle();
}

/** The document is still arriving (readyState "loading") until `arrive` runs: DOMContentLoaded. */
function stillLoading() {
  Object.defineProperty(document, "readyState", { configurable: true, get: () => "loading" });
  return async () => {
    act(() => {
      delete (document as { readyState?: unknown }).readyState;
      document.dispatchEvent(new Event("DOMContentLoaded"));
    });
    await settle();
  };
}

beforeEach(() => {
  vi.mocked(takePendingNotice).mockClear();
  window.sessionStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (document as { readyState?: unknown }).readyState;
  (document.activeElement as HTMLElement | null)?.blur();
});

describe("the notice of a full reload (D59, PR 7)", () => {
  it("is taken once", () => {
    leave("Cambio de puesto registrado");
    expect(takePendingNotice()).toBe("Cambio de puesto registrado");
    expect(takePendingNotice()).toBeNull();
    expect(stored()).toBeNull();
  });

  it("after the load: the focus on the page's content, then the toast; a later load says nothing", async () => {
    leave("Cambio de compensación registrado");
    await load();
    expect(document.activeElement?.id).toBe("contenido");
    expect(toastText()).toContain("Cambio de compensación registrado");
    expect(stored()).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    await load();
    expect(toastText()).toBe("");
  });

  // D68 (PR 6a): an action that revalidates (revalidateTag) renders the layout again in the page that is about to
  // unload, with a new toast context. That page must not take the notice fullReload has just left for the next load.
  it("a page that is still open does not take the notice left for the next load when it renders again", async () => {
    await load();
    leave("Guardamos la configuración de la empresa.", { from: performance.timeOrigin });
    await load();
    expect(toastText()).toBe("");
    expect(stored()).not.toBeNull();
  });

  it("without a notice, nothing happens, and the check (zod) is never loaded (D70)", async () => {
    await load();
    expect(document.activeElement?.id).not.toBe("contenido");
    expect(toastText()).toBe("");
    expect(takePendingNotice).not.toHaveBeenCalled();
  });
});

describe("the destination's pending notice (D70)", () => {
  // The required password change: the leaving page renders /dashboard itself (its guard redirects in the action's
  // answer) and mounts this layout before the full load arrives. It must leave the notice for that load.
  it("the document that left it never takes it, even on the destination's own path; the next document does", async () => {
    leave("Tu contraseña se cambió y se cerraron tus otras sesiones.", { from: performance.timeOrigin });
    await load();
    expect(toastText()).toBe("");
    expect(JSON.parse(stored() ?? "null")).toMatchObject({ text: "Tu contraseña se cambió y se cerraron tus otras sesiones." });

    // The next document: another performance.timeOrigin.
    leave("Tu contraseña se cambió y se cerraron tus otras sesiones.");
    act(() => root.unmount());
    root = createRoot(container);
    await load();
    expect(toastText()).toContain("Tu contraseña se cambió y se cerraron tus otras sesiones.");
    expect(stored()).toBeNull();
  });

  // The order of the checks: the leaving document keeps its notice whatever page it is for (it may render another
  // page itself before it unloads, as /password-change renders /dashboard), and only then is the path compared.
  it("a notice this document left for another page stays for the page about to load", async () => {
    leave("Creamos Familia A.", { path: "/admin-center/manage-data/job_family/otro", from: performance.timeOrigin });
    await load();
    expect(toastText()).toBe("");
    expect(stored()).not.toBeNull();
  });

  it("a notice of the longest length is said", async () => {
    leave("x".repeat(NOTICE_MAX_LENGTH));
    await load();
    expect(toastText()).toContain("x".repeat(NOTICE_MAX_LENGTH));
  });

  it("the text is said as text, never as markup", async () => {
    leave("Creamos <b>Familia</b> A.");
    await load();
    expect(toastText()).toContain("Creamos <b>Familia</b> A.");
    expect(container.querySelector("[role='status'] b")).toBeNull();
  });

  it("left for another page: dropped there, never said (and not kept for later)", async () => {
    leave("Creamos Familia A.", { path: "/admin-center/manage-data/job_family/otro" });
    await load();
    expect(toastText()).toBe("");
    expect(document.activeElement?.id).not.toBe("contenido");
    expect(stored()).toBeNull();
  });

  it.each([
    ["a notice of the format before D70 (plain text)", "Cambio de puesto registrado"],
    ["text that is not JSON", "{"],
    ["an empty text", JSON.stringify({ text: "", path: "/", from: 1 })],
    ["a path that is not a pathname", JSON.stringify({ text: "Hola", path: "https://otro.example/", from: 1 })],
    ["a document that is not a number", JSON.stringify({ text: "Hola", path: "/", from: "1" })],
    ["an extra field", JSON.stringify({ text: "Hola", path: "/", from: 1, html: "<b>x</b>" })],
    ["a text over 500 characters", JSON.stringify({ text: "x".repeat(501), path: "/", from: 1 })],
  ])("what is not a notice is dropped without a toast: %s", async (_case, value) => {
    window.sessionStorage.setItem(PENDING_NOTICE_KEY, value);
    await load();
    expect(toastText()).toBe("");
    expect(stored()).toBeNull();
  });

  it("is said only once the document has arrived (DOMContentLoaded)", async () => {
    leave("Creamos Familia A.");
    const arrive = stillLoading();
    await load();
    expect(toastText()).toBe("");
    expect(stored()).not.toBeNull();
    await arrive();
    expect(document.activeElement?.id).toBe("contenido");
    expect(toastText()).toContain("Creamos Familia A.");
  });

  it("does not take the focus from where the person already is", async () => {
    const field = document.createElement("input");
    document.body.appendChild(field);
    leave("Creamos Familia A.");
    const arrive = stillLoading();
    await load();
    field.focus();
    await arrive();
    expect(document.activeElement).toBe(field);
    expect(toastText()).toContain("Creamos Familia A.");
    field.remove();
  });

  it("in StrictMode (effects twice) it is said once", async () => {
    leave("Creamos Familia A.");
    const arrive = stillLoading();
    await load(true);
    await arrive();
    expect(toastCount()).toBe(1);
    expect(toastText()).toContain("Creamos Familia A.");
  });

  it("in StrictMode, on a document that has already arrived, it is said once", async () => {
    leave("Creamos Familia A.");
    await load(true);
    expect(toastCount()).toBe(1);
    expect(toastText()).toContain("Creamos Familia A.");
  });

  it("a layout that left before the document arrived takes nothing", async () => {
    leave("Creamos Familia A.");
    const arrive = stillLoading();
    await load();
    act(() => root.unmount());
    root = createRoot(container);
    await arrive();
    expect(stored()).not.toBeNull();
  });

  it("a layout that left before its check loaded takes nothing", async () => {
    leave("Creamos Familia A.");
    act(() => root.render(tree()));
    act(() => root.unmount());
    root = createRoot(container);
    await settle();
    expect(takePendingNotice).not.toHaveBeenCalled();
    expect(stored()).not.toBeNull();
  });

  it("signing out drops a notice still waiting", () => {
    leave("Creamos Familia A.");
    dropPendingNotice();
    expect(stored()).toBeNull();
    expect(takePendingNotice()).toBeNull();
  });
});
