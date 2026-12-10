import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import { publishedDefinition } from "./helpers/workflows";

/**
 * D64 (Phase 11, PR 3c) and D61: a workflow request whose module is off is
 * frozen, against the local database and through each person's own session
 * client. It leaves «Mis pendientes» (loadInbox), the Home's «Tomar acción»
 * (listMyTakeAction) and ⌘K (listMyPending) for the approver and the
 * initiator, the request is no longer readable through PostgREST, and nobody
 * acts on it: the Server Actions answer the engine's module_inactive and the
 * engine's own functions refuse it, even called directly as prisma_app; no
 * new request of the type starts either. When the module is on again
 * everything is back as it was and the approval goes through. Today no type
 * belongs to a module that can go off, so the test's own type belongs to tih
 * (workflow_object_type_modules starts empty). Since D66's PR 5f that type is
 * also in the closed list (workflow_object_types), which the mapping's FK
 * requires; the test removes both rows at the end.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const mockGetClaims = vi.fn();
const session: { client: SupabaseClient | null } = { client: null };
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-frozen" }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn }));
// Without a session the limiter keys on the client's address (D28); a documentation address stands in for the request.
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "203.0.113.12" }) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { actOnRequest, actFromHome, listMyPending, listMyTakeAction } = await import("@/app/(protected)/inbox/actions");
const { loadInbox } = await import("@/lib/workflows/inbox");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

const objectType = `it_frozen_${randomUUID().slice(0, 8)}`;
let a: TestTenant;
let approver: TestUser;
let request: string;

function signIn(user: TestUser) {
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: "", tenantId: a.id, appRole: null, aal: "aal1" as const });
  session.client = user.client;
}

async function asApp(user: TestUser, sql: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user.authId, tenant_id: a.id, role: "authenticated" })]);
    const { rows } = await app.query(sql, params);
    await app.query("COMMIT");
    return rows;
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

/** What each of the three lists and PostgREST show `user` of the request. */
async function seen(user: TestUser) {
  signIn(user);
  const inbox = await loadInbox(user.userId);
  if (inbox.failure) throw new Error(`inbox: ${inbox.failure.event}`);
  const palette = await listMyPending();
  if (!palette.success) throw new Error(`⌘K: ${palette.error}`);
  const home = await listMyTakeAction();
  if (!home.success) throw new Error(`Home: ${home.error}`);
  const { data, error } = await user.client.from("workflow_requests").select("id").eq("id", request);
  if (error) throw new Error(`PostgREST: ${error.message}`);
  return {
    inbox: inbox.data.rows.some((r) => r.id === request),
    palette: palette.data.items.some((i) => i.id === request),
    home: home.data.groups.some((g) => g.items.some((i) => i.id === request)),
    postgrest: data.length === 1,
  };
}

async function setTih(enabled: boolean): Promise<void> {
  const { rowCount } = await db.query("UPDATE public.tenant_modules SET enabled = $2 WHERE tenant_id = $1 AND module = 'tih'", [a.id, enabled]);
  if (rowCount !== 1) throw new Error(`tenant_modules: expected 1 row for tih, updated ${rowCount}`);
}
const inactive = { success: false, error: `${messages.workflowErrors.moduleInactive} Código: req-frozen` };

beforeAll(async () => {
  await db.query("INSERT INTO public.workflow_object_types (object_type, module) VALUES ($1, 'tih')", [objectType]);
  await db.query("INSERT INTO public.workflow_object_type_modules (object_type, module) VALUES ($1, 'tih')", [objectType]);
  a = await world.createTenant();
  approver = await world.addMember(a.id, "employee");
  await publishedDefinition(db, { tenantId: a.id, code: "frozen", name: "Cambio congelable", objectType, steps: [{ type: "person", user: approver.userId }] });
  request = (await asApp(a.employee, "SELECT public.workflow_start('frozen', $1, $2, NULL)::text AS id", [randomUUID(), a.employee.userId]))[0].id as string;
});

afterAll(async () => {
  try {
    if (a) await setTih(true);
  } finally {
    await world.cleanup();
  }
  await db.query("DELETE FROM public.workflow_object_type_modules WHERE object_type = $1", [objectType]);
  await db.query("DELETE FROM public.workflow_object_types WHERE object_type = $1", [objectType]);
  await Promise.all([db.end(), app.end(), prisma.$disconnect()]);
});

describe("frozen work of a module that is off (D64, PR 3c)", () => {
  it("is shown to the approver and the initiator while the module is on", async () => {
    expect(await seen(approver)).toEqual({ inbox: true, palette: true, home: true, postgrest: true });
    expect(await seen(a.employee)).toMatchObject({ inbox: true, palette: true, postgrest: true });
  });

  it("with the module off leaves the three lists and PostgREST, and nobody can act on it", async () => {
    await setTih(false);
    expect(await seen(approver)).toEqual({ inbox: false, palette: false, home: false, postgrest: false });
    expect(await seen(a.employee)).toEqual({ inbox: false, palette: false, home: false, postgrest: false });

    signIn(approver);
    expect(await actOnRequest("approve", { requestId: request })).toEqual(inactive);
    expect(await actFromHome("reject", { requestId: request, comment: "no" })).toEqual(inactive);
    signIn(a.employee);
    expect(await actOnRequest("cancel", { requestId: request })).toEqual(inactive);
    // The engine itself, as the app's database role: the same answer, and no new request of the type either.
    await expect(asApp(approver, "SELECT public.workflow_approve($1, NULL)", [request])).rejects.toThrow("workflow.module_inactive");
    await expect(asApp(a.employee, "SELECT public.workflow_start('frozen', $1, $2, NULL)", [randomUUID(), approver.userId])).rejects.toThrow(
      "workflow.module_inactive",
    );
    // The request and its log are as they were.
    const { rows: [state] } = await db.query<{ status: string; actions: number }>(
      "SELECT status::text, (SELECT count(*)::int FROM public.workflow_actions WHERE request_id = r.id) AS actions FROM public.workflow_requests r WHERE id = $1",
      [request],
    );
    expect(state).toEqual({ status: "pending", actions: 1 });
  });

  it("with the module on again is back everywhere and the approval goes through", async () => {
    await setTih(true);
    expect(await seen(approver)).toEqual({ inbox: true, palette: true, home: true, postgrest: true });
    signIn(approver);
    expect(await actOnRequest("approve", { requestId: request })).toMatchObject({ success: true, data: { status: "approved" } });
  });

  it("only the platform writes the type registry, and its helper is closed to the app", async () => {
    const { rows } = await db.query<{ role: string; select: boolean; insert: boolean; helper: boolean; freeze: boolean }>(
      `SELECT r AS role,
              has_table_privilege(r, 'public.workflow_object_type_modules', 'SELECT') AS select,
              has_table_privilege(r, 'public.workflow_object_type_modules', 'INSERT, UPDATE, DELETE') AS insert,
              has_function_privilege(r, 'public.workflow_object_type_active(uuid, text)', 'EXECUTE') AS helper,
              has_function_privilege(r, 'public.notification_outbox_freeze(uuid)', 'EXECUTE') AS freeze
       FROM unnest(ARRAY['anon', 'authenticated', 'prisma_app', 'worker_app']) AS r`,
    );
    expect(Object.fromEntries(rows.map(({ role, ...rest }) => [role, rest]))).toEqual({
      anon: { select: false, insert: false, helper: false, freeze: false },
      authenticated: { select: true, insert: false, helper: false, freeze: false },
      prisma_app: { select: true, insert: false, helper: false, freeze: false },
      worker_app: { select: false, insert: false, helper: false, freeze: true },
    });
    const { rows: [table] } = await db.query<{ rls: boolean; force: boolean }>(
      "SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class WHERE oid = 'public.workflow_object_type_modules'::regclass",
    );
    expect(table).toEqual({ rls: true, force: true });
    // EC is never off, so it is never a frozen type's module.
    await expect(db.query("INSERT INTO public.workflow_object_type_modules (object_type, module) VALUES ('it_ec_type', 'ec')")).rejects.toThrow(/check constraint/);
  });
});
