// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 7): «Mis pendientes» takes what ⌘K did on this page into its own
 * rows, since no action renders the page again: a request that no longer
 * waits on the person, or is no longer open, leaves the list; one that still
 * does shows its new status, role and moment. A new payload starts afresh.
 */

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...rest }, children),
}));

import { InboxTable, type InboxListRow } from "@/app/(protected)/inbox/inbox-table";
import { announceRequestActed } from "@/components/workflows/request-acted";
import { messages } from "@/lib/i18n/es-MX";
import type { RequestView } from "@/lib/workflows/inbox";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.inbox;
const id = (n: number) => `4f6b6a3e-2c1d-4b5a-9e8f-1a2b3c4d5e${String(n).padStart(2, "0")}`;
const row = (n: number, overrides: Partial<InboxListRow> = {}): InboxListRow => ({
  id: id(n),
  title: "Cambio de domicilio",
  subjectName: `Persona ${n}`,
  status: "pending",
  role: "approver",
  updatedLabel: `${n} nov 2026, 9:00 a.m.`,
  ...overrides,
});
const view = (n: number, overrides: Partial<RequestView>): RequestView => ({
  id: id(n),
  title: "Cambio de domicilio",
  subjectName: `Persona ${n}`,
  initiatorName: "Pedro Sánchez",
  status: "pending",
  role: "approver",
  startedLabel: "1 nov 2026, 9:00 a.m.",
  updatedLabel: "30 nov 2026, 4:30 p.m.",
  ccOnly: false,
  log: [],
  actions: [],
  change: null,
  ...overrides,
});

let container: HTMLElement;
let root: Root;
async function show(rows: InboxListRow[]) {
  await act(() => root.render(createElement(InboxTable, { rows, caption: t.caption, empty: t.none })));
}
const rowTexts = () => [...container.querySelectorAll("[role='row']")].slice(1).map((r) => r.textContent);

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("«Mis pendientes»: each row's link (Phase 11, PR 0)", () => {
  it("is named by its visible word and then the request, with no space before the colon (WCAG 2.5.3)", async () => {
    await show([row(1)]);
    const link = container.querySelector<HTMLAnchorElement>(`a[href="/inbox/${id(1)}"]`)!;
    expect(link.getAttribute("aria-label")).toBe("Abrir: Cambio de domicilio, sobre Persona 1");
    expect(link.textContent).toBe("Abrir");
    expect(link.querySelectorAll("svg[aria-hidden='true']")).toHaveLength(1);
  });
});

describe("«Mis pendientes» takes ⌘K's actions into its rows (D59, PR 7)", () => {
  it("a request approved from ⌘K leaves the list; the others stay", async () => {
    await show([row(1), row(2)]);
    await act(async () =>
      announceRequestActed({ requestId: id(1), action: "approve", status: "approved", readBack: { view: "shown", request: view(1, { status: "approved", role: null }) } }),
    );
    expect(rowTexts()).toHaveLength(1);
    expect(rowTexts()[0]).toContain("Persona 2");
  });

  it("one that still waits on the person shows its new status, role and moment", async () => {
    await show([row(1, { role: "initiator", status: "pending" })]);
    await act(async () =>
      announceRequestActed({
        requestId: id(1),
        action: "comment",
        status: "pending",
        readBack: { view: "shown", request: view(1, { role: "initiator", updatedLabel: "30 nov 2026, 4:30 p.m." }) },
      }),
    );
    expect(rowTexts()[0]).toContain(t.roles.initiator);
    expect(rowTexts()[0]).toContain("30 nov 2026, 4:30 p.m.");
  });

  it("not read back, the engine's status decides: still open stays as it was, closed leaves", async () => {
    await show([row(1), row(2)]);
    const failed = { view: "failed", viewError: "No se pudo actualizar. Código: req-3" } as const;
    await act(async () => announceRequestActed({ requestId: id(1), action: "send_back", status: "sent_back", readBack: failed }));
    expect(rowTexts()).toHaveLength(2);
    // Its role is not guessed: it keeps the one it had, with the engine's status.
    expect(rowTexts()[0]).toContain(t.roles.approver);
    expect(rowTexts()[0]).toContain("Devuelta");
    await act(async () => announceRequestActed({ requestId: id(2), action: "reject", status: "rejected", readBack: failed }));
    expect(rowTexts()).toHaveLength(1);
  });

  it("one RLS no longer shows to the person leaves the list, even while it is still open", async () => {
    await show([row(1), row(2)]);
    await act(async () => announceRequestActed({ requestId: id(1), action: "delegate", status: "pending", readBack: { view: "hidden" } }));
    expect(rowTexts()).toHaveLength(1);
    expect(rowTexts()[0]).toContain("Persona 2");
  });

  it("the last one gone shows the empty state; a new payload starts afresh", async () => {
    const first = [row(1)];
    await show(first);
    await act(async () => announceRequestActed({ requestId: id(1), action: "approve", status: "approved", readBack: { view: "hidden" } }));
    expect(container.textContent).toContain(t.none);
    await show([row(1), row(3)]);
    expect(rowTexts()).toHaveLength(2);
  });
});
