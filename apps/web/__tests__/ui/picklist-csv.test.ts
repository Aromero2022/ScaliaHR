// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D65 (PR 4c): the Picklist Center's CSV block. The export is a link to the
 * session route (all picklists, or the page's one); the import form is there
 * only for who may edit. A refused file moves the focus to what it says, lists
 * the rows (50 at most) and offers the whole report; an accepted one loads the
 * page again in full (D59), which then says what changed.
 */

const importAction = vi.fn();
const reload = vi.fn();
vi.mock("@/app/(protected)/admin-center/picklists/actions", () => ({ importPicklistsCsvAction: (form: FormData) => importAction(form) }));
vi.mock("@/lib/navigation/full-reload", () => ({ fullReload: (notice?: string) => reload(notice) }));

import { PicklistCsv } from "@/components/picklist-csv";
import { messages } from "@/lib/i18n/es-MX";

const c = messages.picklistsPage.csv;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

// jsdom gives a form's FormData no way to hold a chosen file (no DataTransfer): the file the
// person chose is added to the FormData the component builds from its form.
let chosen: File | null = null;
class ChosenFormData extends FormData {
  constructor(form?: HTMLFormElement) {
    super(form);
    if (form && chosen) this.set("file", chosen);
  }
}
vi.stubGlobal("FormData", ChosenFormData);

beforeEach(() => {
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (props: Parameters<typeof PicklistCsv>[0]) => act(() => root.render(createElement(PicklistCsv, props)));
const fileInput = () => container.querySelector<HTMLInputElement>('input[type="file"]');

/** Chooses a file in the input, as a person does, and submits the form. */
async function submitFile(content: string | null) {
  chosen = content === null ? null : new File([content], "p.csv", { type: "text/csv" });
  const form = container.querySelector("form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

describe("PicklistCsv (D65, PR 4c)", () => {
  it("on the list: the export of every picklist, and the import for an editor, with its label and hint", async () => {
    await render({ canEdit: true });
    const heading = container.querySelector("h2")!;
    expect(heading.textContent).toBe(c.heading);
    expect(container.querySelector("section")!.getAttribute("aria-labelledby")).toBe(heading.id);
    const link = container.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("/api/picklists/export");
    expect(link.hasAttribute("download")).toBe(true);
    expect(link.textContent).toBe(c.exportAll);
    const input = fileInput()!;
    expect(input.getAttribute("accept")).toBe(".csv,text/csv");
    expect(container.querySelector(`label[for="${input.id}"]`)?.textContent).toContain(c.fileLabel);
    expect(input.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(input.getAttribute("aria-describedby")!.split(" ")[0])?.textContent).toContain("5,000 filas");
  });

  it("on a picklist's page, without edit: only that picklist's export", async () => {
    await render({ canEdit: false, picklist: { code: "test_country", name: "País de prueba" } });
    const link = container.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("/api/picklists/export?picklist=test_country");
    expect(link.textContent).toBe(c.exportOne("País de prueba"));
    expect(container.querySelector("form")).toBeNull();
    // Only the export here: the block's name says so.
    expect(container.querySelector("h2")!.textContent).toBe(c.exportHeading);
  });

  it("a file over 1 MB: refused here, before it is sent", async () => {
    await render({ canEdit: true });
    await submitFile("x".repeat(1_048_577));
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(c.tooLarge);
    expect(document.activeElement).toBe(alert);
    expect(importAction).not.toHaveBeenCalled();
  });

  it("no file chosen: says so without calling the server", async () => {
    await render({ canEdit: true });
    await submitFile(null);
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(c.noFile);
    expect(document.activeElement).toBe(alert);
    expect(importAction).not.toHaveBeenCalled();
  });

  it("a refused file: the summary takes the focus, 50 rows are listed, and the report has all of them", async () => {
    const issues = Array.from({ length: 51 }, (_, i) => ({ line: i + 2, column: "status" as const, message: c.inUse }));
    importAction.mockResolvedValue({ success: false, error: c.rejected(51), issues });
    const created: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return "blob:report";
    });
    URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    await render({ canEdit: true });
    const statusBefore = container.querySelector('[role="status"]');
    await submitFile("picklist_code\n");
    // The form is usable again, and the status region is a new, quiet one: emptied in place, it would announce nothing.
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
    expect(container.querySelector('[role="status"]')!.textContent).toBe("");
    expect(container.querySelector('[role="status"]')).not.toBe(statusBefore);
    expect(importAction).toHaveBeenCalledTimes(1);
    expect((importAction.mock.calls[0][0] as FormData).get("file")).toBeInstanceOf(File);
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(c.rejected(51));
    expect(document.activeElement).toBe(alert);
    // An alert is named only by its author: its own text, so a reader says it on focus.
    expect(document.getElementById(alert.getAttribute("aria-labelledby")!)).toBe(alert);
    const list = container.querySelector(`ul[aria-label="${c.issuesLabel}"]`)!;
    expect(list.querySelectorAll("li")).toHaveLength(50);
    expect(list.querySelector("li")!.textContent).toBe(`${c.issueAt(2, "status")}: ${c.inUse}`);
    expect(container.textContent).toContain(c.issuesShown(50, 51));
    const report = [...container.querySelectorAll("button")].find((b) => b.textContent === c.downloadReport)!;
    await act(async () => report.click());
    expect(click).toHaveBeenCalledTimes(1);
    // The report's URL is released after the download has begun, not at once.
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1_000));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:report");
    vi.useRealTimers();
    const text = await created[0].text();
    expect(text.split("\r\n").filter(Boolean)).toHaveLength(52);
    expect(reload).not.toHaveBeenCalled();
    click.mockRestore();
  });

  it("an accepted file: the page loads again in full and then says what changed", async () => {
    importAction.mockResolvedValue({ success: true, data: { created: 2, updated: 1, unchanged: 0 } });
    await render({ canEdit: true });
    await submitFile("x");
    expect(reload).toHaveBeenCalledWith(c.imported(2, 1, 0));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    // Until the page loads again, the form stays disabled (no second send) and the status says why.
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    expect(fileInput()!.disabled).toBe(true);
    expect(container.querySelector('[role="status"]')!.textContent).toBe(c.importing);
  });

  it("a failed call is a refusal, not a silence", async () => {
    importAction.mockRejectedValue(new Error("network"));
    await render({ canEdit: true });
    await submitFile("x");
    expect(container.querySelector('[role="alert"]')!.textContent).toBe(c.saveFailed);
    expect(reload).not.toHaveBeenCalled();
  });
});
