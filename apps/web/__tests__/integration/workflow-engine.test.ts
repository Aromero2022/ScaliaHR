import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D59 (Phase 10, PR 2): the workflow engine against the local database.
 * The functions run as prisma_app with the session's claims, as
 * lib/workflows/engine.ts calls them: a full flow per approver type, every
 * action, tenant isolation, an actor who is not on the step (a contributor,
 * a CC, an earlier step's approver, someone else), the initiator never an
 * approver, no request without an approver, the log's and the outbox's rows
 * written in the same transaction, the log's integrity, the privileges of
 * every function, ARCO, and the web layer (zod, the rate limiter, the
 * controlled errors with the request id).
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;
// The worker's connection string comes from the environment: only ever a local database.
const workerDbUrl = process.env.WORKER_TEST_DB_URL ?? "";
if (!["127.0.0.1", "localhost"].includes(new URL(workerDbUrl).hostname)) {
  throw new Error("WORKER_TEST_DB_URL must point at the local database (supabase start)");
}

const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({
  getClaims: (...args: unknown[]) => mockGetClaims(...args),
}));
vi.mock("@/lib/log/request-context", () => ({
  requestContext: async () => ({ requestId: "req-d59-test" }),
}));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { startWorkflow, actOnWorkflow } = await import("@/lib/workflows/engine");
const { prisma } = await import("@/lib/db/tenant-client");
const { messages } = await import("@/lib/i18n/es-MX");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const app2 = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app2.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let director: TestUser;
let hr: TestUser;
let contributor: TestUser;
let ccPerson: TestUser;
let groupOne: TestUser;
let groupTwo: TestUser;
let approver: TestUser;
let delegate: TestUser;
let inactive: TestUser;
let outsider: TestUser;
let groupId: string;
let hrRoleId: string;

/** Calls an engine function as prisma_app for the user (the claims of a session in tenant t), and commits. */
async function as<T = Record<string, unknown>>(
  t: TestTenant,
  user: TestUser,
  sql: string,
  params: unknown[] = [],
  client: pg.Client = app,
): Promise<T[]> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: user.authId, tenant_id: t.id, role: "authenticated" }),
    ]);
    const { rows } = await client.query(sql, params);
    await client.query("COMMIT");
    return rows as T[];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function start(t: TestTenant, user: TestUser, code: string, subject: string, comment: string | null = null): Promise<string> {
  const [row] = await as<{ id: string }>(t, user, "SELECT public.workflow_start($1, $2, $3, $4) AS id", [code, randomUUID(), subject, comment]);
  return row.id;
}

async function act(t: TestTenant, user: TestUser, fn: string, requestId: string, ...rest: unknown[]): Promise<string> {
  const args = [requestId, ...rest];
  const placeholders = args.map((_, i) => `$${i + 1}`).join(", ");
  const [row] = await as<{ status: string }>(t, user, `SELECT public.${fn}(${placeholders})::text AS status`, args);
  return row.status;
}

async function engineRejects(run: Promise<unknown>, code: string): Promise<void> {
  await expect(run).rejects.toMatchObject({ code: "P0001", message: code });
}

async function request(id: string) {
  const { rows } = await db.query(
    "SELECT status::text, current_step_position, completed_at, updated_at, created_at FROM public.workflow_requests WHERE id = $1",
    [id],
  );
  return rows[0] as { status: string; current_step_position: number; completed_at: Date | null; updated_at: Date; created_at: Date };
}

async function liveAssignees(id: string): Promise<{ user_id: string; kind: string; step_position: number; delegated_from_user_id: string | null }[]> {
  const { rows } = await db.query(
    `SELECT user_id, kind::text, step_position, delegated_from_user_id FROM public.workflow_request_assignees
     WHERE request_id = $1 AND released_at IS NULL ORDER BY kind, user_id`,
    [id],
  );
  return rows;
}

async function log(id: string): Promise<{ action: string; actor_user_id: string; step_position: number; assigned: boolean; delegate_to_user_id: string | null }[]> {
  const { rows } = await db.query(
    `SELECT action::text, actor_user_id, step_position, assignee_id IS NOT NULL AS assigned, delegate_to_user_id
     FROM public.workflow_actions WHERE request_id = $1 ORDER BY created_at, id`,
    [id],
  );
  return rows;
}

// The email rows: since PR 4 every notice is also written for push, which "notices (D59, PR 4)" checks.
async function outbox(id: string): Promise<{ recipient_user_id: string; event_type: string; channel: string; status: string }[]> {
  const { rows } = await db.query(
    `SELECT recipient_user_id, event_type, channel::text, status::text FROM public.notification_outbox
     WHERE workflow_request_id = $1 AND channel = 'email' ORDER BY created_at, event_type, recipient_user_id`,
    [id],
  );
  return rows;
}

/** A published definition; each code changes its own object type, so the one-open rule applies per code. */
async function definition(t: TestTenant, code: string, steps: { type: string; role?: string; group?: string; user?: string }[]): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
     VALUES ($1, $2, 1, $2, 'obj-' || $2, 'published', now()) RETURNING id`,
    [t.id, code],
  );
  for (const [i, step] of steps.entries()) {
    await db.query(
      `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id, group_id, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [t.id, rows[0].id, (i + 1) * 10, step.type, step.role ?? null, step.group ?? null, step.user ?? null],
    );
  }
  return rows[0].id;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  director = await world.addMember(a.id, "employee");
  hr = await world.addMember(a.id, "employee");
  contributor = await world.addMember(a.id, "employee");
  ccPerson = await world.addMember(a.id, "employee");
  groupOne = await world.addMember(a.id, "employee");
  groupTwo = await world.addMember(a.id, "employee");
  approver = await world.addMember(a.id, "employee");
  delegate = await world.addMember(a.id, "employee");
  inactive = await world.addMember(a.id, "employee");
  outsider = await world.addMember(a.id, "employee");
  await db.query("UPDATE public.users SET status = 'INACTIVE' WHERE id = $1", [inactive.userId]);

  // The manager reports to the director: "jefe del jefe" of the employee.
  await db.query("UPDATE public.ec_job_information SET manager_id = $1 WHERE user_id = $2 AND end_date IS NULL", [director.userId, a.manager.userId]);

  // An RBP role over everyone, held by hr; a group of two.
  hrRoleId = randomUUID();
  const hrGroupId = randomUUID();
  groupId = randomUUID();
  await db.query("INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, 'Workflow HR', false)", [hrRoleId, a.id]);
  await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $3, 'Workflow HR'), ($2, $3, 'Aprobadores')", [hrGroupId, groupId, a.id]);
  await db.query("INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'all')", [a.id, hrRoleId, hrGroupId]);
  await db.query(
    "INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3), ($1, $4, $5), ($1, $4, $6)",
    [a.id, hrGroupId, hr.userId, groupId, groupOne.userId, groupTwo.userId],
  );

  const managers = await definition(a, "managers", [{ type: "direct_manager" }, { type: "second_manager" }]);
  const { rows: [firstStep] } = await db.query<{ id: string }>(
    "SELECT id FROM public.workflow_steps WHERE definition_id = $1 AND position = 10",
    [managers],
  );
  await db.query(
    `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, user_id)
     VALUES ($1, $2, 'contributor', 'person', $3), ($1, $2, 'cc', 'person', $4)`,
    [a.id, firstStep.id, contributor.userId, ccPerson.userId],
  );
  await definition(a, "hr-role", [{ type: "rbp_role", role: hrRoleId }]);
  await definition(a, "manager-role", [{ type: "rbp_role", role: a.managerRoleId }]);
  await definition(a, "group", [{ type: "dynamic_group", group: groupId }]);
  await definition(a, "person", [{ type: "person", user: approver.userId }]);
  await definition(a, "inactive-person", [{ type: "person", user: inactive.userId }]);
  await definition(a, "no-steps", []);
  // The second step names someone who cannot act: an approval can never reach it.
  await definition(a, "dead-end", [{ type: "person", user: approver.userId }, { type: "person", user: inactive.userId }]);
  // The same code in tenant B: another workflow.
  await definition(b, "person", [{ type: "person", user: b.manager.userId }]);
  // PR 4: the step's approver is also named its contributor.
  const both = await definition(a, "approver-and-contributor", [{ type: "person", user: groupOne.userId }]);
  await db.query(
    `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, user_id)
     SELECT $1, s.id, 'contributor', 'person', $2 FROM public.workflow_steps s WHERE s.definition_id = $3`,
    [a.id, groupOne.userId, both],
  );
});

// A test that fails half-way must not leave an open request that blocks the next ones.
afterEach(async () => {
  await db.query(
    "UPDATE public.workflow_requests SET status = 'cancelled', completed_at = now() WHERE tenant_id = ANY($1) AND status IN ('pending', 'sent_back')",
    [[a.id, b.id]],
  );
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end(), app2.end(), prisma.$disconnect()]);
  }
});

describe("workflow engine: catalog (D59)", () => {
  const ENGINE = ["workflow_start", "workflow_approve", "workflow_reject", "workflow_send_back", "workflow_comment",
    "workflow_delegate", "workflow_resubmit", "workflow_cancel"];
  const WORKER = ["notification_outbox_claim", "notification_delivery", "notification_outbox_mark"];
  const HELPERS = ["workflow_session", "workflow_user_can_act", "workflow_current_manager", "workflow_resolve_assignees",
    "workflow_notify", "workflow_release", "workflow_enter_step", "workflow_next_position", "workflow_my_assignment",
    "workflow_lock_request", "workflow_log", "workflow_notify_approvers"];
  const ROLES = ["anon", "authenticated", "service_role", "prisma_app", "worker_app", "email_enqueuer", "authenticator"];

  async function executors(fn: string): Promise<{ definer: boolean; config: string[] | null; roles: string[]; public: boolean }> {
    const { rows } = await db.query(
      `SELECT p.prosecdef AS definer, p.proconfig AS config,
              array(SELECT r FROM unnest($2::text[]) r WHERE has_function_privilege(r, p.oid, 'EXECUTE')) AS roles,
              EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE') AS public
       FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = $1`,
      [fn, ROLES],
    );
    expect(rows, fn).toHaveLength(1);
    return rows[0];
  }

  it("runs the engine's functions as their owner, with an empty search_path, for prisma_app only", async () => {
    for (const fn of ENGINE) {
      expect(await executors(fn), fn).toEqual({ definer: true, config: ['search_path=""'], roles: ["prisma_app"], public: false });
    }
  });

  it("lets only worker_app run the relay's functions", async () => {
    for (const fn of WORKER) {
      expect(await executors(fn), fn).toEqual({ definer: true, config: ['search_path=""'], roles: ["worker_app"], public: false });
    }
  });

  it("lets no role of the app run the internal helpers or the updated_at trigger function", async () => {
    for (const fn of [...HELPERS, "set_updated_at"]) {
      const found = await executors(fn);
      expect({ roles: found.roles, public: found.public, config: found.config }, fn).toEqual({ roles: [], public: false, config: ['search_path=""'] });
    }
    expect((await executors("set_updated_at")).definer).toBe(false);
  });

  it("declares notification.deliver with retries, backoff and the dead letter queue", async () => {
    const { rows } = await db.query(
      "SELECT policy, retry_limit, retry_delay, retry_backoff, dead_letter, deletion_seconds, partition FROM pgboss.queue WHERE name = 'notification.deliver'",
    );
    expect(rows).toEqual([{ policy: "standard", retry_limit: 5, retry_delay: 30, retry_backoff: true, dead_letter: "system.dead_letter", deletion_seconds: 86400, partition: false }]);
  });
});

describe("workflow engine: one flow per approver type (D59)", () => {
  it("direct manager, then the manager's manager, with a contributor and a CC on the first step", async () => {
    const id = await start(a, a.employee, "managers", a.employee.userId, "Cambio de domicilio");
    expect(await request(id)).toMatchObject({ status: "pending", current_step_position: 10, completed_at: null });
    expect((await liveAssignees(id)).map((x) => `${x.kind}:${x.user_id}:${x.step_position}`).sort()).toEqual(
      [`approver:${a.manager.userId}:10`, `contributor:${contributor.userId}:10`, `cc:${ccPerson.userId}:10`].sort(),
    );
    expect(await outbox(id)).toEqual(
      expect.arrayContaining([
        { recipient_user_id: a.manager.userId, event_type: "workflow.assigned", channel: "email", status: "pending" },
        { recipient_user_id: contributor.userId, event_type: "workflow.contributor", channel: "email", status: "pending" },
      ]),
    );
    expect(await outbox(id)).toHaveLength(2);

    const before = await request(id);
    expect(await act(a, a.manager, "workflow_approve", id, null)).toBe("pending");
    const after = await request(id);
    expect(after.current_step_position).toBe(20);
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
    expect(await liveAssignees(id)).toEqual([{ user_id: director.userId, kind: "approver", step_position: 20, delegated_from_user_id: null }]);

    expect(await act(a, director, "workflow_approve", id, "De acuerdo")).toBe("approved");
    expect(await request(id)).toMatchObject({ status: "approved", current_step_position: 20 });
    expect((await request(id)).completed_at).not.toBeNull();
    expect(await liveAssignees(id)).toEqual([]);
    expect(await log(id)).toEqual([
      { action: "submit", actor_user_id: a.employee.userId, step_position: 10, assigned: false, delegate_to_user_id: null },
      { action: "approve", actor_user_id: a.manager.userId, step_position: 10, assigned: true, delegate_to_user_id: null },
      { action: "approve", actor_user_id: director.userId, step_position: 20, assigned: true, delegate_to_user_id: null },
    ]);
    const events = (await outbox(id)).map((o) => `${o.event_type}:${o.recipient_user_id}`).sort();
    expect(events).toEqual(
      [
        `workflow.assigned:${a.manager.userId}`,
        `workflow.contributor:${contributor.userId}`,
        `workflow.cc:${ccPerson.userId}`,
        `workflow.assigned:${director.userId}`,
        `workflow.approved:${a.employee.userId}`,
      ].sort(),
    );
  });

  it("an RBP role: the holders whose grant covers the subject, and only them", async () => {
    const id = await start(a, a.employee, "hr-role", a.employee.userId);
    expect((await liveAssignees(id)).map((x) => x.user_id)).toEqual([hr.userId]);
    expect(await act(a, hr, "workflow_approve", id, null)).toBe("approved");

    // The Manager role is granted over direct reports: it covers the employee for the manager...
    const forReport = await start(a, a.employee, "manager-role", a.employee.userId);
    expect((await liveAssignees(forReport)).map((x) => x.user_id)).toEqual([a.manager.userId]);
    await act(a, a.employee, "workflow_cancel", forReport, null);
    // ...and nobody for the admin, who is no one's report: no request is left behind.
    await engineRejects(start(a, a.admin, "manager-role", a.admin.userId), "workflow.no_assignee");
  });

  it("a dynamic group: any one member acts; send back, resubmit from the first step, reject", async () => {
    const id = await start(a, a.employee, "group", a.employee.userId);
    expect((await liveAssignees(id)).map((x) => x.user_id).sort()).toEqual([groupOne.userId, groupTwo.userId].sort());
    expect(await act(a, groupOne, "workflow_send_back", id, "Falta el comprobante")).toBe("sent_back");
    expect(await request(id)).toMatchObject({ status: "sent_back", completed_at: null });
    expect(await liveAssignees(id)).toEqual([]);
    await engineRejects(act(a, groupTwo, "workflow_approve", id, null), "workflow.invalid_state");

    expect(await act(a, a.employee, "workflow_resubmit", id, "Ya va el comprobante")).toBe("pending");
    expect(await request(id)).toMatchObject({ status: "pending", current_step_position: 10 });
    expect((await liveAssignees(id)).map((x) => x.user_id).sort()).toEqual([groupOne.userId, groupTwo.userId].sort());
    expect(await act(a, groupTwo, "workflow_reject", id, "No procede")).toBe("rejected");
    expect((await request(id)).completed_at).not.toBeNull();
    expect((await log(id)).map((x) => x.action)).toEqual(["submit", "send_back", "submit", "reject"]);
    const toInitiator = (await outbox(id)).filter((o) => o.recipient_user_id === a.employee.userId).map((o) => o.event_type).sort();
    expect(toInitiator).toEqual(["workflow.rejected", "workflow.sent_back"]);
  });

  it("a person, who delegates: the delegate takes that share and approves", async () => {
    const id = await start(a, a.employee, "person", a.employee.userId);
    expect(await act(a, approver, "workflow_delegate", id, delegate.userId, "Estoy de vacaciones")).toBe("pending");
    expect(await liveAssignees(id)).toEqual([{ user_id: delegate.userId, kind: "approver", step_position: 10, delegated_from_user_id: approver.userId }]);
    await engineRejects(act(a, approver, "workflow_approve", id, null), "workflow.not_your_step");
    expect(await act(a, delegate, "workflow_approve", id, null)).toBe("approved");
    expect(await log(id)).toEqual([
      { action: "submit", actor_user_id: a.employee.userId, step_position: 10, assigned: false, delegate_to_user_id: null },
      { action: "delegate", actor_user_id: approver.userId, step_position: 10, assigned: true, delegate_to_user_id: delegate.userId },
      { action: "approve", actor_user_id: delegate.userId, step_position: 10, assigned: true, delegate_to_user_id: null },
    ]);
    expect((await outbox(id)).filter((o) => o.recipient_user_id === delegate.userId).map((o) => o.event_type)).toEqual(["workflow.assigned"]);
  });
});

describe("workflow engine: actions and who may take them (D59)", () => {
  it("refuses delegating to the actor, the subject, the initiator, an inactive person or someone of another tenant", async () => {
    const id = await start(a, a.manager, "person", a.employee.userId);
    for (const target of [approver.userId, a.employee.userId, a.manager.userId, inactive.userId, b.employee.userId]) {
      await engineRejects(act(a, approver, "workflow_delegate", id, target, null), "workflow.invalid_delegate");
    }
    expect((await log(id)).map((x) => x.action)).toEqual(["submit"]);
    await act(a, a.manager, "workflow_cancel", id, null);
  });

  it("comments: the initiator and the step's approvers and contributors, never someone else, never empty", async () => {
    const id = await start(a, a.employee, "managers", a.employee.userId);
    await act(a, a.employee, "workflow_comment", id, "Adjunto el comprobante");
    await act(a, contributor, "workflow_comment", id, "Revisado");
    await act(a, a.manager, "workflow_comment", id, "Lo veo hoy");
    await engineRejects(act(a, outsider, "workflow_comment", id, "Hola"), "workflow.not_your_step");
    await engineRejects(act(a, ccPerson, "workflow_comment", id, "Hola"), "workflow.not_your_step");
    await engineRejects(act(a, a.employee, "workflow_comment", id, "   "), "workflow.comment_required");
    expect((await log(id)).map((x) => `${x.action}:${x.assigned}`)).toEqual(["submit:false", "comment:false", "comment:true", "comment:true"]);
    const commented = (await outbox(id)).filter((o) => o.event_type === "workflow.commented").map((o) => o.recipient_user_id);
    expect(commented).toEqual([a.employee.userId, a.employee.userId]);
    await act(a, a.employee, "workflow_cancel", id, null);
  });

  it("cancel: only the initiator, only while open; the approvers are told", async () => {
    const id = await start(a, a.employee, "group", a.employee.userId);
    await engineRejects(act(a, groupOne, "workflow_cancel", id, null), "workflow.not_initiator");
    expect(await act(a, a.employee, "workflow_cancel", id, "Ya no aplica")).toBe("cancelled");
    expect((await request(id)).completed_at).not.toBeNull();
    expect((await outbox(id)).filter((o) => o.event_type === "workflow.cancelled").map((o) => o.recipient_user_id).sort())
      .toEqual([groupOne.userId, groupTwo.userId].sort());
    await engineRejects(act(a, a.employee, "workflow_cancel", id, null), "workflow.invalid_state");
    await engineRejects(act(a, a.employee, "workflow_resubmit", id, null), "workflow.invalid_state");
  });

  it("an actor who is not on the step is refused, and nothing is written", async () => {
    const id = await start(a, a.employee, "person", a.employee.userId);
    const actions = (await log(id)).length;
    const notices = (await outbox(id)).length;
    for (const [user, fn] of [[outsider, "workflow_approve"], [a.employee, "workflow_approve"], [a.manager, "workflow_reject"], [groupOne, "workflow_send_back"]] as const) {
      await engineRejects(act(a, user, fn, id, null), "workflow.not_your_step");
    }
    await engineRejects(act(a, approver, "workflow_resubmit", id, null), "workflow.not_initiator");
    await engineRejects(act(a, outsider, "workflow_delegate", id, delegate.userId, null), "workflow.not_your_step");
    expect((await log(id)).length).toBe(actions);
    expect((await outbox(id)).length).toBe(notices);
    expect(await request(id)).toMatchObject({ status: "pending" });
    await act(a, a.employee, "workflow_cancel", id, null);
  });

  it("two approvers of one step at the same time: one acts, the other is refused", async () => {
    const id = await start(a, a.employee, "group", a.employee.userId);
    const { rows: [{ pid }] } = await app2.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await app.query("BEGIN");
    let committed = false;
    let second: Promise<string> | undefined;
    try {
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: groupOne.authId, tenant_id: a.id, role: "authenticated" })]);
      await app.query("SELECT public.workflow_approve($1, NULL)", [id]);
      // The second approver's call, on another connection, waits on the request's row lock.
      second = as(a, groupTwo, "SELECT public.workflow_approve($1, NULL)", [id], app2).then(
        () => "approved",
        (error: { message: string }) => error.message,
      );
      for (let waited = 0; ; waited += 25) {
        const { rows } = await db.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1", [pid]);
        if (rows[0]?.wait_event_type === "Lock") break;
        if (waited > 5_000) throw new Error("the second approval never waited on the lock");
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await app.query("COMMIT");
      committed = true;
    } finally {
      if (!committed) await app.query("ROLLBACK");
    }
    // Once the first commits, the second finds the request closed.
    expect(await second).toBe("workflow.invalid_state");
    expect((await log(id)).map((x) => x.action)).toEqual(["submit", "approve"]);
  });

  it("never leaves a request without an approver, a published version or steps", async () => {
    const before = await db.query("SELECT count(*)::int AS n FROM public.workflow_requests WHERE tenant_id = $1", [a.id]);
    await engineRejects(start(a, a.employee, "inactive-person", a.employee.userId), "workflow.no_assignee");
    // The subject is never their own approver.
    await engineRejects(start(a, a.employee, "person", approver.userId), "workflow.no_assignee");
    await engineRejects(start(a, a.employee, "no-steps", a.employee.userId), "workflow.no_steps");
    await engineRejects(start(a, a.employee, "missing", a.employee.userId), "workflow.no_published_version");
    const after = await db.query("SELECT count(*)::int AS n FROM public.workflow_requests WHERE tenant_id = $1", [a.id]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it("opens one request per change and one open request per person and type", async () => {
    const objectId = randomUUID();
    const [first] = await as<{ id: string }>(a, a.employee, "SELECT public.workflow_start('person', $1, $2, NULL) AS id", [objectId, a.employee.userId]);
    await engineRejects(as(a, a.employee, "SELECT public.workflow_start('person', $1, $2, NULL)", [objectId, a.employee.userId]), "workflow.already_started");
    // Another change of the same type for the same person, while the first is open.
    await engineRejects(start(a, a.employee, "person", a.employee.userId), "workflow.already_open");
    // Another type is another request.
    const other = await start(a, a.employee, "group", a.employee.userId);
    await act(a, a.employee, "workflow_cancel", other, null);
    await act(a, a.employee, "workflow_cancel", first.id, null);
  });

  it("a contributor or a CC never decides; an approver whose step ended no longer acts", async () => {
    const id = await start(a, a.employee, "managers", a.employee.userId);
    for (const user of [contributor, ccPerson]) {
      for (const fn of ["workflow_approve", "workflow_reject", "workflow_send_back"]) {
        await engineRejects(act(a, user, fn, id, null), "workflow.not_your_step");
      }
      await engineRejects(act(a, user, "workflow_delegate", id, delegate.userId, null), "workflow.not_your_step");
    }
    expect(await act(a, a.manager, "workflow_approve", id, null)).toBe("pending");
    for (const fn of ["workflow_approve", "workflow_reject", "workflow_send_back"]) {
      await engineRejects(act(a, a.manager, fn, id, null), "workflow.not_your_step");
    }
    // The first step's contributor is not on the second step.
    await engineRejects(act(a, contributor, "workflow_comment", id, "Tarde"), "workflow.not_your_step");
    expect((await log(id)).map((x) => x.action)).toEqual(["submit", "approve"]);
    await act(a, a.employee, "workflow_cancel", id, null);
  });

  it("the initiator is never an approver, even when the step names them", async () => {
    const before = await db.query("SELECT count(*)::int AS n FROM public.workflow_requests WHERE tenant_id = $1", [a.id]);
    // The manager starts a change about the employee: the first step would be the manager.
    await engineRejects(start(a, a.manager, "managers", a.employee.userId), "workflow.no_assignee");
    // The approver of "person" starts a change about someone else.
    await engineRejects(start(a, approver, "person", a.employee.userId), "workflow.no_assignee");
    const after = await db.query("SELECT count(*)::int AS n FROM public.workflow_requests WHERE tenant_id = $1", [a.id]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
    // In a group, the initiator is left out and the other member takes the step.
    const id = await start(a, groupOne, "group", a.employee.userId);
    expect((await liveAssignees(id)).map((x) => x.user_id)).toEqual([groupTwo.userId]);
    await act(a, groupOne, "workflow_cancel", id, null);
  });

  it("delegation and resubmission: only the step's approver, never to another approver of it, only the initiator", async () => {
    const id = await start(a, a.employee, "group", a.employee.userId);
    await engineRejects(act(a, outsider, "workflow_delegate", id, delegate.userId, null), "workflow.not_your_step");
    await engineRejects(act(a, groupOne, "workflow_delegate", id, groupTwo.userId, null), "workflow.invalid_delegate");
    expect(await act(a, groupOne, "workflow_send_back", id, null)).toBe("sent_back");
    await engineRejects(act(a, groupOne, "workflow_resubmit", id, null), "workflow.not_initiator");
    await engineRejects(act(a, groupOne, "workflow_delegate", id, delegate.userId, null), "workflow.invalid_state");
    // Sent back, the step's assignments are released: only the initiator may comment.
    await engineRejects(act(a, groupOne, "workflow_comment", id, "Hola"), "workflow.not_your_step");
    expect(await act(a, a.employee, "workflow_comment", id, "Lo corrijo")).toBe("sent_back");
    expect((await log(id)).map((x) => x.action)).toEqual(["submit", "send_back", "comment"]);
    await act(a, a.employee, "workflow_cancel", id, null);
  });

  it("a request sent back from a later step starts again at the first one, with its people resolved again", async () => {
    const id = await start(a, a.employee, "managers", a.employee.userId);
    await act(a, a.manager, "workflow_approve", id, null);
    expect(await act(a, director, "workflow_send_back", id, "Falta un dato")).toBe("sent_back");
    expect(await request(id)).toMatchObject({ status: "sent_back", current_step_position: 20 });
    expect(await act(a, a.employee, "workflow_resubmit", id, null)).toBe("pending");
    expect(await request(id)).toMatchObject({ status: "pending", current_step_position: 10 });
    expect((await liveAssignees(id)).map((x) => `${x.kind}:${x.user_id}`).sort()).toEqual(
      [`approver:${a.manager.userId}`, `contributor:${contributor.userId}`, `cc:${ccPerson.userId}`].sort(),
    );
    await engineRejects(act(a, director, "workflow_approve", id, null), "workflow.not_your_step");
    expect((await log(id)).map((x) => `${x.action}:${x.step_position}`)).toEqual(["submit:10", "approve:10", "send_back:20", "submit:10"]);
    await act(a, a.employee, "workflow_cancel", id, null);
  });

  it("an approval that would reach a step with nobody to act fails, and the request stays at its step", async () => {
    const id = await start(a, a.employee, "dead-end", a.employee.userId);
    const actions = (await log(id)).length;
    const notices = (await outbox(id)).length;
    await engineRejects(act(a, approver, "workflow_approve", id, null), "workflow.no_assignee");
    expect(await request(id)).toMatchObject({ status: "pending", current_step_position: 10 });
    expect((await liveAssignees(id)).map((x) => x.user_id)).toEqual([approver.userId]);
    expect((await log(id)).length).toBe(actions);
    expect((await outbox(id)).length).toBe(notices);
    // The approver can still decide otherwise.
    expect(await act(a, approver, "workflow_reject", id, "No puede avanzar")).toBe("rejected");
  });
});

describe("workflow engine: tenant isolation and the session (D59)", () => {
  it("resolves approvers only among the tenant's own people", async () => {
    const resolve = (tenant: string, type: string, role: string | null, group: string | null, user: string | null, subject: string) =>
      db.query("SELECT * FROM public.workflow_resolve_assignees($1, $2, $3, $4, $5, $6) AS id", [tenant, type, role, group, user, subject]);
    expect((await resolve(a.id, "direct_manager", null, null, null, a.employee.userId)).rows).toEqual([{ id: a.manager.userId }]);
    for (const [type, role, group, user] of [
      ["direct_manager", null, null, null],
      ["second_manager", null, null, null],
      ["rbp_role", hrRoleId, null, null],
      ["dynamic_group", null, groupId, null],
      ["person", null, null, approver.userId],
    ] as const) {
      // A's person as the subject in B.
      expect((await resolve(b.id, type, role, group, user, a.employee.userId)).rows, type).toEqual([]);
      // A's role, group or person named in B.
      if (role ?? group ?? user) expect((await resolve(b.id, type, role, group, user, b.employee.userId)).rows, type).toEqual([]);
    }
  });

  it("another tenant's request does not exist for the caller, and its people are not subjects", async () => {
    const id = await start(a, a.employee, "person", a.employee.userId);
    await engineRejects(act(b, b.manager, "workflow_approve", id, null), "workflow.not_found");
    await engineRejects(act(b, b.employee, "workflow_cancel", id, null), "workflow.not_found");
    await engineRejects(start(b, b.employee, "person", a.employee.userId), "workflow.invalid_subject");
    // A code published only in A does not exist in B.
    await engineRejects(start(b, b.employee, "group", b.employee.userId), "workflow.no_published_version");
    // The same code in B is B's own workflow, with B's approver.
    const inB = await start(b, b.employee, "person", b.employee.userId);
    expect((await liveAssignees(inB)).map((x) => x.user_id)).toEqual([b.manager.userId]);
    const tenants = await db.query(
      "SELECT DISTINCT tenant_id FROM public.workflow_request_assignees WHERE request_id = $1 UNION SELECT DISTINCT tenant_id FROM public.notification_outbox WHERE workflow_request_id = $1",
      [inB],
    );
    expect(tenants.rows).toEqual([{ tenant_id: b.id }]);
    await act(a, a.employee, "workflow_cancel", id, null);
    await act(b, b.employee, "workflow_cancel", inB, null);
  });

  it("needs a session: claims, an active person of the tenant, a tenant that is not suspended", async () => {
    await app.query("BEGIN");
    try {
      await expect(app.query("SELECT public.workflow_start('person', $1, $2, NULL)", [randomUUID(), a.employee.userId])).rejects.toMatchObject({ message: "workflow.no_session" });
    } finally {
      await app.query("ROLLBACK");
    }
    // A token of tenant A presented for tenant B names nobody there.
    await engineRejects(as(b, a.employee, "SELECT public.workflow_start('person', $1, $2, NULL)", [randomUUID(), b.employee.userId]), "workflow.no_session");
    await engineRejects(start(a, inactive, "person", inactive.userId), "workflow.no_session");
    await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
    try {
      await engineRejects(start(a, a.employee, "person", a.employee.userId), "workflow.no_session");
    } finally {
      await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [a.id]);
    }
  });

  it("the roles of the app reach the engine only through prisma_app", async () => {
    const { error } = await a.employee.client.rpc("workflow_start", { p_code: "person", p_object_id: randomUUID(), p_subject_user_id: a.employee.userId });
    expect(error?.code).toBe("42501");
    const worker = new pg.Client({ connectionString: workerDbUrl });
    await worker.connect();
    try {
      await expect(worker.query("SELECT public.workflow_approve($1, NULL)", [randomUUID()])).rejects.toMatchObject({ code: "42501" });
      await expect(worker.query("SELECT public.workflow_resolve_assignees($1, 'person', NULL, NULL, $2, $3)", [a.id, a.employee.userId, a.manager.userId])).rejects.toMatchObject({ code: "42501" });
    } finally {
      await worker.end();
    }
    await app.query("BEGIN");
    try {
      await expect(app.query("SELECT public.workflow_notify($1, $2, $3, 'workflow.assigned')", [a.id, randomUUID(), a.employee.userId])).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.query("ROLLBACK");
    }
  });

  it("the engine's log rows stay unchangeable for prisma_app", async () => {
    const id = await start(a, a.employee, "person", a.employee.userId, "Primera versión");
    await app.query("BEGIN");
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: a.employee.authId, tenant_id: a.id, role: "authenticated" })]);
    await expect(app.query("UPDATE public.workflow_actions SET comment = 'otra' WHERE request_id = $1", [id])).rejects.toMatchObject({ code: "42501" });
    await app.query("ROLLBACK");
    await app.query("BEGIN");
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: a.employee.authId, tenant_id: a.id, role: "authenticated" })]);
    await expect(app.query("DELETE FROM public.workflow_actions WHERE request_id = $1", [id])).rejects.toMatchObject({ code: "42501" });
    await app.query("ROLLBACK");
    expect((await db.query("SELECT comment FROM public.workflow_actions WHERE request_id = $1", [id])).rows).toEqual([{ comment: "Primera versión" }]);
    await act(a, a.employee, "workflow_cancel", id, null);
  });
});

describe("workflow engine: the log's integrity (D59)", () => {
  it("ties each approver's action to an assignment of the same request, and the initiator's to none", async () => {
    const id = await start(a, a.employee, "person", a.employee.userId);
    const other = await start(a, a.employee, "group", a.employee.userId);
    const { rows: [mine] } = await db.query<{ id: string }>("SELECT id FROM public.workflow_request_assignees WHERE request_id = $1", [id]);
    const { rows: [theirs] } = await db.query<{ id: string }>("SELECT id FROM public.workflow_request_assignees WHERE request_id = $1 LIMIT 1", [other]);
    const insert = (action: string, actor: string, assignee: string | null) =>
      db.query(
        "INSERT INTO public.workflow_actions (tenant_id, request_id, step_position, action, actor_user_id, assignee_id) VALUES ($1, $2, 10, $3, $4, $5)",
        [a.id, id, action, actor, assignee],
      );
    // Even the database's owner cannot write a decision without its assignment...
    await expect(insert("approve", approver.userId, null)).rejects.toMatchObject({ code: "23514" });
    // ...or with another request's...
    await expect(insert("approve", groupOne.userId, theirs.id)).rejects.toMatchObject({ code: "23503" });
    // ...or give the initiator's submit an assignment.
    await expect(insert("submit", a.employee.userId, mine.id)).rejects.toMatchObject({ code: "23514" });
    await act(a, a.employee, "workflow_cancel", id, null);
    await act(a, a.employee, "workflow_cancel", other, null);
  });
});

describe("workflow engine: ARCO (D10, D59)", () => {
  it("anonymize_user suppresses the person's workflow comments, those about them and those that name them as a word", async () => {
    const subject = await world.addMember(a.id, "employee");
    await db.query("UPDATE public.users SET first_name = 'Eva' WHERE id = $1", [subject.userId]);
    const id = await start(a, subject, "person", subject.userId, `Soy ${subject.email}`);
    await act(a, approver, "workflow_comment", id, "Comentario del aprobador");
    const other = await start(a, a.employee, "group", a.employee.userId, "Sin datos de la persona");
    // On a request about someone else: a comment that names the person, and one that only contains "eva".
    await act(a, a.employee, "workflow_comment", other, "Lo revisó Eva, de acuerdo");
    await act(a, a.employee, "workflow_comment", other, "Una nueva evaluación esta semana");
    const { rows: [arco] } = await db.query<{ id: string }>(
      `INSERT INTO public.arco_requests (tenant_id, requester_id, subject_id, request_type, description, due_date)
       VALUES ($1, $2, $2, 'cancelacion', 'Integration fixture', DATE '2026-12-31') RETURNING id`,
      [a.id, subject.userId],
    );
    const { error } = await a.admin.client.rpc("anonymize_user", { p_user_id: subject.userId, p_arco_request_id: arco.id });
    expect(error).toBeNull();
    expect((await db.query("SELECT comment FROM public.workflow_actions WHERE request_id = $1 ORDER BY created_at", [id])).rows)
      .toEqual([{ comment: "[suprimido]" }, { comment: "[suprimido]" }]);
    expect((await db.query("SELECT comment FROM public.workflow_actions WHERE request_id = $1 ORDER BY created_at, id", [other])).rows)
      .toEqual([{ comment: "Sin datos de la persona" }, { comment: "[suprimido]" }, { comment: "Una nueva evaluación esta semana" }]);
    // An anonymized person is never the subject of a new request.
    await engineRejects(start(a, a.employee, "person", subject.userId), "workflow.invalid_subject");
    await act(a, a.employee, "workflow_cancel", other, null);
  });

  it("anonymize_user releases the person's live assignments; the initiator can still cancel", async () => {
    const leaving = await world.addMember(a.id, "employee");
    await definition(a, "leaving", [{ type: "person", user: leaving.userId }]);
    const id = await start(a, a.employee, "leaving", a.employee.userId);
    expect((await liveAssignees(id)).map((x) => x.user_id)).toEqual([leaving.userId]);
    const { rows: [arco] } = await db.query<{ id: string }>(
      `INSERT INTO public.arco_requests (tenant_id, requester_id, subject_id, request_type, description, due_date)
       VALUES ($1, $2, $2, 'cancelacion', 'Integration fixture', DATE '2026-12-31') RETURNING id`,
      [a.id, leaving.userId],
    );
    const { error } = await a.admin.client.rpc("anonymize_user", { p_user_id: leaving.userId, p_arco_request_id: arco.id });
    expect(error).toBeNull();
    expect(await liveAssignees(id)).toEqual([]);
    expect(await act(a, a.employee, "workflow_cancel", id, null)).toBe("cancelled");
  });
});

describe("workflow engine: the web layer (D28, D31, D59)", () => {
  function signIn(t: TestTenant, user: TestUser) {
    mockGetClaims.mockResolvedValue({ userId: user.authId, email: "", tenantId: t.id, appRole: null, aal: "aal1" as const });
  }

  it("starts and acts through prisma_app with the session's claims, which do not outlive the call", async () => {
    signIn(a, a.employee);
    const started = await startWorkflow({ code: "person", objectId: randomUUID(), subjectUserId: a.employee.userId, comment: "Desde el servidor" });
    expect(started.success).toBe(true);
    const requestId = started.success ? started.data.requestId : "";
    signIn(a, approver);
    expect(await actOnWorkflow("approve", { requestId })).toEqual({ success: true, data: { status: "approved" } });
    for (let i = 0; i < 5; i++) {
      const rows = await prisma.$queryRaw<{ claims: string | null }[]>`SELECT current_setting('request.jwt.claims', true) AS claims`;
      expect(rows[0].claims ?? "").toBe("");
    }
  });

  it("answers the engine's refusals with their own message and the request id, and anything else generically", async () => {
    signIn(a, a.employee);
    const notMine = await startWorkflow({ code: "person", objectId: randomUUID(), subjectUserId: approver.userId });
    expect(notMine).toEqual({ success: false, error: `${messages.workflowErrors.noAssignee} Código: req-d59-test` });
    const missing = await actOnWorkflow("approve", { requestId: randomUUID() });
    expect(missing).toEqual({ success: false, error: `${messages.workflowErrors.notFound} Código: req-d59-test` });
  });

  it("validates every input with zod before reaching the database", async () => {
    signIn(a, a.employee);
    const invalid = { success: false, error: messages.workflowErrors.invalidInput };
    expect(await startWorkflow({ code: "Person!", objectId: randomUUID(), subjectUserId: a.employee.userId })).toEqual(invalid);
    expect(await startWorkflow({ code: "person", objectId: "not-an-id", subjectUserId: a.employee.userId })).toEqual(invalid);
    expect(await startWorkflow({ code: "person", objectId: randomUUID(), subjectUserId: a.employee.userId, extra: 1 })).toEqual(invalid);
    expect(await actOnWorkflow("comment", { requestId: randomUUID() })).toEqual(invalid);
    expect(await actOnWorkflow("comment", { requestId: randomUUID(), comment: "x".repeat(4001) })).toEqual(invalid);
    expect(await actOnWorkflow("delegate", { requestId: randomUUID() })).toEqual(invalid);
    expect(await actOnWorkflow("publish" as never, { requestId: randomUUID() })).toEqual(invalid);
  });

  it("startWorkflow spends a write token first: a caller over the limit never reaches the engine", async () => {
    signIn(a, outsider);
    await db.query(
      "INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 1, 3600) ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 1, window_seconds = 3600",
      [a.id],
    );
    try {
      const requests = await db.query("SELECT count(*)::int AS n FROM public.workflow_requests WHERE tenant_id = $1", [a.id]);
      await startWorkflow({ code: "missing", objectId: randomUUID(), subjectUserId: outsider.userId });
      const refused = await startWorkflow({ code: "person", objectId: randomUUID(), subjectUserId: outsider.userId });
      expect(refused.success).toBe(false);
      expect(refused.success ? "" : refused.error).toMatch(/^Demasiados intentos/);
      // actOnWorkflow leaves the token to its caller, the inbox's Server Action (PR 3): it still reaches the engine.
      const reached = await actOnWorkflow("approve", { requestId: randomUUID() });
      expect(reached).toEqual({ success: false, error: `${messages.workflowErrors.notFound} Código: req-d59-test` });
      const after = await db.query("SELECT count(*)::int AS n FROM public.workflow_requests WHERE tenant_id = $1", [a.id]);
      expect(after.rows[0].n).toBe(requests.rows[0].n);
    } finally {
      await db.query("DELETE FROM public.tenant_rate_limits WHERE tenant_id = $1", [a.id]);
    }
  });
});

describe("notices (D59, PR 4)", () => {
  it("writes every notice once per channel, email and push", async () => {
    const id = await start(a, a.employee, "managers", a.employee.userId, "Dos canales");
    await act(a, a.manager, "workflow_approve", id, null);
    const { rows } = await db.query<{ recipient_user_id: string; event_type: string; channels: string[] }>(
      `SELECT recipient_user_id, event_type, array_agg(channel::text ORDER BY channel::text) AS channels
       FROM public.notification_outbox WHERE workflow_request_id = $1 GROUP BY 1, 2`,
      [id],
    );
    // assigned (manager), contributor, cc and assigned (director): four notices, each on both channels.
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row.channels, `${row.event_type}:${row.recipient_user_id}`).toEqual(["email", "push"]);
  });

  it("tells a person who is both approver and contributor of a step once, as approver", async () => {
    const id = await start(a, a.employee, "approver-and-contributor", a.employee.userId);
    expect((await liveAssignees(id)).map((x) => `${x.kind}:${x.user_id}`)).toEqual([`approver:${groupOne.userId}`, `contributor:${groupOne.userId}`]);
    expect(await outbox(id)).toEqual([{ recipient_user_id: groupOne.userId, event_type: "workflow.assigned", channel: "email", status: "pending" }]);
  });
});
