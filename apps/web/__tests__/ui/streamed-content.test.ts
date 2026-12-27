// @vitest-environment jsdom
import { createElement, act, useContext, useEffect, type ComponentProps, type Context } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionConfigContext } from "motion/react";
import { MotionProvider, STREAMED_CONTENT_WAIT_MS, streamedContentRevealed, useMotionOn } from "@/components/ui/motion";
import { ToastProvider, useToast } from "@/components/ui/toast";

/**
 * D51, amended in Phase 11 (main's e2e at c549c2d): React reveals each streamed Suspense
 * boundary from a queue, and a context that changes while one still waits
 * makes React render it on the client while the server's copy stays hidden in
 * the document: the page twice for a moment, which a strict locator of the e2e
 * caught. The providers above every protected page change no context before
 * the page's streamed content is revealed: the animation features load only
 * once no `<template id="B:…">` waits (or after STREAMED_CONTENT_WAIT_MS), and
 * the toast's context keeps one value, a toast shown or not.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

/** A boundary of the server's HTML that waits to be revealed, as React streams it. */
function waitingBoundary(): HTMLTemplateElement {
  const template = document.createElement("template");
  template.id = "B:1";
  document.body.append(template);
  return template;
}

/** Runs the animation frames and timers for `ms` of fake time. */
async function elapse(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("streamedContentRevealed", () => {
  it("resolves at once when no boundary waits", async () => {
    const done = vi.fn();
    void streamedContentRevealed().then(done);
    await elapse(0);
    expect(done).toHaveBeenCalled();
  });

  it("waits while a boundary waits, and resolves on the frame after it is revealed", async () => {
    const boundary = waitingBoundary();
    const done = vi.fn();
    void streamedContentRevealed().then(done);
    await elapse(500);
    expect(done).not.toHaveBeenCalled();
    boundary.remove();
    await elapse(20);
    expect(done).toHaveBeenCalled();
  });

  it("resolves anyway after the longest wait, for a boundary that never arrives", async () => {
    waitingBoundary();
    const done = vi.fn();
    void streamedContentRevealed().then(done);
    await elapse(STREAMED_CONTENT_WAIT_MS - 100);
    expect(done).not.toHaveBeenCalled();
    await elapse(200);
    expect(done).toHaveBeenCalled();
  });

  it("resolves after the longest wait in a background tab too, where no animation frame runs", async () => {
    waitingBoundary();
    vi.stubGlobal("requestAnimationFrame", () => 0);
    const done = vi.fn();
    void streamedContentRevealed().then(done);
    await elapse(STREAMED_CONTENT_WAIT_MS - 100);
    expect(done).not.toHaveBeenCalled();
    await elapse(200);
    expect(done).toHaveBeenCalled();
  });
});

describe("the providers above every protected page", () => {
  it("MotionProvider changes no context while the page's streamed content waits", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
    const seen: boolean[] = [];
    function Probe() {
      const on = useMotionOn();
      useEffect(() => {
        seen.push(on);
      }, [on]);
      return null;
    }
    const boundary = waitingBoundary();
    await act(() => root.render(createElement(MotionProvider, null, createElement(Probe))));
    await elapse(1000);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(seen).toEqual([false]);

    boundary.remove();
    await elapse(20);
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    await elapse(0);
    expect(seen).toEqual([false, true]);
  });

  it("MotionProvider leaves the start and exit states out for good with the person's «Reducir siempre» (D18, PR 7h-1)", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
    const seen: boolean[] = [];
    let config: { reducedMotion?: string; transition?: unknown } = {};
    function Probe() {
      const on = useMotionOn();
      config = useContext(MotionConfigContext as unknown as Context<typeof config>);
      useEffect(() => {
        seen.push(on);
      }, [on]);
      return null;
    }
    const settle = async () => {
      await elapse(20);
      await act(async () => {
        await vi.dynamicImportSettled();
      });
      await elapse(0);
    };
    const provided = (alwaysReduce: boolean) =>
      createElement(MotionProvider, { alwaysReduce } as ComponentProps<typeof MotionProvider>, createElement(Probe));
    await act(() => root.render(provided(true)));
    await settle();
    expect(seen).toEqual([false]);
    expect(config).toMatchObject({ reducedMotion: "always", transition: { duration: 0 } });
    // Without it the device decides, as before: this device does not reduce.
    await act(() => root.render(provided(false)));
    await settle();
    expect(seen).toEqual([false, true]);
    expect(config).toMatchObject({ reducedMotion: "user", transition: { duration: 0.15 } });
  });

  it("the toast's context keeps one value when a toast is shown", async () => {
    const values: unknown[] = [];
    function Sender() {
      const toast = useToast();
      values.push(toast);
      return createElement("button", { id: "send", onClick: () => toast.success("Guardamos el cambio.") }, "Enviar");
    }
    await act(() => root.render(createElement(ToastProvider, null, createElement(Sender))));
    await act(async () => container.querySelector<HTMLButtonElement>("#send")!.click());
    expect(container.querySelector("[role='status']")?.textContent).toContain("Guardamos el cambio.");
    expect(new Set(values).size).toBe(1);
  });
});
