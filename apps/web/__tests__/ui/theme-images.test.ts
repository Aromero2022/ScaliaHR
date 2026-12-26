// @vitest-environment jsdom
import { act, createElement, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeImages, type ThemeImagesProps } from "@/components/theme-images";
import { messages } from "@/lib/i18n/es-MX";
import { THEME_IMAGE_SPACES } from "@/lib/theme/image-spaces";
import { ANIMATED_SVGS, STILL_SVGS, animatedPng } from "../storage/image-fixtures";

/**
 * D18 (Phase 11, PR 7g-2): where the focus is while an image is sent or
 * removed. The controls wait meanwhile, and a disabled control loses the focus
 * to the page: it waits on the image's own space instead, which has a name, and
 * comes back at the end. In Chromium, with the real file input, the crop and a
 * slow server, in admin-theme.spec.ts.
 */

const react = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
react.IS_REACT_ACT_ENVIRONMENT = true;
const im = messages.themeManager.images;
const IMAGE = { fileId: "22222222-2222-4222-8222-222222222222", sha256: "0".repeat(64), url: "/api/files/uno", width: 64, height: 64 };
const DRAFT = { id: "11111111-1111-4111-8111-111111111111", updatedAt: "2026-12-26 00:00:00+00", version: 2 };

let container: HTMLElement;
let root: Root;
let answer: (response: Response) => void;
const send = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
const remove = vi.fn<ThemeImagesProps["remove"]>();

/** The editor around the images: every control waits while one of them works. */
function Editor() {
  const [busy, setBusy] = useState(false);
  return createElement(ThemeImages, {
    images: { ...(Object.fromEntries(THEME_IMAGE_SPACES.map((space) => [space, null])) as unknown as ThemeImagesProps["images"]), logo_light: IMAGE },
    stamp: DRAFT,
    disabled: busy,
    onBusy: setBusy,
    onResult: () => undefined,
    remove,
    grounds: { light: {}, dark: {} },
    reload: createRef<HTMLButtonElement>(),
  });
}

const space = () => container.querySelector<HTMLElement>('[data-theme-image="logo_light"]')!;
const input = () => space().querySelector<HTMLInputElement>('input[type="file"]')!;
const status = () => space().querySelector<HTMLElement>('[aria-live="polite"]')!;

/** `meanwhile` runs right after the file is picked, before anything has been read of it. */
async function pick(bytes: Buffer, type: string, meanwhile?: () => void) {
  const file = new File([new Uint8Array(bytes)], "logo", { type });
  Object.defineProperty(input(), "files", { value: [file], configurable: true });
  await act(async () => {
    input().dispatchEvent(new Event("change", { bubbles: true }));
    meanwhile?.();
  });
}

/** Waits for what comes after the file was read, outside act(): React renders on its own meanwhile. */
async function until(check: () => void) {
  react.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    await vi.waitFor(check);
  } finally {
    react.IS_REACT_ACT_ENVIRONMENT = true;
  }
}

beforeEach(async () => {
  vi.stubGlobal("fetch", send);
  send.mockClear();
  // jsdom decodes no image: the notice waits for it, and goes on when it cannot.
  Object.defineProperty(HTMLImageElement.prototype, "decode", { value: async () => undefined, configurable: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(Editor)));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("the focus while an image is sent (PR 7g-2)", () => {
  it("waits on the image's space, by its name, and comes back to «Subir»", async () => {
    input().focus();
    await pick(STILL_SVGS["a plain drawing"]!, "image/svg+xml");
    await until(() => expect(send).toHaveBeenCalledTimes(1));
    expect(input().disabled).toBe(true);
    expect(document.activeElement).toBe(space());
    expect(space().getAttribute("role")).toBe("group");
    expect(document.getElementById(space().getAttribute("aria-labelledby")!)?.textContent).toBe(im.spaces.logo_light.label);
    expect(status().textContent).toBe(im.uploading);
    await act(async () => answer(Response.json({ success: false, error: "No se pudo." }, { status: 422 })));
    await until(() => expect(status().textContent).toBe("No se pudo."));
    expect(document.activeElement).toBe(input());
  });

  it("does the same while an image is removed", async () => {
    let removed: (result: Awaited<ReturnType<ThemeImagesProps["remove"]>>) => void = () => undefined;
    remove.mockReturnValue(new Promise((resolve) => (removed = resolve)));
    const button = space().querySelector("button")!;
    button.focus();
    await act(async () => button.click());
    expect(status().textContent).toBe(im.removing);
    expect(document.activeElement).toBe(space());
    await act(async () => removed({ success: false, error: "No se pudo." }));
    expect(document.activeElement).toBe(button);
  });

  it("stays where the person moved it meanwhile", async () => {
    const elsewhere = document.body.appendChild(document.createElement("button"));
    try {
      input().focus();
      await pick(STILL_SVGS["a plain drawing"]!, "image/svg+xml", () => elsewhere.focus());
      await until(() => expect(send).toHaveBeenCalledTimes(1));
      expect(status().textContent).toBe(im.uploading);
      expect(document.activeElement, "while it is opened and sent").toBe(elsewhere);
      await act(async () => answer(Response.json({ success: false, error: "No se pudo." }, { status: 422 })));
      await until(() => expect(status().textContent).toBe("No se pudo."));
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });
});

describe("an animated image (PR 7g-2)", () => {
  it.each([
    ["a PNG", animatedPng(), "image/png"],
    ["an SVG", ANIMATED_SVGS["@keyframes in a <style>"]!, "image/svg+xml"],
  ] as const)("is refused before anything is sent: %s", async (_name, bytes, type) => {
    input().focus();
    await pick(bytes, type);
    await until(() => expect(status().textContent).toBe("Las imágenes animadas no se aceptan. Sube una imagen fija, por ejemplo en PNG o JPEG."));
    expect(send).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input());
    expect(document.querySelector("dialog")).toBeNull();
  });
});
