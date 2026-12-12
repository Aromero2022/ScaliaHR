// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 7): Admin Center's limits. The action renders the page again no
 * more, so the row itself says that a saved limit is the tenant's own: the
 * «(predeterminado)» mark goes after a save, stays after an error, and a new
 * payload from the server says again what each limit is.
 */

const updateTenantRateLimit = vi.fn();
vi.mock("@/app/(protected)/admin-center/actions", () => ({ updateTenantRateLimit: (...a: unknown[]) => updateTenantRateLimit(...a) }));

import RateLimitSettings, { type RateLimitSetting } from "@/components/rate-limit-settings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const write: RateLimitSetting = { action: "write", label: "Escrituras", maxTokens: 30, windowSeconds: 60, isDefault: true };
let container: HTMLElement;
let root: Root;

async function show(settings: RateLimitSetting[]) {
  await act(() => root.render(createElement(RateLimitSettings, { settings })));
}
async function save() {
  await act(async () => container.querySelector("form")!.requestSubmit());
}
// D68 (PR 6a, item 3): each limit is a fieldset; its legend carries the name and the «(predeterminado)» mark.
const label = () => container.querySelector("form fieldset legend")!.textContent;

beforeEach(() => {
  updateTenantRateLimit.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the tenant's limits keep what was saved in their rows (D59, PR 7)", () => {
  it("after a save the mark goes, and «Guardado.» says so", async () => {
    updateTenantRateLimit.mockResolvedValue({});
    await show([write]);
    expect(label()).toContain("(predeterminado)");
    await save();
    expect(updateTenantRateLimit).toHaveBeenCalledWith({ action: "write", maxTokens: "30", windowSeconds: "60" });
    expect(label()).not.toContain("(predeterminado)");
    expect(container.textContent).toContain("Guardado.");
  });

  it("after an error the mark stays, with the error", async () => {
    updateTenantRateLimit.mockResolvedValue({ error: "No se pudo guardar el límite. Código: req-6" });
    await show([write]);
    await save();
    expect(label()).toContain("(predeterminado)");
    expect(container.textContent).toContain("No se pudo guardar el límite. Código: req-6");
  });

  it("a new payload from the server says again what the limit is", async () => {
    updateTenantRateLimit.mockResolvedValue({});
    await show([write]);
    await save();
    await show([{ ...write, isDefault: false }]);
    expect(label()).not.toContain("(predeterminado)");
    // The tenant's own limit was removed elsewhere: the default is back.
    await show([{ ...write, isDefault: true }]);
    expect(label()).toContain("(predeterminado)");
  });
});
