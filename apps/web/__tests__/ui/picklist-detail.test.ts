// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D65 (PR 4a), «Value toggle focus»: after every action on a value the focus
 * lands on the equivalent control of the same row (the same button, with its
 * new name), on «Agregar valor» after a new value, or on the field with the
 * error; a cancelled dialog gives it back to the control that opened it. The
 * component moves the focus itself: the native dialog below never gives it
 * back, as in the CI run of cda842a, where it was lost after Esc.
 */

const setValueStatusAction = vi.fn();
const createValueAction = vi.fn();
const updateValueAction = vi.fn();
vi.mock("@/app/(protected)/admin-center/picklists/actions", () => ({
  setValueStatusAction: (...a: unknown[]) => setValueStatusAction(...a),
  createValueAction: (...a: unknown[]) => createValueAction(...a),
  updateValueAction: (...a: unknown[]) => updateValueAction(...a),
  updatePicklistAction: vi.fn(),
}));
vi.mock("@/components/ui/toast", () => ({
  useToast: () => ({ success: vi.fn() }),
}));

import PicklistDetail from "@/components/picklist-detail";
import { messages } from "@/lib/i18n/es-MX";
import type { PicklistRow, PicklistValueRow } from "@/lib/picklists/model";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const value = (n: number, overrides: Partial<PicklistValueRow> = {}): PicklistValueRow => ({
  id: `bb100000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`,
  externalCode: `V${n}`,
  sortOrder: n * 10,
  status: "active",
  effectiveStart: "2026-01-01",
  effectiveEnd: null,
  parentValueId: null,
  parentCode: null,
  isLocked: false,
  labels: { "es-MX": `Valor ${n}` },
  ...overrides,
});
const picklist = (values: PicklistValueRow[]): PicklistRow => ({
  id: "bb000000-0000-4000-8000-000000000001",
  code: "test_country",
  status: "active",
  isSystem: false,
  valuesClosed: false,
  parentPicklistId: null,
  labels: { "es-MX": "País de prueba" },
  values,
});
const saved = (values: PicklistValueRow[]) => ({
  success: true,
  data: { changed: true, detail: { picklist: picklist(values), parent: null } },
});

let container: HTMLElement;
let root: Root;
const button = (name: string) => {
  const found = [...container.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === name);
  if (!found) throw new Error(`no button «${name}»`);
  return found;
};
const openDialog = () => container.querySelector<HTMLDialogElement>("dialog[open]");
/** Lets the action, React's renders and the native close event (a task) run. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
async function press(name: string) {
  const control = button(name);
  control.focus();
  await act(async () => control.click());
  await settle();
}
/** Esc on a native modal: it closes, fires «close» as a task, and here gives no focus back. */
async function escape() {
  const dialog = openDialog();
  if (!dialog) throw new Error("no open dialog");
  await act(async () => dialog.close());
  await settle();
}

beforeAll(() => {
  // jsdom lays nothing out: a control of the table that takes the focus has nothing to scroll into (scroll-region.tsx).
  Element.prototype.scrollIntoView = vi.fn();
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & {
    showModal: () => void;
    close: () => void;
  };
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
    // As the browser does: the focus moves into the modal, to its first control.
    this.querySelector<HTMLElement>("button, input, select, textarea")?.focus();
  };
  proto.close = function (this: HTMLDialogElement) {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    setTimeout(() => this.dispatchEvent(new Event("close")), 0);
  };
});

beforeEach(async () => {
  setValueStatusAction.mockReset();
  createValueAction.mockReset();
  updateValueAction.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() =>
    root.render(
      createElement(PicklistDetail, {
        initialPicklist: picklist([value(1), value(2, { status: "inactive" })]),
        initialParent: null,
        canEdit: true,
        today: "2026-12-08",
        inUseIds: [],
      }),
    ),
  );
});

async function renderWithInUse(inUseIds: string[] | null) {
  await act(() =>
    root.render(
      createElement(PicklistDetail, {
        initialPicklist: picklist([value(1), value(2, { status: "inactive" })]),
        initialParent: null,
        canEdit: true,
        today: "2026-12-08",
        inUseIds,
      }),
    ),
  );
}
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("PicklistDetail: the focus after each action (D65, Value toggle focus)", () => {
  it("Esc on Desactivar's dialog gives the focus back to «Desactivar»", async () => {
    await press("Desactivar Valor 1");
    expect(openDialog()).not.toBeNull();
    await escape();
    expect(openDialog()).toBeNull();
    expect(document.activeElement).toBe(button("Desactivar Valor 1"));
  });

  it("a deactivated value keeps its row and the focus moves to the same button, now «Activar»", async () => {
    const before = button("Desactivar Valor 1");
    const edit = button("Editar Valor 1");
    setValueStatusAction.mockResolvedValue(saved([value(1, { status: "inactive" }), value(2, { status: "inactive" })]));
    await press("Desactivar Valor 1");
    await press("Desactivar valor");
    expect(openDialog()).toBeNull();
    const after = button("Activar Valor 1");
    expect(document.activeElement).toBe(after);
    // Stable row keys (the value's id): the row and its buttons are the same nodes.
    expect(after).toBe(before);
    expect(button("Editar Valor 1")).toBe(edit);
  });

  it("an activated value moves the focus to the same button, now «Desactivar»", async () => {
    setValueStatusAction.mockResolvedValue(saved([value(1), value(2)]));
    await press("Activar Valor 2");
    expect(setValueStatusAction).toHaveBeenCalledWith({
      valueId: value(2).id,
      status: "active",
    });
    expect(document.activeElement).toBe(button("Desactivar Valor 2"));
  });

  it("a refused activation moves the focus to the message that says why", async () => {
    setValueStatusAction.mockResolvedValue({ success: false, error: "No pudimos activar el valor." });
    await press("Activar Valor 2");
    const alert = container.querySelector("#picklist-error");
    expect(alert?.textContent).toBe("No pudimos activar el valor.");
    expect(document.activeElement).toBe(alert);
  });

  it("a button that is gone after the action (the value was locked meanwhile) leaves the focus on the values' heading", async () => {
    setValueStatusAction.mockResolvedValue(saved([value(1), value(2, { isLocked: true })]));
    await press("Activar Valor 2");
    expect(container.querySelector(`#picklist-value-status-${value(2).id}`)).toBeNull();
    expect(document.activeElement).toBe(container.querySelector("#picklist-values-heading"));
  });

  it("an edited value, saved or cancelled, gives the focus back to its «Editar»", async () => {
    await press("Editar Valor 1");
    await escape();
    expect(document.activeElement).toBe(button("Editar Valor 1"));

    updateValueAction.mockResolvedValue(saved([value(1, { sortOrder: 5 }), value(2, { status: "inactive" })]));
    await press("Editar Valor 1");
    await press("Guardar");
    expect(openDialog()).toBeNull();
    expect(document.activeElement).toBe(button("Editar Valor 1"));
  });

  it("a new value, added or cancelled, gives the focus back to «Agregar valor»; a refusal focuses its field", async () => {
    await press("Agregar valor");
    await escape();
    expect(document.activeElement).toBe(button("Agregar valor"));

    createValueAction.mockResolvedValueOnce({
      success: false,
      error: "Ya hay un valor con ese código en esta picklist.",
      field: "externalCode",
    });
    await press("Agregar valor");
    const submit = [...openDialog()!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Agregar valor")!;
    submit.focus();
    await act(async () => submit.click());
    await settle();
    expect(document.activeElement).toBe(openDialog()!.querySelector("[name=externalCode]"));
    await escape();
    expect(document.activeElement).toBe(button("Agregar valor"));

    createValueAction.mockResolvedValueOnce(saved([value(1), value(2, { status: "inactive" }), value(3)]));
    await press("Agregar valor");
    const add = [...openDialog()!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Agregar valor")!;
    add.focus();
    await act(async () => add.click());
    await settle();
    expect(openDialog()).toBeNull();
    expect(document.activeElement).toBe(button("Agregar valor"));
  });
});

describe("Dialog: a close event that arrives after the dialog opened again (main CI, 2026-12-08)", () => {
  it("Esc, then «Desactivar» again before the native close event: the dialog stays open", async () => {
    await press("Desactivar Valor 1");
    const dialog = openDialog()!;
    // Esc as the browser does it: «cancel» now, then the modal closes and fires «close» later, as a task.
    await act(async () => {
      if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
    });
    const again = button("Desactivar Valor 1");
    again.focus();
    await act(async () => again.click());
    expect(openDialog()).not.toBeNull();
    await settle();
    expect(openDialog()).not.toBeNull();
  });
});

describe("PicklistDetail: a value in use is not deactivated (D65, decision 12)", () => {
  const dd = messages.picklistsPage.deactivateDialog;
  const dialogText = () => openDialog()?.textContent ?? "";

  it("a value no current record uses: no warning, and «Desactivar valor» is enabled", async () => {
    await press("Desactivar Valor 1");
    expect(dialogText()).not.toContain(dd.inUse);
    expect(dialogText()).not.toContain(dd.inUseUnknown);
    expect(button("Desactivar valor").disabled).toBe(false);
  });

  it("a value in use: says so before saving, describes the disabled button with it and sends nothing", async () => {
    await renderWithInUse([value(1).id]);
    await press("Desactivar Valor 1");
    const confirm = button("Desactivar valor");
    expect(confirm.disabled).toBe(true);
    expect(document.getElementById(confirm.getAttribute("aria-describedby")!)!.textContent).toBe(dd.inUse);
    await act(async () => confirm.click());
    expect(setValueStatusAction).not.toHaveBeenCalled();
  });

  it("when the use could not be read: says so and leaves the decision to the database", async () => {
    await renderWithInUse(null);
    await press("Desactivar Valor 1");
    expect(dialogText()).toContain(dd.inUseUnknown);
    expect(button("Desactivar valor").disabled).toBe(false);
  });
});

describe("a closed or retired system picklist (D66, PR 5c)", () => {
  const texts = () => [...container.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent?.trim());
  async function renderWith(overrides: Partial<PicklistRow>) {
    // A new root: the component keeps the picklist it was first given in its state.
    act(() => root.unmount());
    root = createRoot(container);
    await act(() =>
      root.render(
        createElement(PicklistDetail, {
          initialPicklist: { ...picklist([value(1, { isLocked: true })]), isSystem: true, ...overrides },
          initialParent: null,
          canEdit: true,
          today: "2026-12-08",
          inUseIds: [],
        }),
      ),
    );
  }

  it("a closed list (ec_event) takes no new value, says why, and its labels stay editable", async () => {
    await renderWith({ code: "ec_event", valuesClosed: true });
    expect(texts()).not.toContain(messages.picklistsPage.detail.addValue);
    expect(texts()).toContain(messages.picklistsPage.detail.edit);
    expect(container.textContent).toContain(messages.picklistsPage.detail.closedNote);
  });

  it("an inactive system list (event_reason) is read-only and points to «Motivo del evento»", async () => {
    await renderWith({ code: "event_reason", status: "inactive" });
    expect(texts()).not.toContain(messages.picklistsPage.detail.addValue);
    expect(texts()).not.toContain(messages.picklistsPage.detail.edit);
    expect(container.querySelector("#picklist-value-status-" + value(1).id)).toBeNull();
    expect(container.textContent).toContain(messages.picklistsPage.detail.retiredNote);
  });
});
