// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 6b): the Home's «Tomar acción» in a DOM, grouped by request type
 * (the user's decision of 2026-12-01). Each group is a button with
 * aria-expanded and aria-controls, closed at first, with its label and count;
 * open, it shows its five waiting longest and a «Ver todas» to the inbox
 * filtered by its type. Approve and reject open a dialog with an optional
 * comment (trimmed, not sent when empty). On success the request leaves its
 * group and the count goes down; the focus goes to the next request of the
 * group, and when the group is left empty it is gone and the focus goes to
 * the next group, or the card's heading; only then the toast. An error stays
 * in the dialog and the request stays. Chromium checks the native dialog
 * itself (home-take-action.spec.ts).
 */

const actFromHome = vi.fn();
vi.mock("@/app/(protected)/inbox/actions", () => ({ actFromHome: (...a: unknown[]) => actFromHome(...a) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...rest }, children),
}));

import { TakeActionList } from "@/components/workflows/take-action-list";
import { TAKE_ACTION_TITLE_ID } from "@/components/workflows/take-action-frame";
import { ToastProvider } from "@/components/ui/toast";
import { announceRequestActed } from "@/components/workflows/request-acted";
import type { InboxRole, RequestReadBack } from "@/lib/workflows/inbox";
import { messages } from "@/lib/i18n/es-MX";

/** ⌘K's read back of a request, shown, with the person's role on it now. */
const readBack = (id: string, role: InboxRole | null): RequestReadBack => ({
  view: "shown",
  request: {
    id,
    title: "Cambio de puesto",
    subjectName: "Persona",
    initiatorName: "Pedro Sánchez",
    status: role === "approver" ? "pending" : "approved",
    role,
    startedLabel: "1 nov 2026, 9:00 a.m.",
    updatedLabel: "30 nov 2026, 4:30 p.m.",
    ccOnly: false,
    log: [],
    actions: [],
    change: null,
  },
});
import type { TakeActionGroup, TakeActionItem } from "@/lib/workflows/take-action";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

const item = (n: number, title = "Cambio de puesto"): TakeActionItem => ({
  id: `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
  title,
  subjectName: `Persona ${n}`,
  initiatorName: "Pedro Sánchez",
  step: 1,
  receivedAt: `${n} nov 2026, 9:00 a.m.`,
});
const jobs = (n: number): TakeActionGroup => ({
  type: "ec_job_information",
  label: "Cambios de puesto",
  module: "Empleados",
  count: n,
  items: Array.from({ length: n }, (_, i) => item(i + 1)),
});
const timeOff = (ids: number[]): TakeActionGroup => ({
  type: "e2e_time_off",
  label: "Solicitud de ausencia",
  module: null,
  count: ids.length,
  items: ids.map((n) => item(n, "Solicitud de ausencia")),
});

async function show(groups: TakeActionGroup[], total = groups.reduce((n, g) => n + g.count, 0), truncated = false) {
  await act(() => root.render(createElement(ToastProvider, null, createElement(TakeActionList, { groups, total, truncated }))));
}
const toggles = () => [...container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")];
const toggle = (label: RegExp) => toggles().find((b) => label.test(b.textContent ?? ""))!;
const headings = (type = "ec_job_information") =>
  [...container.querySelectorAll(`#tomar-accion-lista-${type} li h4`)].map((h) => h.textContent);
const summary = () => container.querySelector(`#${TAKE_ACTION_TITLE_ID}`)!.parentElement!.querySelector("p")?.textContent ?? null;
const toastText = () => container.querySelector("[role='status']")!.textContent;
// Phase 11, PR 0: a request's buttons carry their whole name in aria-label; the others are named by their text.
const button = (name: string) => [...container.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name) as HTMLButtonElement;
const dialog = () => container.querySelector("dialog")!;

async function openGroup(label: RegExp) {
  await act(async () => toggle(label).click());
}
async function open(action: "Aprobar" | "Rechazar", n: number, title = "Cambio de puesto") {
  await act(async () => button(`${action}: ${title}, sobre Persona ${n}`).click());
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

describe("«Tomar acción» grouped by request type (D59, PR 6b)", () => {
  it("one closed group per type, in the order given, each with its label, count and module; the total above", async () => {
    await show([jobs(7), timeOff([20, 21])]);
    expect(summary()).toBe("9 solicitudes por aprobar");
    expect(toggles().map((b) => [b.textContent, b.getAttribute("aria-expanded")])).toEqual([
      ["Cambios de puesto, 7 solicitudes", "false"],
      ["Solicitud de ausencia, 2 solicitudes", "false"],
    ]);
    expect(container.textContent).toContain("Empleados");
    // Closed: the panel is there for aria-controls, hidden.
    const panel = document.getElementById(toggles()[0].getAttribute("aria-controls")!)!;
    expect(panel.hidden).toBe(true);
    expect(container.querySelector('a[href="/inbox"]')!.getAttribute("aria-label")).toBe("Ver todas tus solicitudes en Mis pendientes");
  });

  it("opening a group shows its five waiting longest and a «Ver todas» filtered by its type; closing hides them", async () => {
    await show([jobs(7), timeOff([20])]);
    await openGroup(/^Cambios de puesto/);
    expect(toggles()[0].getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(toggles()[0].getAttribute("aria-controls")!)!.hidden).toBe(false);
    // Phase 11, PR 0: each heading has its person, so the headings of a group differ.
    expect(headings()).toEqual([1, 2, 3, 4, 5].map((n) => `Cambio de puesto, sobre Persona ${n}`));
    expect(container.querySelector("#tomar-accion-lista-ec_job_information li")!.textContent).toContain(
      "Solicitó Pedro Sánchez · Paso 1 · Recibida el 1 nov 2026, 9:00 a.m.",
    );
    const all = container.querySelector('a[href="/inbox?type=ec_job_information"]')!;
    expect(all.getAttribute("aria-label")).toBe("Ver todas las solicitudes de Cambios de puesto en Mis pendientes");
    // D43: the list has no primary; the dialog's button is the only one.
    for (const b of container.querySelectorAll("li li button")) expect(b.className).not.toContain("bg-accent");
    await openGroup(/^Cambios de puesto/);
    expect(toggles()[0].getAttribute("aria-expanded")).toBe("false");
  });

  it("approves without a comment: the count goes down, the sixth takes the place, the focus goes to the next request, then the toast", async () => {
    actFromHome.mockResolvedValue({ success: true, data: { status: "approved" } });
    await show([jobs(7), timeOff([20])]);
    await openGroup(/^Cambios de puesto/);
    await open("Aprobar", 2);
    expect(dialog().hasAttribute("open")).toBe(true);
    expect(document.activeElement).toBe(dialog().querySelector("textarea"));
    await submit("   ");
    expect(actFromHome).toHaveBeenCalledWith("approve", { requestId: item(2).id });
    expect(dialog().hasAttribute("open")).toBe(false);
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 6 solicitudes");
    expect(summary()).toBe("7 solicitudes por aprobar");
    expect(headings()).toEqual([1, 3, 4, 5, 6].map((n) => `Cambio de puesto, sobre Persona ${n}`));
    expect(document.activeElement?.id).toBe(`tomar-accion-${item(3).id}`);
    expect(toastText()).toContain("Aprobaste la solicitud.");
  });

  it("an approval whose change the database did not apply says so in its toast (D66, PR 5h)", async () => {
    actFromHome.mockResolvedValue({ success: true, data: { status: "approved", changeNotApplied: true } });
    await show([jobs(2)]);
    await openGroup(/^Cambios de puesto/);
    await open("Aprobar", 1);
    await submit("");
    expect(toastText()).toContain(messages.ecPending.approvedNotApplied);
    expect(toastText()).not.toContain("Aprobaste la solicitud.");
  });

  it("the last request of a group takes the group away and sends the focus to the next group; the very last, to the card's heading", async () => {
    actFromHome.mockResolvedValue({ success: true, data: { status: "rejected" } });
    await show([timeOff([20]), jobs(1)]);
    await openGroup(/^Solicitud de ausencia/);
    await open("Rechazar", 20, "Solicitud de ausencia");
    await submit("  Falta el soporte  ");
    expect(actFromHome).toHaveBeenCalledWith("reject", { requestId: item(20).id, comment: "Falta el soporte" });
    expect(toggles().map((b) => b.textContent)).toEqual(["Cambios de puesto, 1 solicitud"]);
    expect(document.activeElement).toBe(toggles()[0]);
    expect(toastText()).toContain("Rechazaste la solicitud.");

    await openGroup(/^Cambios de puesto/);
    await open("Rechazar", 1);
    await submit();
    expect(toggles()).toEqual([]);
    expect(container.textContent).toContain("No tienes solicitudes por aprobar.");
    expect(document.activeElement?.id).toBe(TAKE_ACTION_TITLE_ID);
  });

  it("a group that still counts more than it holds keeps its toggle in focus and points to Mis pendientes", async () => {
    actFromHome.mockResolvedValue({ success: true, data: { status: "approved" } });
    await show([{ ...jobs(1), count: 3 }]);
    await openGroup(/^Cambios de puesto/);
    await open("Aprobar", 1);
    await submit();
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 2 solicitudes");
    expect(document.activeElement).toBe(toggles()[0]);
    expect(container.textContent).toContain("Las demás de este tipo están en Mis pendientes.");
  });

  it("an engine error stays in the dialog with its request id, and the request and the count stay; no toast", async () => {
    actFromHome.mockResolvedValue({ success: false, error: "Esta solicitud no espera una acción tuya. Código: req-9" });
    await show([jobs(3)]);
    await openGroup(/^Cambios de puesto/);
    await open("Aprobar", 1);
    await submit();
    expect(dialog().hasAttribute("open")).toBe(true);
    expect(dialog().querySelector("[role='alert']")!.textContent).toBe("Esta solicitud no espera una acción tuya. Código: req-9");
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 3 solicitudes");
    expect(toastText()).toBe("");
  });

  it("a call that throws says the action could not be completed", async () => {
    actFromHome.mockRejectedValue(new Error("network"));
    await show([jobs(1)]);
    await openGroup(/^Cambios de puesto/);
    await open("Rechazar", 1);
    await submit();
    expect(dialog().querySelector("[role='alert']")!.textContent).toBe("No se pudo completar la acción. Intenta de nuevo.");
  });

  it("past the read's cap each group's count is a floor, and says so", async () => {
    await show([jobs(3)], 3, true);
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 3 o más solicitudes");
    expect(summary()).toBe("3 o más solicitudes por aprobar");
  });

  it("says when nothing waits, and points to Mis pendientes past the read's cap", async () => {
    await show([], 0);
    expect(container.textContent).toContain("No tienes solicitudes por aprobar.");
    expect(summary()).toBeNull();
    expect(container.querySelector('a[href="/inbox"]')).toBeNull();
    await show([], 0, true);
    expect(container.textContent).toContain("Tus demás solicitudes por aprobar están en Mis pendientes.");
    expect(container.querySelector('a[href="/inbox"]')).not.toBeNull();
  });

  it("PR 7: ⌘K approving one of its requests takes it out and the count goes down, with no toast of its own; a comment leaves it", async () => {
    await show([jobs(3)]);
    await openGroup(/^Cambios de puesto/);
    await act(async () => announceRequestActed({ requestId: item(2).id, action: "comment", status: "pending", readBack: readBack(item(2).id, "approver") }));
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 3 solicitudes");
    await act(async () => announceRequestActed({ requestId: item(2).id, action: "approve", status: "approved", readBack: readBack(item(2).id, null) }));
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 2 solicitudes");
    expect(container.textContent).not.toContain("sobre Persona 2");
    expect(toastText()).toBe("");
    // One it does not hold changes nothing.
    await act(async () =>
      announceRequestActed({ requestId: "5f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e6f", action: "approve", status: "approved", readBack: { view: "hidden" } }),
    );
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 2 solicitudes");
  });

  it("PR 7: not read back, it stays while the engine's status is pending and leaves once it is not; hidden by RLS, it leaves", async () => {
    await show([jobs(3)]);
    await openGroup(/^Cambios de puesto/);
    const failed = { view: "failed", viewError: "No se pudo actualizar. Código: req-4" } as const;
    await act(async () => announceRequestActed({ requestId: item(1).id, action: "approve", status: "pending", readBack: failed }));
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 3 solicitudes");
    await act(async () => announceRequestActed({ requestId: item(1).id, action: "reject", status: "rejected", readBack: failed }));
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 2 solicitudes");
    await act(async () => announceRequestActed({ requestId: item(3).id, action: "delegate", status: "pending", readBack: { view: "hidden" } }));
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 1 solicitud");
  });

  it("PR 7: what was acted on is kept to the lists: a request that waits again in a later read shows again", async () => {
    actFromHome.mockResolvedValue({ success: true, data: { status: "sent_back" } });
    await show([jobs(3)]);
    await openGroup(/^Cambios de puesto/);
    await open("Aprobar", 1);
    await submit();
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 2 solicitudes");
    // The next read leaves it out (it was sent back) ...
    await show([{ ...jobs(3), count: 2, items: [item(2), item(3)] }]);
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 2 solicitudes");
    // ... and a later one has it again, resubmitted: it waits on the person once more.
    await show([jobs(3)]);
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 3 solicitudes");
  });

  it("a new read from the server that already left the request out is not counted twice", async () => {
    actFromHome.mockResolvedValue({ success: true, data: { status: "approved" } });
    await show([jobs(3)]);
    await openGroup(/^Cambios de puesto/);
    await open("Aprobar", 1);
    await submit();
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 2 solicitudes");
    // The server's next list (another tab, ⌘K) no longer has it.
    await show([{ ...jobs(3), count: 2, items: [item(2), item(3)] }], 2);
    expect(toggles()[0].textContent).toBe("Cambios de puesto, 2 solicitudes");
    expect(summary()).toBe("2 solicitudes por aprobar");
  });
});
