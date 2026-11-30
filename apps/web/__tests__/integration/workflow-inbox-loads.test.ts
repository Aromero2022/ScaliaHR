import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D59 (Phase 10, PR 3): what the inbox's reads build from the real database,
 * per role and state, with the user's own RLS (lib/workflows/inbox.ts): the
 * role that puts a request in the inbox, the actions the page offers and the
 * CC's empty log. Every action offered is then run through the engine in a
 * transaction that is rolled back: the page never offers what the engine
 * would refuse.
 */

const env = integrationEnv();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));

const { loadInbox, loadRequest } = await import("@/lib/workflows/inbox");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let approverOne: TestUser;
let approverTwo: TestUser;
let contributor: TestUser;
let ccPerson: TestUser;
let outsider: TestUser;
let pendingId: string;
let sentBackId: string;

async function asApp(t: TestTenant, user: TestUser, sql: string, params: unknown[], commit = true): Promise<Record<string, unknown>[]> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user.authId, tenant_id: t.id, role: "authenticated" })]);
    const { rows } = await app.query(sql, params);
    await app.query(commit ? "COMMIT" : "ROLLBACK");
    return rows;
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

/** Runs one offered action through the engine and undoes it. */
async function engineAccepts(user: TestUser, action: string, requestId: string): Promise<void> {
  const call: Record<string, [string, unknown[]]> = {
    approve: ["workflow_approve($1, NULL)", [requestId]],
    reject: ["workflow_reject($1, NULL)", [requestId]],
    send_back: ["workflow_send_back($1, NULL)", [requestId]],
    comment: ["workflow_comment($1, 'Prueba')", [requestId]],
    delegate: ["workflow_delegate($1, $2, NULL)", [requestId, outsider.userId]],
    resubmit: ["workflow_resubmit($1, NULL)", [requestId]],
    cancel: ["workflow_cancel($1, NULL)", [requestId]],
  };
  const [fn, params] = call[action];
  await asApp(a, user, `SELECT public.${fn}`, params, false);
}

function as(user: TestUser) {
  session.client = user.client;
}

beforeAll(async () => {
  a = await world.createTenant();
  approverOne = await world.addMember(a.id, "employee");
  approverTwo = await world.addMember(a.id, "employee");
  contributor = await world.addMember(a.id, "employee");
  ccPerson = await world.addMember(a.id, "employee");
  outsider = await world.addMember(a.id, "employee");
  const subject = await world.addMember(a.id, "employee");
  const { rows: [definition] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
     VALUES ($1, 'inbox-loads', 1, 'Cambio de prueba', 'obj-inbox-loads', 'published', now()) RETURNING id`,
    [a.id],
  );
  const { rows: [first] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3) RETURNING id`,
    [a.id, definition.id, approverOne.userId],
  );
  await db.query(`INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 20, 'person', $3)`, [a.id, definition.id, approverTwo.userId]);
  await db.query(
    `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, user_id)
     VALUES ($1, $2, 'contributor', 'person', $3), ($1, $2, 'cc', 'person', $4)`,
    [a.id, first.id, contributor.userId, ccPerson.userId],
  );
  const start = async (subjectId: string) =>
    (await asApp(a, a.employee, "SELECT public.workflow_start('inbox-loads', $1, $2, NULL)::text AS id", [randomUUID(), subjectId]))[0].id as string;
  pendingId = await start(a.employee.userId);
  sentBackId = await start(subject.userId);
  await asApp(a, approverOne, "SELECT public.workflow_send_back($1, 'Falta un dato')", [sentBackId]);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end()]);
  }
});

describe("the inbox's reads per role and state (D59, PR 3)", () => {
  it("puts each request in the inbox of whoever it waits on, with their role, and of its initiator", async () => {
    const inbox = async (user: TestUser) => {
      as(user);
      const read = await loadInbox(user.userId);
      expect(read.failure).toBeNull();
      return Object.fromEntries((read.data?.rows ?? []).map((r) => [r.id, r.role]));
    };
    expect(await inbox(a.employee)).toEqual({ [pendingId]: "initiator", [sentBackId]: "initiator" });
    expect(await inbox(approverOne)).toEqual({ [pendingId]: "approver" });
    expect(await inbox(contributor)).toEqual({ [pendingId]: "contributor" });
    expect(await inbox(ccPerson)).toEqual({ [pendingId]: "cc" });
    // The second step's approver: nothing has reached them yet.
    expect(await inbox(approverTwo)).toEqual({});
    expect(await inbox(outsider)).toEqual({});
  });

  it("offers each person what the engine accepts, and nothing to whoever has nothing to do", async () => {
    const cases: [TestUser, string, string[]][] = [
      [approverOne, pendingId, ["approve", "send_back", "reject", "delegate", "comment"]],
      [contributor, pendingId, ["comment"]],
      [ccPerson, pendingId, []],
      [a.employee, pendingId, ["comment", "cancel"]],
      [a.employee, sentBackId, ["resubmit", "comment", "cancel"]],
      // Sent back, the step's assignments were released.
      [approverOne, sentBackId, []],
      [contributor, sentBackId, []],
    ];
    for (const [user, requestId, expected] of cases) {
      as(user);
      const read = await loadRequest(user.userId, requestId);
      expect(read.failure, user.email).toBeNull();
      expect(read.data?.actions, `${user.email} on ${requestId === pendingId ? "pending" : "sent back"}`).toEqual(expected);
      for (const action of expected) await engineAccepts(user, action, requestId);
    }
  });

  it("gives a CC the state and no log, and the others the log with names, never blanks", async () => {
    as(ccPerson);
    const cc = await loadRequest(ccPerson.userId, pendingId);
    expect(cc.data).toMatchObject({ ccOnly: true, log: [], status: "pending", title: "Cambio de prueba" });
    as(approverOne);
    const approver = await loadRequest(approverOne.userId, sentBackId);
    expect(approver.data?.ccOnly).toBe(false);
    expect(approver.data?.log.map((e) => e.action)).toEqual(["submit", "send_back"]);
    for (const entry of approver.data?.log ?? []) expect(entry.actorName.trim().length).toBeGreaterThan(0);
    expect(approver.data?.subjectName.trim().length).toBeGreaterThan(0);
  });

  it("shows nothing to whoever RLS does not let read the request: the same 404 as a missing one", async () => {
    for (const user of [approverTwo, outsider]) {
      as(user);
      expect(await loadRequest(user.userId, pendingId)).toEqual({ data: null, failure: null });
    }
    as(outsider);
    expect(await loadRequest(outsider.userId, randomUUID())).toEqual({ data: null, failure: null });
  });

  it("offers in the inbox's rows (⌘K, PR 5) the same actions as on the request's page", async () => {
    let compared = 0;
    let withActions = 0;
    for (const user of [a.employee, approverOne, approverTwo, contributor, ccPerson, outsider]) {
      as(user);
      const inbox = await loadInbox(user.userId);
      expect(inbox.failure, user.email).toBeNull();
      for (const row of inbox.data?.rows ?? []) {
        const detail = await loadRequest(user.userId, row.id);
        expect(row.actions, `${user.email} on ${row.id === pendingId ? "pending" : "sent back"}`).toEqual(detail.data?.actions);
        compared += 1;
        if (row.actions.length > 0) withActions += 1;
      }
    }
    // Not vacuous: the employee's two, the approver's, the contributor's and the CC's rows; all but the CC's offer something.
    expect(compared).toBe(5);
    expect(withActions).toBe(4);
  });

  it("drops a closed request from every inbox and offers nothing on it, while its people still read it", async () => {
    await asApp(a, approverOne, "SELECT public.workflow_reject($1, 'No procede')", [pendingId]);
    for (const user of [a.employee, approverOne, contributor, ccPerson]) {
      as(user);
      const inbox = await loadInbox(user.userId);
      expect(inbox.data?.rows.map((r) => r.id), user.email).not.toContain(pendingId);
      const detail = await loadRequest(user.userId, pendingId);
      expect(detail.data, user.email).toMatchObject({ status: "rejected", actions: [] });
    }
  });

  it("reports a failed read as a failure, never as an empty inbox", async () => {
    session.client = world.anon;
    const read = await loadInbox(a.employee.userId);
    expect(read.data).toBeNull();
    expect(read.failure?.event).toBe("inbox.assignments");
  });
});
