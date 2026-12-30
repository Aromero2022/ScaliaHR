// @vitest-environment jsdom
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D59 (PR 7): the Skills Hub keeps what was saved in its own state, since no
 * action renders the page again. A self-assessment shows at once on its card
 * and in the stats (the one save-demo-data makes); an error shows and changes
 * nothing; the manager's level on a report's skill too; and a new payload from
 * the server starts afresh.
 */

const updateSelfAssessment = vi.fn();
const setManagerAssessment = vi.fn();
vi.mock("@/app/(protected)/skills-hub/actions", () => ({
  updateSelfAssessment: (...a: unknown[]) => updateSelfAssessment(...a),
  setManagerAssessment: (...a: unknown[]) => setManagerAssessment(...a),
}));

import SkillsHubDashboard from "@/components/skills-hub-dashboard";
import { messages } from "@/lib/i18n/es-MX";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.skillsHub;
const SKILL = "5c000000-0000-0000-0000-00000000e2e0";
const ontology = [{ id: SKILL, code: "E2E_PRUEBA", name: "Prueba de autoevaluación", description: null, category: "technical", is_active: true }];
const member = (level: number | null) => ({
  user_id: "e0000000-0000-0000-0000-000000000011",
  full_name: "Gabriela Morales",
  skills: [{ skill_id: SKILL, skill_name: "Prueba de autoevaluación", skill_category: "technical", self_assessed_level: 3, manager_assessed_level: level }],
});

let container: HTMLElement;
let root: Root;
type Props = Parameters<typeof SkillsHubDashboard>[0];
async function show(props: Partial<Props> = {}) {
  await act(() => root.render(createElement(SkillsHubDashboard, { ontology, mySkills: [], roleSkills: [], ...props })));
}
const click = async (el: Element | undefined) => {
  if (!el) throw new Error("nothing to click");
  await act(async () => (el as HTMLElement).click());
};
const buttonByText = (text: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);
const stat = (label: string) =>
  [...container.querySelectorAll("p")].find((p) => p.textContent === label)?.nextElementSibling?.textContent ?? null;

beforeEach(() => {
  updateSelfAssessment.mockReset();
  setManagerAssessment.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("the Skills Hub keeps what was saved (D59, PR 7)", () => {
  it("a self-assessment in the catalog shows at once on its card and in the stats", async () => {
    updateSelfAssessment.mockResolvedValue({ success: true });
    await show();
    expect(stat(t.stats.assessed)).toBe("0");
    await click(buttonByText(t.tabs.catalog));
    expect(container.textContent).toContain(t.notAssessed);
    await click(buttonByText(t.assess));
    await click(buttonByText("4"));
    expect(updateSelfAssessment).toHaveBeenCalledWith({ skillId: SKILL, level: 4 });
    expect(container.textContent).toContain(t.yourLevel(4));
    expect(stat(t.stats.assessed)).toBe("1");
    expect(stat(t.stats.average)).toBe("4.0");
  });

  it("an error shows on the selector and changes nothing", async () => {
    updateSelfAssessment.mockResolvedValue({ error: "No se pudo guardar tu nivel. Código: req-3" });
    await show();
    await click(buttonByText(t.tabs.catalog));
    await click(buttonByText(t.assess));
    await click(buttonByText("2"));
    expect(container.textContent).toContain("No se pudo guardar tu nivel. Código: req-3");
    // D64 (PR 3d): said aloud too, as «Este módulo no está activo en tu empresa» is.
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("No se pudo guardar tu nivel. Código: req-3");
    expect(container.textContent).toContain(t.notAssessed);
    expect(stat(t.stats.assessed)).toBe("0");
  });

  it("a new payload from the server starts afresh", async () => {
    updateSelfAssessment.mockResolvedValue({ success: true });
    await show();
    await click(buttonByText(t.tabs.catalog));
    await click(buttonByText(t.assess));
    await click(buttonByText("4"));
    await show({
      mySkills: [{ skill_id: SKILL, self_assessed_level: 2, manager_assessed_level: null, skill_name: "Prueba de autoevaluación", skill_code: "E2E_PRUEBA", skill_category: "technical" }],
    });
    expect(container.textContent).toContain(t.yourLevel(2));
    expect(stat(t.stats.average)).toBe("2.0");
  });

  it("a report's row says with aria-expanded whether it is open, not only with its icon (PR 7i-1)", async () => {
    await show({ isManager: true, teamMembers: [member(null)] });
    await click(buttonByText(t.tabs.team));
    const row = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Gabriela Morales"))!;
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.querySelector("svg.rotate-180")).toBeNull();
    expect(buttonByText(t.assess)).toBeUndefined();
    await click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(row.querySelector("svg.rotate-180")).not.toBeNull();
    expect(buttonByText(t.assess)).toBeDefined();
    await click(row);
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(buttonByText(t.assess)).toBeUndefined();
  });

  it("an error on the manager's level is said aloud too", async () => {
    setManagerAssessment.mockResolvedValue({ error: "Este módulo no está activo en tu empresa" });
    await show({ isManager: true, teamMembers: [member(null)] });
    await click(buttonByText(t.tabs.team));
    await click([...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Gabriela Morales")));
    await click(buttonByText(t.assess));
    await click(buttonByText("4"));
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Este módulo no está activo en tu empresa");
  });

  it("the manager's level on a report's skill shows at once; a new payload says again what it is", async () => {
    setManagerAssessment.mockResolvedValue({ success: true });
    await show({ isManager: true, teamMembers: [member(null)] });
    await click(buttonByText(t.tabs.team));
    await click([...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Gabriela Morales")));
    // The report's own level is 3; the manager's is not there yet.
    expect(container.textContent).not.toContain("4/5");
    await click(buttonByText(t.assess));
    await click(buttonByText("4"));
    expect(setManagerAssessment).toHaveBeenCalledWith({ userId: "e0000000-0000-0000-0000-000000000011", skillId: SKILL, level: 4 });
    expect(container.textContent).toContain("4/5");
    await show({ isManager: true, teamMembers: [member(5)] });
    expect(container.textContent).toContain("5/5");
    expect(container.textContent).not.toContain("4/5");
  });
});
