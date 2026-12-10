import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { publishedDefinition } from "./helpers/workflows";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D59 (Phase 10, PR 6): configuring workflows in Admin Center, against the
 * local database. The real Server Actions run with each person's own session
 * (claims, Supabase client and prisma_app with the claims): only the tenant's
 * configuration admin edits and publishes; another tenant neither sees nor
 * touches; a published version does not change, for any role; publishing
 * retires the previous version while the open requests keep theirs; an
 * invalid definition is not published; and an edit and a publish never
 * interleave.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-workflow-config" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-config", "x-forwarded-for": "203.0.113.20" }) }));
// The tenant's time zone is read through unstable_cache (D42): outside a request, straight from the database.
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const actions = await import("@/app/(protected)/admin-center/workflows/actions");
const { loadWorkflow, loadWorkflowList } = await import("@/lib/workflows/config");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.workflowConfig;
const e = messages.workflowErrors;
/** A refusal's text carries the request id (D27). */
const refused = (text: string) => ({ success: false, error: `${text} Código: req-workflow-config` });

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let approverOne: TestUser;
let approverTwo: TestUser;
let ccPerson: TestUser;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

/** The draft's updated_at as the page gets it: the version the administrator saw. */
async function seen(definitionId: string): Promise<string> {
  const { rows } = await db.query<{ u: string }>("SELECT to_jsonb(updated_at) #>> '{}' AS u FROM public.workflow_definitions WHERE id = $1", [definitionId]);
  return rows[0].u;
}

async function definitionState(definitionId: string) {
  const { rows } = await db.query(
    `SELECT code, version, name, description, status::text AS status, retired_at IS NOT NULL AS retired, deleted_at IS NOT NULL AS deleted
     FROM public.workflow_definitions WHERE id = $1`,
    [definitionId],
  );
  return rows[0];
}

/** The live route: each step in order with its live participants. */
async function route(definitionId: string) {
  const { rows } = await db.query(
    `SELECT s.position, s.assignee_type::text AS type, s.role_id, s.group_id, s.user_id,
            coalesce((SELECT json_agg(json_build_object('role', p.participant_role, 'type', p.assignee_type, 'user', p.user_id) ORDER BY p.created_at)
                      FROM public.workflow_step_participants p WHERE p.step_id = s.id AND p.deleted_at IS NULL), '[]') AS participants
     FROM public.workflow_steps s WHERE s.definition_id = $1 AND s.deleted_at IS NULL ORDER BY s.position`,
    [definitionId],
  );
  return rows;
}

async function steps(definitionId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM public.workflow_steps WHERE definition_id = $1 AND deleted_at IS NULL ORDER BY position",
    [definitionId],
  );
  return rows.map((r) => r.id);
}

/** prisma_app acting for a user, as the app does: the request's claims, committed. */
async function asApp(tenant: TestTenant, user: TestUser, sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: user.authId, tenant_id: tenant.id, role: "authenticated" })]);
    const { rows } = await app.query(sql, params);
    await app.query("COMMIT");
    return rows;
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

async function create(code: string, name = code): Promise<string> {
  const result = await actions.createWorkflow({ code, name, objectType: "ec_job_information", description: "" });
  if (!result.success) throw new Error(`${code}: ${result.error}`);
  return result.data.definitionId;
}

async function addPersonStep(definitionId: string, user: TestUser): Promise<void> {
  const result = await actions.saveWorkflowStep({ definitionId, updatedAt: await seen(definitionId), target: { assigneeType: "person", userId: user.userId } });
  if (!result.success) throw new Error(result.error);
}

async function auditRows(entityId: string) {
  const { rows } = await db.query(
    `SELECT action, user_id, host(ip) AS ip, user_agent, diff FROM public.audit_logs
     WHERE entity = 'workflow_definition' AND entity_id = $1 ORDER BY created_at, action`,
    [entityId],
  );
  return rows;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  approverOne = await world.addMember(a.id, "employee");
  approverTwo = await world.addMember(a.id, "employee");
  ccPerson = await world.addMember(a.id, "employee");
  for (const tenant of [a, b]) {
    // The configuration permission (D66, PR 5f: admin.manage_workflows): edit for each tenant's admin role, view
    // for its manager role, which reads the configuration and changes nothing.
    await db.query(
      `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
       VALUES ($1, $2, 'admin.manage_workflows', 'edit'), ($1, $3, 'admin.manage_workflows', 'view') ON CONFLICT DO NOTHING`,
      [tenant.id, tenant.adminRoleId, tenant.managerRoleId],
    );
    // This suite writes more than the default 30 a minute (D28): the tenant's own limit.
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600`,
      [tenant.id],
    );
  }
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end(), prisma.$disconnect()]);
  }
});

describe("workflow configuration: catalog (D59, PR 6)", () => {
  it("publishing and new versions are SECURITY DEFINER with an empty search_path, executable by prisma_app only; the guards by no app role", async () => {
    const { rows } = await db.query<{ name: string; definer: boolean; config: string[] | null; executors: string[] }>(
      `SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
              array(SELECT r FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app', 'email_enqueuer']) AS r
                    WHERE has_function_privilege(r, p.oid, 'EXECUTE') ORDER BY r) AS executors
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname IN ('workflow_new_version', 'workflow_publish', 'workflow_route_guard', 'workflow_definition_guard')
       ORDER BY p.proname`,
    );
    expect(rows).toEqual([
      { name: "workflow_definition_guard", definer: true, config: ['search_path=""'], executors: [] },
      { name: "workflow_new_version", definer: true, config: ['search_path=""'], executors: ["prisma_app"] },
      { name: "workflow_publish", definer: true, config: ['search_path=""'], executors: ["prisma_app"] },
      { name: "workflow_route_guard", definer: true, config: ['search_path=""'], executors: [] },
    ]);
  });

  it("the Data API reads the configuration and writes none of it", async () => {
    const { rows } = await db.query<{ table: string; insert: boolean; update: boolean; select: boolean }>(
      `SELECT t AS table, has_any_column_privilege('authenticated', 'public.' || t, 'INSERT') AS insert,
              has_any_column_privilege('authenticated', 'public.' || t, 'UPDATE') AS update,
              has_any_column_privilege('authenticated', 'public.' || t, 'SELECT') AS select
       FROM unnest(ARRAY['workflow_definitions', 'workflow_steps', 'workflow_step_participants']) AS t ORDER BY t`,
    );
    expect(rows).toEqual([
      { table: "workflow_definitions", insert: false, update: false, select: true },
      { table: "workflow_step_participants", insert: false, update: false, select: true },
      { table: "workflow_steps", insert: false, update: false, select: true },
    ]);
  });
});

describe("workflow configuration: only the tenant's configuration admin edits and publishes", () => {
  it("the admin creates a draft, with its audit entry", async () => {
    signIn(a, a.admin);
    const id = await create("alta", "Alta de personal");
    expect(await definitionState(id)).toEqual({
      code: "alta",
      version: 1,
      name: "Alta de personal",
      description: null,
      status: "draft",
      retired: false,
      deleted: false,
    });
    expect(await auditRows(id)).toEqual([
      {
        action: "WORKFLOW_CREATED",
        user_id: a.admin.userId,
        ip: "203.0.113.20",
        user_agent: "vitest-config",
        diff: { code: "alta", version: 1, name: "Alta de personal", object_type: "ec_job_information" },
      },
    ]);
  });

  it("refuses everyone else in the app, and the database refuses them too", async () => {
    signIn(a, a.admin);
    const id = await create("sin-permiso");
    const before = await definitionState(id);
    const input = { definitionId: id, updatedAt: await seen(id), name: "Cambiado", description: "" };

    signIn(a, a.manager); // admin.manage_workflows at view: reads the configuration, changes none of it
    expect((await loadWorkflowList()).data?.map((w) => w.code)).toContain("sin-permiso");
    expect(await actions.updateWorkflowDetails(input)).toEqual({ success: false, error: t.noPermission });
    expect(await actions.createWorkflow({ code: "del-jefe", name: "Del jefe", objectType: "ec_job_information" })).toEqual({ success: false, error: t.noPermission });
    signIn(a, a.employee);
    expect(await actions.publishWorkflow({ definitionId: id, updatedAt: input.updatedAt })).toEqual({ success: false, error: t.noPermission });
    signIn(a, a.admin, "aal1");
    expect(await actions.updateWorkflowDetails(input)).toEqual({ success: false, error: t.needsMfa });
    mockGetClaims.mockResolvedValue(null);
    expect(await actions.updateWorkflowDetails(input)).toEqual({ success: false, error: e.noSession });
    signIn(a, a.admin);
    expect(await actions.createWorkflow({ code: "Mayúsculas", name: "X", objectType: "ec_job_information" })).toEqual({ success: false, error: t.validation.code });
    // D66 (PR 5f): the object type is one of the closed list.
    expect(await actions.createWorkflow({ code: "libre", name: "X", objectType: "obj_libre" })).toEqual({ success: false, error: t.validation.objectType });
    expect(await actions.updateWorkflowDetails({ ...input, extra: true })).toEqual({ success: false, error: t.invalidInput });

    // Past the app: prisma_app with the employee's claims, and the Data API.
    await expect(asApp(a, a.employee, "SELECT public.workflow_publish($1, now())", [id])).rejects.toMatchObject({ message: "workflow.not_allowed" });
    await expect(asApp(a, a.employee, "SELECT public.workflow_new_version('alta')")).rejects.toMatchObject({ message: "workflow.not_allowed" });
    await expect(
      asApp(a, a.employee, "INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type) VALUES ($1, 'colada', 'Colada', 'ec_job_information')", [a.id]),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await asApp(a, a.manager, "UPDATE public.workflow_definitions SET name = 'Cambiado' WHERE id = $1 RETURNING id", [id])).toEqual([]);
    const rpc = await a.admin.client.rpc("workflow_publish", { p_definition_id: id, p_expected_updated_at: input.updatedAt });
    expect(rpc.data).toBeNull();
    expect(rpc.error?.code).toBe("42501");
    const insert = await a.admin.client.from("workflow_definitions").insert({ tenant_id: a.id, code: "directa", name: "Directa", object_type: "ec_job_information" });
    expect(insert.error?.code).toBe("42501");
    expect(await definitionState(id)).toEqual(before);
  });

  it("two administrators creating the same code at once: one draft, and the other is told the code is taken", async () => {
    signIn(a, a.admin);
    const input = { code: "carrera", name: "Carrera", objectType: "ec_job_information" };
    const results = await Promise.all([actions.createWorkflow(input), actions.createWorkflow(input)]);
    expect(results.filter((r) => r.success)).toHaveLength(1);
    expect(results.filter((r) => !r.success)).toEqual([refused(t.codeTaken)]);
    expect((await db.query("SELECT count(*)::int AS n FROM public.workflow_definitions WHERE tenant_id = $1 AND code = 'carrera'", [a.id])).rows).toEqual([{ n: 1 }]);
  });

  it("never reuses a code in the tenant, not even a deleted draft's", async () => {
    signIn(a, a.admin);
    const id = await create("temporal");
    expect(await actions.deleteWorkflowDraft({ definitionId: id, updatedAt: await seen(id) })).toEqual({ success: true, data: {} });
    expect((await definitionState(id)).deleted).toBe(true);
    expect((await auditRows(id)).map((r) => r.action)).toEqual(["WORKFLOW_CREATED", "WORKFLOW_DRAFT_DELETED"]);
    expect(await actions.createWorkflow({ code: "temporal", name: "Otra", objectType: "ec_job_information" })).toEqual(refused(t.codeTaken));
    expect(await actions.createWorkflow({ code: "alta", name: "Otra", objectType: "ec_job_information" })).toEqual(refused(t.codeTaken));
  });
});

describe("workflow configuration: another tenant neither sees nor touches", () => {
  it("B's configuration admin reads none of A's workflows", async () => {
    signIn(a, a.admin);
    const id = await create("ajena");
    await addPersonStep(id, approverOne);
    signIn(b, b.admin);
    const list = await loadWorkflowList();
    expect(list.error).toBeNull();
    expect(list.data?.map((w) => w.code)).toEqual([]);
    expect(await loadWorkflow(id)).toEqual({ data: null, error: null });
    const { data, error } = await b.admin.client.from("workflow_steps").select("id").eq("definition_id", id);
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it("B's configuration admin changes nothing of A's, whatever ids it sends", async () => {
    signIn(a, a.admin);
    const id = await create("intocable");
    await addPersonStep(id, approverOne);
    const [stepId] = await steps(id);
    const token = await seen(id);
    const before = { definition: await definitionState(id), route: await route(id) };

    signIn(b, b.admin);
    const draft = { definitionId: id, updatedAt: token };
    const notDraft = refused(e.notDraft);
    expect(await actions.updateWorkflowDetails({ ...draft, name: "Tomado por B", description: "" })).toEqual(notDraft);
    expect(await actions.saveWorkflowStep({ ...draft, stepId, target: { assigneeType: "direct_manager" } })).toEqual(notDraft);
    expect(await actions.saveWorkflowStep({ ...draft, target: { assigneeType: "direct_manager" } })).toEqual(notDraft);
    expect(await actions.addWorkflowParticipant({ ...draft, stepId, participantRole: "cc", target: { assigneeType: "second_manager" } })).toEqual(notDraft);
    expect(await actions.removeWorkflowStep({ ...draft, stepId })).toEqual(notDraft);
    expect(await actions.moveWorkflowStep({ ...draft, stepId, direction: "down" })).toEqual(notDraft);
    expect(await actions.deleteWorkflowDraft(draft)).toEqual(notDraft);
    expect(await actions.publishWorkflow(draft)).toEqual(notDraft);
    expect(await actions.createWorkflowVersion({ code: "intocable" })).toEqual(refused(e.noPublishedVersion));
    // Reading it again is no way in either: the same answer as for a version that does not exist (D21).
    expect(await actions.reloadWorkflowView({ definitionId: id })).toEqual({ success: false, error: e.notDraft });
    expect(await actions.reloadWorkflowView({ definitionId: randomUUID() })).toEqual({ success: false, error: e.notDraft });
    // A code A has published ("alta", above) is no more B's: B has no published version of it.
    expect(await actions.createWorkflowVersion({ code: "alta" })).toEqual(refused(e.noPublishedVersion));
    expect({ definition: await definitionState(id), route: await route(id) }).toEqual(before);
    expect(await seen(id)).toBe(token);
  });

  it("A's route cannot name B's roles, groups or people", async () => {
    signIn(a, a.admin);
    const id = await create("cruzada");
    await addPersonStep(id, approverOne);
    const [stepId] = await steps(id);
    const before = await route(id);
    const unavailable = refused(t.targetUnavailable);
    expect(await actions.saveWorkflowStep({ definitionId: id, updatedAt: await seen(id), stepId, target: { assigneeType: "rbp_role", roleId: b.adminRoleId } })).toEqual(unavailable);
    expect(await actions.saveWorkflowStep({ definitionId: id, updatedAt: await seen(id), target: { assigneeType: "person", userId: b.employee.userId } })).toEqual(unavailable);
    expect(
      await actions.addWorkflowParticipant({ definitionId: id, updatedAt: await seen(id), stepId, participantRole: "cc", target: { assigneeType: "dynamic_group", groupId: b.managerGroupId } }),
    ).toEqual(unavailable);
    expect(await route(id)).toEqual(before);
  });
});

describe("workflow configuration: the route, publishing and the open requests", () => {
  let v1: string;
  let v2: string;
  let r1: string;

  it("the admin builds the route: steps, order, contributors and CC", async () => {
    signIn(a, a.admin);
    // "alta" has no published version yet: its v1 is the draft created above, and there is nothing to copy.
    expect(await actions.createWorkflowVersion({ code: "alta" })).toEqual(refused(e.noPublishedVersion));
    v1 = (await db.query<{ id: string }>("SELECT id FROM public.workflow_definitions WHERE tenant_id = $1 AND code = 'alta'", [a.id])).rows[0].id;
    await addPersonStep(v1, approverOne);
    await addPersonStep(v1, a.manager);
    let [first, second] = await steps(v1);
    const saved = await actions.saveWorkflowStep({ definitionId: v1, updatedAt: await seen(v1), stepId: second, target: { assigneeType: "person", userId: a.manager.userId } });
    // An edit returns the version as saved, with the draft's new updated_at for the next edit.
    expect(saved.success && saved.data.view?.steps.map((s) => s.target)).toEqual([
      expect.objectContaining({ assigneeType: "person", userId: approverOne.userId }),
      expect.objectContaining({ assigneeType: "person", userId: a.manager.userId }),
    ]);
    expect(saved.success && saved.data.view?.definition.updatedAt).toBe(await seen(v1));
    expect(await actions.moveWorkflowStep({ definitionId: v1, updatedAt: await seen(v1), stepId: second, direction: "up" })).toMatchObject({ success: true, data: { place: 1 } });
    expect((await route(v1)).map((s) => s.user_id)).toEqual([a.manager.userId, approverOne.userId]);
    expect(await actions.moveWorkflowStep({ definitionId: v1, updatedAt: await seen(v1), stepId: second, direction: "up" })).toEqual(refused(t.noNeighbor));
    expect(await actions.moveWorkflowStep({ definitionId: v1, updatedAt: await seen(v1), stepId: second, direction: "down" })).toMatchObject({ success: true, data: { place: 2 } });
    [first, second] = await steps(v1);
    expect((await route(v1)).map((s) => s.user_id)).toEqual([approverOne.userId, a.manager.userId]);

    const cc = { definitionId: v1, stepId: first, participantRole: "cc", target: { assigneeType: "person", userId: ccPerson.userId } };
    const added = await actions.addWorkflowParticipant({ ...cc, updatedAt: await seen(v1) });
    expect(added.success).toBe(true);
    expect(await actions.addWorkflowParticipant({ ...cc, updatedAt: await seen(v1) })).toEqual(refused(t.participantExists));
    expect(
      (await actions.addWorkflowParticipant({ ...cc, updatedAt: await seen(v1), participantRole: "contributor", target: { assigneeType: "second_manager" } })).success,
    ).toBe(true);
    const contributor = (await db.query<{ id: string }>("SELECT id FROM public.workflow_step_participants WHERE step_id = $1 AND participant_role = 'contributor'", [first])).rows[0].id;
    expect(await actions.removeWorkflowParticipant({ definitionId: v1, updatedAt: await seen(v1), participantId: contributor })).toMatchObject({ success: true });
    expect(await actions.updateWorkflowDetails({ definitionId: v1, updatedAt: await seen(v1), name: "Alta de personal", description: "Contrataciones" })).toMatchObject({ success: true });

    // A third step, then removed with its participant.
    await addPersonStep(v1, approverTwo);
    const third = (await steps(v1))[2];
    await actions.addWorkflowParticipant({ definitionId: v1, updatedAt: await seen(v1), stepId: third, participantRole: "cc", target: { assigneeType: "direct_manager" } });
    expect(await actions.removeWorkflowStep({ definitionId: v1, updatedAt: await seen(v1), stepId: third })).toMatchObject({ success: true });
    expect((await db.query("SELECT count(*)::int AS n FROM public.workflow_step_participants WHERE step_id = $1 AND deleted_at IS NULL", [third])).rows).toEqual([{ n: 0 }]);

    expect(await route(v1)).toEqual([
      expect.objectContaining({ type: "person", user_id: approverOne.userId, participants: [{ role: "cc", type: "person", user: ccPerson.userId }] }),
      expect.objectContaining({ type: "person", user_id: a.manager.userId, participants: [] }),
    ]);
    const changes = (await auditRows(v1)).filter((r) => r.action === "WORKFLOW_DRAFT_UPDATED").map((r) => r.diff.change);
    expect(changes).toEqual([
      "step_added", "step_added", "step_changed", "step_moved", "step_moved", "participant_added", "participant_added",
      "participant_removed", "details", "step_added", "participant_added", "step_removed",
    ]);
  });

  it("an edit with a version the administrator no longer sees is refused, and the version can be read again", async () => {
    signIn(a, a.admin);
    const old = await seen(v1);
    await actions.updateWorkflowDetails({ definitionId: v1, updatedAt: old, name: "Alta de personal", description: "Contrataciones" });
    const before = { definition: await definitionState(v1), route: await route(v1) };
    expect(await actions.updateWorkflowDetails({ definitionId: v1, updatedAt: old, name: "Vieja", description: "" })).toEqual(refused(e.draftChanged));
    expect(await actions.saveWorkflowStep({ definitionId: v1, updatedAt: old, target: { assigneeType: "direct_manager" } })).toEqual(refused(e.draftChanged));
    expect(await actions.publishWorkflow({ definitionId: v1, updatedAt: old })).toEqual(refused(e.draftChanged));
    expect({ definition: await definitionState(v1), route: await route(v1) }).toEqual(before);
    // What the editor does next: it reads the draft again and carries its current updated_at.
    const reread = await actions.reloadWorkflowView({ definitionId: v1 });
    expect(reread.success && reread.data.view.definition.updatedAt).toBe(await seen(v1));
  });

  it("publishes the first version, with its audit entry", async () => {
    signIn(a, a.admin);
    const published = await actions.publishWorkflow({ definitionId: v1, updatedAt: await seen(v1) });
    expect(published).toMatchObject({ success: true, data: { version: 1 } });
    // The editor shows the version as saved: the action returns it (no route render, see the Server Actions).
    expect(published.success && published.data.view?.definition).toMatchObject({ id: v1, status: "published", updatedAt: await seen(v1) });
    expect((await definitionState(v1)).status).toBe("published");
    expect((await auditRows(v1)).at(-1)).toMatchObject({
      action: "WORKFLOW_PUBLISHED",
      user_id: a.admin.userId,
      diff: { code: "alta", version: 1, retired_version: null, steps: 2 },
    });
  });

  it("a published version does not change: not from the app, not from prisma_app, not even from the owner", async () => {
    signIn(a, a.admin);
    const before = { definition: await definitionState(v1), route: await route(v1) };
    const [first] = await steps(v1);
    const token = await seen(v1);
    const notDraft = refused(e.notDraft);
    expect(await actions.updateWorkflowDetails({ definitionId: v1, updatedAt: token, name: "Cambiada", description: "" })).toEqual(notDraft);
    expect(await actions.saveWorkflowStep({ definitionId: v1, updatedAt: token, stepId: first, target: { assigneeType: "direct_manager" } })).toEqual(notDraft);
    expect(await actions.removeWorkflowStep({ definitionId: v1, updatedAt: token, stepId: first })).toEqual(notDraft);
    expect(await actions.deleteWorkflowDraft({ definitionId: v1, updatedAt: token })).toEqual(notDraft);
    expect(await actions.publishWorkflow({ definitionId: v1, updatedAt: token })).toEqual(notDraft);
    expect(await asApp(a, a.admin, "UPDATE public.workflow_steps SET user_id = $2 WHERE id = $1 RETURNING id", [first, approverTwo.userId])).toEqual([]);
    await expect(db.query("UPDATE public.workflow_steps SET user_id = $2 WHERE id = $1", [first, approverTwo.userId])).rejects.toMatchObject({ message: "workflow.not_draft" });
    await expect(db.query("UPDATE public.workflow_definitions SET name = 'Cambiada' WHERE id = $1", [v1])).rejects.toMatchObject({ message: "workflow.not_draft" });
    expect({ definition: await definitionState(v1), route: await route(v1) }).toEqual(before);
  });

  it("a request starts on the published version", async () => {
    r1 = (await asApp(a, a.employee, "SELECT public.workflow_start('alta', $1, $2, NULL)::text AS id", [randomUUID(), a.employee.userId]))[0].id as string;
    expect((await db.query("SELECT definition_id FROM public.workflow_requests WHERE id = $1", [r1])).rows).toEqual([{ definition_id: v1 }]);
  });

  it("a change is a new draft version, copied from the published one; one draft at a time", async () => {
    signIn(a, a.admin);
    const created = await actions.createWorkflowVersion({ code: "alta" });
    if (!created.success) throw new Error(created.error);
    v2 = created.data.definitionId;
    expect(created.data.version).toBe(2);
    const strip = (rows: Record<string, unknown>[]) => rows.map(({ type, user_id, participants }) => ({ type, user_id, participants }));
    expect(strip(await route(v2))).toEqual(strip(await route(v1)));
    expect(await definitionState(v2)).toMatchObject({ code: "alta", version: 2, name: "Alta de personal", description: "Contrataciones", status: "draft" });
    expect((await auditRows(v2)).map((r) => [r.action, r.diff])).toEqual([["WORKFLOW_DRAFT_CREATED", { code: "alta", version: 2, from_version: 1 }]]);
    expect(await actions.createWorkflowVersion({ code: "alta" })).toEqual(refused(e.draftExists));
  });

  it("publishing v2 retires v1 in the same transaction, and the open request keeps v1's route", async () => {
    signIn(a, a.admin);
    const [first] = await steps(v2);
    expect(
      (await actions.saveWorkflowStep({ definitionId: v2, updatedAt: await seen(v2), stepId: first, target: { assigneeType: "person", userId: approverTwo.userId } })).success,
    ).toBe(true);
    const v1Route = await route(v1);
    const publishedV2 = await actions.publishWorkflow({ definitionId: v2, updatedAt: await seen(v2) });
    expect(publishedV2).toMatchObject({ success: true, data: { version: 2 } });
    expect(publishedV2.success && publishedV2.data.view?.versions.map((v) => [v.version, v.status])).toEqual([[2, "published"], [1, "retired"]]);
    expect(await definitionState(v1)).toMatchObject({ status: "retired", retired: true });
    expect(await definitionState(v2)).toMatchObject({ status: "published", retired: false });
    expect((await auditRows(v2)).at(-1)).toMatchObject({ action: "WORKFLOW_PUBLISHED", diff: { version: 2, retired_version: 1, steps: 2 } });
    // Retired and published at the same instant: one transaction.
    const { rows: [times] } = await db.query<{ same: boolean }>(
      "SELECT (SELECT retired_at FROM public.workflow_definitions WHERE id = $1) = (SELECT published_at FROM public.workflow_definitions WHERE id = $2) AS same",
      [v1, v2],
    );
    expect(times.same).toBe(true);
    expect(await route(v1)).toEqual(v1Route);

    // R1 stays on v1: its first approver is still approverOne, through a send back and a resubmit.
    expect((await asApp(a, approverOne, "SELECT public.workflow_send_back($1, 'Falta un dato')::text AS status", [r1]))[0].status).toBe("sent_back");
    expect((await asApp(a, a.employee, "SELECT public.workflow_resubmit($1, NULL)::text AS status", [r1]))[0].status).toBe("pending");
    await expect(asApp(a, approverTwo, "SELECT public.workflow_approve($1, NULL)", [r1])).rejects.toMatchObject({ message: "workflow.not_your_step" });
    expect((await asApp(a, approverOne, "SELECT public.workflow_approve($1, NULL)::text AS status", [r1]))[0].status).toBe("pending");
    expect((await asApp(a, a.manager, "SELECT public.workflow_approve($1, NULL)::text AS status", [r1]))[0].status).toBe("approved");
    expect((await db.query("SELECT definition_id FROM public.workflow_requests WHERE id = $1", [r1])).rows).toEqual([{ definition_id: v1 }]);

    // A new request runs on v2, whose first approver is approverTwo.
    const subject = await world.addMember(a.id, "employee");
    const r2 = (await asApp(a, a.employee, "SELECT public.workflow_start('alta', $1, $2, NULL)::text AS id", [randomUUID(), subject.userId]))[0].id as string;
    expect((await db.query("SELECT definition_id FROM public.workflow_requests WHERE id = $1", [r2])).rows).toEqual([{ definition_id: v2 }]);
    const { rows: assignees } = await db.query(
      "SELECT user_id FROM public.workflow_request_assignees WHERE request_id = $1 AND kind = 'approver' AND released_at IS NULL",
      [r2],
    );
    expect(assignees.map((r) => r.user_id)).toEqual([approverTwo.userId]);
  });
});

describe("workflow configuration: an invalid definition is not published", () => {
  it("a draft without steps, or naming someone who cannot act, stays a draft", async () => {
    signIn(a, a.admin);
    const id = await create("invalida");
    const publish = async () => actions.publishWorkflow({ definitionId: id, updatedAt: await seen(id) });
    expect(await publish()).toEqual(refused(e.emptyDefinition));

    const inactive = await world.addMember(a.id, "employee");
    await db.query("UPDATE public.users SET status = 'INACTIVE' WHERE id = $1", [inactive.userId]);
    const noAccount = await world.addMember(a.id, "employee");
    await db.query("UPDATE public.users SET auth_uid = NULL WHERE id = $1", [noAccount.userId]);
    const nobodysRole = randomUUID();
    const emptyGroup = randomUUID();
    await db.query("INSERT INTO public.permission_roles (id, tenant_id, name) VALUES ($1, $2, 'Rol sin nadie')", [nobodysRole, a.id]);
    await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'Grupo sin nadie')", [emptyGroup, a.id]);

    await addPersonStep(id, approverOne);
    const [stepId] = await steps(id);
    const setApprover = async (target: Record<string, string>) => {
      const result = await actions.saveWorkflowStep({ definitionId: id, updatedAt: await seen(id), stepId, target });
      expect(result.success).toBe(true);
    };
    const invalid = refused(e.invalidAssignee);
    await setApprover({ assigneeType: "person", userId: inactive.userId });
    expect(await publish()).toEqual(invalid);
    await setApprover({ assigneeType: "person", userId: noAccount.userId });
    expect(await publish()).toEqual(invalid);
    await setApprover({ assigneeType: "rbp_role", roleId: nobodysRole });
    expect(await publish()).toEqual(invalid);
    // Granted, but only to a group with nobody able to act: the engine would find no approver either.
    await db.query(
      "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'all')",
      [a.id, nobodysRole, emptyGroup],
    );
    expect(await publish()).toEqual(invalid);
    await db.query("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [a.id, emptyGroup, inactive.userId]);
    expect(await publish()).toEqual(invalid);
    await setApprover({ assigneeType: "dynamic_group", groupId: emptyGroup });
    expect(await publish()).toEqual(invalid);
    // A valid approver, but a CC who cannot act.
    await setApprover({ assigneeType: "person", userId: approverOne.userId });
    await actions.addWorkflowParticipant({ definitionId: id, updatedAt: await seen(id), stepId, participantRole: "cc", target: { assigneeType: "person", userId: inactive.userId } });
    expect(await publish()).toEqual(invalid);
    expect((await definitionState(id)).status).toBe("draft");
    expect((await auditRows(id)).some((r) => r.action === "WORKFLOW_PUBLISHED")).toBe(false);
  });

  it("a draft older than the published version is not published over it", async () => {
    const newer = await publishedDefinition(db, { tenantId: a.id, code: "vieja", version: 3, steps: [{ type: "person", user: approverOne.userId }] });
    const { rows: [old] } = await db.query<{ id: string }>(
      "INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type) VALUES ($1, 'vieja', 2, 'Vieja', 'obj-vieja') RETURNING id",
      [a.id],
    );
    await db.query("INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, user_id) VALUES ($1, $2, 1, 'person', $3)", [a.id, old.id, approverOne.userId]);
    signIn(a, a.admin);
    expect(await actions.publishWorkflow({ definitionId: old.id, updatedAt: await seen(old.id) })).toEqual(refused(e.staleVersion));
    expect((await definitionState(newer)).status).toBe("published");
    expect((await definitionState(old.id)).status).toBe("draft");
  });
});

describe("workflow configuration: an edit and a publish never interleave", () => {
  it("a publish waits for an edit in progress, then refuses the draft that changed", async () => {
    signIn(a, a.admin);
    const id = await create("concurrente");
    await addPersonStep(id, approverOne);
    const token = await seen(id);
    const editor = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await editor.connect();
    try {
      await editor.query("BEGIN");
      await editor.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: a.admin.authId, tenant_id: a.id, role: "authenticated" })]);
      await editor.query("UPDATE public.workflow_definitions SET name = 'Renombrada' WHERE id = $1", [id]);
      let settled = false;
      const publishing = actions.publishWorkflow({ definitionId: id, updatedAt: token }).finally(() => {
        settled = true;
      });
      // The publish waits on the edit's row lock: seen in pg_locks, not guessed with a sleep.
      const waiting = async () =>
        (await db.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.query LIKE '%workflow_publish%'",
        )).rows[0].n;
      for (let i = 0; i < 50 && (await waiting()) === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await waiting()).toBeGreaterThan(0);
      expect(settled).toBe(false);
      await editor.query("COMMIT");
      expect(await publishing).toEqual(refused(e.draftChanged));
    } finally {
      await editor.end();
    }
    expect(await definitionState(id)).toMatchObject({ name: "Renombrada", status: "draft" });
  });

  it("after a publish, an edit with the reviewed version finds no draft", async () => {
    signIn(a, a.admin);
    const id = await create("publicada-antes");
    await addPersonStep(id, approverOne);
    const token = await seen(id);
    expect((await actions.publishWorkflow({ definitionId: id, updatedAt: token })).success).toBe(true);
    expect(await actions.updateWorkflowDetails({ definitionId: id, updatedAt: token, name: "Tarde", description: "" })).toEqual(refused(e.notDraft));
  });

  it("two publishes of one draft: one publishes, the other finds no draft", async () => {
    signIn(a, a.admin);
    const id = await create("doble");
    await addPersonStep(id, approverOne);
    const token = await seen(id);
    const results = await Promise.all([actions.publishWorkflow({ definitionId: id, updatedAt: token }), actions.publishWorkflow({ definitionId: id, updatedAt: token })]);
    expect(results.filter((r) => r.success).map((r) => r.success && r.data.version)).toEqual([1]);
    expect(results.filter((r) => !r.success)).toEqual([refused(e.notDraft)]);
    expect((await db.query("SELECT count(*)::int AS n FROM public.audit_logs WHERE entity_id = $1 AND action = 'WORKFLOW_PUBLISHED'", [id])).rows).toEqual([{ n: 1 }]);
  });
});

describe("workflow configuration: every action guards the same way (D28, D31, D47)", () => {
  type Action = (input: unknown) => Promise<{ success: boolean; error?: string }>;

  /** The twelve Server Actions (eleven writes and a read), each with an input that names a real draft of A (D66, PR 5f: the reassignment, a request that does not exist). */
  async function everyAction(tenant: TestTenant, code: string): Promise<{ id: string; calls: [string, Action, unknown][] }> {
    signIn(tenant, tenant.admin);
    const id = await create(code);
    const { rows: [person] } = await db.query<{ id: string }>("SELECT id FROM public.users WHERE tenant_id = $1 AND id = $2", [tenant.id, tenant.manager.userId]);
    await actions.saveWorkflowStep({ definitionId: id, updatedAt: await seen(id), target: { assigneeType: "person", userId: person.id } });
    const [stepId] = await steps(id);
    await actions.addWorkflowParticipant({ definitionId: id, updatedAt: await seen(id), stepId, participantRole: "cc", target: { assigneeType: "direct_manager" } });
    const { rows: [participant] } = await db.query<{ id: string }>("SELECT id FROM public.workflow_step_participants WHERE step_id = $1", [stepId]);
    const draft = { definitionId: id, updatedAt: await seen(id) };
    return {
      id,
      calls: [
        ["createWorkflow", actions.createWorkflow, { code: `${code}-otro`, name: "Otro", objectType: "ec_job_information" }],
        ["updateWorkflowDetails", actions.updateWorkflowDetails, { ...draft, name: "Cambiado", description: "" }],
        ["deleteWorkflowDraft", actions.deleteWorkflowDraft, draft],
        ["createWorkflowVersion", actions.createWorkflowVersion, { code }],
        ["saveWorkflowStep", actions.saveWorkflowStep, { ...draft, target: { assigneeType: "direct_manager" } }],
        ["moveWorkflowStep", actions.moveWorkflowStep, { ...draft, stepId, direction: "down" }],
        ["removeWorkflowStep", actions.removeWorkflowStep, { ...draft, stepId }],
        ["addWorkflowParticipant", actions.addWorkflowParticipant, { ...draft, stepId, participantRole: "contributor", target: { assigneeType: "second_manager" } }],
        ["removeWorkflowParticipant", actions.removeWorkflowParticipant, { ...draft, participantId: participant.id }],
        ["publishWorkflow", actions.publishWorkflow, draft],
        ["reloadWorkflowView", actions.reloadWorkflowView, { definitionId: id }],
        // D66 (PR 5f): the guards refuse before the database, so a request that does not exist does.
        ["reassignWorkflowStep", actions.reassignWorkflowStep, { requestId: "00000000-0000-4000-8000-000000000066", toUserId: person.id }],
      ],
    };
  }

  async function state(tenant: TestTenant, id: string) {
    const { rows: [count] } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.workflow_definitions WHERE tenant_id = $1", [tenant.id]);
    return { definition: await definitionState(id), route: await route(id), seen: await seen(id), audit: (await auditRows(id)).length, definitions: count.n };
  }

  it("each of the twelve refuses bad input, AAL1, no session and anyone without admin.manage_workflows (edit), and writes nothing", async () => {
    const { id, calls } = await everyAction(a, "guardias");
    const exported = Object.entries(actions).filter(([, value]) => typeof value === "function").map(([name]) => name);
    expect(calls.map(([name]) => name).sort()).toEqual(exported.sort());
    const before = await state(a, id);
    for (const [name, run, input] of calls) {
      signIn(a, a.admin);
      expect(await run({}), `${name}: empty input`).toEqual({ success: false, error: t.invalidInput });
      expect(await run({ ...(input as object), extra: true }), `${name}: an unknown key`).toEqual({ success: false, error: t.invalidInput });
      signIn(a, a.admin, "aal1");
      expect(await run(input), `${name}: AAL1`).toEqual({ success: false, error: t.needsMfa });
      mockGetClaims.mockResolvedValue(null);
      expect(await run(input), `${name}: no session`).toEqual({ success: false, error: e.noSession });
      signIn(a, a.manager);
      expect(await run(input), `${name}: view only`).toEqual({ success: false, error: t.noPermission });
      signIn(a, a.employee);
      expect(await run(input), `${name}: employee`).toEqual({ success: false, error: t.noPermission });
    }
    expect(await state(a, id)).toEqual(before);
  });

  it("once the write limit is spent, each of the eleven writes is refused before it reads or writes anything", async () => {
    const c = await world.createTenant();
    await db.query(
      "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin.manage_workflows', 'edit') ON CONFLICT DO NOTHING",
      [c.id, c.adminRoleId],
    );
    const { id, calls } = await everyAction(c, "limitada");
    // The setup spent three writes in this window; a limit of one for an hour leaves none.
    await db.query(
      "INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 1, 3600) ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 1, window_seconds = 3600",
      [c.id],
    );
    signIn(c, c.admin);
    const before = await state(c, id);
    // reloadWorkflowView only reads: it spends a token of the api bucket, not of this one.
    for (const [name, run, input] of calls.filter(([name]) => name !== "reloadWorkflowView")) {
      const result = await run(input);
      expect(result.success, name).toBe(false);
      expect(result.error, name).toMatch(/^Demasiados intentos\. Intenta de nuevo en /);
    }
    expect(await state(c, id)).toEqual(before);
  });

  it("a step changes its approver type and keeps exactly one target and its participants; a role and a group that can act publish", async () => {
    signIn(a, a.admin);
    const id = await create("por-tipos");
    await addPersonStep(id, approverOne);
    const [stepId] = await steps(id);
    for (const target of [
      { participantRole: "contributor", target: { assigneeType: "rbp_role", roleId: a.adminRoleId } },
      { participantRole: "cc", target: { assigneeType: "dynamic_group", groupId: a.managerGroupId } },
    ]) {
      expect((await actions.addWorkflowParticipant({ definitionId: id, updatedAt: await seen(id), stepId, ...target })).success).toBe(true);
    }
    const cases: [Record<string, string>, Record<string, string | null>][] = [
      [{ assigneeType: "rbp_role", roleId: a.adminRoleId }, { type: "rbp_role", role_id: a.adminRoleId, group_id: null, user_id: null }],
      [{ assigneeType: "dynamic_group", groupId: a.managerGroupId }, { type: "dynamic_group", role_id: null, group_id: a.managerGroupId, user_id: null }],
      [{ assigneeType: "second_manager" }, { type: "second_manager", role_id: null, group_id: null, user_id: null }],
      [{ assigneeType: "person", userId: approverTwo.userId }, { type: "person", role_id: null, group_id: null, user_id: approverTwo.userId }],
      [{ assigneeType: "rbp_role", roleId: a.adminRoleId }, { type: "rbp_role", role_id: a.adminRoleId, group_id: null, user_id: null }],
    ];
    for (const [target, columns] of cases) {
      expect((await actions.saveWorkflowStep({ definitionId: id, updatedAt: await seen(id), stepId, target })).success, target.assigneeType).toBe(true);
      const [step] = await route(id);
      expect(step, target.assigneeType).toMatchObject(columns);
      expect(step.participants).toHaveLength(2);
    }
    // A second step approved by a group with a member who can act.
    await actions.saveWorkflowStep({ definitionId: id, updatedAt: await seen(id), target: { assigneeType: "dynamic_group", groupId: a.managerGroupId } });
    expect(await actions.publishWorkflow({ definitionId: id, updatedAt: await seen(id) })).toMatchObject({ success: true, data: { version: 1 } });
  });
});
