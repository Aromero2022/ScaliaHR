import { describe, it, expect, vi, beforeEach } from "vitest";

const mockQueryRaw = vi.fn();

vi.mock("@/lib/db/tenant-client", () => ({
  prisma: {
    $queryRaw: (...args: unknown[]) => mockQueryRaw(...args),
    $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
  },
  Prisma: {
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
      strings,
      values,
    }),
  },
}));

vi.mock("@/lib/supabase/claims", () => ({
  getClaims: vi.fn().mockResolvedValue({
    userId: "auth-uid",
    email: "",
    tenantId: "tenant-1",
    appRole: null,
    aal: "aal1" as const,
  }),
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

import { can } from "@/lib/authz/can";
import { userIdSchema } from "@/lib/authz/user-id";

// uuid-shaped: can() takes only a UserId as the target.
const USER_A = userIdSchema.parse("00000000-0000-4000-8000-00000000000a");
const USER_B = userIdSchema.parse("00000000-0000-4000-8000-00000000000b");
const ROLE_1 = "role-1";

let queryCallIndex = 0;

// Callers list the tenant flags, grants and permissions, then any
// org-structure answers. loadPermissionContext (D47) issues one query,
// public.rbp_context(), whose row holds tenant, grants and permissions;
// evaluateTargetPopulation adds one public.rbp_target_in_population() call per
// direct_reports, all_reports or same_department population that grants the permission.
function setupQuerySequence(flags: unknown[], grants: unknown[], permissions: unknown[], ...rest: unknown[][]) {
  const responses: unknown[][] = [[{ ctx: { tenant: flags[0] ?? null, grants, permissions } }], ...rest];
  queryCallIndex = 0;
  mockQueryRaw.mockImplementation(() => {
    const result = responses[queryCallIndex] ?? [];
    queryCallIndex++;
    return Promise.resolve(result);
  });
}

const PERM = { permission_key: "employee.view", action: "view", field_key: null };

describe("can()", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryCallIndex = 0;
  });

  it("denies when user has no group membership", async () => {
    setupQuerySequence(
      [{}],   // tenant flags
      [],     // grants (empty → no_group_membership)
      [],     // permissions
    );
    const result = await can(USER_A, "employee.view", "view");
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("no_group_membership");
  });

  it("denies when no matching permissions exist", async () => {
    setupQuerySequence(
      [{}],
      [{ role_id: ROLE_1, target_population: "all" }],
      [],     // permissions empty → no_permission
    );
    const result = await can(USER_A, "employee.view", "view");
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("no_permission");
  });

  it("denies when no tenant in claims", async () => {
    const { getClaims } = await import("@/lib/supabase/claims");
    (getClaims as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      userId: "auth-uid",
      email: "",
      tenantId: null,
      appRole: null,
      aal: "aal1",
    });
    const result = await can(USER_A, "employee.view", "view");
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("no_tenant");
  });

  describe("target_population: all", () => {
    it("allows access to any target user", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "all" }],
        [{ role_id: ROLE_1, ...PERM }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(true);
    });

    it("allows access when no target is specified", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "all" }],
        [{ role_id: ROLE_1, ...PERM }],
      );
      const result = await can(USER_A, "employee.view", "view");
      expect(result.allowed).toBe(true);
    });
  });

  describe("target_population: self", () => {
    it("allows when target is the actor", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "self" }],
        [{ role_id: ROLE_1, ...PERM }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_A);
      expect(result.allowed).toBe(true);
    });

    it("denies when target is a different user", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "self" }],
        [{ role_id: ROLE_1, ...PERM }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe("target_population_mismatch");
    });
  });

  describe("target_population: same_department", () => {
    it("allows when actor and target share a department", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "same_department" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: true }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(true);
    });

    it("denies when actor and target are in different departments", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "same_department" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: false }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe("target_population_mismatch");
    });

    it("denies when either user has no department", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "same_department" }],
        [{ role_id: ROLE_1, ...PERM }],
        [],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(false);
    });
  });

  describe("target_population: all_reports (D63)", () => {
    it("asks rbp_target_in_population for all_reports and allows on a match", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "all_reports" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: true }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(true);
      expect(mockQueryRaw).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(mockQueryRaw.mock.calls[1])).toContain("all_reports");
    });

    it("denies when the target is not below the actor", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "all_reports" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: false }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe("target_population_mismatch");
    });
  });

  describe("several grants (D47)", () => {
    it("an all grant allows any target even when a direct_reports grant comes first", async () => {
      setupQuerySequence(
        [{}],
        [
          { role_id: "role-manager", target_population: "direct_reports" },
          { role_id: "role-hr", target_population: "all" },
        ],
        [
          { role_id: "role-manager", ...PERM },
          { role_id: "role-hr", ...PERM },
        ],
        [{ match: false }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(true);
      // The all grant answers without asking the database about the population.
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    });

    it("asks rbp_target_in_population for each population that grants the permission", async () => {
      setupQuerySequence(
        [{}],
        [
          { role_id: "role-a", target_population: "direct_reports" },
          { role_id: "role-b", target_population: "same_department" },
        ],
        [
          { role_id: "role-a", ...PERM },
          { role_id: "role-b", ...PERM },
        ],
        [{ match: false }],
        [{ match: true }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(true);
      const populations = mockQueryRaw.mock.calls.slice(1).map((call) => (call[0] as { values: unknown[] }).values.at(-1));
      expect(populations).toEqual(["direct_reports", "same_department"]);
    });
  });

  describe("target_population: direct_reports", () => {
    it("allows when target's manager_id matches actor", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "direct_reports" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: true }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(true);
    });

    it("denies when target's manager is someone else", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "direct_reports" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: false }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe("target_population_mismatch");
    });

    it("denies when target has no manager", async () => {
      setupQuerySequence(
        [{}],
        [{ role_id: ROLE_1, target_population: "direct_reports" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ manager_id: null }],
      );
      const result = await can(USER_A, "employee.view", "view", USER_B);
      expect(result.allowed).toBe(false);
    });
  });
});
