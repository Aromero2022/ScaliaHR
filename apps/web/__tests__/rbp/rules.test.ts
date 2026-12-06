import { describe, expect, it } from "vitest";
import { RBP_CATALOG } from "@/lib/rbp/catalog";
import {
  copyProblems,
  holds,
  populationCovers,
  roleProblems,
  type DraftGrant,
  type DraftPermission,
  type Holding,
  type Population,
  type Writer,
} from "@/lib/rbp/rules";

/**
 * D63 (Phase 11, PR 2a): what the role editor checks before saving mirrors
 * the database's safeguards 1, 2 and 4 (rbp-safeguards.test.ts proves them
 * against the local database). These pin the editor's side, so a change the
 * database would refuse is named and blocked before the round trip.
 */

const held = (key: string, action: "view" | "edit", population: Population, fieldKey: string | null = null): Holding => ({
  key,
  action,
  population,
  fieldKey,
});
const kept = (key: string, action: "view" | "edit"): DraftPermission => ({ key, action, isNew: false });
const added = (key: string, action: "view" | "edit"): DraftPermission => ({ key, action, isNew: true });
const grant = (population: Population, options: Partial<DraftGrant> = {}): DraftGrant => ({
  population,
  isSystem: false,
  isNew: true,
  ...options,
});
const writer = (holdings: readonly Holding[], isTenantAdmin = false): Writer => ({ holdings, isTenantAdmin });

describe("populationCovers (rbp_population_covers)", () => {
  const all: Population[] = ["all", "self", "direct_reports", "all_reports", "same_department"];

  it("all covers everything; all_reports covers direct_reports; the rest only themselves", () => {
    const covered = (heldPopulation: Population) => all.filter((handed) => populationCovers(heldPopulation, handed));
    expect(covered("all")).toEqual(all);
    expect(covered("all_reports")).toEqual(["direct_reports", "all_reports"]);
    expect(covered("direct_reports")).toEqual(["direct_reports"]);
    expect(covered("self")).toEqual(["self"]);
    expect(covered("same_department")).toEqual(["same_department"]);
  });
});

describe("holds (rbp_person_holds for a whole key)", () => {
  it("needs the key and the action, with a covering population when one is asked", () => {
    const list = [held("ec.view_compensation", "view", "direct_reports")];
    expect(holds(list, { key: "ec.view_compensation", action: "view" }, null)).toBe(true);
    expect(holds(list, { key: "ec.view_compensation", action: "view" }, "direct_reports")).toBe(true);
    expect(holds(list, { key: "ec.view_compensation", action: "view" }, "all")).toBe(false);
    expect(holds(list, { key: "ec.view_compensation", action: "edit" }, null)).toBe(false);
  });

  it("a field-scoped holding never covers the whole key", () => {
    const list = [held("ec.view_compensation", "view", "all", "base_salary")];
    expect(holds(list, { key: "ec.view_compensation", action: "view" }, null)).toBe(false);
  });
});

describe("roleProblems: safeguard 1, grant only what you hold", () => {
  const editor = writer([held("ec.view_own_profile", "view", "all"), held("ec.view_compensation", "view", "direct_reports")]);

  it("a new permission not held at all is named once, without a population", () => {
    const problems = roleProblems({ isAdminRole: false, permissions: [added("ec.manage_employees", "edit")], grants: [grant("self")] }, editor);
    expect(problems).toEqual([{ kind: "notHeld", pair: { key: "ec.manage_employees", action: "edit", isNew: true }, population: null }]);
  });

  it("a new permission held for fewer people than an existing grant reaches", () => {
    const problems = roleProblems(
      { isAdminRole: false, permissions: [added("ec.view_compensation", "view")], grants: [grant("all", { isNew: false })] },
      editor,
    );
    expect(problems).toEqual([{ kind: "notHeld", pair: expect.objectContaining({ key: "ec.view_compensation" }), population: "all" }]);
  });

  it("a new grant checks every permission of the role, kept ones too", () => {
    const problems = roleProblems(
      { isAdminRole: false, permissions: [kept("ec.view_own_profile", "view"), kept("ec.view_compensation", "view")], grants: [grant("all")] },
      editor,
    );
    expect(problems).toEqual([{ kind: "notHeld", pair: expect.objectContaining({ key: "ec.view_compensation" }), population: "all" }]);
    // all_reports covers direct_reports, not the other way around.
    const reports = writer([held("ec.view_compensation", "view", "all_reports")]);
    expect(roleProblems({ isAdminRole: false, permissions: [kept("ec.view_compensation", "view")], grants: [grant("direct_reports")] }, reports)).toEqual([]);
  });

  it("a kept permission with a kept grant is not checked again (the database checks what is handed out now)", () => {
    expect(
      roleProblems(
        { isAdminRole: false, permissions: [kept("ec.manage_employees", "edit")], grants: [grant("all", { isNew: false })] },
        editor,
      ),
    ).toEqual([]);
  });

  it("an administrator role is granted only by a tenant administrator", () => {
    const draft = { isAdminRole: true, permissions: [kept("ec.view_own_profile", "view")], grants: [grant("self")] };
    expect(roleProblems(draft, editor)).toEqual([{ kind: "adminRoleNeedsAdmin" }]);
    expect(roleProblems(draft, writer(editor.holdings, true))).toEqual([]);
  });

  it("names a pair outside the catalog", () => {
    expect(roleProblems({ isAdminRole: false, permissions: [kept("ec.view_everything", "view")], grants: [] }, editor)).toEqual([
      { kind: "notInCatalog", pair: expect.objectContaining({ key: "ec.view_everything" }) },
    ]);
  });
});

describe("roleProblems: safeguard 2, «Todos los empleados»", () => {
  const admin = writer(
    RBP_CATALOG.map((entry) => held(entry.key, entry.action, "all")),
    true,
  );
  const system = (population: Population, isNew = true) => grant(population, { isSystem: true, isNew });

  it("receives no administrator role", () => {
    expect(roleProblems({ isAdminRole: true, permissions: [kept("ec.view_own_profile", "view")], grants: [system("self")] }, admin)).toEqual([
      { kind: "systemGroup", pair: null, population: "self" },
    ]);
  });

  it("receives no administrator key, with any population", () => {
    const problems = roleProblems(
      { isAdminRole: false, permissions: [kept("admin_center.access", "view"), kept("admin.view_audit_logs", "view")], grants: [system("self")] },
      admin,
    );
    expect(problems.map((p) => p.kind === "systemGroup" && p.pair?.key)).toEqual(["admin_center.access", "admin.view_audit_logs"]);
  });

  it("a sensitive key only with self, direct_reports or all_reports", () => {
    const sensitive = RBP_CATALOG.find((entry) => entry.category === "user" && entry.sensitive);
    if (!sensitive) throw new Error("the catalog has no sensitive user key");
    const draft = (population: Population) => ({
      isAdminRole: false,
      permissions: [kept(sensitive.key, sensitive.action)],
      grants: [system(population)],
    });
    for (const population of ["self", "direct_reports", "all_reports"] as const) expect(roleProblems(draft(population), admin)).toEqual([]);
    for (const population of ["all", "same_department"] as const) {
      expect(roleProblems(draft(population), admin)).toEqual([{ kind: "systemGroup", pair: expect.objectContaining({ key: sensitive.key }), population }]);
    }
  });

  it("an existing grant to the group is checked against a permission added later", () => {
    const problems = roleProblems(
      { isAdminRole: false, permissions: [added("admin.view_audit_logs", "view"), kept("admin_center.access", "view")], grants: [system("self", false)] },
      admin,
    );
    expect(problems.map((p) => p.kind)).toEqual(["systemGroup", "systemGroup"]);
  });
});

describe("roleProblems: safeguard 4, a hub tool needs admin_center.access", () => {
  const admin = writer(
    RBP_CATALOG.map((entry) => held(entry.key, entry.action, "all")),
    true,
  );

  it("names each hub key of a role without access, and none once access is in the role", () => {
    const hub = RBP_CATALOG.filter((entry) => entry.requiresAdminCenter);
    expect(hub.length).toBeGreaterThan(0);
    const permissions = hub.map((entry) => kept(entry.key, entry.action));
    expect(roleProblems({ isAdminRole: false, permissions, grants: [] }, admin)).toEqual(
      hub.map((entry) => ({ kind: "hubNeedsAccess", pair: expect.objectContaining({ key: entry.key, action: entry.action }) })),
    );
    expect(roleProblems({ isAdminRole: false, permissions: [...permissions, kept("admin_center.access", "view")], grants: [] }, admin)).toEqual([]);
  });
});

describe("copyProblems: a copy hands out every permission of the source", () => {
  it("is refused whole when one is not held, and passes when all are", () => {
    const editor = writer([held("ec.view_own_profile", "view", "all")]);
    expect(copyProblems([{ key: "ec.view_own_profile", action: "view" }], editor)).toEqual([]);
    expect(
      copyProblems(
        [
          { key: "ec.view_own_profile", action: "view" },
          { key: "ec.view_compensation", action: "view" },
        ],
        editor,
      ),
    ).toEqual([{ kind: "notHeld", pair: expect.objectContaining({ key: "ec.view_compensation" }), population: null }]);
  });
});
