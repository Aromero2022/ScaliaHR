import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D59 (Phase 10, PR 3): who reads a workflow request, its log and its
 * assignments, against the local database, through the Data API and through
 * prisma_app with the session's claims. The initiator and everyone assigned
 * to one of its steps (live or released, delegators and delegates included)
 * read it; a CC reads the request row and their own assignments, never the
 * log; nobody else does: not a step the request has not reached, not the
 * subject who did not start it, not an administrator, not another tenant,
 * not anon. postgres sees every row, so the empty reads are not vacuous.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let approverOne: TestUser;
let approverTwo: TestUser;
let contributor: TestUser;
let ccPerson: TestUser;
let delegate: TestUser;
let subject: TestUser;
let outsider: TestUser;
let definitionId: string;
let r1: string;
let r2: string;
let inB: string;

/** Runs SQL as prisma_app with the claims of the user's session in tenant t. */
async function asApp<T = Record<string, unknown>>(t: TestTenant, user: TestUser, sql: string, params: unknown[] = []): Promise<T[]> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: user.authId, tenant_id: t.id, role: "authenticated" }),
    ]);
    const { rows } = await app.query(sql, params);
    await app.query("COMMIT");
    return rows as T[];
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

async function start(t: TestTenant, user: TestUser, code: string, subjectId: string): Promise<string> {
  const [row] = await asApp<{ id: string }>(t, user, "SELECT public.workflow_start($1, $2, $3, NULL) AS id", [code, randomUUID(), subjectId]);
  return row.id;
}

async function act(t: TestTenant, user: TestUser, fn: string, ...args: unknown[]): Promise<void> {
  const placeholders = args.map((_, i) => `$${i + 1}`).join(", ");
  await asApp(t, user, `SELECT public.${fn}(${placeholders})`, args);
}

type Reads = { requests: string[]; actions: string[]; assignees: string[]; definitions: string[]; steps: string[] };

const sorted = (rows: { id: string }[] | null | undefined) => (rows ?? []).map((r) => r.id).sort();

/** What the user reads through the Data API (their own JWT, RLS). */
async function viaApi(user: TestUser): Promise<Reads> {
  const read = async (table: string) => {
    const { data, error } = await user.client.from(table).select("id");
    expect(error, table).toBeNull();
    return sorted(data as { id: string }[]);
  };
  return {
    requests: await read("workflow_requests"),
    actions: await read("workflow_actions"),
    assignees: await read("workflow_request_assignees"),
    definitions: await read("workflow_definitions"),
    steps: await read("workflow_steps"),
  };
}

/** What the same user reads through prisma_app with their claims. */
async function viaApp(t: TestTenant, user: TestUser): Promise<Reads> {
  const read = async (table: string) => sorted(await asApp<{ id: string }>(t, user, `SELECT id FROM public.${table}`));
  return {
    requests: await read("workflow_requests"),
    actions: await read("workflow_actions"),
    assignees: await read("workflow_request_assignees"),
    definitions: await read("workflow_definitions"),
    steps: await read("workflow_steps"),
  };
}

async function ids(sql: string, params: unknown[]): Promise<string[]> {
  return sorted((await db.query<{ id: string }>(sql, params)).rows);
}

const actionsOf = (...requests: string[]) => ids("SELECT id FROM public.workflow_actions WHERE request_id = ANY($1)", [requests]);
const assigneesOf = (...requests: string[]) => ids("SELECT id FROM public.workflow_request_assignees WHERE request_id = ANY($1)", [requests]);
const assignmentsOf = (user: TestUser) => ids("SELECT id FROM public.workflow_request_assignees WHERE user_id = $1", [user.userId]);

async function expectReads(t: TestTenant, user: TestUser, expected: Reads, label: string): Promise<void> {
  expect(await viaApi(user), `${label} (Data API)`).toEqual(expected);
  expect(await viaApp(t, user), `${label} (prisma_app)`).toEqual(expected);
}

const nothing: Reads = { requests: [], actions: [], assignees: [], definitions: [], steps: [] };

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  approverOne = await world.addMember(a.id, "employee");
  approverTwo = await world.addMember(a.id, "employee");
  contributor = await world.addMember(a.id, "employee");
  ccPerson = await world.addMember(a.id, "employee");
  delegate = await world.addMember(a.id, "employee");
  subject = await world.addMember(a.id, "employee");
  outsider = await world.addMember(a.id, "employee");

  // Two steps of named people; the first has a contributor and a CC.
  const { rows: [definition] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
     VALUES ($1, 'inbox-two', 1, 'Bandeja', 'obj-inbox-two', 'published', now()) RETURNING id`,
    [a.id],
  );
  definitionId = definition.id;
  const { rows: [first] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id)
     VALUES ($1, $2, 10, 'person', $3) RETURNING id`,
    [a.id, definitionId, approverOne.userId],
  );
  await db.query(
    `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 20, 'person', $3)`,
    [a.id, definitionId, approverTwo.userId],
  );
  await db.query(
    `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, user_id)
     VALUES ($1, $2, 'contributor', 'person', $3), ($1, $2, 'cc', 'person', $4)`,
    [a.id, first.id, contributor.userId, ccPerson.userId],
  );
  const { rows: [defB] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
     VALUES ($1, 'inbox-two', 1, 'Bandeja B', 'obj-inbox-two', 'published', now()) RETURNING id`,
    [b.id],
  );
  await db.query(
    `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3)`,
    [b.id, defB.id, b.manager.userId],
  );

  // R1: the first approver delegates, the delegate approves; it waits on the second step.
  r1 = await start(a, a.employee, "inbox-two", a.employee.userId);
  await act(a, contributor, "workflow_comment", r1, "Revisado");
  await act(a, approverOne, "workflow_delegate", r1, delegate.userId, "Vacaciones");
  await act(a, delegate, "workflow_approve", r1, null);
  // R2: about someone else, started by the employee; it waits on the first step.
  r2 = await start(a, a.employee, "inbox-two", subject.userId);
  inB = await start(b, b.employee, "inbox-two", b.employee.userId);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end()]);
  }
});

describe("workflow inbox reads (D59, PR 3)", () => {
  it("lets the initiator read both requests, their whole log and every assignment", async () => {
    await expectReads(a, a.employee, {
      requests: [r1, r2].sort(),
      actions: await actionsOf(r1, r2),
      assignees: await assigneesOf(r1, r2),
      definitions: [definitionId],
      steps: [],
    }, "initiator");
  });

  it("keeps a delegator's read, and gives the delegate and every approver theirs", async () => {
    const both = { requests: [r1, r2].sort(), actions: await actionsOf(r1, r2), assignees: await assigneesOf(r1, r2), definitions: [definitionId], steps: [] };
    const onlyR1 = { requests: [r1], actions: await actionsOf(r1), assignees: await assigneesOf(r1), definitions: [definitionId], steps: [] };
    // Delegated R1 (released row), live approver of R2.
    await expectReads(a, approverOne, both, "delegator and live approver");
    // Approved R1 for the delegator: a past approver keeps the read.
    await expectReads(a, delegate, onlyR1, "delegate");
    // Live on R1's second step; R2 has not reached it.
    await expectReads(a, approverTwo, onlyR1, "second-step approver");
    // Contributor of the first step of both.
    await expectReads(a, contributor, both, "contributor");
  });

  it("shows a CC the requests and their own assignments only, never the log", async () => {
    await expectReads(a, ccPerson, {
      requests: [r1, r2].sort(),
      actions: [],
      assignees: await assignmentsOf(ccPerson),
      definitions: [definitionId],
      steps: [],
    }, "CC");
  });

  it("shows nothing to the subject who did not start it, an administrator, someone else or another tenant", async () => {
    await expectReads(a, subject, nothing, "subject");
    await expectReads(a, a.admin, nothing, "administrator");
    await expectReads(a, outsider, nothing, "outsider");
    await expectReads(b, b.manager, { requests: [inB], actions: await actionsOf(inB), assignees: await assigneesOf(inB), definitions: await ids("SELECT definition_id AS id FROM public.workflow_requests WHERE id = $1", [inB]), steps: [] }, "tenant B approver");
    await expectReads(b, b.admin, nothing, "tenant B administrator");
  });

  it("refuses anon on every table, while postgres sees every row (the reads above are not vacuous)", async () => {
    for (const table of ["workflow_requests", "workflow_actions", "workflow_request_assignees"]) {
      const { data, error } = await world.anon.from(table).select("id");
      expect(error?.code, table).toBe("42501");
      expect(data, table).toBeNull();
    }
    expect((await db.query("SELECT count(*)::int AS n FROM public.workflow_requests WHERE id = ANY($1)", [[r1, r2, inB]])).rows[0].n).toBe(3);
    expect((await actionsOf(r1)).length).toBeGreaterThanOrEqual(4);
    expect((await assigneesOf(r1)).length).toBeGreaterThanOrEqual(5);
  });

  it("runs the helper as its owner, with claims only, for authenticated and prisma_app alone", async () => {
    const { rows } = await db.query(
      `SELECT p.prosecdef AS definer, p.provolatile AS volatility, p.proconfig AS config,
              array(SELECT r FROM unnest(ARRAY['anon','authenticated','service_role','prisma_app','worker_app','email_enqueuer']) r
                    WHERE has_function_privilege(r, p.oid, 'EXECUTE')) AS roles,
              EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0) AS public
       FROM pg_proc p WHERE p.oid = 'public.workflow_my_request_ids(boolean)'::regprocedure`,
    );
    expect(rows).toEqual([{ definer: true, volatility: "s", config: ['search_path=""'], roles: ["authenticated", "prisma_app"], public: false }]);
    // Without claims it names nothing.
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('request.jwt.claims', '{}', true)");
      expect((await app.query("SELECT * FROM public.workflow_my_request_ids(true)")).rows).toEqual([]);
    } finally {
      await app.query("ROLLBACK");
    }
  });

  it("keeps every past assignee's read once the request is closed, and still none for the others", async () => {
    await act(a, approverTwo, "workflow_reject", r1, "No procede");
    for (const user of [approverOne, delegate, approverTwo, contributor]) {
      const reads = await viaApi(user);
      expect(reads.requests, user.email).toContain(r1);
      expect(reads.actions, user.email).toEqual(expect.arrayContaining(await actionsOf(r1)));
    }
    expect((await viaApi(ccPerson)).actions).toEqual([]);
    expect((await viaApi(outsider)).requests).toEqual([]);
  });

  it("keeps the assignments and the log closed to writes", async () => {
    const { error } = await a.employee.client.from("workflow_request_assignees").update({ released_at: new Date().toISOString() }).eq("request_id", r1);
    expect(error?.code).toBe("42501");
    await expect(asApp(a, a.employee, "DELETE FROM public.workflow_request_assignees WHERE request_id = $1", [r1])).rejects.toMatchObject({ code: "42501" });
    await expect(asApp(a, a.employee, "INSERT INTO public.workflow_request_assignees (tenant_id, request_id, step_position, kind, assignee_type, user_id) VALUES ($1, $2, 10, 'approver', 'person', $3)", [a.id, r1, outsider.userId])).rejects.toMatchObject({ code: "42501" });
  });
});
