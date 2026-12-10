import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import { setModules } from "./helpers/modules";

// canAny() against the local database, as /skills-hub asks it for the team.
// Before, the page called can(…, "check-any"), and a manager whose permission
// reached their direct reports got 22P02 from public.rbp_target_in_population().

const env = integrationEnv();

// prisma_app, not a BYPASSRLS role, as in the app.
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({
  getClaims: (...args: unknown[]) => mockGetClaims(...args),
}));

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { canAny } = await import("@/lib/authz/can");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

const KEY = "tih.employee_skills";

let tenant: TestTenant;
let other: TestTenant;
let selfOnly: TestUser;

function claimsFor(tenantId: string) {
  mockGetClaims.mockResolvedValue({ userId: "auth-uid", email: "", tenantId, appRole: null, aal: "aal1" as const });
}

beforeAll(async () => {
  tenant = await world.createTenant();
  other = await world.createTenant();
  // Someone whose only grant of the permission is over themselves, as the
  // seed's Employee Self Service grants it.
  selfOnly = await world.addMember(tenant.id, "employee");
  const role = await world.createCustomRole(tenant.id, [[KEY, "view"]], "self");
  await world.grantRoleTo(tenant.id, role, selfOnly.userId);
});

beforeEach(() => {
  vi.clearAllMocks();
  claimsFor(tenant.id);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
    await prisma.$disconnect();
  }
});

describe("canAny() for the team of /skills-hub", () => {
  it("allows the administrator (population all)", async () => {
    expect(await canAny(tenant.admin.userId, KEY, "view")).toEqual({ allowed: true });
  });

  it("allows the manager (direct reports) without an error from the database", async () => {
    expect(await canAny(tenant.manager.userId, KEY, "view")).toEqual({ allowed: true });
  });

  it("refuses the employee without the permission", async () => {
    expect(await canAny(tenant.employee.userId, KEY, "view")).toEqual({ allowed: false, reason: "no_permission" });
  });

  it("refuses someone who holds the permission only over themselves", async () => {
    expect(await canAny(selfOnly.userId, KEY, "view")).toEqual({ allowed: false, reason: "self_only" });
  });

  it("refuses the manager when Talent Hub is off", async () => {
    await setModules(db, tenant.id, { tih: false });
    try {
      expect(await canAny(tenant.manager.userId, KEY, "view")).toEqual({ allowed: false, reason: "module_inactive" });
    } finally {
      await setModules(db, tenant.id, { tih: true });
    }
  });
});

describe("canAny() between two tenants", () => {
  it("the other tenant's administrator and manager get nothing under this tenant's claims", async () => {
    expect(await canAny(other.admin.userId, KEY, "view")).toEqual({ allowed: false, reason: "no_group_membership" });
    expect(await canAny(other.manager.userId, KEY, "view")).toEqual({ allowed: false, reason: "no_group_membership" });
  });

  it("they keep their own answer under their tenant's claims", async () => {
    claimsFor(other.id);
    expect(await canAny(other.admin.userId, KEY, "view")).toEqual({ allowed: true });
    expect(await canAny(other.manager.userId, KEY, "view")).toEqual({ allowed: true });
    expect(await canAny(tenant.manager.userId, KEY, "view")).toEqual({ allowed: false, reason: "no_group_membership" });
  });
});

describe("the error the fix removes", () => {
  it("the population function refuses free text as the target with 22P02", async () => {
    await expect(
      prisma.$queryRaw`SELECT public.rbp_target_in_population(${tenant.id}::uuid, ${tenant.manager.userId}::uuid, ${"check-any"}::uuid, 'direct_reports', NULL::uuid) AS match`,
    ).rejects.toThrow(/22P02|invalid input syntax for type uuid/);
  });
});
