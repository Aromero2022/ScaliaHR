// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 7): the performance dashboard keeps its goals and feedback in its
 * own state, since no action renders the page again. A new goal is listed and
 * counted at once; a sent feedback goes first on the first page, and on
 * another page only the count grows. A read back that failed says so with the
 * request id (the write is saved, the toast says it); an error stays in its
 * dialog; and a new payload from the server starts afresh, alert included.
 */

const createGoal = vi.fn();
const sendFeedback = vi.fn();
vi.mock("@/app/(protected)/performance/actions", () => ({
  createGoal: (...a: unknown[]) => createGoal(...a),
  sendFeedback: (...a: unknown[]) => sendFeedback(...a),
}));
vi.mock("@/components/person-search", () => ({
  default: ({ name }: { name: string }) => createElement("input", { name, defaultValue: "e0000000-0000-0000-0000-000000000005" }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => createElement("a", { href, ...rest }, children),
}));

import PerformanceDashboard from "@/components/performance-dashboard";
import { ToastProvider } from "@/components/ui/toast";
import { messages } from "@/lib/i18n/es-MX";
import type { FeedbackRow, GoalRow } from "@/lib/performance/rows";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.performance;
const goal = (title: string, periodEnd = "2026-12-31"): GoalRow => ({
  id: `90000000-0000-4000-8000-${String(title.length).padStart(12, "0")}`,
  title,
  description: null,
  metric: null,
  target_value: null,
  actual_value: null,
  weight: 0,
  status: "NOT_STARTED",
  dueLabel: null,
  progress_percentage: 0,
  period_start: "2026-10-01",
  period_end: periodEnd,
});
const feedback = (content: string): FeedbackRow => ({
  id: `91000000-0000-4000-8000-${String(content.length).padStart(12, "0")}`,
  content,
  visibility: "PRIVATE",
  category: "RECOGNITION",
  createdLabel: "2 dic 2026, 1:00 a.m.",
  author: { first_name: "Gabriela", last_name: "Morales" },
  subject: { first_name: "Pedro", last_name: "Sánchez" },
  is_author: true,
});

let container: HTMLElement;
let root: Root;
type Props = Parameters<typeof PerformanceDashboard>[0];
async function show(props: Partial<Props> = {}) {
  await act(() =>
    root.render(
      createElement(
        ToastProvider,
        null,
        createElement(PerformanceDashboard, { goals: [], feedbacks: [], feedbackTotal: 0, feedbackPage: 1, feedbackPageSize: 10, ...props }),
      ),
    ),
  );
}
const buttonByText = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const openDialog = () => [...container.querySelectorAll("dialog")].find((d) => d.hasAttribute("open"))!;
const pageAlert = () => [...container.querySelectorAll("p[role='alert']")].filter((p) => !p.closest("dialog")).map((p) => p.textContent).join("");
const toastText = () => container.querySelector("[data-toast]")?.textContent ?? "";
const stat = (label: string) => [...container.querySelectorAll("p")].find((p) => p.textContent === label)?.parentElement?.nextElementSibling?.textContent ?? null;

async function newGoal(title: string) {
  await act(async () => buttonByText(t.newGoal)!.click());
  const form = openDialog().querySelector("form")!;
  (form.querySelector("[name='title']") as HTMLInputElement).value = title;
  (form.querySelector("[name='period_start']") as HTMLInputElement).value = "2026-10-01";
  (form.querySelector("[name='period_end']") as HTMLInputElement).value = "2026-12-31";
  await act(async () => form.requestSubmit());
}
async function sendOne(content: string) {
  await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith(t.tabs.feedback(null)))!.click());
  await act(async () => buttonByText(t.sendFeedback)!.click());
  const form = openDialog().querySelector("form")!;
  (form.querySelector("[name='content']") as HTMLTextAreaElement).value = content;
  await act(async () => form.requestSubmit());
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
  createGoal.mockReset();
  sendFeedback.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the performance dashboard keeps what was saved (D59, PR 7)", () => {
  it("a new goal is listed and counted at once, with its toast", async () => {
    createGoal.mockResolvedValue({ success: true, goal: goal("Cerrar el trimestre"), viewError: null });
    await show({ goals: [goal("Anterior", "2026-09-30")] });
    expect(stat(t.stats.goals)).toBe("1");
    await newGoal("Cerrar el trimestre");
    expect(stat(t.stats.goals)).toBe("2");
    expect(container.textContent).toContain("Cerrar el trimestre");
    expect(toastText()).toContain(t.goalDialog.created);
    expect(pageAlert()).toBe("");
  });

  it("a read back that failed: the alert with the request id, nothing listed, and the toast still says it was saved", async () => {
    createGoal.mockResolvedValue({ success: true, goal: null, viewError: `${t.viewStale} Código: req-5` });
    await show();
    await newGoal("Cerrar el trimestre");
    expect(pageAlert()).toBe(`${t.viewStale} Código: req-5`);
    expect(stat(t.stats.goals)).toBe("0");
    expect(toastText()).toContain(t.goalDialog.created);
    // A new payload from the server starts afresh, the alert too.
    await show({ goals: [goal("Cerrar el trimestre")] });
    expect(pageAlert()).toBe("");
    expect(stat(t.stats.goals)).toBe("1");
  });

  it("an error stays in the dialog, and nothing changes", async () => {
    createGoal.mockResolvedValue({ error: "Sin permiso para crear objetivos" });
    await show();
    await newGoal("Cerrar el trimestre");
    expect(openDialog().textContent).toContain("Sin permiso para crear objetivos");
    expect(stat(t.stats.goals)).toBe("0");
    expect(toastText()).toBe("");
  });

  it("a sent feedback goes first on the first page and is counted; on another page only the count grows", async () => {
    sendFeedback.mockResolvedValue({ success: true, feedback: feedback("Gracias por la guía"), viewError: null });
    await show({ feedbacks: [feedback("Uno anterior")], feedbackTotal: 1 });
    await sendOne("Gracias por la guía");
    expect(buttonByText(t.tabs.feedback(2))).toBeDefined();
    const items = container.textContent ?? "";
    expect(items.indexOf("Gracias por la guía")).toBeLessThan(items.indexOf("Uno anterior"));
    expect(toastText()).toContain(t.feedbackDialog.sent);

    await act(() => root.unmount());
    root = createRoot(container);
    await show({ feedbacks: [feedback("De la página dos")], feedbackTotal: 11, feedbackPage: 2 });
    await act(async () => buttonByText(t.sendFeedback)!.click());
    const form = openDialog().querySelector("form")!;
    (form.querySelector("[name='content']") as HTMLTextAreaElement).value = "Gracias por la guía";
    await act(async () => form.requestSubmit());
    expect(buttonByText(t.tabs.feedback(12))).toBeDefined();
    expect(container.textContent).not.toContain("Gracias por la guía");
  });
});
