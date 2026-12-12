// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReloadNotice } from "@/components/navigation/reload-notice";
import { ToastProvider } from "@/components/ui/toast";
import { RELOAD_NOTICE_KEY, takeReloadNotice } from "@/lib/navigation/full-reload";

/**
 * D59 (PR 7): a saved change that reloads the page (fullReload) leaves its
 * notice in sessionStorage; once the page has loaded, ReloadNotice takes it
 * once, puts the focus on the page's content and shows it as the toast.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const toastText = () => container.querySelector("[role='status']")?.textContent ?? "";

async function load() {
  await act(() => root.render(createElement(ToastProvider, null, createElement("main", { id: "contenido", tabIndex: -1 }, createElement(ReloadNotice)))));
}

beforeEach(() => {
  window.sessionStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the notice of a full reload (D59, PR 7)", () => {
  it("is taken once", () => {
    window.sessionStorage.setItem(RELOAD_NOTICE_KEY, "Cambio de puesto registrado");
    expect(takeReloadNotice()).toBe("Cambio de puesto registrado");
    expect(takeReloadNotice()).toBeNull();
  });

  it("after the load: the focus on the page's content, then the toast; a later load says nothing", async () => {
    window.sessionStorage.setItem(RELOAD_NOTICE_KEY, "Cambio de compensación registrado");
    await load();
    expect(document.activeElement?.id).toBe("contenido");
    expect(toastText()).toContain("Cambio de compensación registrado");
    expect(window.sessionStorage.getItem(RELOAD_NOTICE_KEY)).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    await load();
    expect(toastText()).toBe("");
  });

  // D68 (PR 6a): an action that revalidates (revalidateTag) renders the layout again in the page that is about to
  // unload, with a new toast context. That page must not take the notice fullReload has just left for the next load.
  it("a page that is still open does not take the notice left for the next load when it renders again", async () => {
    await load();
    window.sessionStorage.setItem(RELOAD_NOTICE_KEY, "Guardamos la configuración de la empresa.");
    await load();
    expect(toastText()).toBe("");
    expect(window.sessionStorage.getItem(RELOAD_NOTICE_KEY)).toBe("Guardamos la configuración de la empresa.");
  });

  it("without a notice, nothing happens", async () => {
    await load();
    expect(document.activeElement?.id).not.toBe("contenido");
    expect(toastText()).toBe("");
  });
});
