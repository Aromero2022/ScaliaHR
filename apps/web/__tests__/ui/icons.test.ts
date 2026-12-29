// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as icons from "@/components/ui/icons";
import EmployeeHistory from "@/components/employee-history";
import { messages } from "@/lib/i18n/es-MX";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The icons drawn with 2 of stroke; the others, with 1.5 (as before PR 7i-1, on the same 24 × 24). */
const THICK = ["AddIcon", "BackIcon", "CloseIcon", "ConfirmedIcon", "DetailIcon", "ExpandIcon", "ForwardIcon", "InfoIcon"];

describe("components/ui/icons.tsx (D18, D40, PR 7i-1)", () => {
  it("every icon is decoration in the text's color, with the size it is given and its own stroke", () => {
    const names = Object.keys(icons);
    expect(names.length).toBeGreaterThan(25);
    for (const name of names) {
      const html = document.createElement("div");
      html.innerHTML = renderToStaticMarkup(createElement(icons[name as keyof typeof icons], { className: "h-4 w-4" }));
      const svg = html.querySelector("svg")!;
      expect(html.children, name).toHaveLength(1);
      expect(svg.getAttribute("aria-hidden"), name).toBe("true");
      expect(svg.getAttribute("focusable"), name).toBe("false");
      expect(svg.querySelector("title"), name).toBeNull();
      expect(svg.getAttribute("class")!.split(" "), name).toEqual(expect.arrayContaining(["h-4", "w-4"]));
      expect(svg.getAttribute("viewBox"), name).toBe("0 0 24 24");
      expect([svg.getAttribute("stroke"), svg.getAttribute("fill")], name).toEqual(["currentColor", "none"]);
      expect(svg.getAttribute("stroke-width"), name).toBe(THICK.includes(name) ? "2" : "1.5");
      expect(svg.children.length, name).toBeGreaterThan(0);
    }
  });

  it("the ones that point somewhere point that way, and the org chart is Lucide's network", () => {
    const drawings: Partial<Record<keyof typeof icons, string>> = {
      BackIcon: "arrow-left",
      ForwardIcon: "arrow-right",
      CollapseMenuIcon: "chevrons-left",
      ExpandMenuIcon: "chevrons-right",
      ExpandIcon: "chevron-down",
      DetailIcon: "chevron-right",
      OrgChartIcon: "network",
    };
    for (const [name, drawing] of Object.entries(drawings)) {
      expect(renderToStaticMarkup(createElement(icons[name as keyof typeof icons], { className: "h-4" })), name).toContain(`class="lucide lucide-${drawing} h-4"`);
    }
  });
});

describe("the employee's history (PR 7i-1)", () => {
  let container: HTMLElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("says with aria-expanded whether it is open, not only with its icon", async () => {
    const record = (id: string) => ({ id, period: `Periodo ${id}`, isCurrent: id === "1", eventReason: null, fields: [{ label: "Puesto", value: "Analista" }] });
    await act(async () => root.render(createElement(EmployeeHistory, { label: "Puesto", records: [record("1"), record("2")] })));
    const button = container.querySelector("button")!;
    expect(button.textContent).toBe(messages.history.show("Puesto", 2));
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.querySelector("svg.rotate-90")).toBeNull();
    expect(container.textContent).not.toContain("Periodo 2");
    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.querySelector("svg.rotate-90")).not.toBeNull();
    expect(container.textContent).toContain("Periodo 2");
    await act(async () => button.click());
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain("Periodo 2");
  });
});
