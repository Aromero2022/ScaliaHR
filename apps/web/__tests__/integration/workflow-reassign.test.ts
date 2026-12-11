import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import { publishedDefinition } from "./helpers/workflows";

/**
 * D66 (Phase 11, PR 5f): the administrator's reassignment of a stalled step,
 * against the local database. A step is stalled when its request is pending and
 * none of the step's live approvers can act (ON_LEAVE, INACTIVE, TERMINATED or
 * without an account). Whoever holds admin.manage_workflows reads the tenant's
 * stalled requests (workflow_stalled_requests, through the session's own
 * client), the rest read nothing; with edit and AAL2 the Server Action gives
 * the step to one person who can act: the step's approvers are released, the
 * person approves in their place and is notified, and the history and the
 * audit record it, in one transaction. A request whose module is off stays
 * frozen (D64): not listed and not reassigned. Another tenant's request does
 * not exist for the administrator (D21). A request about the administrator, or
 * that they started, is neither listed to them nor reassigned by them: another
 * administrator gives its step (segregation of duties).
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({
  getClaims: (...args: unknown[]) => mockGetClaims(...args),
  requireAuth: (...args: unknown[]) => mockGetClaims(...args),
  requireAal2: (...args: unknown[]) => mockGetClaims(...args),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-reassign" }) }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.13" }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("next/cache", async () => {
  const actual = await vi.importActual<typeof import("next/cache")>("next/cache");
  return { ...actual, unstable_cache: (fn: () => unknown) => fn, revalidatePath: () => undefined };
});
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
}));
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({ getTenantTimeZone: async () => ({ timeZone: "America/Mexico_City" }) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { reassignWorkflowStep } = await import("@/app/(protected)/admin-center/workflows/actions");
const { default: StalledRequestsPage } = await import("@/app/(protected)/admin-center/workflows/stalled/page");
const { ToastProvider } = await import("@/components/ui/toast");
const { loadStalledRequests } = await import("@/lib/workflows/config");
const { loadRequest } = await import("@/lib/workflows/inbox");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

const FROZEN_TYPE = "it_reassign_tih";
const t = messages.workflowConfig;
const refused = (error: string) => ({ success: false, error: `${error} Código: req-reassign` });

let a: TestTenant;
let b: TestTenant;
let viewer: TestUser;
/** The approvers of each request's first step, each one unable to act in its own way (but `active`). */
let onLeave: TestUser;
let inactive: TestUser;
let terminated: TestUser;
let noAccount: TestUser;
let active: TestUser;
let frozenApprover: TestUser;
/** The second step's approver, and the person the step is given to. */
let second: TestUser;
let target: TestUser;
let otherTenantPerson: TestUser;
const requests: Record<"leave" | "inactive" | "terminated" | "noAccount" | "active" | "frozen" | "inB", string> = {
  leave: "",
  inactive: "",
  terminated: "",
  noAccount: "",
  active: "",
  frozen: "",
  inB: "",
};

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

/** One statement as prisma_app with a session's claims, as the app's asSession() runs it. */
async function asApp(tenant: TestTenant, user: TestUser, sql: string, params: unknown[], aal?: "aal2"): Promise<Record<string, unknown>[]> {
  await app.query("BEGIN");
  try {
    const claims = { sub: user.authId, tenant_id: tenant.id, role: "authenticated", ...(aal ? { aal } : {}) };
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    const { rows } = await app.query(sql, params);
    await app.query("COMMIT");
    return rows;
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

/** A one-step-then-another request about `subject`, started by the tenant's employee unless `initiator` says otherwise. */
async function startRequest(
  tenant: TestTenant,
  code: string,
  approver: TestUser,
  objectType: string,
  subject: TestUser,
  initiator: TestUser = tenant.employee,
): Promise<string> {
  await publishedDefinition(db, {
    tenantId: tenant.id,
    code,
    name: `Cambio ${code}`,
    objectType,
    steps: [{ type: "person", user: approver.userId }, { type: "person", user: second.userId }],
  });
  const [row] = await asApp(tenant, initiator, "SELECT public.workflow_start($1, $2, $3, NULL)::text AS id", [code, randomUUID(), subject.userId]);
  return row.id as string;
}

async function stalledIds(tenant: TestTenant, user: TestUser): Promise<string[]> {
  signIn(tenant, user);
  const read = await loadStalledRequests("America/Mexico_City");
  if (read.error !== null) throw new Error(read.error);
  return read.data.rows.map((r) => r.requestId);
}

async function liveApprovers(requestId: string) {
  const { rows } = await db.query<{ user_id: string; step_position: number; assignee_type: string; delegated_from_user_id: string | null }>(
    `SELECT user_id::text, step_position, assignee_type::text, delegated_from_user_id::text FROM public.workflow_request_assignees
      WHERE request_id = $1 AND kind = 'approver' AND released_at IS NULL ORDER BY step_position, user_id`,
    [requestId],
  );
  return rows;
}

async function render(run: () => Promise<ReactElement>): Promise<string> {
  return renderToStaticMarkup(createElement(ToastProvider, null, await run()));
}

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "rendered";
  } catch (error) {
    return (error as Error).message;
  }
}

beforeAll(async () => {
  await db.query("INSERT INTO public.workflow_object_types (object_type, module) VALUES ($1, 'tih')", [FROZEN_TYPE]);
  await db.query("INSERT INTO public.workflow_object_type_modules (object_type, module) VALUES ($1, 'tih')", [FROZEN_TYPE]);
  a = await world.createTenant();
  b = await world.createTenant();
  // The test world's admin role predates the split; each tenant's admin gets admin.manage_workflows (edit), as the seed's do.
  for (const tenant of [a, b]) {
    await db.query(
      "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin.manage_workflows', 'edit') ON CONFLICT DO NOTHING",
      [tenant.id, tenant.adminRoleId],
    );
  }
  const role = await world.createCustomRole(
    a.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_workflows", "view"],
    ],
    "all",
  );
  viewer = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, role, viewer.userId);
  [onLeave, inactive, terminated, noAccount, active, frozenApprover, second, target] = await Promise.all(
    Array.from({ length: 8 }, () => world.addMember(a.id, "employee")),
  );
  otherTenantPerson = await world.addMember(b.id, "employee");

  // One open request per workflow and person: each request is about someone else.
  requests.leave = await startRequest(a, "reasignar-permiso", onLeave, "it_reassign_a", a.employee);
  // About the manager, started by the employee: the subject and the initiator are two people.
  requests.inactive = await startRequest(a, "reasignar-inactivo", inactive, "it_reassign_b", a.manager);
  requests.terminated = await startRequest(a, "reasignar-baja", terminated, "it_reassign_c", a.employee);
  requests.noAccount = await startRequest(a, "reasignar-sin-cuenta", noAccount, "it_reassign_d", a.employee);
  requests.active = await startRequest(a, "reasignar-activo", active, "it_reassign_e", a.employee);
  requests.frozen = await startRequest(a, "reasignar-congelado", frozenApprover, FROZEN_TYPE, a.employee);
  const bApprover = await world.addMember(b.id, "employee");
  await publishedDefinition(db, { tenantId: b.id, code: "reasignar-b", objectType: "it_reassign_a", steps: [{ type: "person", user: bApprover.userId }] });
  [{ id: requests.inB }] = (await asApp(b, b.employee, "SELECT public.workflow_start('reasignar-b', $1, $2, NULL)::text AS id", [randomUUID(), b.employee.userId])) as {
    id: string;
  }[];

  // Then each first-step approver stops being able to act (the frozen request's approver too, so only its module keeps it out).
  await db.query("UPDATE public.users SET status = 'ON_LEAVE' WHERE id = ANY($1)", [[onLeave.userId, frozenApprover.userId]]);
  await db.query("UPDATE public.users SET status = 'INACTIVE' WHERE id = $1", [inactive.userId]);
  await db.query("UPDATE public.users SET status = 'TERMINATED' WHERE id = $1", [terminated.userId]);
  await db.query("UPDATE public.users SET auth_uid = NULL WHERE id = $1", [noAccount.userId]);
  await db.query("UPDATE public.users SET status = 'ON_LEAVE' WHERE id = $1", [bApprover.userId]);
  await db.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'tih'", [a.id]);
}, 120_000);

afterAll(async () => {
  try {
    if (a) await db.query("UPDATE public.tenant_modules SET enabled = true WHERE tenant_id = $1 AND module = 'tih'", [a.id]);
  } finally {
    await world.cleanup();
  }
  await db.query("DELETE FROM public.workflow_object_type_modules WHERE object_type = $1", [FROZEN_TYPE]);
  await db.query("DELETE FROM public.workflow_object_types WHERE object_type = $1", [FROZEN_TYPE]);
  await Promise.all([db.end(), app.end(), prisma.$disconnect()]);
});

describe("the database's side (D66, PR 5f)", () => {
  it("adds 'reassign' to the history's actions, naming the new approver and no assignee", async () => {
    const { rows } = await db.query<{ values: string[] }>("SELECT enum_range(NULL::public.workflow_action_type)::text[] AS values");
    expect(rows[0].values).toContain("reassign");
    const { rows: checks } = await db.query<{ name: string; def: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'public.workflow_actions'::regclass AND conname IN ('workflow_actions_delegate', 'workflow_actions_assignee_capacity')
        ORDER BY 1`,
    );
    expect(checks[0].def).toMatch(/'submit'[\s\S]*'cancel'[\s\S]*'reassign'[\s\S]*assignee_id IS NULL/);
    expect(checks[1].def).toMatch(/'delegate'[\s\S]*'reassign'[\s\S]*delegate_to_user_id IS NOT NULL/);
  });

  it("keeps both functions SECURITY DEFINER with an empty search_path, the read for authenticated and prisma_app, the write for prisma_app only", async () => {
    const { rows } = await db.query(
      `SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role,
              has_function_privilege('prisma_app', p.oid, 'EXECUTE') AS prisma_app
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('workflow_reassign', 'workflow_stalled_requests')
         ORDER BY 1`,
    );
    const definer = { definer: true, config: ['search_path=""'], anon: false, service_role: false, prisma_app: true };
    expect(rows).toEqual([
      { name: "workflow_reassign", ...definer, authenticated: false },
      { name: "workflow_stalled_requests", ...definer, authenticated: true },
    ]);
  });

  it("refuses the write without AAL2 or without admin.manage_workflows (edit), before reading the request", async () => {
    const call = "SELECT public.workflow_reassign($1, $2, NULL)";
    await expect(asApp(a, a.admin, call, [requests.leave, target.userId])).rejects.toThrow("workflow.not_allowed");
    await expect(asApp(a, viewer, call, [requests.leave, target.userId], "aal2")).rejects.toThrow("workflow.not_allowed");
    await expect(asApp(a, a.employee, call, [requests.leave, target.userId], "aal2")).rejects.toThrow("workflow.not_allowed");
    expect(await liveApprovers(requests.leave)).toEqual([{ user_id: onLeave.userId, step_position: 10, assignee_type: "person", delegated_from_user_id: null }]);
  });
});

describe("the stalled requests (D66, PR 5f)", () => {
  it("lists to admin.manage_workflows (edit or view) the requests whose step nobody can act on: on leave, inactive, terminated, without an account", async () => {
    const expected = [requests.leave, requests.inactive, requests.terminated, requests.noAccount].sort();
    expect((await stalledIds(a, a.admin)).sort()).toEqual(expected);
    expect((await stalledIds(a, viewer)).sort()).toEqual(expected);
  });

  it("leaves out a step someone can act on, a frozen module's request and another tenant's, and shows nothing without the key", async () => {
    const seen = await stalledIds(a, a.admin);
    expect(seen).not.toContain(requests.active);
    expect(seen).not.toContain(requests.frozen);
    expect(seen).not.toContain(requests.inB);
    expect(await stalledIds(a, a.employee)).toEqual([]);
    expect(await stalledIds(b, b.admin)).toEqual([requests.inB]);
  });

  it("names the workflow, the person, the step, who it waited on and since when", async () => {
    signIn(a, a.admin);
    const read = await loadStalledRequests("America/Mexico_City");
    const row = read.data?.rows.find((r) => r.requestId === requests.leave);
    const { rows } = await db.query<{ first_name: string; last_name: string }>("SELECT first_name, last_name FROM public.users WHERE id = $1", [onLeave.userId]);
    const { rows: subject } = await db.query<{ first_name: string; last_name: string }>("SELECT first_name, last_name FROM public.users WHERE id = $1", [a.employee.userId]);
    expect(row).toMatchObject({
      workflowCode: "reasignar-permiso",
      workflowName: "Cambio reasignar-permiso",
      objectType: "it_reassign_a",
      subjectName: `${subject[0].first_name} ${subject[0].last_name}`.trim(),
      stepNumber: 1,
      approvers: [`${rows[0].first_name} ${rows[0].last_name}`.trim()],
    });
    expect(Number.isNaN(Date.parse(row?.waitingSince ?? ""))).toBe(false);
    expect(row?.waitingLabel).not.toBe("");
  });

  it("lists at most its limit, the ones waiting longest, and says when there are more", async () => {
    signIn(a, a.admin);
    const all = await loadStalledRequests("America/Mexico_City");
    expect(all.data?.truncated).toBe(false);
    const waiting = all.data?.rows.map((r) => Date.parse(r.waitingSince)) ?? [];
    expect(waiting).toHaveLength(4);
    expect(waiting).toEqual([...waiting].sort((x, y) => x - y));
    // PostgREST applies the limit to the function's rows: the loader reads one more than it lists.
    const { data: three } = await a.admin.client.rpc("workflow_stalled_requests").limit(3);
    expect(three).toHaveLength(3);
    const capped = await loadStalledRequests("America/Mexico_City", 2);
    expect(capped.data).toEqual({ rows: all.data?.rows.slice(0, 2), truncated: true });
    expect((await loadStalledRequests("America/Mexico_City", 4)).data?.truncated).toBe(false);
  });

  it("opens the page with view (no «Reasignar») and edit (one per request), and answers 404 without the key", async () => {
    signIn(a, viewer);
    const read = await render(() => StalledRequestsPage());
    expect(read).toContain(t.stalled.heading);
    expect(read).toContain(t.stalled.readOnly);
    expect(read).not.toContain(`>${t.stalled.reassign}<`);
    signIn(a, a.admin);
    const edit = await render(() => StalledRequestsPage());
    expect(edit).not.toContain(t.stalled.readOnly);
    expect(edit.split(`>${t.stalled.reassign}<`).length - 1).toBe(4);
    signIn(a, a.employee);
    expect(await outcome(() => StalledRequestsPage())).toBe("NOT_FOUND");
  });
});

describe("the reassignment's refusals (D66, PR 5f)", () => {
  it("refuses an AAL1 session, a viewer and malformed input before the database", async () => {
    signIn(a, a.admin, "aal1");
    expect(await reassignWorkflowStep({ requestId: requests.leave, toUserId: target.userId })).toEqual({ success: false, error: t.needsMfa });
    signIn(a, viewer);
    expect(await reassignWorkflowStep({ requestId: requests.leave, toUserId: target.userId })).toEqual({ success: false, error: t.noPermission });
    signIn(a, a.admin);
    const invalid = { success: false, error: t.invalidInput };
    expect(await reassignWorkflowStep({ requestId: requests.leave, toUserId: "nobody" })).toEqual(invalid);
    expect(await reassignWorkflowStep({ requestId: requests.leave, toUserId: target.userId, extra: 1 })).toEqual(invalid);
    expect(await reassignWorkflowStep({ requestId: requests.leave, toUserId: target.userId, comment: "x".repeat(4001) })).toEqual(invalid);
  });

  it("refuses a person who cannot take the step: the subject, the initiator, the administrator, someone unable to act, someone of another tenant", async () => {
    signIn(a, a.admin);
    const invalid = refused(messages.workflowErrors.invalidReassign);
    for (const person of [a.employee, a.admin, inactive, otherTenantPerson]) {
      expect(await reassignWorkflowStep({ requestId: requests.leave, toUserId: person.userId })).toEqual(invalid);
    }
    // A request about the manager, started by the employee: its subject and its initiator are refused.
    expect(await reassignWorkflowStep({ requestId: requests.inactive, toUserId: a.manager.userId })).toEqual(invalid);
    expect(await reassignWorkflowStep({ requestId: requests.inactive, toUserId: a.employee.userId })).toEqual(invalid);
    expect(await liveApprovers(requests.leave)).toEqual([{ user_id: onLeave.userId, step_position: 10, assignee_type: "person", delegated_from_user_id: null }]);
  });

  it("refuses a step someone can act on, a frozen module's request and another tenant's request", async () => {
    signIn(a, a.admin);
    expect(await reassignWorkflowStep({ requestId: requests.active, toUserId: target.userId })).toEqual(refused(messages.workflowErrors.notStalled));
    expect(await reassignWorkflowStep({ requestId: requests.frozen, toUserId: target.userId })).toEqual(refused(messages.workflowErrors.moduleInactive));
    expect(await reassignWorkflowStep({ requestId: requests.inB, toUserId: target.userId })).toEqual(refused(messages.workflowErrors.notFound));
    expect(await liveApprovers(requests.inB)).toHaveLength(1);
  });
});

describe("a reassignment (D66, PR 5f)", () => {
  it("gives the step to the person, in one transaction with its history, notice and audit, and leaves the list", async () => {
    signIn(a, a.admin);
    const before = new Date();
    const result = await reassignWorkflowStep({ requestId: requests.leave, toUserId: target.userId, comment: "  Ana está de permiso.  " });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.stalled?.rows.map((r) => r.requestId).sort()).toEqual([requests.inactive, requests.terminated, requests.noAccount].sort());

    expect(await liveApprovers(requests.leave)).toEqual([{ user_id: target.userId, step_position: 10, assignee_type: "person", delegated_from_user_id: null }]);
    const { rows: released } = await db.query("SELECT released_at IS NOT NULL AS released FROM public.workflow_request_assignees WHERE request_id = $1 AND user_id = $2", [
      requests.leave,
      onLeave.userId,
    ]);
    expect(released).toEqual([{ released: true }]);

    const { rows: log } = await db.query(
      `SELECT action::text, actor_user_id::text, assignee_id, delegate_to_user_id::text, comment, step_position
         FROM public.workflow_actions WHERE request_id = $1 AND action = 'reassign'`,
      [requests.leave],
    );
    expect(log).toEqual([
      { action: "reassign", actor_user_id: a.admin.userId, assignee_id: null, delegate_to_user_id: target.userId, comment: "Ana está de permiso.", step_position: 10 },
    ]);

    const { rows: notices } = await db.query(
      "SELECT channel::text FROM public.notification_outbox WHERE workflow_request_id = $1 AND recipient_user_id = $2 AND event_type = 'workflow.assigned' ORDER BY 1",
      [requests.leave, target.userId],
    );
    expect(notices).toEqual([{ channel: "email" }, { channel: "push" }]);

    const { rows: audit } = await db.query(
      `SELECT user_id::text AS actor_id, entity, entity_id, diff FROM public.audit_logs
        WHERE tenant_id = $1 AND action = 'WORKFLOW_STEP_REASSIGNED' AND created_at >= $2`,
      [a.id, before],
    );
    expect(audit).toEqual([
      { actor_id: a.admin.userId, entity: "workflow_request", entity_id: requests.leave, diff: { step: 10, to_user_id: target.userId, released: 1 } },
    ]);
  });

  it("lets the new approver see the history (with «Reasignó a») and approve, and the request goes on to its next step", async () => {
    signIn(a, target);
    const read = await loadRequest(target.userId, requests.leave);
    expect(read.failure).toBeNull();
    const entry = read.data?.log.find((e) => e.action === "reassign");
    const { rows } = await db.query<{ first_name: string; last_name: string }>("SELECT first_name, last_name FROM public.users WHERE id = $1", [target.userId]);
    expect(entry?.delegateName).toBe(`${rows[0].first_name} ${rows[0].last_name}`.trim());
    expect(read.data?.actions).toContain("approve");

    const [{ status }] = await asApp(a, target, "SELECT public.workflow_approve($1, NULL)::text AS status", [requests.leave]);
    expect(status).toBe("pending");
    expect(await liveApprovers(requests.leave)).toEqual([{ user_id: second.userId, step_position: 20, assignee_type: "person", delegated_from_user_id: null }]);
  });

  it("is refused once the step is no longer stalled", async () => {
    signIn(a, a.admin);
    expect(await reassignWorkflowStep({ requestId: requests.leave, toUserId: active.userId })).toEqual(refused(messages.workflowErrors.notStalled));
  });

  it("names a step by its place in the route: stalled again on its second step (position 20), it says 2", async () => {
    await db.query("UPDATE public.users SET status = 'ON_LEAVE' WHERE id = $1", [second.userId]);
    const { rows } = await db.query<{ first_name: string; last_name: string }>("SELECT first_name, last_name FROM public.users WHERE id = $1", [second.userId]);
    signIn(a, a.admin);
    const read = await loadStalledRequests("America/Mexico_City");
    expect(read.data?.rows.find((r) => r.requestId === requests.leave)).toMatchObject({
      stepNumber: 2,
      approvers: [`${rows[0].first_name} ${rows[0].last_name}`.trim()],
    });
  });
});

describe("segregation of duties (D66, PR 5f)", () => {
  /** Stalled requests about the administrator and started by them, and a second administrator with edit. */
  let aboutAdmin: string;
  let byAdmin: string;
  let editor: TestUser;

  beforeAll(async () => {
    const [approverAbout, approverBy] = await Promise.all([world.addMember(a.id, "employee"), world.addMember(a.id, "employee")]);
    aboutAdmin = await startRequest(a, "reasignar-sobre-admin", approverAbout, "it_reassign_f", a.admin);
    byAdmin = await startRequest(a, "reasignar-del-admin", approverBy, "it_reassign_g", a.employee, a.admin);
    await db.query("UPDATE public.users SET status = 'ON_LEAVE' WHERE id = ANY($1)", [[approverAbout.userId, approverBy.userId]]);
    const role = await world.createCustomRole(
      a.id,
      [
        ["admin_center.access", "view"],
        ["admin.manage_workflows", "edit"],
      ],
      "all",
    );
    editor = await world.addMember(a.id, "employee");
    await world.grantRoleTo(a.id, role, editor.userId);
  }, 60_000);

  it("does not list to the administrator a request about them or that they started; another administrator sees both", async () => {
    const own = await stalledIds(a, a.admin);
    expect(own).not.toContain(aboutAdmin);
    expect(own).not.toContain(byAdmin);
    expect(await stalledIds(a, editor)).toEqual(expect.arrayContaining([aboutAdmin, byAdmin]));
    expect(await stalledIds(a, viewer)).toEqual(expect.arrayContaining([aboutAdmin, byAdmin]));
  });

  it("refuses the administrator's reassignment of either, in the database too, and another administrator gives the step", async () => {
    signIn(a, a.admin);
    const notAllowed = refused(messages.workflowErrors.notAllowed);
    expect(await reassignWorkflowStep({ requestId: aboutAdmin, toUserId: target.userId })).toEqual(notAllowed);
    expect(await reassignWorkflowStep({ requestId: byAdmin, toUserId: target.userId })).toEqual(notAllowed);
    const call = "SELECT public.workflow_reassign($1, $2, NULL)";
    await expect(asApp(a, a.admin, call, [aboutAdmin, target.userId], "aal2")).rejects.toThrow("workflow.not_allowed");
    await expect(asApp(a, a.admin, call, [byAdmin, target.userId], "aal2")).rejects.toThrow("workflow.not_allowed");
    const { rows: log } = await db.query("SELECT count(*)::int AS n FROM public.workflow_actions WHERE request_id = ANY($1) AND action = 'reassign'", [
      [aboutAdmin, byAdmin],
    ]);
    expect(log).toEqual([{ n: 0 }]);

    signIn(a, editor);
    expect((await reassignWorkflowStep({ requestId: byAdmin, toUserId: target.userId })).success).toBe(true);
    expect(await liveApprovers(byAdmin)).toEqual([{ user_id: target.userId, step_position: 10, assignee_type: "person", delegated_from_user_id: null }]);
  });
});
