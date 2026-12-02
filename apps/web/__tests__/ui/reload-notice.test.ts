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

  it("without a notice, nothing happens", async () => {
    await load();
    expect(document.activeElement?.id).not.toBe("contenido");
    expect(toastText()).toBe("");
  });
});
