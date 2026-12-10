import { describe, expect, it } from "vitest";
import { changedField } from "@/lib/ec/changed-field";

/** PR 127: a form field that starts from the record in force sends only a change. */
describe("changedField", () => {
  const form = (entries: Record<string, string>) => {
    const data = new FormData();
    for (const [name, value] of Object.entries(entries)) data.set(name, value);
    return data;
  };

  it("left as it started, it sends nothing, so the server keeps the value in force", () => {
    expect(changedField(form({ managerId: "m-1" }), "managerId", "m-1")).toBeUndefined();
    expect(changedField(form({ bonus: "12.5" }), "bonus", 12.5)).toBeUndefined();
  });

  it("empty and started empty (nothing to show, or RLS hid the record) sends nothing, not a clear", () => {
    expect(changedField(form({ managerId: "" }), "managerId", null)).toBeUndefined();
    expect(changedField(form({ managerId: "" }), "managerId", undefined)).toBeUndefined();
    expect(changedField(form({}), "managerId", undefined)).toBeUndefined();
  });

  it("emptied, it clears; changed, it sends the new value", () => {
    expect(changedField(form({ managerId: "" }), "managerId", "m-1")).toBeNull();
    expect(changedField(form({ managerId: "m-2" }), "managerId", "m-1")).toBe("m-2");
    expect(changedField(form({ managerId: "m-2" }), "managerId", null)).toBe("m-2");
  });
});
