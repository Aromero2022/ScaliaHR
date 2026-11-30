import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D59 (Phase 10, PR 5): ⌘K's read of «Mis pendientes» (listMyPending) against
 * the local database, through each person's own session client, so RLS of
 * PR 3 decides: the approver, the CC and the initiator get their requests
 * with what each may do, and a user of another tenant gets only their own,
 * never tenant A's: even asking for an A approver's requests through B's
 * session, RLS returns nothing. No session is refused, and a read the
 * database refuses is a failure with the request id, never an empty list. The action itself is actOnRequest,
 * tested in workflow-inbox-actions.test.ts (another tenant's user: not found;
 * whoever the step is not waiting on: not your step).
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-palette" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// Without a session the limiter keys on the client's address (D28); a documentation address stands in for the request.
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "203.0.113.10" }) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { listMyPending } = await import("@/app/(protected)/inbox/actions");
const { loadInbox } = await import("@/lib/workflows/inbox");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let approver: TestUser;
let ccPerson: TestUser;
let requestId: string;
let requestInB: string;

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

async function pending(t: TestTenant, user: TestUser) {
  signIn(t, user);
  const result = await listMyPending();
  if (!result.success) throw new Error(`${user.email}: ${result.error}`);
  return result.data.items;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  approver = await world.addMember(a.id, "employee");
  ccPerson = await world.addMember(a.id, "employee");
  const { rows: [definition] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
     VALUES ($1, 'palette', 1, 'Cambio de prueba', 'obj-palette', 'published', now()) RETURNING id`,
    [a.id],
  );
  const { rows: [step] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3) RETURNING id`,
    [a.id, definition.id, approver.userId],
  );
  await db.query(
    `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, user_id) VALUES ($1, $2, 'cc', 'person', $3)`,
    [a.id, step.id, ccPerson.userId],
  );
  requestId = (await asApp(a, a.employee, "SELECT public.workflow_start('palette', $1, $2, NULL)::text AS id", [randomUUID(), a.employee.userId]))[0].id as string;

  // Tenant B has its own open request, approved by its manager.
  const { rows: [definitionB] } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
     VALUES ($1, 'palette', 1, 'Cambio de B', 'obj-palette', 'published', now()) RETURNING id`,
    [b.id],
  );
  await db.query(`INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 10, 'person', $3)`, [
    b.id,
    definitionB.id,
    b.manager.userId,
  ]);
  requestInB = (await asApp(b, b.employee, "SELECT public.workflow_start('palette', $1, $2, NULL)::text AS id", [randomUUID(), b.employee.userId]))[0].id as string;
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end(), prisma.$disconnect()]);
  }
});

describe("⌘K's read of «Mis pendientes» (D59, PR 5)", () => {
  it("gives each person of the tenant their requests with what they may do, and nothing more", async () => {
    const base = { id: requestId, title: "Cambio de prueba", status: "pending" };
    expect(await pending(a, approver)).toEqual([
      { ...base, subjectName: expect.any(String), role: "approver", actions: ["approve", "send_back", "reject", "delegate", "comment"] },
    ]);
    expect(await pending(a, ccPerson)).toEqual([{ ...base, subjectName: expect.any(String), role: "cc", actions: [] }]);
    expect(await pending(a, a.employee)).toEqual([{ ...base, subjectName: expect.any(String), role: "initiator", actions: ["comment", "cancel"] }]);
    // No date and no log reach the palette.
    for (const item of await pending(a, approver)) expect(Object.keys(item).sort()).toEqual(["actions", "id", "role", "status", "subjectName", "title"]);
  });

  it("a user of another tenant gets only their own, never tenant A's", async () => {
    expect((await pending(a, approver)).map((i) => i.id)).toEqual([requestId]);
    expect((await pending(b, b.manager)).map((i) => [i.id, i.role])).toEqual([[requestInB, "approver"]]);
    expect((await pending(b, b.employee)).map((i) => [i.id, i.role])).toEqual([[requestInB, "initiator"]]);
    expect(await pending(b, b.admin)).toEqual([]);
  });

  it("through B's session, RLS hides A's requests even when the read asks for an A approver's", async () => {
    // The inbox's reads filter by the person's id; with B's session and A's approver's id, only RLS stands in the way.
    signIn(b, b.manager);
    const read = await loadInbox(approver.userId);
    expect(read.failure).toBeNull();
    expect(read.data?.rows).toEqual([]);
    const { data: requests, error } = await b.manager.client.from("workflow_requests").select("id").eq("id", requestId);
    expect(error).toBeNull();
    expect(requests).toEqual([]);
    const { data: assignments } = await b.manager.client.from("workflow_request_assignees").select("request_id").eq("request_id", requestId);
    expect(assignments).toEqual([]);
  });

  it("without a session it reads nothing and says so", async () => {
    mockGetClaims.mockResolvedValue(null);
    session.client = world.anon;
    expect(await listMyPending()).toEqual({ success: false, error: messages.workflowErrors.noSession });
  });

  it("a read the database refuses is a failure with the request id, never an empty list", async () => {
    // Claims of a real user, but a client the database knows nothing of: the employee row cannot be read.
    signIn(a, approver, world.anon);
    const result = await listMyPending();
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toMatch(/Código: req-palette$/);
  });
});
