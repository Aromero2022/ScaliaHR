// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D63 (PR 2b), «Ver permisos de usuario»: once the answer arrives the focus
 * goes to the results' heading. «Ver permisos» is disabled while it loads, so
 * the focus is on the body until then; it must move once the heading exists,
 * whenever the browser's next frame comes. Here the frame comes before React
 * has drawn the answer, as it did under load in the CI run of 3354322.
 */

const viewUserPermissionsAction = vi.fn();
vi.mock("@/app/(protected)/admin-center/user-permissions/actions", () => ({
  viewUserPermissionsAction: (...a: unknown[]) => viewUserPermissionsAction(...a),
}));
vi.mock("@/components/person-search", () => ({
  default: ({ name }: { name: string }) =>
    createElement("span", null, createElement("input", { name, defaultValue: "e0000000-0000-0000-0000-000000000011" }), createElement("span", { "data-person-name": "" }, "Gabriela Morales")),
}));

import UserPermissionsViewer from "@/components/user-permissions-viewer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

beforeEach(async () => {
  viewUserPermissionsAction.mockReset();
  // The next frame comes at once: before React commits what the answer changed.
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root.render(createElement(UserPermissionsViewer)));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("UserPermissionsViewer: the focus after «Ver permisos» (D63)", () => {
  it("lands on the results' heading, even when the next frame comes before the answer is drawn", async () => {
    viewUserPermissionsAction.mockResolvedValue({ success: true, data: [] });
    const show = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Ver permisos");
    if (!show) throw new Error("no «Ver permisos» button");
    show.focus();
    await act(async () => {
      container.querySelector("form")?.requestSubmit();
    });
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
    expect(viewUserPermissionsAction).toHaveBeenCalledWith({ userId: "e0000000-0000-0000-0000-000000000011" });
    const heading = container.querySelector("#user-permissions-results");
    expect(heading?.textContent).toMatch(/^Permisos de Gabriela Morales/);
    expect(document.activeElement).toBe(heading);
  });
});
