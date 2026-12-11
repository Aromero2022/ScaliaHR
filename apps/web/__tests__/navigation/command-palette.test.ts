// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@/lib/i18n/es-MX";
import type { PendingItem } from "@/lib/navigation/palette-pending";

/**
 * D59 (PR 5): ⌘K's commands over «Mis pendientes» in a DOM. The list is read
 * once per opening and again after an engine error; a request opens its view;
 * each action asks to confirm and goes through actOnRequest once, with the
 * Dialog busy meanwhile; an engine error stays in the alert, success closes
 * and then toasts; Esc steps back. The native <dialog> (focus trap, Esc
 * closing it, focus return) is checked in Chromium by the e2e
 * (command-palette-inbox.spec.ts).
 */

const server = { listMyPending: vi.fn(), actOnRequest: vi.fn() };
const push = vi.fn();

vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
const fullNavigate = vi.fn();
vi.mock("@/lib/navigation/full-reload", () => ({ fullNavigate: (href: string) => fullNavigate(href) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("@/app/(protected)/inbox/actions", () => ({
  listMyPending: (...a: unknown[]) => server.listMyPending(...a),
  actOnRequest: (...a: unknown[]) => server.actOnRequest(...a),
}));

// PR 7: what the palette tells the page under it, before its own toast (request-acted.ts).
const announced = vi.fn();
vi.mock("@/components/workflows/request-acted", async () => {
  const actual = await vi.importActual<typeof import("@/components/workflows/request-acted")>("@/components/workflows/request-acted");
  return { ...actual, announceRequestActed: (...a: Parameters<typeof actual.announceRequestActed>) => announced(...a) };
});

const { CommandPalette } = await import("@/components/navigation/command-palette");
const { ToastProvider } = await import("@/components/ui/toast");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.commandPalette;
const inbox = messages.inbox;

const APPROVER: PendingItem = {
  id: "4f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e6f",
  title: "Cambio de domicilio",
  subjectName: "Gabriela Ruiz",
  status: "pending",
  role: "approver",
  actions: ["approve", "send_back", "reject", "delegate", "comment"],
};
const INITIATOR: PendingItem = { ...APPROVER, id: "5f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e6f", subjectName: "Luis Pérez", role: "initiator", actions: ["comment", "cancel"] };
const CC: PendingItem = { ...APPROVER, id: "6f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e6f", subjectName: "Ana Soto", role: "cc", actions: [] };

let container: HTMLElement;
let root: Root;

beforeAll(() => {
  // jsdom lays nothing out: the active option has nothing to scroll into.
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom has no <dialog>: open and close are enough here.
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

beforeEach(async () => {
  vi.clearAllMocks();
  server.listMyPending.mockResolvedValue({ success: true, data: { items: [APPROVER, INITIATOR, CC], truncated: false } });
  server.actOnRequest.mockResolvedValue({ success: true, data: { status: "approved", readBack: { view: "hidden" } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(
        ToastProvider,
        null,
        createElement(CommandPalette, { items: [{ href: "/dashboard", label: "Inicio", shortLabel: "Inicio" }], people: false }),
      ),
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const dialog = () => container.querySelector("dialog") as HTMLDialogElement;
const isOpen = () => dialog().hasAttribute("open");
const input = () => dialog().querySelector<HTMLInputElement>("input[role=combobox]");
const heading = () => dialog().querySelector("h3");
const textarea = () => dialog().querySelector("textarea") as HTMLTextAreaElement;
const button = (name: string) => [...dialog().querySelectorAll("button")].find((b) => b.textContent?.trim() === name);
const toastText = () => [...document.querySelectorAll("[data-toast]")].map((el) => el.textContent).join(" ");

async function openPalette() {
  await act(async () => (container.querySelector("button") as HTMLButtonElement).click());
  // The read resolves.
  await act(async () => {});
}

async function type(el: HTMLInputElement | HTMLTextAreaElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
  await act(async () => {
    setter?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(el: Element, key: string): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  await act(async () => el.dispatchEvent(event));
  return event;
}

async function click(el: Element | undefined) {
  if (!el) throw new Error("no such element");
  await act(async () => (el as HTMLElement).click());
}

/** Searches the request's person and opens its view with Enter. */
async function openRequest(person: string) {
  await openPalette();
  await type(input()!, person);
  await press(input()!, "Enter");
}

describe("⌘K: «Mis pendientes» (D59, PR 5)", () => {
  it("reads the list once per opening and shows it between the destinations and people", async () => {
    await openPalette();
    expect(server.listMyPending).toHaveBeenCalledTimes(1);
    const groups = [...dialog().querySelectorAll("[role=group]")].map((g) => g.querySelector("li")?.textContent);
    expect(groups).toEqual([t.destinations, t.pending]);
    const options = [...dialog().querySelectorAll("[role=option]")].map((o) => o.textContent);
    expect(options).toContain(`Cambio de domicilio${t.pendingDetail("Gabriela Ruiz", inbox.roles.approver)}`);
    await act(async () => dialog().close());
    await openPalette();
    expect(server.listMyPending).toHaveBeenCalledTimes(2);
  });

  it("Enter opens the request's view; Esc goes back to the search, as it was, without closing", async () => {
    await openRequest("gabriela");
    expect(document.activeElement).toBe(heading());
    expect(heading()?.textContent).toBe("Cambio de domicilio");
    expect(input()).toBeNull();
    expect(["Aprobar", "Devolver", "Rechazar", "Comentar"].map((name) => Boolean(button(name)))).toEqual([true, true, true, true]);
    expect(button("Delegar")).toBeUndefined();
    expect(dialog().textContent).toContain(t.detailOnly);
    expect(push).not.toHaveBeenCalled();

    const esc = await press(heading()!, "Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(isOpen()).toBe(true);
    expect(document.activeElement).toBe(input());
    expect(input()?.value).toBe("gabriela");
    const active = dialog().querySelector(`#${CSS.escape(input()!.getAttribute("aria-activedescendant") ?? "")}`);
    expect(active?.textContent).toContain("Gabriela Ruiz");
    // In the search, Esc first empties it; on an empty search it is the native dialog's.
    expect((await press(input()!, "Escape")).defaultPrevented).toBe(true);
    expect(input()?.value).toBe("");
    expect((await press(input()!, "Escape")).defaultPrevented).toBe(false);
  });

  it("an action asks to confirm, with the focus on the comment; Esc goes back to the button that opened it", async () => {
    await openRequest("gabriela");
    await click(button("Aprobar"));
    expect(heading()?.textContent).toBe(inbox.dialogs.approve);
    expect(document.activeElement).toBe(textarea());
    expect((await press(textarea(), "Escape")).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(button("Aprobar"));
    expect(server.actOnRequest).not.toHaveBeenCalled();
  });

  it("each view has at most one primary button", async () => {
    const primaries = () => [...dialog().querySelectorAll("button")].filter((b) => b.className.includes("bg-accent ")).length;
    await openRequest("gabriela");
    expect(primaries()).toBe(1);
    await click(button("Rechazar"));
    expect(primaries()).toBe(1);
  });

  it("approving calls actOnRequest once with the comment; it waits for it, then closes and announces it", async () => {
    let answer: (value: unknown) => void = () => {};
    server.actOnRequest.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    const content = document.createElement("main");
    content.id = "contenido";
    content.tabIndex = -1;
    document.body.appendChild(content);
    try {
      await openRequest("gabriela");
      await click(button("Aprobar"));
      await type(textarea(), "  Todo en orden. ");
      const submit = dialog().querySelector<HTMLButtonElement>("button[type=submit]")!;
      await click(submit);
      expect(submit.disabled).toBe(true);
      await click(submit);
      // A second submit of the form while it runs (not through the button) sends nothing either.
      await act(async () => dialog().querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      // While it runs the Dialog is busy: its close button waits, Esc neither closes it nor leaves the confirmation.
      expect(dialog().getAttribute("aria-busy")).toBe("true");
      expect(button(messages.common.close)?.disabled).toBe(true);
      const cancel = new Event("cancel", { cancelable: true });
      dialog().dispatchEvent(cancel);
      expect(cancel.defaultPrevented).toBe(true);
      expect((await press(textarea(), "Escape")).defaultPrevented).toBe(true);
      expect(heading()?.textContent).toBe(inbox.dialogs.approve);
      expect(server.actOnRequest).toHaveBeenCalledTimes(1);
      expect(server.actOnRequest).toHaveBeenCalledWith("approve", { requestId: APPROVER.id, comment: "Todo en orden." });
      let toastWhenAnnounced: string | null = "unset";
      announced.mockImplementation(() => (toastWhenAnnounced = toastText()));
      await act(async () => answer({ success: true, data: { status: "approved", readBack: { view: "failed", viewError: "No se pudo actualizar. Código: req-5" } } }));
      // PR 7: the page under the palette is told first (it renders nothing again), and the toast comes after.
      // The read back goes to the page as it came, the failed one with its message.
      expect(announced).toHaveBeenCalledWith({
        requestId: APPROVER.id,
        action: "approve",
        status: "approved",
        readBack: { view: "failed", viewError: "No se pudo actualizar. Código: req-5" },
      });
      expect(toastWhenAnnounced).toBe("");
      expect(isOpen()).toBe(false);
      expect(toastText()).toContain(inbox.done.approve);
      // What had the focus is gone with the view: the focus goes to the content.
      expect(document.activeElement).toBe(content);
    } finally {
      content.remove();
    }
  });

  it("an approval whose change the database did not apply says so in its toast (D66, PR 5h)", async () => {
    server.actOnRequest.mockResolvedValue({ success: true, data: { status: "approved", changeNotApplied: true, readBack: { view: "hidden" } } });
    await openRequest("gabriela");
    await click(button("Aprobar"));
    await click(dialog().querySelector("button[type=submit]")!);
    await act(async () => {});
    expect(isOpen()).toBe(false);
    expect(toastText()).toContain(messages.ecPending.approvedNotApplied);
    expect(toastText()).not.toContain(inbox.done.approve);
  });

  it("an engine error stays in the alert: no toast, the palette open, the list read again", async () => {
    server.actOnRequest.mockResolvedValue({ success: false, error: "Esta solicitud no espera una acción tuya. Código: req-9" });
    await openRequest("gabriela");
    await click(button("Devolver"));
    await click(dialog().querySelector("button[type=submit]")!);
    await act(async () => {});
    expect(dialog().querySelector("[role=alert]")?.textContent).toBe("Esta solicitud no espera una acción tuya. Código: req-9");
    expect(isOpen()).toBe(true);
    expect(toastText()).toBe("");
    // Nothing was saved: the page under the palette is told nothing.
    expect(announced).not.toHaveBeenCalled();
    expect(server.listMyPending).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(dialog().querySelector("button[type=submit]"));
    expect(server.actOnRequest).toHaveBeenCalledWith("send_back", { requestId: APPROVER.id });
  });

  it("a request that left the list after a new read offers nothing, and the focus does not get lost", async () => {
    server.actOnRequest.mockResolvedValue({ success: false, error: "Esta solicitud no espera una acción tuya. Código: req-9" });
    await openRequest("gabriela");
    await click(button("Aprobar"));
    server.listMyPending.mockResolvedValue({ success: true, data: { items: [INITIATOR], truncated: false } });
    await click(dialog().querySelector("button[type=submit]")!);
    await act(async () => {});
    await press(textarea(), "Escape");
    expect(heading()?.textContent).toBe("Cambio de domicilio");
    expect(dialog().textContent).toContain(inbox.detail.noActions);
    expect(button("Aprobar")).toBeUndefined();
    expect(document.activeElement).toBe(heading());
  });

  it("an action that throws shows the generic failure", async () => {
    server.actOnRequest.mockRejectedValue(new Error("network"));
    await openRequest("gabriela");
    await click(button("Rechazar"));
    await click(dialog().querySelector("button[type=submit]")!);
    await act(async () => {});
    expect(dialog().querySelector("[role=alert]")?.textContent).toBe(inbox.dialogs.failed);
    expect(isOpen()).toBe(true);
  });

  it("an empty comment is not sent", async () => {
    await openRequest("luis");
    await click(button("Comentar"));
    await click(dialog().querySelector("button[type=submit]")!);
    expect(dialog().querySelector("[role=alert]")?.textContent).toBe(messages.workflowErrors.commentRequired);
    expect(document.activeElement).toBe(textarea());
    expect(server.actOnRequest).not.toHaveBeenCalled();
  });

  it("the initiator only comments here; a CC has nothing to do; the rest is on the request's page", async () => {
    await openRequest("luis");
    expect(button("Comentar")).toBeDefined();
    for (const name of ["Aprobar", "Devolver", "Rechazar", "Delegar", "Reenviar", "Cancelar la solicitud"]) expect(button(name)).toBeUndefined();
    expect(dialog().textContent).toContain(t.detailOnly);
    await press(heading()!, "Escape");
    await type(input()!, "ana");
    await press(input()!, "Enter");
    expect(dialog().textContent).toContain(inbox.detail.noActions);
    expect(dialog().textContent).not.toContain(t.detailOnly);
    expect(dialog().querySelectorAll("button").length).toBe(2); // the dialog's close and «Volver a la búsqueda»
  });

  it("the link opens the request's page and closes the palette", async () => {
    await openRequest("gabriela");
    const link = dialog().querySelector<HTMLAnchorElement>("a")!;
    expect(link.textContent).toBe(t.openRequest);
    expect(link.getAttribute("href")).toBe(`/inbox/${APPROVER.id}`);
    link.addEventListener("click", (e) => e.preventDefault());
    await click(link);
    expect(isOpen()).toBe(false);
  });

  it("a failed or refused read says so in the group and aloud, never «nothing pending»", async () => {
    const refused = "Demasiadas solicitudes. Espera un momento y vuelve a intentarlo.";
    server.listMyPending.mockResolvedValue({ success: false, error: refused });
    await openPalette();
    const group = [...dialog().querySelectorAll("[role=group]")][1];
    expect(group.textContent).toContain(refused);
    expect(group.textContent).not.toContain(inbox.none);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 650)));
    expect(dialog().querySelector("[aria-live=polite]")?.textContent).toBe(refused);

    await act(async () => dialog().close());
    server.listMyPending.mockRejectedValue(new Error("network"));
    await openPalette();
    expect([...dialog().querySelectorAll("[role=group]")][1].textContent).toContain(inbox.loadError);
  });

  it("with nothing pending it says so; a search that matches nothing says that, and that it was a partial list", async () => {
    server.listMyPending.mockResolvedValue({ success: true, data: { items: [], truncated: false } });
    await openPalette();
    expect([...dialog().querySelectorAll("[role=group]")][1].textContent).toContain(inbox.none);
    server.listMyPending.mockResolvedValue({ success: true, data: { items: [APPROVER], truncated: false } });
    await act(async () => dialog().close());
    await openPalette();
    await type(input()!, "nadie");
    expect([...dialog().querySelectorAll("[role=group]")][1].textContent).toContain(t.pendingNoMatch);
    expect(dialog().textContent).not.toContain(t.pendingTruncated);
    server.listMyPending.mockResolvedValue({ success: true, data: { items: [APPROVER], truncated: true } });
    await act(async () => dialog().close());
    await openPalette();
    await type(input()!, "nadie");
    expect([...dialog().querySelectorAll("[role=group]")][1].textContent).toContain(t.pendingTruncated);
  });
});

describe("⌘K's destinations (D59, PR 7)", () => {
  async function choose(label: string) {
    await openPalette();
    await type(input()!, label);
    await act(async () => input()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  }

  it("another page goes through the router", async () => {
    window.history.replaceState(null, "", "/profile");
    await choose("Inicio");
    expect(push).toHaveBeenCalledWith("/dashboard");
    expect(fullNavigate).not.toHaveBeenCalled();
  });

  it("the page already open, with another query or not, loads in full", async () => {
    window.history.replaceState(null, "", "/dashboard?x=1");
    await choose("Inicio");
    expect(fullNavigate).toHaveBeenCalledWith("/dashboard");
    expect(push).not.toHaveBeenCalled();
    window.history.replaceState(null, "", "/");
  });
});
