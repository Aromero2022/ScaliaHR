// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D70 (Phase 11): a saved change that then goes to another page leaves its notice for that page (fullNavigate)
 * and shows no toast on the page it leaves; what started it stays busy until the new page replaces this one.
 * The four places migrated besides the picklist list (picklist-list.test.ts): «Nuevo workflow», the editor's
 * «Crear versión nueva» and «Eliminar borrador», and a record created from an MDF list.
 */

const actions = vi.hoisted(() => ({ createWorkflowVersion: vi.fn(), deleteWorkflowDraft: vi.fn() }));
vi.mock("@/app/(protected)/admin-center/workflows/actions", () => ({
  addWorkflowParticipant: vi.fn(),
  createWorkflowVersion: actions.createWorkflowVersion,
  deleteWorkflowDraft: actions.deleteWorkflowDraft,
  moveWorkflowStep: vi.fn(),
  publishWorkflow: vi.fn(),
  reloadWorkflowView: vi.fn(),
  removeWorkflowParticipant: vi.fn(),
  removeWorkflowStep: vi.fn(),
  saveWorkflowStep: vi.fn(),
  updateWorkflowDetails: vi.fn(),
}));
vi.mock("@/lib/navigation/full-reload", () => ({ fullNavigate: vi.fn(), fullReload: vi.fn() }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: unknown }) => createElement("a", { href, ...rest }, children as never),
}));
// The MDF record's Dialog is the record form's own (mdf-form tests); here it only hands its result to the list.
const recordDialog = vi.hoisted(() => ({ props: null as null | { holdAfterSave?: boolean; onSaved: (result: unknown, label: string) => void } }));
vi.mock("@/components/mdf-form", () => ({
  RecordDialog: (props: { holdAfterSave?: boolean; onSaved: (result: unknown, label: string) => void }) => {
    recordDialog.props = props;
    return null;
  },
}));

import { CreateWorkflow } from "@/components/workflows/create-workflow";
import { WorkflowEditor } from "@/components/workflows/workflow-editor";
import MdfList from "@/components/mdf-list";
import { ToastProvider } from "@/components/ui/toast";
import { fullNavigate, fullReload } from "@/lib/navigation/full-reload";
import type { WorkflowView } from "@/lib/workflows/config";
import type { MdfFormOptions } from "@/components/mdf-form";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));
const render = (element: ReactElement) => act(() => root.render(createElement(ToastProvider, null, element)));
const button = (text: string, scope: ParentNode = container) =>
  [...scope.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
const toastText = () => container.querySelector("[role='status']")?.textContent ?? "";

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
  proto.close = function (this: HTMLDialogElement) {
    this.removeAttribute("open");
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  recordDialog.props = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function view(status: "draft" | "published"): WorkflowView {
  return {
    definition: {
      id: "def-1",
      code: "wf_x",
      version: 1,
      name: "Flujo X",
      description: null,
      objectType: "job_info",
      status,
      publishedAt: null,
      retiredAt: null,
      updatedAt: "2026-12-14T00:00:00.000Z",
      publishedAtText: "",
      retiredAtText: "",
      updatedAtText: "",
    },
    versions: [],
    draft: null,
    published: null,
    steps: [],
    roles: [],
    groups: [],
  };
}

describe("«Nuevo workflow» (D70)", () => {
  it("goes to the new draft's page with its notice, with no toast here, and the Dialog stays busy", async () => {
    const create = vi.fn().mockResolvedValue({ success: true, data: { definitionId: "def-3" } });
    await render(createElement(CreateWorkflow, { create }));
    await act(async () => button("Nuevo workflow").click());
    const form = container.querySelector("form")!;
    await act(async () => form.requestSubmit());
    await settle();
    expect(create).toHaveBeenCalledOnce();
    expect(fullNavigate).toHaveBeenCalledExactlyOnceWith("/admin-center/workflows/def-3", "Creamos el borrador.");
    expect(toastText()).toBe("");
    expect(container.querySelector("dialog")!.getAttribute("aria-busy")).toBe("true");
  });

  it("an error stays in the Dialog and goes nowhere", async () => {
    const create = vi.fn().mockResolvedValue({ success: false, error: "El código ya existe." });
    await render(createElement(CreateWorkflow, { create }));
    await act(async () => button("Nuevo workflow").click());
    await act(async () => container.querySelector("form")!.requestSubmit());
    await settle();
    expect(fullNavigate).not.toHaveBeenCalled();
    expect(container.querySelector("[role='alert']")?.textContent).toBe("El código ya existe.");
    expect(container.querySelector("dialog")!.hasAttribute("aria-busy")).toBe(false);
  });
});

describe("the workflow editor (D70)", () => {
  it("«Crear versión nueva» goes to the new version's page with its notice and stays busy until it does", async () => {
    actions.createWorkflowVersion.mockResolvedValue({ success: true, data: { definitionId: "def-2", version: 2 } });
    await render(createElement(WorkflowEditor, { initial: view("published"), canEdit: true }));
    await act(async () => button("Crear versión nueva").click());
    await settle();
    expect(actions.createWorkflowVersion).toHaveBeenCalledExactlyOnceWith({ code: "wf_x" });
    expect(fullNavigate).toHaveBeenCalledExactlyOnceWith("/admin-center/workflows/def-2", "Creamos el borrador de la versión 2.");
    expect(toastText()).toBe("");
    expect(container.querySelector("#new-version")!.getAttribute("aria-busy")).toBe("true");
  });

  it("a deleted draft goes to the list with its notice; no toast here, and the Dialog stays open and busy", async () => {
    actions.deleteWorkflowDraft.mockResolvedValue({ success: true, data: {} });
    await render(createElement(WorkflowEditor, { initial: view("draft"), canEdit: true }));
    await act(async () => button("Eliminar borrador").click());
    const dialog = container.querySelector("dialog")!;
    expect(dialog.hasAttribute("open")).toBe(true);
    await act(async () => dialog.querySelector("form")!.requestSubmit());
    await settle();
    expect(actions.deleteWorkflowDraft).toHaveBeenCalledOnce();
    expect(fullNavigate).toHaveBeenCalledExactlyOnceWith("/admin-center/workflows", "Eliminamos el borrador.");
    expect(toastText()).toBe("");
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(dialog.getAttribute("aria-busy")).toBe("true");
  });
});

describe("a record created from an MDF list (D70)", () => {
  const options = {} as MdfFormOptions;

  async function list() {
    await render(createElement(MdfList, { object: "job_family", records: [], inUseIds: [], canEdit: true, options, today: "2026-12-14" }));
    expect(recordDialog.props?.holdAfterSave).toBe(true);
    return recordDialog.props!;
  }

  it("goes to the new record's page with its notice", async () => {
    const dialog = await list();
    act(() => dialog.onSaved({ success: true, data: { record: { id: "rec-1" } } }, "Familia A"));
    expect(fullNavigate).toHaveBeenCalledExactlyOnceWith("/admin-center/manage-data/job_family/rec-1", "Creamos Familia A.");
    expect(fullReload).not.toHaveBeenCalled();
    expect(toastText()).toBe("");
  });

  it("without the new record in the answer, loads the list again with the notice", async () => {
    const dialog = await list();
    act(() => dialog.onSaved({ success: true, data: { record: null } }, "Familia A"));
    expect(fullReload).toHaveBeenCalledExactlyOnceWith("Creamos Familia A.");
    expect(fullNavigate).not.toHaveBeenCalled();
  });
});
