// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 7): the ARCO panel keeps its rows in its own state, since no action
 * renders the page again. A new request goes first and is counted at once; a
 * processed one takes its row's place, and the open dialog shows it as it is
 * now (without its buttons) until it closes. A read back that failed is said
 * once the dialog is gone (behind a modal dialog the page is inert), and a new
 * payload from the server starts afresh, alert included.
 */

const createArcoRequest = vi.fn();
const processArcoRequest = vi.fn();
const exportUserData = vi.fn();
vi.mock("@/app/(protected)/admin-center/arco/actions", () => ({
  createArcoRequest: (...a: unknown[]) => createArcoRequest(...a),
  processArcoRequest: (...a: unknown[]) => processArcoRequest(...a),
  exportUserData: (...a: unknown[]) => exportUserData(...a),
}));
vi.mock("@/components/person-search", () => ({
  default: ({ name }: { name: string }) => createElement("input", { name, defaultValue: "e0000000-0000-0000-0000-000000000011" }),
}));

import ArcoPanel, { type ArcoRow } from "@/app/(protected)/admin-center/arco/arco-panel";
import { messages } from "@/lib/i18n/es-MX";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.arco;
const row = (n: number, overrides: Partial<ArcoRow> = {}): ArcoRow => ({
  id: `aa100000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
  requestType: "acceso",
  status: "pending",
  description: `Solicitud ${n}`,
  resolutionNotes: null,
  exportHash: null,
  dueLabel: "15 dic 2026",
  completedLabel: null,
  createdLabel: "1 dic 2026",
  isOverdue: false,
  requesterName: "Ana Torres",
  subjectName: `Persona ${n}`,
  subjectEmail: `persona${n}@demo.test`,
  subjectId: `e0000000-0000-0000-0000-0000000000${String(n).padStart(2, "0")}`,
  ...overrides,
});

let container: HTMLElement;
let root: Root;
async function show(requests: ArcoRow[]) {
  await act(() => root.render(createElement(ArcoPanel, { requests })));
}
/** A stat card's figure, by its label (StatCard: the label's row, then the figure). */
const stat = (label: string) =>
  [...container.querySelectorAll("p")].find((p) => p.textContent === label)?.parentElement?.nextElementSibling?.textContent ?? null;
const alertText = () => [...container.querySelectorAll("p[role='alert']")].map((p) => p.textContent).join("");
const buttonByText = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const dialogs = () => [...container.querySelectorAll("dialog")];

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  });
  proto.close = vi.fn(function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  });
});
afterAll(() => vi.useRealTimers());

beforeEach(() => {
  vi.useFakeTimers();
  createArcoRequest.mockReset();
  processArcoRequest.mockReset();
  exportUserData.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function create() {
  await act(async () => buttonByText(t.newRequest)!.click());
  const form = dialogs()[0].querySelector("form")!;
  (form.querySelector("select[name='requestType']") as HTMLSelectElement).value = "acceso";
  (form.querySelector("textarea[name='description']") as HTMLTextAreaElement).value = "Copia de mis datos";
  await act(async () => form.requestSubmit());
}

describe("the ARCO panel keeps its rows (D59, PR 7)", () => {
  it("a new request goes first and is counted at once; the dialog closes after its message and sends nothing more", async () => {
    createArcoRequest.mockResolvedValue({ success: true, data: { id: row(9).id, row: row(9, { description: "Copia de mis datos" }), viewError: null } });
    await show([row(1)]);
    expect(stat(t.stats.total)).toBe("1");
    await create();
    expect(createArcoRequest).toHaveBeenCalledWith({ subjectId: "e0000000-0000-0000-0000-000000000011", requestType: "acceso", description: "Copia de mis datos" });
    expect(stat(t.stats.total)).toBe("2");
    expect(container.textContent).toContain("Persona 9");
    expect(dialogs()[0].querySelector("[role='status']")?.textContent).toBe(t.created);
    expect((dialogs()[0].querySelector("button[type='submit']") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => vi.advanceTimersByTime(1200));
    expect(dialogs()[0].hasAttribute("open")).toBe(false);
    expect(alertText()).toBe("");
  });

  it("processing: the row takes its place, the open dialog shows it as it is now, and it closes", async () => {
    processArcoRequest.mockResolvedValue({
      success: true,
      data: { id: row(1).id, row: row(1, { status: "rejected", resolutionNotes: t.rejectedNote, completedLabel: "2 dic 2026" }), viewError: null },
    });
    await show([row(1)]);
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Persona 1"))!.click());
    expect(dialogs()[1].hasAttribute("open")).toBe(true);
    await act(async () => buttonByText(t.detail.reject)!.click());
    expect(processArcoRequest).toHaveBeenCalledWith({ requestId: row(1).id, action: "reject", resolutionNotes: t.rejectedNote });
    // The dialog's buttons are gone: the request is no longer pending.
    expect(buttonByText(t.detail.reject)).toBeUndefined();
    expect(dialogs()[1].textContent).toContain(t.rejectedNote);
    expect(stat(t.stats.rejected)).toBe("1");
    expect(stat(t.stats.pending)).toBe("0");
    await act(async () => vi.advanceTimersByTime(1200));
    expect(dialogs()[1].hasAttribute("open")).toBe(false);
  });

  it("a read back that failed is said once the dialog is gone; a new payload starts afresh, alert included", async () => {
    createArcoRequest.mockResolvedValue({ success: true, data: { id: row(9).id, row: null, viewError: `${t.viewStale} Código: req-4` } });
    await show([row(1)]);
    await create();
    // Behind the modal dialog the page is inert: nothing there yet.
    expect(alertText()).toBe("");
    expect(stat(t.stats.total)).toBe("1");
    await act(async () => vi.advanceTimersByTime(1200));
    expect(alertText()).toBe(`${t.viewStale} Código: req-4`);
    await show([row(1), row(9)]);
    expect(alertText()).toBe("");
    expect(stat(t.stats.total)).toBe("2");
  });

  // D10: the audit entry names the request the file came from, and a person may have two open ones.
  it("exports from the open request, not from the person, and says when there is no file", async () => {
    exportUserData.mockResolvedValue({ success: false, error: t.exportNeedsRequest });
    await show([row(1)]);
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Persona 1"))!.click());
    await act(async () => buttonByText(t.detail.export)!.click());
    expect(exportUserData).toHaveBeenCalledExactlyOnceWith(row(1).id);
    expect(dialogs()[1].textContent).toContain(t.exportNeedsRequest);
  });

  // An export closes nothing and changes no row: the request is still to be processed, here and in the other dialogs.
  it("after an export, or one that failed, the buttons are enabled again without a reload, and in the other dialogs too", async () => {
    // jsdom has neither of the two, and cannot follow a link to a file.
    Object.assign(URL, { createObjectURL: () => "blob:arco", revokeObjectURL: () => {} });
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    exportUserData.mockResolvedValue({ success: true, data: { json: "{}", hash: "a".repeat(64) } });
    await show([row(1), row(2)]);
    const open = (name: string) => act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(name))!.click());
    const disabled = () => [t.detail.export, t.detail.approve, t.detail.reject].map((text) => buttonByText(text)?.disabled);
    await open("Persona 1");
    expect(disabled()).toEqual([false, false, false]);
    await act(async () => buttonByText(t.detail.export)!.click());
    expect(download).toHaveBeenCalledOnce();
    expect(dialogs()[1].querySelector("[role='status']")?.textContent).toBe(t.exported("a".repeat(16)));
    expect(disabled()).toEqual([false, false, false]);
    // The dialog stays open: nothing is on its way to close it.
    await act(async () => vi.advanceTimersByTime(1200));
    expect(dialogs()[1].hasAttribute("open")).toBe(true);
    // A second export that fails is said in place of the first one's message, and leaves the buttons on as well.
    exportUserData.mockResolvedValue({ success: false, error: t.exportNeedsRequest });
    await act(async () => buttonByText(t.detail.export)!.click());
    expect(exportUserData).toHaveBeenCalledTimes(2);
    expect(dialogs()[1].querySelector("[role='alert']")?.textContent).toBe(t.exportNeedsRequest);
    expect(dialogs()[1].querySelector("[role='status']")).toBeNull();
    expect(disabled()).toEqual([false, false, false]);

    exportUserData.mockResolvedValue({ success: true, data: { json: "{}", hash: "b".repeat(64) } });
    await act(async () => buttonByText(t.detail.export)!.click());
    await open("Persona 2");
    expect(disabled()).toEqual([false, false, false]);
    await act(async () => buttonByText(t.newRequest)!.click());
    expect((dialogs()[0].querySelector("button[type='submit']") as HTMLButtonElement).disabled).toBe(false);
  });

  it("an approval that could not be read back keeps the buttons off until the dialog closes: it is not sent twice", async () => {
    processArcoRequest.mockResolvedValue({ success: true, data: { id: row(1).id, row: null, viewError: t.viewStale } });
    await show([row(1)]);
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Persona 1"))!.click());
    await act(async () => buttonByText(t.detail.approve)!.click());
    // The panel still has the request as pending, so its buttons are there.
    for (const text of [t.detail.export, t.detail.approve, t.detail.reject]) expect(buttonByText(text)?.disabled, text).toBe(true);
    await act(async () => vi.advanceTimersByTime(1200));
    expect(dialogs()[1].hasAttribute("open")).toBe(false);
  });
});
