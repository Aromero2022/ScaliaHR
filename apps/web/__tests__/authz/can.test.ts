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

import { can, canFields } from "@/lib/authz/can";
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

const PERM = { permission_key: "ec.view_org_chart", action: "view", field_key: null };

describe("can()", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryCallIndex = 0;
  });

  it("denies when user has no group membership", async () => {
    setupQuerySequence(
      [{ is_ec_active: true }],   // tenant flags
      [],     // grants (empty → no_group_membership)
      [],     // permissions
    );
    const result = await can(USER_A, "ec.view_org_chart", "view");
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("no_group_membership");
  });

  it("denies when no matching permissions exist", async () => {
    setupQuerySequence(
      [{ is_ec_active: true }],
      [{ role_id: ROLE_1, target_population: "all" }],
      [],     // permissions empty → no_permission
    );
    const result = await can(USER_A, "ec.view_org_chart", "view");
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("no_permission");
  });

  it("denies a key whose prefix is neither a module's nor the platform's, even when a role holds it (D64, PR 3d)", async () => {
    for (const key of ["employee.view", "nomina.ver", "constructor.x", "ec", ""]) {
      for (const target of [undefined, USER_B]) {
        setupQuerySequence([{}], [{ role_id: ROLE_1, target_population: "all" }], [{ role_id: ROLE_1, ...PERM, permission_key: key }]);
        expect(await can(USER_A, key, "view", target), `${key} over ${target}`).toEqual({ allowed: false, reason: "module_inactive" });
      }
    }
    for (const key of ["admin.x", "admin_center.access", "arco.manage"]) {
      setupQuerySequence([{}], [{ role_id: ROLE_1, target_population: "all" }], [{ role_id: ROLE_1, ...PERM, permission_key: key }]);
      expect((await can(USER_A, key, "view")).allowed, key).toBe(true);
    }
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
    const result = await can(USER_A, "ec.view_org_chart", "view");
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("no_tenant");
  });

  describe("target_population: all", () => {
    it("allows access to any target user", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "all" }],
        [{ role_id: ROLE_1, ...PERM }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(true);
    });

    it("allows access when no target is specified", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "all" }],
        [{ role_id: ROLE_1, ...PERM }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view");
      expect(result.allowed).toBe(true);
    });
  });

  describe("target_population: self", () => {
    it("allows when target is the actor", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "self" }],
        [{ role_id: ROLE_1, ...PERM }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_A);
      expect(result.allowed).toBe(true);
    });

    it("denies when target is a different user", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "self" }],
        [{ role_id: ROLE_1, ...PERM }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe("target_population_mismatch");
    });
  });

  describe("target_population: same_department", () => {
    it("allows when actor and target share a department", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "same_department" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: true }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(true);
    });

    it("denies when actor and target are in different departments", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "same_department" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: false }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe("target_population_mismatch");
    });

    it("denies when either user has no department", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "same_department" }],
        [{ role_id: ROLE_1, ...PERM }],
        [],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(false);
    });
  });

  describe("target_population: all_reports (D63)", () => {
    it("asks rbp_target_in_population for all_reports and allows on a match", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "all_reports" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: true }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(true);
      expect(mockQueryRaw).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(mockQueryRaw.mock.calls[1])).toContain("all_reports");
    });

    it("denies when the target is not below the actor", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "all_reports" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: false }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe("target_population_mismatch");
    });
  });

  describe("several grants (D47)", () => {
    it("an all grant allows any target even when a direct_reports grant comes first", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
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
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(true);
      // The all grant answers without asking the database about the population.
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    });

    it("asks rbp_target_in_population for each population that grants the permission", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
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
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(true);
      const populations = mockQueryRaw.mock.calls.slice(1).map((call) => (call[0] as { values: unknown[] }).values.at(-1));
      expect(populations).toEqual(["direct_reports", "same_department"]);
    });
  });

  describe("target_population: direct_reports", () => {
    it("allows when target's manager_id matches actor", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "direct_reports" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: true }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(true);
    });

    it("denies when target's manager is someone else", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "direct_reports" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ match: false }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe("target_population_mismatch");
    });

    it("denies when target has no manager", async () => {
      setupQuerySequence(
        [{ is_ec_active: true }],
        [{ role_id: ROLE_1, target_population: "direct_reports" }],
        [{ role_id: ROLE_1, ...PERM }],
        [{ manager_id: null }],
      );
      const result = await can(USER_A, "ec.view_org_chart", "view", USER_B);
      expect(result.allowed).toBe(false);
    });
  });
});

describe("fieldKey (#127): a row with no field_key covers every field, one with a field_key that field only", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryCallIndex = 0;
  });
  const KEY = "ec.manage_employees";
  const EC_ON = { is_ec_active: true };
  const WHOLE = { role_id: ROLE_1, permission_key: KEY, action: "edit", field_key: null };
  const TITLE_ONLY = { role_id: "role-2", permission_key: KEY, action: "edit", field_key: "ec_job_information.job_title" };

  it("the key as a whole answers for any field", async () => {
    setupQuerySequence([EC_ON], [{ role_id: ROLE_1, target_population: "all" }], [WHOLE]);
    expect((await can(USER_A, KEY, "edit", USER_B, "ec_job_information.manager_id")).allowed).toBe(true);
  });

  it("a field-scoped row answers for its field and refuses the others", async () => {
    setupQuerySequence([EC_ON], [{ role_id: "role-2", target_population: "all" }], [TITLE_ONLY]);
    expect((await can(USER_A, KEY, "edit", USER_B, "ec_job_information.job_title")).allowed).toBe(true);
    setupQuerySequence([EC_ON], [{ role_id: "role-2", target_population: "all" }], [TITLE_ONLY]);
    expect(await can(USER_A, KEY, "edit", USER_B, "ec_job_information.manager_id")).toEqual({ allowed: false, reason: "no_permission" });
  });

  it("canFields answers each field, and asks the population once per set of roles", async () => {
    // direct_reports: one rbp_target_in_population() call per distinct set of roles (WHOLE for manager_id; WHOLE+TITLE_ONLY for job_title).
    setupQuerySequence(
      [EC_ON],
      [{ role_id: ROLE_1, target_population: "direct_reports" }, { role_id: "role-2", target_population: "all" }],
      [WHOLE, TITLE_ONLY],
      [{ match: false }],
    );
    const allowed = await canFields(USER_A, KEY, "edit", USER_B, [
      "ec_job_information.manager_id",
      "ec_job_information.location_id",
      "ec_job_information.job_title",
    ]);
    // manager_id and location_id: only role-1 (direct_reports, not a report) → refused; job_title: role-2 (all) → allowed.
    expect([...allowed]).toEqual(["ec_job_information.job_title"]);
    expect(mockQueryRaw).toHaveBeenCalledTimes(2);
  });

  it("canFields with no tenant allows nothing", async () => {
    const { getClaims } = await import("@/lib/supabase/claims");
    (getClaims as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ userId: "auth-uid", email: "", tenantId: null, appRole: null, aal: "aal1" });
    expect((await canFields(USER_A, KEY, "edit", USER_B, ["ec_job_information.job_title"])).size).toBe(0);
  });
});
