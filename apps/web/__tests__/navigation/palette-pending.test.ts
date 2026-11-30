import { describe, expect, it } from "vitest";
import {
  PALETTE_ACTIONS,
  RECENT_PENDING,
  hasDetailOnlyActions,
  matchPending,
  paletteActions,
  type PendingItem,
} from "@/lib/navigation/palette-pending";

/** D59 (PR 5): what ⌘K shows of «Mis pendientes» and which of its actions it runs. */

const item = (n: number, overrides: Partial<PendingItem> = {}): PendingItem => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  title: "Cambio de domicilio",
  subjectName: `Persona ${n}`,
  status: "pending",
  role: "approver",
  actions: ["approve", "send_back", "reject", "delegate", "comment"],
  ...overrides,
});

describe("paletteActions (D59, PR 5)", () => {
  it("runs approve, send back, reject and comment, in the order the request offers them", () => {
    expect(PALETTE_ACTIONS).toEqual(["approve", "send_back", "reject", "comment"]);
    expect(paletteActions(["approve", "send_back", "reject", "delegate", "comment"])).toEqual(["approve", "send_back", "reject", "comment"]);
    expect(paletteActions(["comment", "approve"])).toEqual(["comment", "approve"]);
  });

  it("never offers delegating, resubmitting or cancelling: they stay on the request's page", () => {
    expect(paletteActions(["resubmit", "comment", "cancel"])).toEqual(["comment"]);
    expect(paletteActions(["delegate"])).toEqual([]);
    expect(hasDetailOnlyActions(["approve", "delegate"])).toBe(true);
    expect(hasDetailOnlyActions(["resubmit"])).toBe(true);
    expect(hasDetailOnlyActions(["cancel"])).toBe(true);
    expect(hasDetailOnlyActions(["approve", "send_back", "reject", "comment"])).toBe(false);
    expect(hasDetailOnlyActions([])).toBe(false);
  });
});

describe("matchPending (D59, PR 5)", () => {
  const items = [
    item(1, { subjectName: "Natalia Jiménez" }),
    item(2, { title: "Alta de dependiente", subjectName: "Carmen Reyes" }),
    item(3),
    item(4),
    item(5),
    item(6),
    item(7),
  ];

  it("without a search lists the most recent ones, in the order received", () => {
    expect(matchPending(items, "")).toEqual(items.slice(0, RECENT_PENDING));
    expect(matchPending(items, "   ")).toHaveLength(RECENT_PENDING);
  });

  it("finds a request by its person or its title, ignoring accents and case", () => {
    expect(matchPending(items, "jimenez").map((i) => i.subjectName)).toEqual(["Natalia Jiménez"]);
    expect(matchPending(items, "JIMÉNEZ").map((i) => i.subjectName)).toEqual(["Natalia Jiménez"]);
    expect(matchPending(items, "dependiente").map((i) => i.subjectName)).toEqual(["Carmen Reyes"]);
  });

  it("with a search lists every match, past the recent ones", () => {
    expect(matchPending(items, "domicilio")).toHaveLength(6);
    expect(matchPending(items, "nadie")).toEqual([]);
  });
});
