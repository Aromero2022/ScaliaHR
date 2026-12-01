import { describe, expect, it } from "vitest";
import { messages } from "@/lib/i18n/es-MX";
import { InboxListParams } from "@/lib/validations/inbox";
import { groupTakeAction, knownRequestType, type TypedTakeActionItem } from "@/lib/workflows/take-action";

/**
 * D59 (PR 6b): the Home's «Tomar acción» grouped by request type (the user's
 * decision of 2026-12-01). One group per object type, in the order of each
 * type's oldest request; the registry names a known type and its module, and
 * a type without an entry is named by its workflow, so a future module shows
 * up with no code. And the inbox's `?type=` filter, validated with zod.
 */

const item = (id: string, objectType: string, title: string): TypedTakeActionItem => ({
  id,
  objectType,
  title,
  subjectName: "Gabriela Ruiz",
  initiatorName: "Pedro Sánchez",
  step: 1,
  receivedAt: "30 nov 2026, 9:00 a.m.",
});

describe("knownRequestType", () => {
  it("names the types the platform knows, with their module", () => {
    expect(knownRequestType("ec_job_information")).toEqual({ module: "Empleados", label: "Cambios de puesto" });
    expect(knownRequestType("ec_personal_information")).toEqual({ module: "Empleados", label: "Cambios de datos personales" });
    expect(knownRequestType("ec_compensation")).toEqual({ module: "Empleados", label: "Cambios de compensación" });
  });

  it("every key of the registry is a valid object type (the database's CHECK, as the inbox's filter checks it)", () => {
    for (const type of Object.keys(messages.workflowRequestTypes)) expect(InboxListParams.parse({ type }).type).toBe(type);
  });

  it("knows nothing of any other type, an object's own properties included", () => {
    for (const type of ["e2e_time_off", "", "toString", "__proto__", "constructor", "hasOwnProperty"]) expect(knownRequestType(type)).toBeUndefined();
  });
});

describe("groupTakeAction", () => {
  it("one group per type, in the order of each type's oldest request, each with its items in order and its full count", () => {
    const rows = [
      item("a", "ec_job_information", "Cambio de puesto"),
      item("b", "vacaciones_futuras", "Solicitud de vacaciones"),
      item("c", "ec_job_information", "Cambio de puesto"),
      item("d", "vacaciones_futuras", "Solicitud de vacaciones"),
    ];
    const groups = groupTakeAction(rows, new Map([["ec_job_information", 3], ["vacaciones_futuras", 2]]));
    expect(groups.map((g) => [g.type, g.label, g.module, g.count, g.items.map((i) => i.id)])).toEqual([
      ["ec_job_information", "Cambios de puesto", "Empleados", 3, ["a", "c"]],
      ["vacaciones_futuras", "Solicitud de vacaciones", null, 2, ["b", "d"]],
    ]);
    // The items carry no object type: the group does.
    expect(groups[0].items[0]).not.toHaveProperty("objectType");
  });

  it("a type without a registry entry takes the name of its oldest request's workflow", () => {
    const groups = groupTakeAction([item("x", "nuevo_modulo", "Alta de beneficio"), item("y", "nuevo_modulo", "Alta de beneficio v2")], new Map([["nuevo_modulo", 2]]));
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ type: "nuevo_modulo", label: "Alta de beneficio", module: null, count: 2 });
  });

  it("a group never counts fewer than the items it holds, and an empty input makes no group", () => {
    expect(groupTakeAction([item("a", "t", "T"), item("b", "t", "T")], new Map()).map((g) => g.count)).toEqual([2]);
    expect(groupTakeAction([], new Map())).toEqual([]);
  });
});

describe("InboxListParams (the inbox's ?type=)", () => {
  it("no parameter: no filter; a valid object type: that one", () => {
    expect(InboxListParams.parse({})).toEqual({ type: undefined });
    for (const type of ["ec_job_information", "e2e-home-ausencia", "ab", `a${"b".repeat(62)}`]) expect(InboxListParams.parse({ type })).toEqual({ type });
  });

  it("anything else, a repeated parameter included, is null: it matches nothing, never the whole list", () => {
    // The database's CHECK: a letter, then 1 to 62 of [a-z0-9_-].
    for (const type of ["", "a", "EC_JOB", "1abc", "_x", "a b", "a/b", "<script>", `a${"b".repeat(63)}`, ["ab", "cd"], 5]) {
      expect(InboxListParams.parse({ type })).toEqual({ type: null });
    }
  });
});
