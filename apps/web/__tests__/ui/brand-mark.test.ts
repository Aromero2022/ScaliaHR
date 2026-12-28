// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BrandMark } from "@/components/navigation/brand-mark";
import type { BarBrand } from "@/lib/theme/bar-brand-view";

/**
 * D18 (PR 7e-2a, the user's answers 2 and 3 of PR 7e-2): the bar's mark. Without a brand, Scalia's «S» and «Scalia
 * HR» as before; with one, the company's logo in their place, its name as the text alternative, no link, the stored
 * size reserved and at most 32 × 160 px; data-bar-logo only when both logos are there.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LIGHT = { src: `/api/brand/0f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/${"a".repeat(64)}`, width: 480, height: 120 };
const DARK = { src: `/api/brand/1f6c3a52-1b7e-4c2d-9a4f-6d1e2b3c4d5e/${"b".repeat(64)}`, width: 300, height: 100 };

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
});

const render = (brand?: BarBrand | null) => act(() => root.render(createElement(BrandMark, { brand })));
const logos = () =>
  [...container.querySelectorAll("img")].map((img) => ({
    src: img.getAttribute("src"),
    alt: img.alt,
    width: img.getAttribute("width"),
    height: img.getAttribute("height"),
    variant: img.dataset.barLogo ?? null,
    loading: img.getAttribute("loading"),
    className: img.className,
  }));
// min-w-0 (PR 7h-2): with «Muy grande» a wide logo gives way to the bar's buttons at 360 px.
const BOX = "h-8 w-auto min-w-0 max-w-40 object-contain text-sm text-on-header";

describe("BrandMark (D18, PR 7e-2a)", () => {
  it("keeps Scalia's mark without a brand", async () => {
    for (const brand of [undefined, null]) {
      await render(brand);
      expect(container.innerHTML).toBe(
        '<div class="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-sm font-bold text-on-accent" aria-hidden="true">S</div>' +
          '<span class="text-lg font-bold text-on-header">Scalia HR</span>',
      );
    }
  });

  it("shows both logos with the company's name, for the theme to pick one, and no link", async () => {
    await render({ name: "Acme Corp", light: LIGHT, dark: DARK });
    expect(logos()).toEqual([
      { src: LIGHT.src, alt: "Acme Corp", width: "480", height: "120", variant: "light", loading: "lazy", className: BOX },
      { src: DARK.src, alt: "Acme Corp", width: "300", height: "100", variant: "dark", loading: "lazy", className: BOX },
    ]);
    expect(container.querySelector("a, button, [tabindex]")).toBeNull();
    expect(container.textContent).toBe("");
  });

  it("shows the only logo in every mode, without data-bar-logo", async () => {
    await render({ name: "Acme Corp", light: null, dark: DARK });
    expect(logos()).toEqual([{ src: DARK.src, alt: "Acme Corp", width: "300", height: "100", variant: null, loading: null, className: BOX }]);
    await render({ name: "Acme Corp", light: LIGHT, dark: null });
    expect(logos()).toEqual([{ src: LIGHT.src, alt: "Acme Corp", width: "480", height: "120", variant: null, loading: null, className: BOX }]);
  });
});
