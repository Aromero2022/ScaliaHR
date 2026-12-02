import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import { publishedDefinition } from "./helpers/workflows";
import type { ActedRequest } from "@/app/(protected)/inbox/actions";
import type { RequestView } from "@/lib/workflows/inbox";

/**
 * D59 (Phase 10, PR 3): the inbox's Server Action against the local database.
 * Whoever the step is not waiting on is refused with the engine's message in
 * es-MX and the request id, and nothing is written: a contributor, a CC, the
 * approver of a later step, a delegator after delegating, someone else, and
 * another tenant's user. Resubmit and cancel are the initiator's. A bad action
 * or input is refused before the database, and the action spends exactly one
 * write token (D28). PR 7: it revalidates no path; it answers with the request
 * as it is now, read again through the person's own session (RLS).
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
const revalidatePath = vi.fn();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-inbox-actions" }) }));
vi.mock("next/cache", () => ({
  revalidatePath: (...args: unknown[]) => revalidatePath(...args),
  revalidateTag: (...args: unknown[]) => revalidatePath(...args),
  unstable_cache: (fn: unknown) => fn,
}));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { actOnRequest } = await import("@/app/(protected)/inbox/actions");
const { prisma } = await import("@/lib/db/tenant-client");
const { messages } = await import("@/lib/i18n/es-MX");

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
let outsider: TestUser;
let delegated: string;
let open: string;

const errors = () => messages.workflowErrors;
const refused = (text: string) => ({ success: false, error: `${text} Código: req-inbox-actions` });

function signIn(t: TestTenant, user: TestUser) {
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: "", tenantId: t.id, appRole: null, aal: "aal1" as const });
  session.client = user.client;
}
/** A success with the engine's status; the request read back is checked on its own where it matters. */
const saved = (status: string) => ({ success: true, data: expect.objectContaining({ status, readBack: expect.objectContaining({ view: "shown" }) }) });
/** The request an action read back, failing the test when it was not shown. */
function shown(data: ActedRequest): RequestView {
  if (data.readBack.view !== "shown") throw new Error(`read back: ${data.readBack.view}`);
  return data.readBack.request;
}

async function asApp(t: TestTenant, user: TestUser, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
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

async function start(t: TestTenant, user: TestUser, subjectId: string): Promise<string> {
  const [row] = await asApp(t, user, "SELECT public.workflow_start('inbox-actions', $1, $2, NULL) AS id", [randomUUID(), subjectId]);
  return row.id as string;
}

async function logCount(requestId: string): Promise<number> {
  return (await db.query("SELECT count(*)::int AS n FROM public.workflow_actions WHERE request_id = $1", [requestId])).rows[0].n;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  approverOne = await world.addMember(a.id, "employee");
  approverTwo = await world.addMember(a.id, "employee");
  contributor = await world.addMember(a.id, "employee");
  ccPerson = await world.addMember(a.id, "employee");
  delegate = await world.addMember(a.id, "employee");
  outsider = await world.addMember(a.id, "employee");
  await publishedDefinition(db, {
    tenantId: a.id,
    code: "inbox-actions",
    name: "Acciones",
    steps: [
      {
        type: "person",
        user: approverOne.userId,
        participants: [
          { role: "contributor", type: "person", user: contributor.userId },
          { role: "cc", type: "person", user: ccPerson.userId },
        ],
      },
      { type: "person", user: approverTwo.userId },
    ],
  });
  // One request the first approver delegated, one waiting on them.
  delegated = await start(a, a.employee, a.employee.userId);
  await asApp(a, approverOne, "SELECT public.workflow_delegate($1, $2, NULL)", [delegated, delegate.userId]);
  open = await start(a, a.employee, outsider.userId);
});

beforeEach(() => {
  revalidatePath.mockClear();
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end(), prisma.$disconnect()]);
  }
});

describe("the inbox's Server Action (D59, PR 3)", () => {
  it("refuses whoever the step does not wait on, with the engine's message and the request id, and writes nothing", async () => {
    const before = { open: await logCount(open), delegated: await logCount(delegated) };
    const cases: [TestTenant, TestUser, string, string][] = [
      [a, contributor, "approve", open],
      [a, ccPerson, "approve", open],
      [a, ccPerson, "comment", open],
      [a, approverTwo, "approve", open],
      [a, approverOne, "approve", delegated],
      [a, outsider, "reject", open],
    ];
    for (const [t, user, action, requestId] of cases) {
      signIn(t, user);
      const input = action === "comment" ? { requestId, comment: "Hola" } : { requestId };
      expect(await actOnRequest(action, input), `${user.email} ${action}`).toEqual(refused(errors().notYourStep));
    }
    // Another tenant's user does not find it at all.
    signIn(b, b.manager);
    expect(await actOnRequest("approve", { requestId: open })).toEqual(refused(errors().notFound));
    expect({ open: await logCount(open), delegated: await logCount(delegated) }).toEqual(before);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("leaves resubmit and cancel to the initiator", async () => {
    signIn(a, approverOne);
    expect(await actOnRequest("cancel", { requestId: open })).toEqual(refused(errors().notInitiator));
    expect(await actOnRequest("resubmit", { requestId: open })).toEqual(refused(errors().notInitiator));
  });

  it("refuses the initiator's own approval, a delegation to someone not allowed, and a contributor's decisions", async () => {
    signIn(a, a.employee);
    expect(await actOnRequest("approve", { requestId: open })).toEqual(refused(errors().notYourStep));
    signIn(a, contributor);
    expect(await actOnRequest("send_back", { requestId: open })).toEqual(refused(errors().notYourStep));
    expect(await actOnRequest("delegate", { requestId: open, toUserId: delegate.userId })).toEqual(refused(errors().notYourStep));
    signIn(a, approverOne);
    for (const target of [approverOne.userId, a.employee.userId, outsider.userId, b.employee.userId]) {
      // Self, the initiator, the subject (outsider is the subject of `open`) and another tenant's person.
      expect(await actOnRequest("delegate", { requestId: open, toUserId: target }), target).toEqual(refused(errors().invalidDelegate));
    }
  });

  it("refuses every action on a closed request, and a second approval of a step that moved on", async () => {
    const closed = await start(a, a.employee, delegate.userId);
    signIn(a, approverOne);
    expect(await actOnRequest("approve", { requestId: closed })).toEqual(saved("pending"));
    expect(await actOnRequest("approve", { requestId: closed })).toEqual(refused(errors().notYourStep));
    signIn(a, a.employee);
    expect(await actOnRequest("cancel", { requestId: closed })).toEqual(saved("cancelled"));
    expect(await actOnRequest("comment", { requestId: closed, comment: "Tarde" })).toEqual(refused(errors().invalidState));
    expect(await actOnRequest("resubmit", { requestId: closed })).toEqual(refused(errors().invalidState));
    signIn(a, approverTwo);
    expect(await actOnRequest("approve", { requestId: closed })).toEqual(refused(errors().invalidState));
  });

  it("refuses an unknown action or an invalid input before the database", async () => {
    signIn(a, approverOne);
    const before = await logCount(open);
    const invalid = { success: false, error: errors().invalidInput };
    expect(await actOnRequest("publish", { requestId: open })).toEqual(invalid);
    expect(await actOnRequest("approve", { requestId: "no-es-un-id" })).toEqual(invalid);
    expect(await actOnRequest("comment", { requestId: open })).toEqual(invalid);
    expect(await actOnRequest("delegate", { requestId: open, toUserId: "nadie" })).toEqual(invalid);
    expect(await actOnRequest("approve", { requestId: open, extra: true })).toEqual(invalid);
    expect(await logCount(open)).toBe(before);
  });

  it("acts for whoever the step waits on, and answers with the request as it is now, read through their session; it revalidates nothing", async () => {
    signIn(a, delegate);
    const commented = await actOnRequest("comment", { requestId: delegated, comment: "Lo reviso hoy" });
    expect(commented).toEqual(saved("pending"));
    if (!commented.success) throw new Error("unreachable");
    // The delegate is the current step's approver: the comment is in the log, and the approver's actions are still theirs.
    const afterComment = shown(commented.data);
    expect(afterComment).toMatchObject({ id: delegated, status: "pending", role: "approver", actions: ["approve", "send_back", "reject", "delegate", "comment"] });
    expect(afterComment.log.at(-1)).toMatchObject({ action: "comment", comment: "Lo reviso hoy", createdLabel: expect.any(String) });

    const approved = await actOnRequest("approve", { requestId: delegated });
    expect(approved).toEqual(saved("pending"));
    if (!approved.success) throw new Error("unreachable");
    // The request moved on to the second step: nothing of it waits on the delegate any more.
    const afterApprove = shown(approved.data);
    expect(afterApprove).toMatchObject({ id: delegated, status: "pending", role: null, actions: [] });
    expect(afterApprove.log.at(-1)).toMatchObject({ action: "approve" });
    expect(revalidatePath).not.toHaveBeenCalled();
    const { rows } = await db.query("SELECT current_step_position FROM public.workflow_requests WHERE id = $1", [delegated]);
    expect(rows).toEqual([{ current_step_position: 20 }]);
  });

  it("the initiator's view read back: their role, and the log with their comment", async () => {
    signIn(a, a.employee);
    const commented = await actOnRequest("comment", { requestId: open, comment: "Agrego un dato" });
    if (!commented.success) throw new Error("unreachable");
    const view = shown(commented.data);
    expect(view).toMatchObject({ role: "initiator", ccOnly: false });
    expect(view.log.some((e) => e.comment === "Agrego un dato")).toBe(true);
  });

  it("spends one write token per call: with a bucket of one, the second call never reaches the engine", async () => {
    await db.query(
      "INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 1, 3600) ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 1, window_seconds = 3600",
      [a.id],
    );
    try {
      // A person who has not spent any token yet: the bucket is per person.
      signIn(a, await world.addMember(a.id, "employee"));
      // The first call reaches the engine, which refuses it as not the caller's step.
      expect(await actOnRequest("approve", { requestId: open })).toEqual(refused(errors().notYourStep));
      const second = await actOnRequest("approve", { requestId: open });
      expect(second.success).toBe(false);
      expect(second.success ? "" : second.error).toMatch(/^Demasiados intentos/);
    } finally {
      await db.query("DELETE FROM public.tenant_rate_limits WHERE tenant_id = $1", [a.id]);
    }
  });
});
