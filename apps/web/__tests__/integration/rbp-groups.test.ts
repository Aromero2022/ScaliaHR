import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D63, Phase 11 PR 2b: static and dynamic groups, against the local database.
 *
 *   - The schema: one criterion per row, kind fixed once used, the population
 *     «Un grupo», RLS by tenant on the criteria (reads and writes).
 *   - The refresh (G1): who matches (current job record, legal entity through
 *     the department, «Tiene reportes directos», active people only), once
 *     per transaction, a dynamic group with no criterion has no members,
 *     GROUP_MEMBERS_REFRESHED, two transactions adding the same person.
 *   - The mark: writing source = criteria, the mark table, a look-alike
 *     setting and calling the refresh directly are all refused.
 *   - The safeguards over groups: 1 (criteria, members of a target group,
 *     the group population), 2 (dynamic groups, both directions, the seeded
 *     roles), 3 (a dynamic group never keeps the administrator), 7 (a target
 *     group in use), and an HR change that pulls someone into a dynamic group.
 *   - rbp_user_permissions: the same 42501 for every refusal, and for each
 *     person exactly the set where can() says yes.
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
const clients: pg.Client[] = [];

let tenant: TestTenant;
let other: TestTenant;
let deptA: string;
let deptB: string;
let location: string;
let position: string;
let legalA: string;
let legalB: string;

interface DbError {
  code?: string;
  message: string;
  detail?: string;
}

async function appClient(): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: env.prismaAppDbUrl });
  await client.connect();
  clients.push(client);
  return client;
}

async function begin(client: pg.Client, user: TestUser, tenantId: string): Promise<void> {
  await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  await client.query("SELECT set_config('request.jwt.claims', $1, true)", [
    JSON.stringify({ sub: user.authId, tenant_id: tenantId, role: "authenticated" }),
  ]);
}

/** Runs `body` as `user` in a transaction that is always rolled back. */
async function as(user: TestUser, tenantId: string, body: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = await appClient();
  await begin(client, user, tenantId);
  try {
    await body(client);
  } finally {
    await client.query("ROLLBACK");
  }
}

async function errorOf(client: pg.Client, sql: string, params: unknown[] = []): Promise<DbError | null> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    return error as DbError;
  }
}

/** Sets constraints immediate inside a savepoint, so the deferred refresh and checks run now. */
async function settle(client: pg.Client): Promise<DbError | null> {
  return errorOf(client, "SET CONSTRAINTS ALL IMMEDIATE");
}

async function commitError(client: pg.Client): Promise<DbError | null> {
  try {
    await client.query("COMMIT");
    return null;
  } catch (error) {
    return error as DbError;
  }
}

/** A dynamic group of `tenantId`, made by the platform, with the criteria given (committed). */
async function dynamicGroup(
  tenantId: string,
  criteria: Partial<Record<"department_id" | "location_id" | "position_id" | "legal_entity_id", string>>[] = [],
  directReports = false,
): Promise<string> {
  const id = randomUUID();
  await db.query("INSERT INTO public.permission_groups (id, tenant_id, name, kind) VALUES ($1, $2, $3, 'dynamic')", [
    id,
    tenantId,
    `Dinámico ${id.slice(0, 8)}`,
  ]);
  for (const c of criteria) {
    const [column, value] = Object.entries(c)[0];
    await db.query(`INSERT INTO public.permission_group_criteria (tenant_id, group_id, ${column}) VALUES ($1, $2, $3)`, [
      tenantId,
      id,
      value,
    ]);
  }
  if (directReports) {
    await db.query("INSERT INTO public.permission_group_criteria (tenant_id, group_id, has_direct_reports) VALUES ($1, $2, true)", [
      tenantId,
      id,
    ]);
  }
  return id;
}

async function members(groupId: string, client: pg.Client = db): Promise<string[]> {
  const { rows } = await client.query<{ user_id: string }>(
    "SELECT user_id FROM public.group_members WHERE group_id = $1 AND deleted_at IS NULL ORDER BY user_id",
    [groupId],
  );
  return rows.map((row) => row.user_id);
}

/** Moves a person's current job record to `fields` (the platform's write, committed). */
async function setJob(userId: string, fields: Record<string, string | null>): Promise<void> {
  const sets = Object.keys(fields).map((column, i) => `${column} = $${i + 2}`);
  await db.query(`UPDATE public.ec_job_information SET ${sets.join(", ")} WHERE user_id = $1 AND end_date IS NULL`, [
    userId,
    ...Object.values(fields),
  ]);
}

const sorted = (ids: string[]): string[] => [...ids].sort();

beforeAll(async () => {
  tenant = await world.createTenant();
  other = await world.createTenant();
  legalA = randomUUID();
  legalB = randomUUID();
  await db.query(
    "INSERT INTO public.legal_entities (id, tenant_id, code, name) VALUES ($1, $3, 'LA', 'Entidad A'), ($2, $3, 'LB', 'Entidad B')",
    [legalA, legalB, tenant.id],
  );
  deptA = randomUUID();
  deptB = randomUUID();
  await db.query(
    `INSERT INTO public.departments (id, tenant_id, name, code, legal_entity_id)
     VALUES ($1, $3, 'Depto A', 'DA', $4), ($2, $3, 'Depto B', 'DB', $5)`,
    [deptA, deptB, tenant.id, legalA, legalB],
  );
  location = randomUUID();
  await db.query("INSERT INTO public.locations (id, tenant_id, code, name) VALUES ($1, $2, 'MTY', 'Monterrey')", [location, tenant.id]);
  position = randomUUID();
  await db.query("INSERT INTO public.positions (id, tenant_id, position_code, title) VALUES ($1, $2, 'P-1', 'Analista')", [
    position,
    tenant.id,
  ]);
  // The manager in A at Monterrey, the employee in B in the position.
  await setJob(tenant.manager.userId, { department_id: deptA, location_id: location });
  await setJob(tenant.employee.userId, { department_id: deptB, position_id: position });
}, 60_000);

afterAll(async () => {
  try {
    await Promise.all(clients.map((client) => client.end()));
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await db.end();
  }
});

describe("the schema of groups (D63 PR 2b)", () => {
  it("takes exactly one criterion per row, and only for a live dynamic group that is not the system one", async () => {
    const group = await dynamicGroup(tenant.id);
    for (const sql of [
      "INSERT INTO public.permission_group_criteria (tenant_id, group_id) VALUES ($1, $2)",
      `INSERT INTO public.permission_group_criteria (tenant_id, group_id, department_id, location_id) VALUES ($1, $2, '${deptA}', '${location}')`,
      "INSERT INTO public.permission_group_criteria (tenant_id, group_id, has_direct_reports) VALUES ($1, $2, false)",
    ]) {
      await expect(db.query(sql, [tenant.id, group])).rejects.toMatchObject({ code: "23514" });
    }
    await expect(
      db.query("INSERT INTO public.permission_group_criteria (tenant_id, group_id, department_id) VALUES ($1, $2, $3)", [
        tenant.id,
        tenant.employeeGroupId,
        deptA,
      ]),
    ).rejects.toMatchObject({ message: expect.stringContaining("rbp.criteria_static_group") });
    // A value twice among live rows of one group is refused; a department of another tenant is no foreign key.
    await db.query("INSERT INTO public.permission_group_criteria (tenant_id, group_id, department_id) VALUES ($1, $2, $3)", [
      tenant.id,
      group,
      deptA,
    ]);
    await expect(
      db.query("INSERT INTO public.permission_group_criteria (tenant_id, group_id, department_id) VALUES ($1, $2, $3)", [
        tenant.id,
        group,
        deptA,
      ]),
    ).rejects.toMatchObject({ code: "23505" });
    const theirDept = randomUUID();
    await db.query("INSERT INTO public.departments (id, tenant_id, name, code) VALUES ($1, $2, 'Ajeno', 'AJ')", [theirDept, other.id]);
    await expect(
      db.query("INSERT INTO public.permission_group_criteria (tenant_id, group_id, department_id) VALUES ($1, $2, $3)", [
        tenant.id,
        group,
        theirDept,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("fixes kind once the group has a member, a grant or a criterion, and refuses a hard delete", async () => {
    await as(tenant.admin, tenant.id, async (client) => {
      const fresh = randomUUID();
      await client.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'Aún vacío')", [fresh, tenant.id]);
      expect(await errorOf(client, "UPDATE public.permission_groups SET kind = 'dynamic' WHERE id = $1", [fresh])).toBeNull();
      expect(await errorOf(client, "UPDATE public.permission_groups SET kind = 'static' WHERE id = $1", [fresh])).toBeNull();
      expect(await errorOf(client, "UPDATE public.permission_groups SET kind = 'dynamic' WHERE id = $1", [tenant.employeeGroupId])).toMatchObject({
        message: "rbp.group_kind_fixed",
      });
      // No DELETE for anyone in the app: soft delete only.
      expect(await errorOf(client, "DELETE FROM public.permission_group_criteria WHERE tenant_id = $1", [tenant.id])).toMatchObject({
        code: "42501",
      });
    });
  });

  it("reads and writes criteria only within the session's tenant", async () => {
    const theirs = await dynamicGroup(other.id);
    await db.query("INSERT INTO public.permission_group_criteria (tenant_id, group_id, has_direct_reports) VALUES ($1, $2, true)", [
      other.id,
      theirs,
    ]);
    await as(tenant.admin, tenant.id, async (client) => {
      const { rows } = await client.query("SELECT 1 FROM public.permission_group_criteria WHERE tenant_id = $1", [other.id]);
      expect(rows).toEqual([]);
      expect(
        await errorOf(client, "INSERT INTO public.permission_group_criteria (tenant_id, group_id, has_direct_reports) VALUES ($1, $2, true)", [
          other.id,
          theirs,
        ]),
      ).toMatchObject({ code: "42501" });
      const { rowCount } = await client.query("UPDATE public.permission_group_criteria SET deleted_at = now() WHERE group_id = $1", [theirs]);
      expect(rowCount).toBe(0);
    });
    // Through PostgREST too: another tenant's criteria are not there.
    const { data, error } = await tenant.admin.client.from("permission_group_criteria").select("id").eq("tenant_id", other.id);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("sets the target group exactly when the population is «Un grupo»", async () => {
    const target = await dynamicGroup(tenant.id, [{ department_id: deptA }]);
    for (const [population, group] of [
      ["group", null],
      ["self", target],
    ] as const) {
      await expect(
        db.query(
          "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population, target_group_id) VALUES ($1, $2, $3, $4, $5)",
          [tenant.id, tenant.employeeRoleId, tenant.employeeGroupId, population, group],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }
  });
});

describe("the refresh of dynamic groups (G1)", () => {
  it("adds who matches the current job record: OR within a criterion, AND across criteria", async () => {
    const aOrB = await dynamicGroup(tenant.id, [{ department_id: deptA }, { department_id: deptB }]);
    expect(await members(aOrB)).toEqual(sorted([tenant.manager.userId, tenant.employee.userId]));
    const aAndMty = await dynamicGroup(tenant.id, [{ department_id: deptA }, { location_id: location }]);
    expect(await members(aAndMty)).toEqual([tenant.manager.userId]);
    const inPosition = await dynamicGroup(tenant.id, [{ position_id: position }]);
    expect(await members(inPosition)).toEqual([tenant.employee.userId]);
    // Legal entity through the department; moving the department moves the members.
    const legal = await dynamicGroup(tenant.id, [{ legal_entity_id: legalA }]);
    expect(await members(legal)).toEqual([tenant.manager.userId]);
    await db.query("UPDATE public.departments SET legal_entity_id = $2 WHERE id = $1", [deptB, legalA]);
    expect(await members(legal)).toEqual(sorted([tenant.manager.userId, tenant.employee.userId]));
    await db.query("UPDATE public.departments SET legal_entity_id = $2 WHERE id = $1", [deptB, legalB]);
    expect(await members(legal)).toEqual([tenant.manager.userId]);
    // «Tiene reportes directos»: the manager, not the employee.
    const managers = await dynamicGroup(tenant.id, [], true);
    expect(await members(managers)).toEqual([tenant.manager.userId]);
    const { rows } = await db.query<{ source: string }>("SELECT DISTINCT source FROM public.group_members WHERE group_id = ANY($1)", [
      [aOrB, aAndMty, inPosition, legal, managers],
    ]);
    expect(rows).toEqual([{ source: "criteria" }]);
  });

  it("follows a job change, a deactivation and a closed record, and a group without criteria has nobody", async () => {
    const inA = await dynamicGroup(tenant.id, [{ department_id: deptA }]);
    const person = await world.addMember(tenant.id, "employee");
    await db.query(
      "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, department_id) VALUES ($1, $2, DATE '2026-01-01', 'Nuevo', $3)",
      [tenant.id, person.userId, deptB],
    );
    expect(await members(inA)).toEqual([tenant.manager.userId]);
    await setJob(person.userId, { department_id: deptA });
    expect(await members(inA)).toEqual(sorted([tenant.manager.userId, person.userId]));
    await db.query("UPDATE public.users SET status = 'INACTIVE' WHERE id = $1", [person.userId]);
    expect(await members(inA)).toEqual([tenant.manager.userId]);
    await db.query("UPDATE public.users SET status = 'ACTIVE' WHERE id = $1", [person.userId]);
    expect(await members(inA)).toEqual(sorted([tenant.manager.userId, person.userId]));
    // A closed record is not the current one.
    await db.query("UPDATE public.ec_job_information SET end_date = DATE '2026-06-30' WHERE user_id = $1 AND end_date IS NULL", [
      person.userId,
    ]);
    expect(await members(inA)).toEqual([tenant.manager.userId]);
    // Removing the last criterion empties the group.
    await db.query("UPDATE public.permission_group_criteria SET deleted_at = now() WHERE group_id = $1", [inA]);
    expect(await members(inA)).toEqual([]);
  });

  it("runs once per transaction: a close-and-insert of the record leaves nobody removed and added back", async () => {
    const inB = await dynamicGroup(tenant.id, [{ department_id: deptB }]);
    const { rows: before } = await db.query<{ id: string }>("SELECT id FROM public.group_members WHERE group_id = $1", [inB]);
    await db.query("BEGIN");
    await db.query("UPDATE public.ec_job_information SET end_date = DATE '2026-11-30' WHERE user_id = $1 AND end_date IS NULL", [
      tenant.employee.userId,
    ]);
    await db.query(
      `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, department_id, position_id, manager_id)
       VALUES ($1, $2, DATE '2026-11-30', 'Analista', $3, $4, $5)`,
      [tenant.id, tenant.employee.userId, deptB, position, tenant.manager.userId],
    );
    await db.query("COMMIT");
    const { rows: after } = await db.query<{ id: string; deleted_at: Date | null }>(
      "SELECT id, deleted_at FROM public.group_members WHERE group_id = $1",
      [inB],
    );
    expect(after).toEqual(before.map((row) => ({ id: row.id, deleted_at: null })));
    const { rows: queued } = await db.query("SELECT count(*)::int AS n FROM rbp_refresh.queue");
    expect(queued).toEqual([{ n: 0 }]);
  });

  it("writes GROUP_MEMBERS_REFRESHED with the counts and causes, and the people only for a group with a sensitive key", async () => {
    const plain = await dynamicGroup(tenant.id);
    const sensitive = await dynamicGroup(tenant.id);
    const role = await world.createCustomRole(tenant.id, [["ec.view_compensation", "view"]], "direct_reports");
    await db.query(
      "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'direct_reports')",
      [tenant.id, role.roleId, sensitive],
    );
    const client = await appClient();
    await begin(client, tenant.admin, tenant.id);
    for (const group of [plain, sensitive]) {
      await client.query("INSERT INTO public.permission_group_criteria (tenant_id, group_id, department_id) VALUES ($1, $2, $3)", [
        tenant.id,
        group,
        deptA,
      ]);
    }
    expect(await commitError(client)).toBeNull();
    const { rows } = await db.query<{ entity_id: string; user_id: string; diff: Record<string, unknown> }>(
      "SELECT entity_id, user_id, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'GROUP_MEMBERS_REFRESHED' AND entity_id = ANY($2)",
      [tenant.id, [plain, sensitive]],
    );
    const byGroup = new Map(rows.map((row) => [row.entity_id, row]));
    expect(byGroup.get(plain)).toEqual({
      entity_id: plain,
      user_id: tenant.admin.userId,
      diff: { added: 1, removed: 0, causes: ["criteria"] },
    });
    expect(byGroup.get(sensitive)?.diff).toEqual({
      added: 1,
      removed: 0,
      causes: ["criteria"],
      added_user_ids: [tenant.manager.userId],
    });
  });

  it("lets two transactions add the same person to the same group without failing", async () => {
    const group = await dynamicGroup(tenant.id);
    const one = await appClient();
    const two = await appClient();
    await begin(one, tenant.admin, tenant.id);
    await begin(two, tenant.admin, tenant.id);
    await one.query("INSERT INTO public.permission_group_criteria (tenant_id, group_id, department_id) VALUES ($1, $2, $3)", [
      tenant.id,
      group,
      deptA,
    ]);
    await two.query("INSERT INTO public.permission_group_criteria (tenant_id, group_id, location_id) VALUES ($1, $2, $3)", [
      tenant.id,
      group,
      location,
    ]);
    const results = await Promise.all([commitError(one), commitError(two)]);
    expect(results).toEqual([null, null]);
    expect(await members(group)).toEqual([tenant.manager.userId]);
  });

  it("waits for a group being edited: a job change and a new criterion that commit together leave nobody stale", async () => {
    const group = await dynamicGroup(tenant.id, [{ department_id: deptA }]);
    const person = await world.addMember(tenant.id, "employee");
    await db.query(
      "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title) VALUES ($1, $2, DATE '2026-01-01', 'Sin área')",
      [tenant.id, person.userId],
    );
    // The editor, as «Gestionar grupos» saves: the group's row first, then a criterion;
    // its refresh runs now (IMMEDIATE), before the HR change below commits.
    const editor = await appClient();
    await begin(editor, tenant.admin, tenant.id);
    await editor.query("UPDATE public.permission_groups SET updated_at = now() WHERE id = $1", [group]);
    await editor.query("INSERT INTO public.permission_group_criteria (tenant_id, group_id, department_id) VALUES ($1, $2, $3)", [
      tenant.id,
      group,
      deptB,
    ]);
    await editor.query("SET CONSTRAINTS ALL IMMEDIATE");
    expect(await members(group, editor)).not.toContain(person.userId);
    // HR moves the person to deptB and commits: its refresh waits for the group being edited.
    const hr = new pg.Client({ connectionString: env.dbUrl });
    await hr.connect();
    clients.push(hr);
    await hr.query("BEGIN");
    await hr.query("UPDATE public.ec_job_information SET department_id = $2 WHERE user_id = $1 AND end_date IS NULL", [
      person.userId,
      deptB,
    ]);
    let hrDone = false;
    const hrCommit = hr.query("COMMIT").then(() => {
      hrDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(hrDone).toBe(false);
    expect(await commitError(editor)).toBeNull();
    await hrCommit;
    // Without the wait, each refresh missed the other's change and the person stayed out.
    expect(await members(group)).toContain(person.userId);
    // Out of deptB again, so the tests that count deptB are not changed by this one.
    await setJob(person.userId, { department_id: null });
    expect(await members(group)).not.toContain(person.userId);
  });
});

describe("the refresh's mark (D63, «Who is writing»)", () => {
  it("refuses source = criteria, the mark table, a look-alike setting and the refresh called directly", async () => {
    const group = await dynamicGroup(tenant.id, [{ department_id: deptA }]);
    const person = await world.addMember(tenant.id, "employee");
    await as(tenant.admin, tenant.id, async (client) => {
      // 1. The column: prisma_app has no grant on source.
      expect(
        await errorOf(client, "INSERT INTO public.group_members (tenant_id, group_id, user_id, source) VALUES ($1, $2, $3, 'criteria')", [
          tenant.id,
          group,
          person.userId,
        ]),
      ).toMatchObject({ code: "42501" });
      // 2. The mark table: not even the schema.
      expect(await errorOf(client, "INSERT INTO rbp_refresh.marks (txid) VALUES (txid_current())")).toMatchObject({ code: "42501" });
      // 3. A setting that looks like a mark changes nothing: a member by hand into a dynamic group is still refused.
      await client.query("SELECT set_config('rbp_refresh.marked', 'on', true), set_config('rbp.refresh', 'on', true)");
      expect(
        await errorOf(client, "INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [
          tenant.id,
          group,
          person.userId,
        ]),
      ).toMatchObject({ message: "rbp.member_dynamic_group" });
      // 4. The refresh itself.
      expect(await errorOf(client, "SELECT rbp_refresh.process()")).toMatchObject({ code: "42501" });
      expect(await errorOf(client, "SELECT public.rbp_group_preview_count(NULL, NULL, NULL, NULL, true)")).toBeNull();
    });
    // service_role keeps table-level writes, and is guarded all the same: no row is written.
    const { error: svcError } = await world.svc
      .from("group_members")
      .insert({ tenant_id: tenant.id, group_id: group, user_id: person.userId, source: "criteria" });
    expect(svcError).not.toBeNull();
    expect(await members(group)).toEqual([tenant.manager.userId]);
    // Removing a dynamic group's member by hand is refused too.
    await as(tenant.admin, tenant.id, async (client) => {
      expect(
        await errorOf(client, "UPDATE public.group_members SET deleted_at = now() WHERE group_id = $1 AND user_id = $2", [
          group,
          tenant.manager.userId,
        ]),
      ).toMatchObject({ message: "rbp.member_dynamic_group" });
    });
  });

  it("refuses at commit a live member left in a dynamic group without a live criterion", async () => {
    const group = randomUUID();
    await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'Antes estático')", [group, tenant.id]);
    await db.query("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [
      tenant.id,
      group,
      tenant.employee.userId,
    ]);
    // The platform may change kind; the deferred check still refuses the member left behind.
    await db.query("BEGIN");
    await db.query("UPDATE public.group_members SET source = 'criteria' WHERE group_id = $1", [group]);
    await db.query("UPDATE public.permission_groups SET kind = 'dynamic' WHERE id = $1", [group]);
    await db.query("UPDATE public.group_members SET source = 'criteria' WHERE group_id = $1", [group]);
    await expect(db.query("COMMIT")).rejects.toMatchObject({ message: "rbp.dynamic_group_without_criteria" });
  });
});

describe("the population «Un grupo»", () => {
  it("reaches the live members of a live target group, through rbp_user_ids, can() and nothing more", async () => {
    const target = await dynamicGroup(tenant.id, [{ department_id: deptB }]);
    const role = await world.createCustomRole(tenant.id, [["ec.view_team_profiles", "view"]], "self");
    const holder = await world.addMember(tenant.id, "employee");
    await world.grantRoleTo(tenant.id, role, holder.userId);
    await db.query(
      "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population, target_group_id) VALUES ($1, $2, $3, 'group', $4)",
      [tenant.id, role.roleId, role.groupId, target],
    );
    const reach = async (): Promise<string[]> => {
      const { rows } = await db.query<{ id: string }>(
        "SELECT public.rbp_user_ids($1, $2, 'ec.view_team_profiles', 'view') AS id ORDER BY 1",
        [tenant.id, holder.userId],
      );
      return rows.map((row) => row.id);
    };
    expect(await reach()).toEqual(sorted([holder.userId, tenant.employee.userId]));
    const { rows: walk } = await db.query<{ a: boolean; b: boolean }>(
      "SELECT public.rbp_target_in_population($1, $2, $3, 'group', $5) AS a, public.rbp_target_in_population($1, $2, $4, 'group', $5) AS b",
      [tenant.id, holder.userId, tenant.employee.userId, tenant.manager.userId, target],
    );
    expect(walk).toEqual([{ a: true, b: false }]);
    // A deactivated target group is an empty population, never everyone.
    await db.query("UPDATE public.permission_groups SET deleted_at = now() WHERE id = $1", [target]);
    expect(await reach()).toEqual([holder.userId]);
  });
});

describe("safeguards over groups", () => {
  it("1: a criterion, a member of a target group and a group grant hand out only what the writer holds", async () => {
    // A writer who manages groups and holds ec.view_team_profiles over direct_reports only.
    const writerRole = await world.createCustomRole(
      tenant.id,
      [
        ["admin_center.access", "view"],
        ["admin.manage_permission_groups", "edit"],
        ["admin.manage_roles", "edit"],
        ["ec.view_compensation", "view"],
      ],
      "direct_reports",
    );
    const writer = await world.addMember(tenant.id, "employee");
    await world.grantRoleTo(tenant.id, writerRole, writer.userId);
    const handed = await world.createCustomRole(tenant.id, [["ec.view_compensation", "view"]], "self");
    const dynamic = await dynamicGroup(tenant.id);
    await db.query(
      "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'all_reports')",
      [tenant.id, handed.roleId, dynamic],
    );
    const staticTarget = randomUUID();
    await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'Objetivo')", [staticTarget, tenant.id]);
    await db.query(
      "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population, target_group_id) VALUES ($1, $2, $3, 'group', $4)",
      [tenant.id, handed.roleId, handed.groupId, staticTarget],
    );
    await as(writer, tenant.id, async (client) => {
      // all_reports is more than direct_reports.
      expect(
        await errorOf(client, "INSERT INTO public.permission_group_criteria (tenant_id, group_id, department_id) VALUES ($1, $2, $3)", [
          tenant.id,
          dynamic,
          deptA,
        ]),
      ).toMatchObject({ message: "rbp.not_held", detail: "ec.view_compensation:view" });
      // A member of a target group widens «Un grupo»: only «all» covers it.
      expect(
        await errorOf(client, "INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [
          tenant.id,
          staticTarget,
          tenant.employee.userId,
        ]),
      ).toMatchObject({ message: "rbp.not_held" });
      // A new grant with «Un grupo».
      expect(
        await errorOf(
          client,
          "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population, target_group_id) VALUES ($1, $2, $3, 'group', $4)",
          [tenant.id, handed.roleId, tenant.employeeGroupId, staticTarget],
        ),
      ).toMatchObject({ message: "rbp.not_held" });
    });
    // The tenant's administrator (all) may do all three.
    await as(tenant.admin, tenant.id, async (client) => {
      expect(
        await errorOf(client, "INSERT INTO public.permission_group_criteria (tenant_id, group_id, department_id) VALUES ($1, $2, $3)", [
          tenant.id,
          dynamic,
          deptA,
        ]),
      ).toBeNull();
      expect(
        await errorOf(client, "INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [
          tenant.id,
          staticTarget,
          tenant.employee.userId,
        ]),
      ).toBeNull();
      expect(await settle(client)).toBeNull();
    });
  });

  it("2: a dynamic group receives no administrator role or key, and a sensitive key only along the reporting line, both ways", async () => {
    const dynamic = await dynamicGroup(tenant.id, [{ department_id: deptA }]);
    const userRole = await world.createCustomRole(tenant.id, [["ec.view_own_profile", "view"]], "self");
    const sensitiveRole = await world.createCustomRole(tenant.id, [["ec.view_compensation", "view"]], "self");
    await as(tenant.admin, tenant.id, async (client) => {
      const grant = (roleId: string, population: string) =>
        errorOf(client, "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, $4)", [
          tenant.id,
          roleId,
          dynamic,
          population,
        ]);
      expect(await grant(tenant.adminRoleId, "all")).toMatchObject({ message: "rbp.dynamic_group", detail: "is_admin_role" });
      expect(await grant(sensitiveRole.roleId, "all")).toMatchObject({ message: "rbp.dynamic_group", detail: "ec.view_compensation:view" });
      for (const population of ["self", "direct_reports", "all_reports"]) {
        expect(await grant(sensitiveRole.roleId, population)).toBeNull();
      }
      expect(await grant(userRole.roleId, "all")).toBeNull();
      // The other way: a key added to a role a dynamic group holds.
      const addKey = (key: string, action: string) =>
        errorOf(client, "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, $4)", [
          tenant.id,
          userRole.roleId,
          key,
          action,
        ]);
      expect(await addKey("admin.view_audit_logs", "view")).toMatchObject({ message: "rbp.dynamic_group" });
      expect(await addKey("ec.view_compensation", "view")).toMatchObject({ message: "rbp.dynamic_group" });
      expect(await addKey("tih.employee_skills", "view")).toBeNull();
    });
  });

  it("2: the seeded roles: which ones a dynamic group may receive", async () => {
    const { rows } = await db.query<{ name: string; population: string; violation: string | null }>(
      `SELECT pr.name, p.population, public.rbp_system_group_violation(pr.tenant_id, pr.id, p.population) AS violation
         FROM public.permission_roles pr
         CROSS JOIN (VALUES ('self'), ('direct_reports'), ('all_reports'), ('all')) AS p(population)
        WHERE pr.tenant_id = 'a0000000-0000-0000-0000-000000000001' AND pr.deleted_at IS NULL
        ORDER BY 1, 2`,
    );
    const allowed = rows.filter((row) => row.violation === null).map((row) => `${row.name}/${row.population}`);
    expect(allowed).toEqual([
      "Employee (Self-Service)/all_reports",
      "Employee (Self-Service)/direct_reports",
      "Employee (Self-Service)/self",
      "Manager/all_reports",
      "Manager/direct_reports",
      "Manager/self",
    ]);
  });

  it("3: an administrator kept only through a dynamic group is no administrator", async () => {
    const dynamic = await dynamicGroup(tenant.id, [{ department_id: deptA }]);
    // The platform grants the administrators' role to a dynamic group (safeguard 2 guards the app, not the break-glass).
    await db.query(
      "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'all')",
      [tenant.id, tenant.adminRoleId, dynamic],
    );
    const { rows } = await db.query<{ n: number }>("SELECT public.rbp_admin_holder_count($1) AS n", [tenant.id]);
    expect(rows).toEqual([{ n: 1 }]);
    const client = await appClient();
    await begin(client, tenant.admin, tenant.id);
    await client.query("UPDATE public.group_members SET deleted_at = now() WHERE group_id = $1 AND user_id = $2", [
      tenant.adminGroupId,
      tenant.admin.userId,
    ]);
    expect(await commitError(client)).toMatchObject({ message: "rbp.last_admin" });
    await db.query("UPDATE public.role_grants SET deleted_at = now() WHERE granted_group_id = $1", [dynamic]);
  });

  it("7: a group named as a target group by a live grant is not deactivated", async () => {
    const target = await dynamicGroup(tenant.id, [{ department_id: deptA }]);
    const role = await world.createCustomRole(tenant.id, [["ec.view_own_profile", "view"]], "self");
    await db.query(
      "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population, target_group_id) VALUES ($1, $2, $3, 'group', $4)",
      [tenant.id, role.roleId, role.groupId, target],
    );
    await as(tenant.admin, tenant.id, async (client) => {
      expect(await errorOf(client, "UPDATE public.permission_groups SET deleted_at = now() WHERE id = $1", [target])).toMatchObject({
        message: "rbp.in_use.grant",
      });
    });
  });

  it("an HR change that puts someone in a dynamic group gives them its role, nothing beyond what safeguard 2 allows", async () => {
    const dynamic = await dynamicGroup(tenant.id, [{ department_id: deptA }]);
    const role = await world.createCustomRole(tenant.id, [["ec.view_compensation", "view"]], "self");
    await db.query(
      "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'direct_reports')",
      [tenant.id, role.roleId, dynamic],
    );
    const person = await world.addMember(tenant.id, "employee");
    const report = await world.addMember(tenant.id, "employee");
    await db.query(
      `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, department_id, manager_id)
       VALUES ($1, $2, DATE '2026-01-01', 'Persona', $3, NULL), ($1, $4, DATE '2026-01-01', 'Reporte', $3, $2)`,
      [tenant.id, person.userId, deptB, report.userId],
    );
    const sees = async (): Promise<string[]> => {
      const { rows } = await db.query<{ id: string }>("SELECT public.rbp_user_ids($1, $2, 'ec.view_compensation', 'view') AS id", [
        tenant.id,
        person.userId,
      ]);
      return rows.map((row) => row.id);
    };
    expect(await sees()).toEqual([]);
    await setJob(person.userId, { department_id: deptA });
    expect(await sees()).toEqual([report.userId]);
    // The same grant with «all» never existed: safeguard 2 refused it, so the HR change cannot reach everyone.
    await as(tenant.admin, tenant.id, async (client) => {
      expect(
        await errorOf(client, "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'all')", [
          tenant.id,
          role.roleId,
          dynamic,
        ]),
      ).toMatchObject({ message: "rbp.dynamic_group" });
    });
  });
});

describe("rbp_user_permissions (View User Permission)", () => {
  it("answers the same 42501 for no permission, another tenant, nobody and an inactive person", async () => {
    const gone = await world.addMember(tenant.id, "employee");
    await db.query("UPDATE public.users SET status = 'INACTIVE' WHERE id = $1", [gone.userId]);
    await as(tenant.employee, tenant.id, async (client) => {
      expect(await errorOf(client, "SELECT * FROM public.rbp_user_permissions($1)", [tenant.manager.userId])).toMatchObject({
        code: "42501",
        message: "rbp.forbidden",
      });
    });
    await as(tenant.admin, tenant.id, async (client) => {
      for (const id of [other.employee.userId, randomUUID(), gone.userId]) {
        expect(await errorOf(client, "SELECT * FROM public.rbp_user_permissions($1)", [id])).toMatchObject({
          code: "42501",
          message: "rbp.forbidden",
        });
      }
    });
    // Only prisma_app may execute it.
    const { error } = await tenant.admin.client.rpc("rbp_user_permissions", { p_user_id: tenant.employee.userId });
    expect(error).not.toBeNull();
  });

  it("returns, for each person of the tenant, exactly the pairs where can() says yes", async () => {
    // A module turned off: its keys come back with module_active = false, and can() says no.
    await db.query("UPDATE public.tenants SET is_tih_active = false WHERE id = $1", [tenant.id]);
    // A wider matrix than the seeded roles: a permission on one field only, and a
    // grant to the population «Un grupo» (the managers' group), held by the employee.
    const fieldRole = await world.createCustomRole(tenant.id, [], "self");
    await db.query(
      "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action, field_key) VALUES ($1, $2, 'ec.view_compensation', 'view', 'base_salary')",
      [tenant.id, fieldRole.roleId],
    );
    await world.grantRoleTo(tenant.id, fieldRole, tenant.employee.userId);
    const groupRole = await world.createCustomRole(tenant.id, [], "self");
    await db.query(
      "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'ec.view_team_profiles', 'view')",
      [tenant.id, groupRole.roleId],
    );
    await db.query(
      "UPDATE public.role_grants SET deleted_at = now() WHERE tenant_id = $1 AND role_id = $2 AND deleted_at IS NULL",
      [tenant.id, groupRole.roleId],
    );
    await db.query(
      `INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population, target_group_id)
       VALUES ($1, $2, $3, 'group', $4)`,
      [tenant.id, groupRole.roleId, groupRole.groupId, tenant.managerGroupId],
    );
    await world.grantRoleTo(tenant.id, groupRole, tenant.employee.userId);
    let employeeFieldSeen = false;
    let employeeGroupGrantSeen = false;
    try {
      const { rows: people } = await db.query<{ id: string }>(
        "SELECT id FROM public.users WHERE tenant_id = $1 AND status = 'ACTIVE' AND deleted_at IS NULL",
        [tenant.id],
      );
      const { rows: catalog } = await db.query<{ key: string; action: string }>(
        "SELECT key, action::text FROM public.rbp_permission_catalog WHERE NOT deprecated ORDER BY 1, 2",
      );
      for (const person of people) {
        const { rows: auth } = await db.query<{ auth_uid: string }>("SELECT auth_uid FROM public.users WHERE id = $1", [person.id]);
        mockGetClaims.mockResolvedValue({ userId: auth[0].auth_uid, email: "", tenantId: tenant.id, appRole: null, aal: "aal1" as const });
        const listed = new Set<string>();
        const fields: { key: string; action: string; field: string }[] = [];
        await as(tenant.admin, tenant.id, async (client) => {
          const { rows } = await client.query<{
            permission_key: string;
            action: string;
            field_key: string | null;
            module_active: boolean;
            target_population: string;
            target_group_id: string | null;
          }>(
            "SELECT permission_key, action::text, field_key, module_active, target_population, target_group_id::text FROM public.rbp_user_permissions($1)",
            [person.id],
          );
          for (const row of rows) {
            if (!row.module_active) continue;
            // can() without a field answers yes for a key held on any field, as the viewer lists it.
            listed.add(`${row.permission_key}:${row.action}`);
            if (row.field_key !== null) fields.push({ key: row.permission_key, action: row.action, field: row.field_key });
            if (person.id === tenant.employee.userId && row.field_key === "base_salary") employeeFieldSeen = true;
            if (person.id === tenant.employee.userId && row.target_population === "group" && row.target_group_id === tenant.managerGroupId) {
              employeeGroupGrantSeen = true;
            }
          }
        });
        // The real can(), as a page asks it: without a target.
        const yes = new Set<string>();
        for (const entry of catalog) {
          const { allowed } = await can(person.id, entry.key, entry.action as "view" | "edit");
          if (allowed) yes.add(`${entry.key}:${entry.action}`);
        }
        expect([...listed].sort(), person.id).toEqual([...yes].sort());
        // And each field-scoped row is a yes of can() for that field.
        for (const f of fields) {
          const { allowed } = await can(person.id, f.key, f.action as "view" | "edit", undefined, f.field);
          expect(allowed, `${person.id} ${f.key}:${f.action}:${f.field}`).toBe(true);
        }
      }
      // The two additions reached the employee.
      expect(employeeFieldSeen, "field-scoped row listed").toBe(true);
      expect(employeeGroupGrantSeen, "«Un grupo» grant listed").toBe(true);
    } finally {
      await db.query("UPDATE public.tenants SET is_tih_active = true WHERE id = $1", [tenant.id]);
    }
  });
});
