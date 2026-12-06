// D63, Phase 11 PR 2a: what the role editor checks before saving, the same
// rules the database enforces (20261207002000 to 20261207002400), so the
// editor warns and blocks what a safeguard would refuse. The database stays
// the authority: these rules only spare the round trip and name the problem.
//
//   - Safeguard 1: what a change hands out (a permission added, a grant added)
//     the writer holds, with a population that covers the one handed out;
//     an is_admin_role role only by a tenant administrator.
//   - Safeguard 2: «Todos los empleados» receives no is_admin_role role, no
//     administrator key and no sensitive key with all or same_department.
//   - Safeguard 4: a hub tool's key needs admin_center.access in the role.
//   - Safeguard 7 is not here: the deactivate dialog (role-manager.tsx) checks
//     the role's live grants itself; workflows and open requests are the
//     database's to say. Safeguard 3 (the last administrator) is only the
//     database's, at COMMIT.

import { ADMIN_CENTER_ACCESS, catalogEntry, pairId, type RbpAction } from "./catalog";

export type Population = "all" | "self" | "direct_reports" | "all_reports" | "same_department";

/** What a new grant may target; same_department is only shown, as «Mismo departamento (heredado)». */
export const GRANTABLE_POPULATIONS = ["all", "self", "direct_reports", "all_reports"] as const;
export type GrantablePopulation = (typeof GRANTABLE_POPULATIONS)[number];

/** Populations a sensitive key may reach «Todos los empleados» with. */
const SYSTEM_GROUP_SENSITIVE_OK: readonly Population[] = ["self", "direct_reports", "all_reports"];

export interface Pair {
  key: string;
  action: RbpAction;
}

/** One (key, action) the writer holds through live rows, with the population of the grant it comes through. */
export interface Holding extends Pair {
  population: Population;
  /** NULL holds every field; a field key holds only that field and never covers a whole key. */
  fieldKey: string | null;
}

export interface Writer {
  holdings: readonly Holding[];
  isTenantAdmin: boolean;
}

/** As rbp_population_covers: all covers everything, all_reports covers itself and direct_reports, the rest only themselves. */
export function populationCovers(held: Population, handed: Population): boolean {
  return held === "all" || held === handed || (held === "all_reports" && handed === "direct_reports");
}

/** As rbp_person_holds for a whole key (field NULL): held at all when `population` is null. */
export function holds(holdings: readonly Holding[], pair: Pair, population: Population | null): boolean {
  return holdings.some(
    (held) =>
      held.key === pair.key &&
      held.action === pair.action &&
      held.fieldKey === null &&
      (population === null || populationCovers(held.population, population)),
  );
}

export interface DraftPermission extends Pair {
  /** Added by this change (the database checks only what is handed out now). */
  isNew: boolean;
}

export interface DraftGrant {
  population: Population;
  /** The group is «Todos los empleados». */
  isSystem: boolean;
  isNew: boolean;
}

export interface RoleDraft {
  isAdminRole: boolean;
  /** The role's permissions after the change, kept and added. */
  permissions: readonly DraftPermission[];
  /** The role's live grants after the change, kept and added. */
  grants: readonly DraftGrant[];
}

export type RoleProblem =
  | { kind: "notInCatalog"; pair: Pair }
  /** population null: not held with any population. */
  | { kind: "notHeld"; pair: Pair; population: Population | null }
  | { kind: "adminRoleNeedsAdmin" }
  /** pair null: the role is an administrator role. */
  | { kind: "systemGroup"; pair: Pair | null; population: Population | null }
  | { kind: "hubNeedsAccess"; pair: Pair };

function problemId(problem: RoleProblem): string {
  switch (problem.kind) {
    case "notInCatalog":
    case "hubNeedsAccess":
      return `${problem.kind}:${pairId(problem.pair)}`;
    case "notHeld":
      return `${problem.kind}:${pairId(problem.pair)}:${problem.population ?? ""}`;
    case "systemGroup":
      return `${problem.kind}:${problem.pair ? pairId(problem.pair) : "admin"}:${problem.population ?? ""}`;
    case "adminRoleNeedsAdmin":
      return problem.kind;
  }
}

/** Everything a save of `draft` by `writer` would be refused for, once each, in a stable order. */
export function roleProblems(draft: RoleDraft, writer: Writer): RoleProblem[] {
  const found = new Map<string, RoleProblem>();
  const add = (problem: RoleProblem) => {
    const id = problemId(problem);
    if (!found.has(id)) found.set(id, problem);
  };

  for (const permission of draft.permissions) {
    if (!catalogEntry(permission.key, permission.action)) add({ kind: "notInCatalog", pair: permission });
  }

  // Safeguard 1: a permission added, against the role's grants; a grant added, against the role's permissions.
  for (const permission of draft.permissions.filter((p) => p.isNew)) {
    if (!holds(writer.holdings, permission, null)) {
      add({ kind: "notHeld", pair: permission, population: null });
      continue;
    }
    for (const grant of draft.grants) {
      if (!holds(writer.holdings, permission, grant.population)) {
        add({ kind: "notHeld", pair: permission, population: grant.population });
      }
    }
  }
  for (const grant of draft.grants.filter((g) => g.isNew)) {
    for (const permission of draft.permissions) {
      // Not held with any population: named once, without one.
      if (!holds(writer.holdings, permission, null)) {
        add({ kind: "notHeld", pair: permission, population: null });
      } else if (!holds(writer.holdings, permission, grant.population)) {
        add({ kind: "notHeld", pair: permission, population: grant.population });
      }
    }
    if (draft.isAdminRole && !writer.isTenantAdmin) add({ kind: "adminRoleNeedsAdmin" });
  }

  // Safeguard 2: «Todos los empleados».
  for (const grant of draft.grants.filter((g) => g.isSystem)) {
    if (draft.isAdminRole) add({ kind: "systemGroup", pair: null, population: grant.population });
    for (const permission of draft.permissions) {
      const entry = catalogEntry(permission.key, permission.action);
      if (!entry) continue;
      if (entry.category === "admin" || (entry.sensitive && !SYSTEM_GROUP_SENSITIVE_OK.includes(grant.population))) {
        add({ kind: "systemGroup", pair: permission, population: grant.population });
      }
    }
  }

  // Safeguard 4: per role.
  const hasAccess = draft.permissions.some((p) => p.key === ADMIN_CENTER_ACCESS.key && p.action === ADMIN_CENTER_ACCESS.action);
  if (!hasAccess) {
    for (const permission of draft.permissions) {
      if (catalogEntry(permission.key, permission.action)?.requiresAdminCenter) add({ kind: "hubNeedsAccess", pair: permission });
    }
  }

  return [...found.values()];
}

/** A copy hands out every permission of the source, with no grant: each must be held. */
export function copyProblems(permissions: readonly Pair[], writer: Writer): RoleProblem[] {
  return roleProblems(
    { isAdminRole: false, permissions: permissions.map((p) => ({ ...p, isNew: true })), grants: [] },
    writer,
  );
}
