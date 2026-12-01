// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 6b): the Home's «Tomar acción» list in a DOM. It shows the first
 * five of what waits on the person, the oldest first, with the total; Approve
 * and Reject open a dialog with an optional comment (trimmed, not sent when
 * empty). On success the request leaves the list (the next one takes its
 * place), the focus goes to the next request (or the previous one, or the
 * card's heading when none is left) and only then the toast says what was
 * done. An error stays in the dialog and the request stays. Chromium checks
 * the native dialog itself (home-take-action.spec.ts).
 */

const actFromHome = vi.fn();
vi.mock("@/app/(protected)/inbox/actions", () => ({ actFromHome: (...a: unknown[]) => actFromHome(...a) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...rest }, children),
}));

import { TakeActionList } from "@/components/workflows/take-action-list";
import { TAKE_ACTION_TITLE_ID } from "@/components/workflows/take-action-frame";
import { ToastProvider } from "@/components/ui/toast";
import type { TakeActionItem } from "@/lib/workflows/take-action";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

const item = (n: number): TakeActionItem => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  title: `Cambio ${n}`,
  subjectName: `Persona ${n}`,
  initiatorName: "Pedro Sánchez",
  step: 1,
  receivedAt: `${n} nov 2026, 9:00 a.m.`,
});
const seven = [1, 2, 3, 4, 5, 6, 7].map(item);

async function show(items: TakeActionItem[], total = items.length, truncated = false) {
  await act(() => root.render(createElement(ToastProvider, null, createElement(TakeActionList, { items, total, truncated }))));
}
const headings = () => [...container.querySelectorAll("li h3")].map((h) => h.textContent);
const summary = () => container.querySelector(`#${TAKE_ACTION_TITLE_ID}`)!.parentElement!.querySelector("p")?.textContent ?? null;
const toastText = () => container.querySelector("[role='status']")!.textContent;
const button = (name: string, within: ParentNode = container) =>
  [...within.querySelectorAll("button")].find((b) => b.textContent === name) as HTMLButtonElement;
const dialog = () => container.querySelector("dialog")!;

async function open(action: "Aprobar" | "Rechazar", n: number) {
  await act(async () => button(`${action}: Cambio ${n}, sobre Persona ${n}`).click());
}
async function submit(comment = "") {
  const textarea = dialog().querySelector("textarea")!;
  textarea.value = comment;
  await act(async () => dialog().querySelector("form")!.requestSubmit());
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  });
  proto.close = vi.fn(function (this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  });
});

beforeEach(() => {
  actFromHome.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("«Tomar acción» (D59, PR 6b)", () => {
  it("shows the first five, the oldest first, the total, and a link to each request and to all of them", async () => {
    await show(seven);
    expect(headings()).toEqual(["Cambio 1", "Cambio 2", "Cambio 3", "Cambio 4", "Cambio 5"]);
    expect(summary()).toBe("7 solicitudes por aprobar");
    expect(container.querySelector("li")!.textContent).toContain("Sobre Persona 1");
    expect(container.querySelector("li")!.textContent).toContain("Solicitó Pedro Sánchez · Paso 1 · Recibida el 1 nov 2026, 9:00 a.m.");
    expect(container.querySelector(`a[href="/inbox/${seven[0].id}"]`)!.textContent).toBe("Ver detalle: Cambio 1, sobre Persona 1");
    expect(container.querySelector('a[href="/inbox"]')!.getAttribute("aria-label")).toBe("Ver todas tus solicitudes en Mis pendientes");
    // D43: the list has no primary; the dialog's button is the only one.
    for (const b of container.querySelectorAll("li button")) expect(b.className).not.toContain("bg-accent");
  });

  it("says when there are more than it read, and when nothing waits", async () => {
    await show(seven, 201, true);
    expect(summary()).toBe("Más de 201 solicitudes por aprobar");
    await show([], 0);
    expect(container.textContent).toContain("No tienes solicitudes por aprobar.");
    expect(summary()).toBeNull();
    expect(container.querySelector('a[href="/inbox"]')).toBeNull();
  });

  it("past the read's cap with nothing left to show, it points to Mis pendientes instead of saying nothing waits", async () => {
    await show([], 0, true);
    expect(container.textContent).toContain("Tus demás solicitudes por aprobar están en Mis pendientes.");
    expect(container.querySelector('a[href="/inbox"]')).not.toBeNull();
  });

  it("approves without a comment: the request leaves, the sixth takes its place, the focus goes to the next one, then the toast", async () => {
    actFromHome.mockResolvedValue({ success: true, data: { status: "approved" } });
    await show(seven);
    await open("Aprobar", 2);
    expect(dialog().hasAttribute("open")).toBe(true);
    expect(dialog().textContent).toContain("Aprobar la solicitud");
    expect(document.activeElement).toBe(dialog().querySelector("textarea"));
    await submit("   ");
    expect(actFromHome).toHaveBeenCalledWith("approve", { requestId: seven[1].id });
    expect(dialog().hasAttribute("open")).toBe(false);
    expect(headings()).toEqual(["Cambio 1", "Cambio 3", "Cambio 4", "Cambio 5", "Cambio 6"]);
    expect(summary()).toBe("6 solicitudes por aprobar");
    expect(document.activeElement?.textContent).toBe("Cambio 3");
    expect(toastText()).toContain("Aprobaste la solicitud.");
  });

  it("rejects with the comment trimmed", async () => {
    actFromHome.mockResolvedValue({ success: true, data: { status: "rejected" } });
    await show(seven);
    await open("Rechazar", 1);
    await submit("  Falta el soporte  ");
    expect(actFromHome).toHaveBeenCalledWith("reject", { requestId: seven[0].id, comment: "Falta el soporte" });
    expect(toastText()).toContain("Rechazaste la solicitud.");
    expect(document.activeElement?.textContent).toBe("Cambio 2");
  });

  it("the last of the list sends the focus to the previous one; the very last, to the card's heading", async () => {
    actFromHome.mockResolvedValue({ success: true, data: { status: "approved" } });
    await show([item(1), item(2)]);
    await open("Aprobar", 2);
    await submit();
    expect(document.activeElement?.textContent).toBe("Cambio 1");
    await open("Aprobar", 1);
    await submit();
    expect(headings()).toEqual([]);
    expect(container.textContent).toContain("No tienes solicitudes por aprobar.");
    expect(document.activeElement?.id).toBe(TAKE_ACTION_TITLE_ID);
  });

  it("an engine error stays in the dialog with its request id, and the request stays; no toast", async () => {
    actFromHome.mockResolvedValue({ success: false, error: "Esta solicitud no espera una acción tuya. Código: req-9" });
    await show(seven);
    await open("Aprobar", 1);
    await submit();
    expect(dialog().hasAttribute("open")).toBe(true);
    expect(dialog().querySelector("[role='alert']")!.textContent).toBe("Esta solicitud no espera una acción tuya. Código: req-9");
    expect(headings()).toContain("Cambio 1");
    expect(summary()).toBe("7 solicitudes por aprobar");
    expect(toastText()).toBe("");
  });

  it("a call that throws says the action could not be completed", async () => {
    actFromHome.mockRejectedValue(new Error("network"));
    await show(seven);
    await open("Rechazar", 1);
    await submit();
    expect(dialog().querySelector("[role='alert']")!.textContent).toBe("No se pudo completar la acción. Intenta de nuevo.");
  });

  it("a new read from the server that already left the request out is not counted twice", async () => {
    actFromHome.mockResolvedValue({ success: true, data: { status: "approved" } });
    await show(seven);
    await open("Aprobar", 1);
    await submit();
    expect(summary()).toBe("6 solicitudes por aprobar");
    // The server's next list (another tab, ⌘K) no longer has it.
    await show(seven.slice(1), 6);
    expect(summary()).toBe("6 solicitudes por aprobar");
    expect(headings()).toEqual(["Cambio 2", "Cambio 3", "Cambio 4", "Cambio 5", "Cambio 6"]);
  });
});
