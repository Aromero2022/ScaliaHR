import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import { userIdSchema, type UserId } from "@/lib/authz/user-id";

/**
 * D63, Phase 11 PR 2a: the target population «Todos los reportes»
 * (all_reports), against the local database. A chain 22 levels deep below a
 * manager, a manager cycle and a row where someone is their own manager:
 * the walk down (rbp_population_user_ids, rbp_user_ids) and the walk up
 * (rbp_target_in_population, and the real can() through it) agree person by
 * person, stop at 20 levels, never include the manager themself and end on a
 * cycle.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { can } = await import("@/lib/authz/can");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let tenant: TestTenant;
let head: TestUser;
/** chain[0] reports to head, chain[i] to chain[i - 1]: chain[i] is (i + 1) levels below head. */
const chain: UserId[] = [];
let cycleA: string;
let cycleB: string;
let selfManaged: string;
let selfManagedReport: string;
let outsider: UserId;

async function person(name: string, managerId: string | null): Promise<UserId> {
  const id = userIdSchema.parse(randomUUID());
  await db.query(
    "INSERT INTO public.users (id, tenant_id, email, first_name, last_name) VALUES ($1, $2, $3, $4, 'Línea')",
    [id, tenant.id, `linea-${id}@example.test`, name],
  );
  await job(id, managerId);
  return id;
}

async function job(userId: string, managerId: string | null): Promise<void> {
  await db.query(
    `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, manager_id)
     VALUES ($1, $2, DATE '2026-01-01', 'Puesto', $3)`,
    [tenant.id, userId, managerId],
  );
}

async function walkDown(userId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>("SELECT public.rbp_population_user_ids($1, $2, 'all_reports', NULL) AS id", [tenant.id, userId]);
  return rows.map((row) => row.id).sort();
}

async function walkUp(userId: string, target: string): Promise<boolean> {
  const { rows } = await db.query<{ v: boolean }>("SELECT public.rbp_target_in_population($1, $2, $3, 'all_reports', NULL) AS v", [
    tenant.id,
    userId,
    target,
  ]);
  return rows[0].v;
}

beforeAll(async () => {
  tenant = await world.createTenant();
  head = await world.addMember(tenant.id, "employee");
  await job(head.userId, null);
  let manager = head.userId;
  for (let level = 1; level <= 22; level += 1) {
    manager = await person(`Nivel ${level}`, manager);
    chain.push(manager);
  }
  // A cycle: each the other's manager. And a row where someone is their own manager, with one report.
  cycleA = await person("Ciclo A", null);
  cycleB = await person("Ciclo B", cycleA);
  await db.query("UPDATE public.ec_job_information SET manager_id = $2 WHERE tenant_id = $3 AND user_id = $1", [cycleA, cycleB, tenant.id]);
  selfManaged = await person("Propio", null);
  await db.query("UPDATE public.ec_job_information SET manager_id = user_id WHERE tenant_id = $2 AND user_id = $1", [selfManaged, tenant.id]);
  selfManagedReport = await person("Del propio", selfManaged);
  outsider = await person("Fuera", null);
});

beforeEach(() => {
  mockGetClaims.mockResolvedValue({ userId: head.authId, email: "", tenantId: tenant.id, appRole: null, aal: "aal1" as const });
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
    await prisma.$disconnect();
  }
});

describe("«Todos los reportes» (all_reports, D63 PR 2a)", () => {
  it("walks down 20 levels below the person, never including them or anyone outside the line", async () => {
    const down = await walkDown(head.userId);
    expect(down).toEqual(chain.slice(0, 20).sort());
    expect(down).not.toContain(head.userId);
    expect(down).not.toContain(outsider);
    // The middle of the line: only what is below.
    expect(await walkDown(chain[9])).toEqual(chain.slice(10, 22).sort());
  });

  it("walks up to the same answer for every person of the tenant", async () => {
    const everyone = [head.userId, ...chain, cycleA, cycleB, selfManaged, selfManagedReport, outsider];
    for (const manager of [head.userId, chain[0], chain[9], cycleA, selfManaged]) {
      const down = new Set(await walkDown(manager));
      for (const target of everyone) {
        expect(await walkUp(manager, target), `${manager} → ${target}`).toBe(down.has(target));
      }
    }
  });

  it("ends on a manager cycle and on a self-manager row, without the person themself", async () => {
    expect(await walkDown(cycleA)).toEqual([cycleB]);
    expect(await walkDown(cycleB)).toEqual([cycleA]);
    expect(await walkUp(cycleA, cycleA)).toBe(false);
    expect(await walkUp(cycleA, cycleB)).toBe(true);
    expect(await walkDown(selfManaged)).toEqual([selfManagedReport]);
    expect(await walkUp(selfManaged, selfManaged)).toBe(false);
    expect(await walkUp(selfManaged, selfManagedReport)).toBe(true);
  });

  it("follows the current job record only: a closed record does not count", async () => {
    await db.query("BEGIN");
    try {
      await db.query("UPDATE public.ec_job_information SET end_date = DATE '2026-06-01' WHERE tenant_id = $1 AND user_id = $2", [
        tenant.id,
        chain[0],
      ]);
      expect(await walkDown(head.userId)).toEqual([]);
      expect(await walkUp(head.userId, chain[1])).toBe(false);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("grants through rbp_user_ids and the real can(): the line below, never above, never beyond 20 levels", async () => {
    const role = await world.createCustomRole(tenant.id, [["ec.view_team_profiles", "view"]], "all_reports");
    await world.grantRoleTo(tenant.id, role, head.userId);
    const { rows } = await db.query<{ id: string }>("SELECT public.rbp_user_ids($1, $2, 'ec.view_team_profiles', 'view') AS id", [
      tenant.id,
      head.userId,
    ]);
    expect(rows.map((row) => row.id).sort()).toEqual(chain.slice(0, 20).sort());

    expect(await can(head.userId, "ec.view_team_profiles", "view", chain[0])).toEqual({ allowed: true });
    expect(await can(head.userId, "ec.view_team_profiles", "view", chain[19])).toEqual({ allowed: true });
    expect(await can(head.userId, "ec.view_team_profiles", "view", chain[20])).toMatchObject({ allowed: false });
    expect(await can(head.userId, "ec.view_team_profiles", "view", outsider)).toMatchObject({ allowed: false });
    // The person is not in their own line.
    const { rows: own } = await db.query<{ v: boolean }>("SELECT public.rbp_target_in_population($1, $2, $2, 'all_reports', NULL) AS v", [
      tenant.id,
      head.userId,
    ]);
    expect(own[0].v).toBe(false);
  });

  it("uses the index on current records for the walk down", async () => {
    const { rows } = await db.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_ec_job_info_current_manager'",
    );
    expect(rows[0]?.indexdef).toMatch(/\(tenant_id, manager_id\) INCLUDE \(user_id\) WHERE \(end_date IS NULL\)/);
    const { rows: old } = await db.query("SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_ec_job_info_manager'");
    expect(old).toEqual([]);
  });
});
