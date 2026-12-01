import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D59 (Phase 10, PR 6b): the Home's «Tomar acción» card against the local
 * database, through each person's own session client, so the inbox's RLS
 * decides. The read (listMyTakeAction) gives the approver of a request's
 * current step what waits on them, the oldest first, whatever the workflow
 * or object type, and nobody else: not the contributor, the CC, the
 * initiator, a later step's approver, nor anyone of another tenant, even
 * asking through B's session for an A approver's. The action (actFromHome)
 * approves or rejects through the engine, which refuses whoever the step is
 * not waiting on, without revalidating a path; every other action is refused
 * before it, and a spent write or read bucket answers with its message.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-take-action" }) }));
const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...args: unknown[]) => revalidatePath(...args), unstable_cache: (fn: unknown) => fn }));
// Without a session the limiter keys on the client's address (D28); a documentation address stands in for the request.
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "203.0.113.11" }) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { listMyTakeAction, actFromHome } = await import("@/app/(protected)/inbox/actions");
const { INBOX_LIMIT, TAKE_ACTION_READ, loadTakeAction } = await import("@/lib/workflows/inbox");
const { messages } = await import("@/lib/i18n/es-MX");
const { WORKFLOW_ERROR_MESSAGES } = await import("@/lib/workflows/errors");
const { formatInstant } = await import("@/lib/format/dates");
const { readTenantTimeZone } = await import("@/lib/tenant/get-tenant-time-zone");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let approver: TestUser;
let secondApprover: TestUser;
let contributor: TestUser;
let ccPerson: TestUser;
/** Started in this order, one per transaction: two of «Cambio de prueba» (two steps, an object type without a registry entry) and one of «Cambio de puesto de prueba» (`ec_job_information`, which has one). */
let first: string;
let other: string;
let third: string;
let inB: string;

function signIn(t: TestTenant, user: TestUser, client: SupabaseClient = user.client) {
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: "", tenantId: t.id, appRole: null, aal: "aal1" as const });
  session.client = client;
}

async function asApp(t: TestTenant, user: TestUser, sql: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user.authId, tenant_id: t.id, role: "authenticated" })]);
    const { rows } = await app.query(sql, params);
    await app.query("COMMIT");
    return rows;
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

/** Started by the tenant's employee; one open request per workflow and person, so a second one is about someone else. */
async function start(t: TestTenant, code: string, subject: TestUser = t.employee): Promise<string> {
  return (await asApp(t, t.employee, "SELECT public.workflow_start($1, $2, $3, NULL)::text AS id", [code, randomUUID(), subject.userId]))[0].id as string;
}

async function card(t: TestTenant, user: TestUser) {
  signIn(t, user);
  const result = await listMyTakeAction();
  if (!result.success) throw new Error(`${user.email}: ${result.error}`);
  return result.data;
}

/** The card's requests in the order shown, group after group. */
const ids = (read: { groups: { items: { id: string }[] }[] }) => read.groups.flatMap((g) => g.items.map((i) => i.id));

async function logCount(requestId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.workflow_actions WHERE request_id = $1", [requestId]);
  return rows[0].n;
}

const refused = (error: string) => ({ success: false, error: `${error} Código: req-take-action` });

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  approver = await world.addMember(a.id, "employee");
  secondApprover = await world.addMember(a.id, "employee");
  contributor = await world.addMember(a.id, "employee");
  ccPerson = await world.addMember(a.id, "employee");

  const { rows: [change] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
     VALUES ($1, 'take-change', 1, 'Cambio de prueba', 'obj_cambio', 'published', now()) RETURNING id`,
    [a.id],
  );
  const { rows: [firstStep] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3) RETURNING id`,
    [a.id, change.id, approver.userId],
  );
  await db.query(`INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 20, 'person', $3)`, [
    a.id,
    change.id,
    secondApprover.userId,
  ]);
  await db.query(
    `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, user_id)
     VALUES ($1, $2, 'contributor', 'person', $3), ($1, $2, 'cc', 'person', $4)`,
    [a.id, firstStep.id, contributor.userId, ccPerson.userId],
  );
  const { rows: [hire] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
     VALUES ($1, 'take-hire', 1, 'Cambio de puesto de prueba', 'ec_job_information', 'published', now()) RETURNING id`,
    [a.id],
  );
  await db.query(`INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3)`, [
    a.id,
    hire.id,
    approver.userId,
  ]);
  first = await start(a, "take-change");
  other = await start(a, "take-hire");
  third = await start(a, "take-change", a.manager);
  // Distinct moments, the start order, whatever the clock's resolution.
  await db.query(
    `UPDATE public.workflow_request_assignees SET created_at = now() - make_interval(mins => CASE request_id WHEN $1::uuid THEN 30 WHEN $2::uuid THEN 20 ELSE 10 END)
     WHERE request_id IN ($1::uuid, $2::uuid, $3::uuid)`,
    [first, other, third],
  );

  // Tenant B has its own request, approved by its manager.
  const { rows: [inBDefinition] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
     VALUES ($1, 'take-change', 1, 'Cambio de B', 'obj_cambio', 'published', now()) RETURNING id`,
    [b.id],
  );
  await db.query(`INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3)`, [
    b.id,
    inBDefinition.id,
    b.manager.userId,
  ]);
  inB = await start(b, "take-change");
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end(), prisma.$disconnect()]);
  }
});

describe("the Home's «Tomar acción» read (D59, PR 6b)", () => {
  it("gives the current step's approver what waits on them, the oldest first, from any workflow and object type", async () => {
    const { timeZone } = await readTenantTimeZone(a.id);
    const { rows } = await db.query<{ request_id: string; created_at: Date }>(
      "SELECT request_id, created_at FROM public.workflow_request_assignees WHERE user_id = $1 AND kind = 'approver'",
      [approver.userId],
    );
    const received = new Map(rows.map((r) => [r.request_id, formatInstant(r.created_at, timeZone)]));
    const nameOf = async (user: TestUser) =>
      (await db.query<{ name: string }>("SELECT first_name || ' ' || last_name AS name FROM public.users WHERE id = $1", [user.userId])).rows[0].name;
    const employee = await nameOf(a.employee);
    const item = (id: string, title: string, subjectName = employee) => ({
      id,
      title,
      subjectName,
      initiatorName: employee,
      step: 1,
      receivedAt: received.get(id),
    });
    // One group per object type, in the order of each type's oldest request; a type without a registry entry shows its workflow's name.
    expect(await card(a, approver)).toEqual({
      groups: [
        {
          type: "obj_cambio",
          label: "Cambio de prueba",
          module: null,
          count: 2,
          items: [item(first, "Cambio de prueba"), item(third, "Cambio de prueba", await nameOf(a.manager))],
        },
        { type: "ec_job_information", label: "Cambios de puesto", module: "Empleados", count: 1, items: [item(other, "Cambio de puesto de prueba")] },
      ],
      total: 3,
      truncated: false,
    });
  });

  it("gives nothing to whoever the step does not wait on: contributor, CC, initiator, a later step's approver, B's people", async () => {
    const empty = { groups: [], total: 0, truncated: false };
    expect(await card(a, contributor)).toEqual(empty);
    expect(await card(a, ccPerson)).toEqual(empty);
    expect(await card(a, a.employee)).toEqual(empty);
    expect(await card(a, secondApprover)).toEqual(empty);
    expect(await card(a, a.admin)).toEqual(empty);
    expect(ids(await card(b, b.manager))).toEqual([inB]);
    expect(await card(b, b.employee)).toEqual(empty);
  });

  it("past INBOX_LIMIT live assignments it counts the oldest INBOX_LIMIT, says the total is a floor and sends the oldest TAKE_ACTION_READ", async () => {
    // Its own tenant: INBOX_LIMIT + 1 requests, each of its own workflow and object type, waiting on one approver.
    const c = await world.createTenant();
    const busy = await world.addMember(c.id, "employee");
    await db.query(
      `WITH defs AS (
         INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
         SELECT $1, 'cap-' || g, 1, 'Tope ' || lpad(g::text, 3, '0'), 'obj_cap_' || g, 'published', now() FROM generate_series(1, $4::int) g
         RETURNING id, object_type, code
       ), reqs AS (
         INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id, current_step_position)
         SELECT $1, id, object_type, gen_random_uuid(), $2, $2, 10 FROM defs
         RETURNING id, definition_id
       )
       INSERT INTO public.workflow_request_assignees (tenant_id, request_id, step_position, kind, assignee_type, user_id, created_at)
       SELECT $1, reqs.id, 10, 'approver', 'person', $3, now() - make_interval(mins => $4::int - substr(defs.code, 5)::int)
       FROM reqs JOIN defs ON defs.id = reqs.definition_id`,
      [c.id, c.employee.userId, busy.userId, INBOX_LIMIT + 1],
    );
    const read = await card(c, busy);
    expect(read.total).toBe(INBOX_LIMIT);
    expect(read.truncated).toBe(true);
    // One group per type, the oldest first; the one past INBOX_LIMIT is left out.
    expect(read.groups.map((g) => g.label)).toEqual(Array.from({ length: INBOX_LIMIT }, (_, n) => `Tope ${String(n + 1).padStart(3, "0")}`));
    expect(new Set(read.groups.map((g) => g.count))).toEqual(new Set([1]));
    expect(new Set(read.groups.flatMap((g) => g.items.map((i) => i.step)))).toEqual(new Set([1]));
  });

  it("reads in full the oldest TAKE_ACTION_READ of a type and counts them all", async () => {
    // Its own tenant: TAKE_ACTION_READ + 2 requests of one type, each about another person (one open request per person and type).
    const d = await world.createTenant();
    const busy = await world.addMember(d.id, "employee");
    const subjects = await Promise.all(Array.from({ length: TAKE_ACTION_READ + 2 }, () => world.addMember(d.id, "employee")));
    const { rows: [definition] } = await db.query<{ id: string }>(
      `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
       VALUES ($1, 'many', 1, 'Muchas', 'obj_many', 'published', now()) RETURNING id`,
      [d.id],
    );
    await db.query(
      `WITH reqs AS (
         INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id, current_step_position)
         SELECT $1, $2, 'obj_many', gen_random_uuid(), $3, s, 10 FROM unnest($4::uuid[]) s
         RETURNING id
       )
       INSERT INTO public.workflow_request_assignees (tenant_id, request_id, step_position, kind, assignee_type, user_id)
       SELECT $1, id, 10, 'approver', 'person', $5 FROM reqs`,
      [d.id, definition.id, d.employee.userId, subjects.map((u) => u.userId), busy.userId],
    );
    const read = await card(d, busy);
    expect(read.total).toBe(TAKE_ACTION_READ + 2);
    expect(read.groups).toHaveLength(1);
    expect(read.groups[0]).toMatchObject({ type: "obj_many", label: "Muchas", module: null, count: TAKE_ACTION_READ + 2 });
    expect(read.groups[0].items).toHaveLength(TAKE_ACTION_READ);
  });

  it("through B's session, RLS hides A's requests even when the read asks for an A approver's", async () => {
    signIn(b, b.manager);
    expect(await loadTakeAction(approver.userId)).toEqual({ data: { rows: [], counts: new Map(), total: 0, truncated: false }, failure: null });
  });

  it("without a session it reads nothing and says so", async () => {
    mockGetClaims.mockResolvedValue(null);
    session.client = world.anon;
    expect(await listMyTakeAction()).toEqual({ success: false, error: messages.workflowErrors.noSession });
  });

  it("a read the database refuses is the card's error with the request id, never an empty card", async () => {
    // Claims of a real user, but a client the database knows nothing of: the employee row cannot be read.
    signIn(a, approver, world.anon);
    const result = await listMyTakeAction();
    expect(result.success).toBe(false);
    expect(result.success ? "" : result.error).toMatch(/Código: req-take-action$/);
  });

  it("spends one read token per call: with a bucket of one, the second read answers with the limiter's message", async () => {
    await db.query(
      "INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'api', 1, 3600) ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 1, window_seconds = 3600",
      [a.id],
    );
    try {
      signIn(a, await world.addMember(a.id, "employee"));
      expect((await listMyTakeAction()).success).toBe(true);
      const second = await listMyTakeAction();
      expect(second.success ? "" : second.error).toMatch(/^Demasiados intentos/);
    } finally {
      await db.query("DELETE FROM public.tenant_rate_limits WHERE tenant_id = $1 AND action = 'api'", [a.id]);
    }
  });
});

describe("the Home's «Tomar acción» actions (D59, PR 6b)", () => {
  it("only approve and reject: every other action is refused before the engine, and nothing is written", async () => {
    signIn(a, approver);
    const before = await logCount(third);
    for (const action of ["send_back", "comment", "delegate", "resubmit", "cancel", "approve ", "", null, 1]) {
      expect(await actFromHome(action, { requestId: third, comment: "x" })).toEqual({ success: false, error: messages.workflowErrors.invalidInput });
    }
    // The engine's own rule for the comment: trimmed, never empty.
    expect(await actFromHome("approve", { requestId: third, comment: "   " })).toEqual({ success: false, error: messages.workflowErrors.invalidInput });
    expect(await actFromHome("approve", { requestId: "not-an-id" })).toEqual({ success: false, error: messages.workflowErrors.invalidInput });
    expect(await logCount(third)).toBe(before);
  });

  it("the contributor, the CC, the initiator and a later step's approver cannot act; B's manager does not find it", async () => {
    const before = await logCount(third);
    for (const [user, action] of [
      [contributor, "approve"],
      [ccPerson, "approve"],
      [ccPerson, "reject"],
      [a.employee, "approve"],
      [secondApprover, "reject"],
    ] as const) {
      signIn(a, user);
      expect(await actFromHome(action, { requestId: third })).toEqual(refused(WORKFLOW_ERROR_MESSAGES["workflow.not_your_step"]));
    }
    signIn(b, b.manager);
    expect(await actFromHome("approve", { requestId: third })).toEqual(refused(WORKFLOW_ERROR_MESSAGES["workflow.not_found"]));
    expect(await logCount(third)).toBe(before);
  });

  it("the approver approves without revalidating a path: the request moves on, and leaves their card for the next step's", async () => {
    revalidatePath.mockClear();
    signIn(a, approver);
    expect(await actFromHome("approve", { requestId: first, comment: "  Todo en orden  " })).toEqual({ success: true, data: { status: "pending" } });
    expect(revalidatePath).not.toHaveBeenCalled();
    const { rows } = await db.query("SELECT action, comment FROM public.workflow_actions WHERE request_id = $1 AND action = 'approve'", [first]);
    expect(rows).toEqual([{ action: "approve", comment: "Todo en orden" }]);
    expect(ids(await card(a, approver))).toEqual([other, third]);
    const next = await card(a, secondApprover);
    expect(next.groups.flatMap((g) => g.items.map((i) => [i.id, i.step]))).toEqual([[first, 2]]);
    expect(next.total).toBe(1);
  });

  it("the approver rejects, with or without a comment, and the request leaves the card", async () => {
    revalidatePath.mockClear();
    signIn(a, approver);
    expect(await actFromHome("reject", { requestId: other })).toEqual({ success: true, data: { status: "rejected" } });
    expect(revalidatePath).not.toHaveBeenCalled();
    expect(ids(await card(a, approver))).toEqual([third]);
    // Acting again on it: the engine answers with its own message and the request id.
    signIn(a, approver);
    expect(await actFromHome("approve", { requestId: other })).toEqual(refused(WORKFLOW_ERROR_MESSAGES["workflow.invalid_state"]));
  });

  it("spends one write token per call: with a bucket of one, the second call answers with the limiter's message", async () => {
    await db.query(
      "INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 1, 3600) ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 1, window_seconds = 3600",
      [a.id],
    );
    try {
      // A person who has not spent any token yet: the bucket is per person. The first call reaches the engine, which refuses it.
      signIn(a, await world.addMember(a.id, "employee"));
      expect(await actFromHome("approve", { requestId: third })).toEqual(refused(WORKFLOW_ERROR_MESSAGES["workflow.not_your_step"]));
      const second = await actFromHome("approve", { requestId: third });
      expect(second.success ? "" : second.error).toMatch(/^Demasiados intentos/);
    } finally {
      await db.query("DELETE FROM public.tenant_rate_limits WHERE tenant_id = $1 AND action = 'write'", [a.id]);
    }
  });
});
