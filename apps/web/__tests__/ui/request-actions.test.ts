// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 7): a request's page in a DOM. The action renders nothing again
 * (actOnRequest revalidates no path): it answers with the request as it is now,
 * and the page takes it into its own state. In this order, the status, the
 * actions and the log change, the dialog closes, the focus moves, and only
 * then the toast. Phase 11, PR 0: the focus goes to the actions' heading when
 * some are left, and to the request's title, described by its status, when
 * none are (approved, rejected). A read back that failed shows the
 * engine's status, no actions and an alert with the request id. An engine
 * error stays in the dialog and the page does not change. ⌘K acting on this
 * same request changes the page too (request-acted.ts).
 */

const actOnRequest = vi.fn();
vi.mock("@/app/(protected)/inbox/actions", () => ({ actOnRequest: (...a: unknown[]) => actOnRequest(...a) }));
vi.mock("@/components/person-search", () => ({ default: () => null }));

import RequestActions from "@/app/(protected)/inbox/[requestId]/request-actions";
import { announceRequestActed } from "@/components/workflows/request-acted";
import { ToastProvider } from "@/components/ui/toast";
import { messages } from "@/lib/i18n/es-MX";
import type { RequestView } from "@/lib/workflows/inbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.inbox;
const ID = "4f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e6f";

const entry = (n: number, action: RequestView["log"][number]["action"], comment: string | null = null) => ({
  id: `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
  action,
  actorName: n === 1 ? "Gabriela Ruiz" : "Laura Díaz",
  delegateName: null,
  comment,
  createdAt: `2026-11-30T1${n}:00:00Z`,
  createdLabel: `30 nov 2026, ${n}:00 a.m.`,
});

const pending: RequestView = {
  id: ID,
  title: "Cambio de domicilio",
  subjectName: "Gabriela Ruiz",
  initiatorName: "Gabriela Ruiz",
  status: "pending",
  role: "approver",
  startedLabel: "30 nov 2026, 1:00 a.m.",
  updatedLabel: "30 nov 2026, 1:00 a.m.",
  ccOnly: false,
  log: [entry(1, "submit", "Adjunto el comprobante")],
  actions: ["approve", "send_back", "reject", "delegate", "comment"],
  change: null,
};
const approved: RequestView = { ...pending, status: "approved", role: null, log: [...pending.log, entry(2, "approve")], actions: [] };

let container: HTMLElement;
let root: Root;
const events: string[] = [];

async function show(initial: RequestView) {
  await act(() => root.render(createElement(ToastProvider, null, createElement(RequestActions, { initial }))));
}
const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name) as HTMLButtonElement;
const dialog = () => container.querySelector("dialog")!;
const badge = () => container.querySelector("h1")!.parentElement!.parentElement!.textContent;
const logText = () => container.querySelector("ol")?.textContent ?? "";
const toastText = () => container.querySelector("[role='status']")!.textContent;

async function submit(action: string, comment = "") {
  await act(async () => button(action).click());
  dialog().querySelector("textarea")!.value = comment;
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
  actOnRequest.mockReset();
  events.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("a request's page takes the action's answer into its own state (D59, PR 7)", () => {
  it("shows the status, the actions and the log, as the server sent them", async () => {
    await show(pending);
    expect(badge()).toContain("Pendiente");
    expect(logText()).toContain("Adjunto el comprobante");
    expect(container.querySelector("time")!.getAttribute("dateTime")).toBe("2026-11-30T11:00:00Z");
    expect(container.querySelector("time")!.textContent).toBe("30 nov 2026, 1:00 a.m.");
    expect(button("Aprobar")).toBeTruthy();
  });

  it("approving: the page changes, the dialog closes, the focus goes to the title, which says the new status, and only then the toast", async () => {
    actOnRequest.mockImplementation(async () => {
      events.push("action");
      return { success: true, data: { status: "approved", readBack: { view: "shown", request: approved } } };
    });
    await show(pending);
    // The focus and the toast are watched in the order they happen.
    const heading = container.querySelector("h1")!;
    heading.addEventListener("focus", () => events.push(`focus; page says ${badge()?.includes("Aprobada") ? "Aprobada" : "Pendiente"}`));
    const observer = new MutationObserver(() => {
      if (toastText()) events.push("toast");
    });
    observer.observe(container, { subtree: true, childList: true, characterData: true });
    await submit("Aprobar");
    observer.disconnect();

    expect(actOnRequest).toHaveBeenCalledWith("approve", { requestId: ID });
    expect(badge()).toContain("Aprobada");
    expect(container.textContent).toContain(t.detail.noActions);
    expect(logText()).toContain("Laura Díaz");
    expect(dialog().hasAttribute("open")).toBe(false);
    expect(document.activeElement).toBe(heading);
    // The title's description is the status, as text after the 5 s toast is gone too (WCAG 4.1.3).
    expect(heading.getAttribute("tabindex")).toBe("-1");
    expect(document.getElementById(heading.getAttribute("aria-describedby")!)!.textContent).toBe(`${t.detail.status}: Aprobada`);
    expect(toastText()).toContain(t.done.approve);
    // The page had changed when the focus moved, and the toast came after (the observer may note it more than once).
    expect(events.slice(0, 3)).toEqual(["action", "focus; page says Aprobada", "toast"]);
  });

  it("commenting keeps the actions and adds the comment to the log; the comment is trimmed", async () => {
    const commented: RequestView = { ...pending, log: [...pending.log, entry(3, "comment", "Revisé el comprobante.")] };
    actOnRequest.mockResolvedValue({ success: true, data: { status: "pending", readBack: { view: "shown", request: commented } } });
    await show(pending);
    await submit("Comentar", "  Revisé el comprobante.  ");
    expect(actOnRequest).toHaveBeenCalledWith("comment", { requestId: ID, comment: "Revisé el comprobante." });
    expect(logText()).toContain("Revisé el comprobante.");
    expect(button("Aprobar")).toBeTruthy();
    // Actions are left: the focus goes to their heading, next to them.
    expect(document.activeElement).toBe(document.getElementById("request-actions"));
    expect(toastText()).toContain(t.done.comment);
  });

  it("a read back that failed: the engine's status, no actions, and an alert with the request id; the toast still says it was done", async () => {
    actOnRequest.mockResolvedValue({ success: true, data: { status: "approved", readBack: { view: "failed", viewError: `${t.detail.viewStale} Código: req-7` } } });
    await show(pending);
    await submit("Aprobar");
    expect(badge()).toContain("Aprobada");
    expect(container.textContent).toContain(t.detail.noActions);
    expect(container.querySelector("section [role='alert']")!.textContent).toBe(`${t.detail.viewStale} Código: req-7`);
    expect(toastText()).toContain(t.done.approve);
  });

  it("an engine error stays in the dialog with its request id, and the page does not change; no toast", async () => {
    actOnRequest.mockResolvedValue({ success: false, error: "Esta solicitud no espera una acción tuya. Código: req-9" });
    await show(pending);
    await submit("Aprobar");
    expect(dialog().hasAttribute("open")).toBe(true);
    expect(dialog().querySelector("[role='alert']")!.textContent).toBe("Esta solicitud no espera una acción tuya. Código: req-9");
    expect(badge()).toContain("Pendiente");
    expect(toastText()).toBe("");
  });

  it("⌘K acting on this request changes the page; on another, it does not", async () => {
    await show(pending);
    await act(async () =>
      announceRequestActed({ requestId: "5f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e6f", action: "approve", status: "approved", readBack: { view: "hidden" } }),
    );
    expect(badge()).toContain("Pendiente");
    await act(async () => announceRequestActed({ requestId: ID, action: "approve", status: "approved", readBack: { view: "shown", request: approved } }));
    expect(badge()).toContain("Aprobada");
    expect(container.textContent).toContain(t.detail.noActions);
  });

  it("a CC sees the status and not the log, and an actions' section with nothing to do", async () => {
    await show({ ...pending, ccOnly: true, log: [], actions: [], role: "cc" });
    expect(container.textContent).toContain(t.detail.ccNote);
    expect(container.textContent).toContain(t.detail.noActions);
    expect(document.getElementById("request-actions")).not.toBeNull();
  });

  it("a new payload from the server replaces what the page kept", async () => {
    await show(pending);
    await act(async () => announceRequestActed({ requestId: ID, action: "approve", status: "approved", readBack: { view: "shown", request: approved } }));
    expect(badge()).toContain("Aprobada");
    await show({ ...pending, log: [...pending.log] });
    expect(badge()).toContain("Pendiente");
  });

  it("⌘K's read back that failed shows the alert here too; a later one that was read clears it; one hidden by RLS shows no alert", async () => {
    await show(pending);
    const alert = () => container.querySelector("section [role='alert']")?.textContent ?? null;
    await act(async () =>
      announceRequestActed({ requestId: ID, action: "comment", status: "pending", readBack: { view: "failed", viewError: `${t.detail.viewStale} Código: req-8` } }),
    );
    expect(alert()).toBe(`${t.detail.viewStale} Código: req-8`);
    expect(container.textContent).toContain(t.detail.noActions);
    await act(async () => announceRequestActed({ requestId: ID, action: "approve", status: "approved", readBack: { view: "shown", request: approved } }));
    expect(alert()).toBeNull();
    await act(async () => announceRequestActed({ requestId: ID, action: "delegate", status: "pending", readBack: { view: "hidden" } }));
    expect(alert()).toBeNull();
    expect(badge()).toContain("Pendiente");
    expect(container.textContent).toContain(t.detail.noActions);
  });

  it("⌘K acting on this request closes a dialog of this page whose action is no longer allowed", async () => {
    await show(pending);
    await act(async () => button("Aprobar").click());
    expect(dialog().hasAttribute("open")).toBe(true);
    await act(async () => announceRequestActed({ requestId: ID, action: "approve", status: "approved", readBack: { view: "shown", request: approved } }));
    expect(dialog().hasAttribute("open")).toBe(false);
    expect(toastText()).toBe("");
  });

  it("a result that arrives after Esc does not close another dialog opened meanwhile; its toast waits for that one to close", async () => {
    let finish: (value: unknown) => void = () => {};
    actOnRequest.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    await show(pending);
    await act(async () => button("Aprobar").click());
    await act(async () => dialog().querySelector("form")!.requestSubmit());
    // Esc while it runs, then «Comentar».
    await act(async () => dialog().close());
    await act(async () => button("Comentar").click());
    expect(dialog().querySelector("h2")?.textContent).toBe(t.dialogs.comment);
    await act(async () => finish({ success: true, data: { status: "pending", readBack: { view: "shown", request: pending } } }));
    expect(dialog().hasAttribute("open")).toBe(true);
    expect(dialog().querySelector("h2")?.textContent).toBe(t.dialogs.comment);
    expect(toastText()).toBe("");
    await act(async () => dialog().close());
    expect(toastText()).toContain(t.done.approve);
  });
});

describe("«Cambio propuesto»: the EC change a request carries (D66, PR 5h)", () => {
  const p = messages.ecPending;
  const change = {
    effectiveDate: "15 ene 2027",
    rows: [
      { column: "job_title", field: messages.fields.jobTitle, value: "Gerente" },
      { column: "event_reason", field: messages.fields.reason, value: "Promoción" },
    ],
    status: "pending" as const,
    outcome: p.status.pending,
    labelsError: null,
  };
  const section = () => container.querySelector("section[aria-labelledby='request-change']");

  it("shows the change, its date and what becomes of it, under its own heading; a request without one shows none", async () => {
    await show({ ...pending, change });
    expect(section()!.querySelector("h2")!.textContent).toBe(p.proposedTitle);
    const pairs = [...section()!.querySelectorAll("dl > div")].map((d) => [d.querySelector("dt")!.textContent, d.querySelector("dd")!.textContent]);
    expect(pairs).toEqual([
      [p.effectiveDate, "15 ene 2027"],
      [messages.fields.jobTitle, "Gerente"],
      [messages.fields.reason, "Promoción"],
    ]);
    expect(section()!.textContent).toContain(p.status.pending);
    await act(() => root.render(createElement(ToastProvider, null, createElement(RequestActions, { initial: pending }))));
    expect(section()).toBeNull();
  });

  it("the approval's read-back brings it up to date: a change approved but not applied says why", async () => {
    const outcome = p.notApplied(p.outcome.conflict);
    actOnRequest.mockResolvedValue({
      success: true,
      data: { status: "approved", readBack: { view: "shown", request: { ...approved, change: { ...change, status: "not_applied", outcome } } } },
    });
    await show({ ...pending, change });
    await submit("Aprobar");
    expect(section()!.textContent).toContain(outcome);
    expect(section()!.textContent).not.toContain(p.status.pending);
  });

  it("the approver is told, in the toast too, that a change approved was not applied", async () => {
    actOnRequest.mockResolvedValue({
      success: true,
      data: { status: "approved", changeNotApplied: true, readBack: { view: "failed", viewError: `${t.detail.viewStale} Código: req-4` } },
    });
    await show({ ...pending, change });
    await submit("Aprobar");
    expect(toastText()).toContain(p.approvedNotApplied);
    expect(toastText()).not.toContain(t.done.approve);
  });

  it("labels that could not be read say so, with the request id", async () => {
    await show({ ...pending, change: { ...change, labelsError: "No se pudo cargar. Código: req-9" } });
    expect(section()!.textContent).toContain("Código: req-9");
  });
});
