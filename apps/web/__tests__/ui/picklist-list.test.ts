// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D65 (PR 4a), «Value toggle focus», on the list: a cancelled «Crear picklist»
 * gives the focus back to its button, set by the component (the native dialog
 * below does not give it back, as on the detail page in the CI run of cda842a).
 */

vi.mock("@/app/(protected)/admin-center/picklists/actions", () => ({ createPicklistAction: vi.fn() }));
vi.mock("@/lib/navigation/full-reload", () => ({ fullNavigate: vi.fn() }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) => createElement("a", { href, ...rest }, children as never),
}));

import PicklistList from "@/components/picklist-list";
import { createPicklistAction } from "@/app/(protected)/admin-center/picklists/actions";
import { fullNavigate } from "@/lib/navigation/full-reload";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
const createButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Crear picklist")!;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
    this.querySelector<HTMLElement>("button, input, select, textarea")?.focus();
  };
  proto.close = function (this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    setTimeout(() => this.dispatchEvent(new Event("close")), 0);
  };
});

beforeEach(async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() =>
    root.render(
      createElement(PicklistList, {
        picklists: [{ id: "bb000000-0000-4000-8000-000000000001", code: "test_country", name: "País de prueba", status: "active", isSystem: false, parentName: null, valueCount: 3 }],
        loadError: null,
        canEdit: true,
      }),
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("PicklistList: the focus after «Crear picklist» (D65, Value toggle focus)", () => {
  it("Esc on the dialog gives the focus back to «Crear picklist»", async () => {
    const create = createButton();
    create.focus();
    await act(async () => create.click());
    await settle();
    const dialog = container.querySelector<HTMLDialogElement>("dialog[open]");
    expect(dialog).not.toBeNull();
    expect(document.activeElement).not.toBe(create);
    await act(async () => dialog!.close());
    await settle();
    expect(container.querySelector("dialog[open]")).toBeNull();
    expect(document.activeElement).toBe(createButton());
  });
});

describe("PicklistList: a created picklist (D70)", () => {
  it("its page says it, once it has loaded: no toast here, the Dialog stays busy until that page replaces this one", async () => {
    vi.mocked(createPicklistAction).mockResolvedValue({ success: true, data: { code: "lista_x" } } as Awaited<ReturnType<typeof createPicklistAction>>);
    await act(async () => createButton().click());
    await settle();
    const dialog = container.querySelector<HTMLDialogElement>("dialog[open]")!;
    const field = (name: string) => dialog.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
    field("code").value = "lista_x";
    field("labelEs").value = "  Lista X ";
    await act(async () => dialog.querySelector("form")!.requestSubmit());
    await settle();
    expect(fullNavigate).toHaveBeenCalledExactlyOnceWith("/admin-center/picklists/lista_x", "Creamos la picklist Lista X.");
    expect(container.querySelector("dialog[open]")?.getAttribute("aria-busy")).toBe("true");
  });
});
