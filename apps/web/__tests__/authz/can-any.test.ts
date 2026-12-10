import { describe, it, expect, vi, beforeEach } from "vitest";

// canAny() and the UserId target of can(): /skills-hub passed "check-any" as
// the target, which the database rejected with 22P02.

const mockQueryRaw = vi.fn();
const mockGetClaims = vi.fn();

vi.mock("@/lib/db/tenant-client", () => ({
  prisma: { $queryRaw: (...args: unknown[]) => mockQueryRaw(...args) },
  Prisma: { sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }) },
}));

vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

import { can, canAny } from "@/lib/authz/can";
import { toUserId, userIdSchema } from "@/lib/authz/user-id";

const USER = "00000000-0000-4000-8000-00000000000a";
const OTHER = "00000000-0000-4000-8000-00000000000b";
const KEY = "tih.employee_skills";

type Grant = { role_id: string; target_population: string; target_group_id?: string | null };

function context(grants: Grant[], permissions: { role_id: string; permission_key: string; action: string }[], tenant: Record<string, unknown> = { is_tih_active: true }) {
  mockQueryRaw.mockResolvedValue([
    { ctx: { tenant, grants, permissions: permissions.map((p) => ({ ...p, field_key: null })) } },
  ]);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetClaims.mockResolvedValue({ userId: "auth-uid", email: "", tenantId: "tenant-1", appRole: null, aal: "aal1" as const });
});

describe("canAny()", () => {
  for (const population of ["all", "direct_reports", "all_reports", "same_department", "group"]) {
    it(`allows a ${population} grant of the permission, with one query and no target`, async () => {
      const group = population === "group" ? "00000000-0000-4000-8000-0000000000c1" : null;
      context([{ role_id: "r1", target_population: population, target_group_id: group }], [{ role_id: "r1", permission_key: KEY, action: "view" }]);
      expect(await canAny(USER, KEY, "view")).toEqual({ allowed: true });
      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      const values = (mockQueryRaw.mock.calls[0][0] as { values: unknown[] }).values;
      expect(values).toEqual(["tenant-1", USER]);
    });
  }

  it("refuses when the permission only reaches the person (self)", async () => {
    context([{ role_id: "r1", target_population: "self" }], [{ role_id: "r1", permission_key: KEY, action: "view" }]);
    expect(await canAny(USER, KEY, "view")).toEqual({ allowed: false, reason: "self_only" });
  });

  it("does not count a group grant without its group, which can() does not follow either", async () => {
    context([{ role_id: "r1", target_population: "group", target_group_id: null }], [{ role_id: "r1", permission_key: KEY, action: "view" }]);
    expect(await canAny(USER, KEY, "view")).toEqual({ allowed: false, reason: "self_only" });
  });

  it("refuses when the user is in no group (no grants)", async () => {
    context([], [{ role_id: "r1", permission_key: KEY, action: "view" }]);
    expect(await canAny(USER, KEY, "view")).toEqual({ allowed: false, reason: "no_group_membership" });
  });

  it("does not count a wider grant of a role without the permission", async () => {
    context(
      [{ role_id: "self-role", target_population: "self" }, { role_id: "other-role", target_population: "all" }],
      [{ role_id: "self-role", permission_key: KEY, action: "view" }, { role_id: "other-role", permission_key: "ec.view_team_profiles", action: "view" }],
    );
    expect(await canAny(USER, KEY, "view")).toEqual({ allowed: false, reason: "self_only" });
  });

  it("does not count a wider grant of the permission's other action", async () => {
    context(
      [{ role_id: "self-role", target_population: "self" }, { role_id: "edit-role", target_population: "direct_reports" }],
      [{ role_id: "self-role", permission_key: KEY, action: "view" }, { role_id: "edit-role", permission_key: KEY, action: "edit" }],
    );
    expect(await canAny(USER, KEY, "view")).toEqual({ allowed: false, reason: "self_only" });
  });

  it("refuses without the permission", async () => {
    context([{ role_id: "r1", target_population: "all" }], [{ role_id: "r1", permission_key: "tih.ontology", action: "view" }]);
    expect(await canAny(USER, KEY, "view")).toEqual({ allowed: false, reason: "no_permission" });
  });

  it("refuses when the module is off", async () => {
    context([{ role_id: "r1", target_population: "all" }], [{ role_id: "r1", permission_key: KEY, action: "view" }], { is_tih_active: false });
    expect(await canAny(USER, KEY, "view")).toEqual({ allowed: false, reason: "module_inactive" });
  });

  it("refuses without a tenant and reads nothing", async () => {
    mockGetClaims.mockResolvedValue(null);
    expect(await canAny(USER, KEY, "view")).toEqual({ allowed: false, reason: "no_tenant" });
    expect(mockQueryRaw).not.toHaveBeenCalled();
  });
});

describe("UserId: can() takes only an id with the shape of a uuid as its target", () => {
  it("toUserId() refuses free text and accepts the seed's ids", () => {
    expect(toUserId("check-any")).toBeNull();
    expect(toUserId("")).toBeNull();
    expect(toUserId(`${USER}x`)).toBeNull();
    expect(toUserId("e0000000-0000-0000-0000-000000000001")).toBe("e0000000-0000-0000-0000-000000000001");
    expect(userIdSchema.safeParse("check-any").success).toBe(false);
  });

  it("keeps the id in lower case, so can() matches the session's own id", () => {
    expect(toUserId(USER.toUpperCase())).toBe(USER);
  });

  it("free text as the target does not typecheck", async () => {
    // A target other than the user, so can() takes the population path (the
    // one that sent "check-any" to the database), not the self comparison.
    context([{ role_id: "r1", target_population: "all" }], [{ role_id: "r1", permission_key: KEY, action: "view" }]);
    // @ts-expect-error a string is not a UserId: tsc fails here if can() takes free text again.
    await can(USER, KEY, "view", "check-any");
    // @ts-expect-error neither is a plain string variable that happens to be a uuid.
    await can(USER, KEY, "view", OTHER);
    const target = userIdSchema.parse(OTHER);
    expect(await can(USER, KEY, "view", target)).toEqual({ allowed: true });
  });
});
