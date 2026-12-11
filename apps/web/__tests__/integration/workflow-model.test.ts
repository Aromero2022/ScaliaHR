import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D59 (Phase 10, PR 1): the workflow model, against the local database.
 * Tenant isolation, privileges by role, no DELETE, an action log with no
 * UPDATE, a published route that never changes and the outbox closed to the
 * app. The generic suites (rls-isolation, no-hard-delete, db-privileges,
 * db-advisors) also cover these tables, discovered from the catalog.
 */

const env = integrationEnv();
const workerUrl = process.env.WORKER_TEST_DB_URL;
if (!workerUrl) throw new Error("WORKER_TEST_DB_URL is missing: run scripts/run-integration-tests.sh");
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const prismaApp = new pg.Client({ connectionString: env.prismaAppDbUrl });
await prismaApp.connect();
const worker = new pg.Client({ connectionString: workerUrl });
await worker.connect();
const world = new TestWorld(env, db);

const TABLES = [
  "notification_outbox",
  "workflow_actions",
  "workflow_definitions",
  "workflow_request_assignees",
  "workflow_requests",
  "workflow_step_participants",
  "workflow_steps",
] as const;
type Table = (typeof TABLES)[number];
const CONFIG_TABLES = ["workflow_definitions", "workflow_steps", "workflow_step_participants"] as const;
const NAME = "Cambio de datos personales";

interface Fixtures {
  code: string;
  draftId: string;
  draftStepId: string;
  draftParticipantId: string;
  publishedId: string;
  publishedStepId: string;
  publishedParticipantId: string;
  requestId: string;
  assigneeId: string;
  actionId: string;
  managerRequestId: string;
  managerActionId: string;
  outboxId: string;
}

type Query = (sql: string, params?: unknown[]) => Promise<pg.QueryResult>;

let a: TestTenant;
let b: TestTenant;
let fa: Fixtures;
let fb: Fixtures;

/**
 * The tenant's admin role gets admin.manage_workflows (edit), the key of the
 * workflow configuration since D66's PR 5f (admin.manage_config before); its
 * manager role gets none.
 */
async function grantManageWorkflows(t: TestTenant): Promise<void> {
  await db.query(
    `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
     VALUES ($1, $2, 'admin.manage_workflows', 'edit')`,
    [t.id, t.adminRoleId],
  );
}

/** Rows written as the migration owner, with every foreign key checked: the app cannot write most of them yet. */
async function createFixtures(t: TestTenant): Promise<Fixtures> {
  const code = `onb-${randomUUID().slice(0, 8)}`;
  const one = async (sql: string, params: unknown[]): Promise<string> =>
    (await db.query<{ id: string }>(sql, params)).rows[0].id;

  // Version 1 is written as a draft and then published (PR 6: a route changes
  // only while its definition is a draft); version 2 is the code's one live draft.
  const publishedId = await one(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type)
     VALUES ($1, $2, 1, $3, 'ec_personal_information') RETURNING id`,
    [t.id, code, NAME],
  );
  const publishedStepId = await one(
    `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id)
     VALUES ($1, $2, 1, 'rbp_role', $3) RETURNING id`,
    [t.id, publishedId, t.adminRoleId],
  );
  const publishedParticipantId = await one(
    `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type)
     VALUES ($1, $2, 'contributor', 'second_manager') RETURNING id`,
    [t.id, publishedStepId],
  );
  await db.query("UPDATE public.workflow_definitions SET status = 'published', published_at = now() WHERE id = $1", [publishedId]);
  const draftId = await one(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type)
     VALUES ($1, $2, 2, $3, 'ec_personal_information') RETURNING id`,
    [t.id, code, NAME],
  );
  const draftStepId = await one(
    `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type)
     VALUES ($1, $2, 1, 'direct_manager') RETURNING id`,
    [t.id, draftId],
  );
  const draftParticipantId = await one(
    `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, user_id)
     VALUES ($1, $2, 'cc', 'person', $3) RETURNING id`,
    [t.id, draftStepId, t.employee.userId],
  );
  // One open request per subject and object type (PR 2): each initiator's request is about themselves.
  const request = async (initiator: string): Promise<[string, string]> => {
    const requestId = await one(
      `INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id)
       VALUES ($1, $2, 'ec_personal_information', $3, $4, $4) RETURNING id`,
      [t.id, publishedId, randomUUID(), initiator],
    );
    const actionId = await one(
      `INSERT INTO public.workflow_actions (tenant_id, request_id, step_position, action, actor_user_id)
       VALUES ($1, $2, 1, 'submit', $3) RETURNING id`,
      [t.id, requestId, initiator],
    );
    return [requestId, actionId];
  };
  const [requestId, actionId] = await request(t.employee.userId);
  const [managerRequestId, managerActionId] = await request(t.manager.userId);
  // An approver's actions name the assignment they were taken under (PR 2).
  const assigneeId = await one(
    `INSERT INTO public.workflow_request_assignees (tenant_id, request_id, step_position, kind, assignee_type, user_id)
     VALUES ($1, $2, 1, 'approver', 'direct_manager', $3) RETURNING id`,
    [t.id, requestId, t.manager.userId],
  );
  const outboxId = await one(
    `INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, workflow_request_id)
     VALUES ($1, $2, 'email', 'workflow.assigned', $3) RETURNING id`,
    [t.id, t.manager.userId, requestId],
  );
  return {
    code, draftId, draftStepId, draftParticipantId, publishedId, publishedStepId, publishedParticipantId,
    requestId, actionId, managerRequestId, managerActionId, outboxId, assigneeId,
  };
}

async function rowCount(table: Table, tenantId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public."${table}" WHERE tenant_id = $1`,
    [tenantId],
  );
  return rows[0].n;
}

async function snapshot(sql: string, params: unknown[]): Promise<unknown[]> {
  return (await db.query(sql, params)).rows;
}

/** Runs fn on client in a transaction that is always rolled back; each statement gets its own savepoint. */
async function inRolledBackTx<T>(client: pg.Client, fn: (q: Query) => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    let savepoint = 0;
    const q: Query = async (sql, params = []) => {
      const name = `s${++savepoint}`;
      await client.query(`SAVEPOINT ${name}`);
      try {
        const result = await client.query(sql, params);
        await client.query(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
        throw error;
      }
    };
    return await fn(q);
  } finally {
    await client.query("ROLLBACK");
  }
}

function claims(t: TestTenant, authId: string): string {
  return JSON.stringify({ tenant_id: t.id, app_role: "owner", sub: authId, role: "authenticated" });
}

/** prisma_app acting for a user of the tenant, as the app does: the request's claims, no SET ROLE. */
async function asAppUser<T>(t: TestTenant, authId: string, fn: (q: Query) => Promise<T>): Promise<T> {
  return inRolledBackTx(prismaApp, async (q) => {
    await q("SELECT set_config('request.jwt.claims', $1, true)", [claims(t, authId)]);
    return fn(q);
  });
}

/**
 * A probe on the owner connection: setup (extra grants or permissive
 * policies) runs as the owner, then the rest runs as authenticated for the
 * given user. Everything is rolled back.
 */
async function probe<T>(setup: string[], t: TestTenant, authId: string, fn: (q: Query) => Promise<T>): Promise<T> {
  return inRolledBackTx(db, async (q) => {
    for (const sql of setup) await q(sql);
    await q("SET LOCAL ROLE authenticated");
    await q("SELECT set_config('request.jwt.claims', $1, true)", [claims(t, authId)]);
    return fn(q);
  });
}

async function rejects(run: Promise<unknown>, expected: { code: string; constraint?: string; message?: string }, context: string): Promise<void> {
  await expect(run, context).rejects.toMatchObject(expected);
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  await grantManageWorkflows(a);
  await grantManageWorkflows(b);
  fa = await createFixtures(a);
  fb = await createFixtures(b);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prismaApp.end(), worker.end()]);
  }
});

describe("workflow model: catalog (D59)", () => {
  it("every table has ENABLE + FORCE RLS", async () => {
    const { rows } = await db.query<{ relname: string; enabled: boolean; forced: boolean }>(
      `SELECT relname::text, relrowsecurity AS enabled, relforcerowsecurity AS forced
       FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1) ORDER BY relname`,
      [TABLES],
    );
    expect(rows).toEqual(TABLES.map((relname) => ({ relname, enabled: true, forced: true })));
  });

  it("gives each role of the app only SELECT at table level, and never to PUBLIC", async () => {
    const { rows } = await db.query<{ grantee: string; table_name: string; privilege_type: string }>(
      `SELECT grantee::text, table_name::text, privilege_type::text
       FROM information_schema.role_table_grants
       WHERE table_schema = 'public' AND table_name = ANY($1)
         AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'prisma_app', 'worker_app', 'email_enqueuer')`,
      [TABLES],
    );
    // The inbox (PR 3) opens the assignments for reading.
    const readable = [
      "workflow_actions", "workflow_definitions", "workflow_request_assignees", "workflow_requests",
      "workflow_step_participants", "workflow_steps",
    ];
    const expected = ["authenticated", "prisma_app"].flatMap((grantee) =>
      readable.map((table_name) => ({ grantee, table_name, privilege_type: "SELECT" })),
    );
    const key = (r: { grantee: string; table_name: string; privilege_type: string }) => `${r.grantee}|${r.table_name}|${r.privilege_type}`;
    expect(rows.map(key).sort()).toEqual(expected.map(key).sort());
  });

  it("limits INSERT and UPDATE to the columns a draft may set, for the app's role only (PR 6)", async () => {
    const { rows } = await db.query<{ grantee: string; table_name: string; privilege_type: string; columns: string[] }>(
      `SELECT grantee::text, table_name::text, privilege_type::text, array_agg(column_name::text ORDER BY column_name) AS columns
       FROM information_schema.column_privileges
       WHERE table_schema = 'public' AND table_name = ANY($1) AND privilege_type IN ('INSERT', 'UPDATE')
         AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'prisma_app', 'worker_app', 'email_enqueuer')
       GROUP BY grantee, table_name, privilege_type`,
      [TABLES],
    );
    const columns: Record<string, Record<string, string[]>> = {
      // A code, its version and its object type are fixed once created (PR 6).
      workflow_definitions: {
        INSERT: ["code", "description", "name", "object_type", "tenant_id", "version"],
        UPDATE: ["deleted_at", "description", "name"],
      },
      workflow_step_participants: {
        INSERT: ["assignee_type", "group_id", "participant_role", "role_id", "step_id", "tenant_id", "user_id"],
        UPDATE: ["assignee_type", "deleted_at", "group_id", "participant_role", "role_id", "user_id"],
      },
      workflow_steps: {
        INSERT: ["assignee_type", "definition_id", "group_id", "position", "role_id", "tenant_id", "user_id"],
        UPDATE: ["assignee_type", "deleted_at", "group_id", "position", "role_id", "user_id"],
      },
    };
    const key = (r: { grantee: string; table_name: string; privilege_type: string; columns: string[] }) =>
      `${r.grantee}|${r.table_name}|${r.privilege_type}|${r.columns.join(",")}`;
    // The Data API reads the configuration and writes none of it (PR 6): drafts are written by the Server Actions.
    const expected = Object.entries(columns).flatMap(([table_name, byPrivilege]) =>
      Object.entries(byPrivilege).map(([privilege_type, cols]) => ({ grantee: "prisma_app", table_name, privilege_type, columns: cols })),
    );
    expect(rows.map(key).sort()).toEqual(expected.map(key).sort());
  });

  it("has exactly the designed policies: no DELETE policy, the log and the outbox locked by RESTRICTIVE ones", async () => {
    const { rows } = await db.query<{ policy: string }>(
      `SELECT format('%s.%s %s %s %s', tablename, policyname, permissive, cmd, roles::text[]) AS policy
       FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1)`,
      [TABLES],
    );
    const permissive = (table: string, cmd: string) => `${table}.${table}_${cmd.toLowerCase()} PERMISSIVE ${cmd} {authenticated}`;
    const expected = [
      ...CONFIG_TABLES.flatMap((t) => ["SELECT", "INSERT", "UPDATE"].map((cmd) => permissive(t, cmd))),
      permissive("workflow_requests", "SELECT"),
      permissive("workflow_actions", "SELECT"),
      "workflow_actions.workflow_actions_no_update RESTRICTIVE UPDATE {public}",
      "workflow_actions.workflow_actions_no_delete RESTRICTIVE DELETE {public}",
      "notification_outbox.notification_outbox_no_direct_access RESTRICTIVE ALL {anon,authenticated}",
      // The inbox (PR 3): the assignments are read like their request; a readable request's definition too.
      permissive("workflow_request_assignees", "SELECT"),
      "workflow_request_assignees.workflow_request_assignees_no_insert RESTRICTIVE INSERT {public}",
      "workflow_request_assignees.workflow_request_assignees_no_update RESTRICTIVE UPDATE {public}",
      "workflow_request_assignees.workflow_request_assignees_no_delete RESTRICTIVE DELETE {public}",
    ];
    expect(rows.map((r) => r.policy).sort()).toEqual(expected.sort());
  });
});

describe("workflow model: tenant isolation (D59)", () => {
  it("a configuration admin of A reads only A's definitions, steps and participants", async () => {
    for (const table of CONFIG_TABLES) {
      const { data, error } = await a.admin.client.from(table).select("tenant_id");
      expect(error, table).toBeNull();
      expect(data?.length, table).toBeGreaterThan(0);
      expect(new Set((data ?? []).map((r) => r.tenant_id)), table).toEqual(new Set([a.id]));
    }
  });

  it("A cannot change B's draft, its steps or its participants", async () => {
    const before = await snapshot(
      `SELECT d.name, s.position, p.assignee_type::text AS assignee_type FROM public.workflow_definitions d
       JOIN public.workflow_steps s ON s.definition_id = d.id
       JOIN public.workflow_step_participants p ON p.step_id = s.id WHERE d.id = $1`,
      [fb.draftId],
    );
    const attempts = [
      await a.admin.client.from("workflow_definitions").update({ name: "Tomado por A" }).eq("id", fb.draftId).select("id"),
      await a.admin.client.from("workflow_steps").update({ position: 9 }).eq("id", fb.draftStepId).select("id"),
      await a.admin.client.from("workflow_step_participants").update({ participant_role: "contributor" }).eq("id", fb.draftParticipantId).select("id"),
    ];
    // The Data API writes no configuration (PR 6); the app's role, acting for A's admin, finds nothing of B to change.
    for (const { data, error } of attempts) {
      expect(error?.code).toBe("42501");
      expect(data).toBeNull();
    }
    await asAppUser(a, a.admin.authId, async (q) => {
      const writes = [
        await q("UPDATE public.workflow_definitions SET name = 'Tomado por A' WHERE id = $1", [fb.draftId]),
        await q("UPDATE public.workflow_steps SET position = 9 WHERE id = $1", [fb.draftStepId]),
        await q("UPDATE public.workflow_step_participants SET participant_role = 'contributor' WHERE id = $1", [fb.draftParticipantId]),
      ];
      for (const { rowCount } of writes) expect(rowCount).toBe(0);
    });
    expect(before).toEqual([{ name: NAME, position: 1, assignee_type: "person" }]);
    expect(
      await snapshot(
        `SELECT d.name, s.position, p.assignee_type::text AS assignee_type FROM public.workflow_definitions d
         JOIN public.workflow_steps s ON s.definition_id = d.id
         JOIN public.workflow_step_participants p ON p.step_id = s.id WHERE d.id = $1`,
        [fb.draftId],
      ),
    ).toEqual(before);
  });

  it("A cannot add a step or a participant to B's draft, from the Data API or by pointing at it from A", async () => {
    const steps = await rowCount("workflow_steps", b.id);
    const participants = await rowCount("workflow_step_participants", b.id);
    for (const tenantId of [b.id, a.id]) {
      const step = await a.admin.client
        .from("workflow_steps")
        .insert({ tenant_id: tenantId, definition_id: fb.draftId, position: 2, assignee_type: "direct_manager" });
      expect(step.error?.code, `step with tenant ${tenantId}`).toBe("42501");
      const participant = await a.admin.client
        .from("workflow_step_participants")
        .insert({ tenant_id: tenantId, step_id: fb.draftStepId, participant_role: "cc", assignee_type: "direct_manager" });
      expect(participant.error?.code, `participant with tenant ${tenantId}`).toBe("42501");
    }
    expect(await rowCount("workflow_steps", b.id)).toBe(steps);
    expect(await rowCount("workflow_step_participants", b.id)).toBe(participants);
  });

  it("prisma_app acting for A's configuration admin stays within A", async () => {
    await asAppUser(a, a.admin.authId, async (q) => {
      const tenants = await q("SELECT DISTINCT tenant_id FROM public.workflow_definitions");
      expect(tenants.rows).toEqual([{ tenant_id: a.id }]);
      const steal = await q("UPDATE public.workflow_definitions SET name = 'Tomado por A' WHERE id = $1", [fb.draftId]);
      expect(steal.rowCount).toBe(0);
      await rejects(
        q("INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type) VALUES ($1, 'ajena', 'Ajena', 'ec_job_information')", [b.id]),
        { code: "42501" },
        "insert into B",
      );
      const own = await q(
        "INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type) VALUES ($1, 'propia', 'Propia', 'ec_job_information') RETURNING status::text",
        [a.id],
      );
      expect(own.rows).toEqual([{ status: "draft" }]);
    });
  });

  it("no foreign key crosses tenants, even for the migration owner", async () => {
    const step = "INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id, group_id, user_id) VALUES ($1, $2, 3, $3, $4, $5, $6)";
    const participant = "INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, role_id, group_id, user_id) VALUES ($1, $2, 'cc', $3, $4, $5, $6)";
    const request = "INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id) VALUES ($1, $2, 'ec_personal_information', $3, $4, $5)";
    const action = "INSERT INTO public.workflow_actions (tenant_id, request_id, step_position, action, actor_user_id, delegate_to_user_id, assignee_id) VALUES ($1, $2, 1, $3, $4, $5, $6)";
    const outbox = "INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, workflow_request_id) VALUES ($1, $2, 'email', 'workflow.assigned', $3)";
    const cases: [string, unknown[], string][] = [
      [step, [a.id, fb.draftId, "direct_manager", null, null, null], "workflow_steps_definition_fkey"],
      [step, [a.id, fa.draftId, "rbp_role", b.adminRoleId, null, null], "workflow_steps_role_fkey"],
      [step, [a.id, fa.draftId, "dynamic_group", null, b.adminGroupId, null], "workflow_steps_group_fkey"],
      [step, [a.id, fa.draftId, "person", null, null, b.employee.userId], "workflow_steps_user_fkey"],
      [participant, [a.id, fb.draftStepId, "direct_manager", null, null, null], "workflow_step_participants_step_fkey"],
      [participant, [a.id, fa.draftStepId, "rbp_role", b.adminRoleId, null, null], "workflow_step_participants_role_fkey"],
      [participant, [a.id, fa.draftStepId, "dynamic_group", null, b.adminGroupId, null], "workflow_step_participants_group_fkey"],
      [participant, [a.id, fa.draftStepId, "person", null, null, b.employee.userId], "workflow_step_participants_user_fkey"],
      // The subject is the admin, who has no open request (one open per subject and type, PR 2).
      [request, [a.id, fb.publishedId, randomUUID(), a.employee.userId, a.admin.userId], "workflow_requests_definition_fkey"],
      [request, [a.id, fa.publishedId, randomUUID(), b.employee.userId, a.admin.userId], "workflow_requests_initiator_fkey"],
      [request, [a.id, fa.publishedId, randomUUID(), a.employee.userId, b.employee.userId], "workflow_requests_subject_fkey"],
      [action, [a.id, fb.requestId, "submit", a.manager.userId, null, null], "workflow_actions_request_fkey"],
      [action, [a.id, fa.requestId, "submit", b.manager.userId, null, null], "workflow_actions_actor_fkey"],
      [action, [a.id, fa.requestId, "delegate", a.manager.userId, b.manager.userId, fa.assigneeId], "workflow_actions_delegate_fkey"],
      // An assignment of another request, or of another tenant (PR 2).
      [action, [a.id, fa.managerRequestId, "approve", a.manager.userId, null, fa.assigneeId], "workflow_actions_assignee_fkey"],
      [action, [a.id, fa.requestId, "approve", a.manager.userId, null, fb.assigneeId], "workflow_actions_assignee_fkey"],
      [outbox, [a.id, b.manager.userId, null], "notification_outbox_recipient_fkey"],
      [outbox, [a.id, a.manager.userId, fb.requestId], "notification_outbox_request_fkey"],
    ];
    // A step or a participant pointing at another tenant's route meets the draft guard first (PR 6);
    // with the guard off, the foreign key still refuses it.
    const guards: Record<string, string> = {
      workflow_steps_definition_fkey: "ALTER TABLE public.workflow_steps DISABLE TRIGGER workflow_steps_route_guard",
      workflow_step_participants_step_fkey:
        "ALTER TABLE public.workflow_step_participants DISABLE TRIGGER workflow_step_participants_route_guard",
    };
    for (const [sql, params, constraint] of cases) {
      const guard = guards[constraint];
      if (!guard) {
        await rejects(db.query(sql, params), { code: "23503", constraint }, constraint);
        continue;
      }
      await rejects(db.query(sql, params), { code: "P0001", message: "workflow.not_draft" }, `${constraint} (guard)`);
      await inRolledBackTx(db, async (q) => {
        await q(guard);
        await rejects(q(sql, params), { code: "23503", constraint }, constraint);
      });
    }
  });

  it("anon reads nothing from any of the tables", async () => {
    for (const table of TABLES) {
      const { data, error } = await world.anon.from(table).select("tenant_id");
      expect(error?.code, table).toBe("42501");
      expect(data, table).toBeNull();
    }
  });
});

describe("workflow model: privileges by role (D59)", () => {
  it("each initiator reads only their own requests and their log, and nobody else in the tenant does", async () => {
    const reads = async (client: TestTenant["admin"]["client"]) => ({
      requests: (await client.from("workflow_requests").select("id")).data?.map((r) => r.id).sort(),
      actions: (await client.from("workflow_actions").select("id")).data?.map((r) => r.id).sort(),
    });
    expect(await reads(a.employee.client)).toEqual({ requests: [fa.requestId], actions: [fa.actionId] });
    // The manager is also the approver of the employee's request: since the inbox (PR 3) they read it and its log.
    expect(await reads(a.manager.client)).toEqual({
      requests: [fa.managerRequestId, fa.requestId].sort(),
      actions: [fa.managerActionId, fa.actionId].sort(),
    });
    expect(await reads(a.admin.client)).toEqual({ requests: [], actions: [] });
    await asAppUser(a, a.admin.authId, async (q) => {
      expect((await q("SELECT id FROM public.workflow_requests")).rows).toEqual([]);
      expect((await q("SELECT id FROM public.workflow_actions")).rows).toEqual([]);
    });
    await asAppUser(a, a.employee.authId, async (q) => {
      expect((await q("SELECT id FROM public.workflow_requests")).rows).toEqual([{ id: fa.requestId }]);
      expect((await q("SELECT id FROM public.workflow_actions")).rows).toEqual([{ id: fa.actionId }]);
    });
  });

  it("without admin.manage_workflows nobody reads or writes the configuration; admin.manage_config has no view-only form", async () => {
    // The catalog (D63) lists admin.manage_config with edit only: a role cannot hold it with view.
    await expect(
      db.query("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin.manage_config', 'view')", [
        a.id,
        a.managerRoleId,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
    for (const table of CONFIG_TABLES) {
      const { data, error } = await a.manager.client.from(table).select("id");
      expect(error, table).toBeNull();
      // Since the inbox (PR 3) a definition one of their requests runs on is readable; its route is not.
      expect(data, table).toEqual(table === "workflow_definitions" ? [{ id: fa.publishedId }] : []);
    }
    const insert = await a.manager.client
      .from("workflow_definitions")
      .insert({ tenant_id: a.id, code: "sin-permiso", name: "Sin permiso", object_type: "ec_personal_information" });
    expect(insert.error?.code).toBe("42501");
  });

  it("admin.manage_workflows at view reads every definition, step and participant of its tenant and writes none (D66, PR 5f)", async () => {
    const viewer = await world.addMember(a.id, "employee");
    await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin.manage_workflows", "view"]], "self"), viewer.userId);
    for (const table of CONFIG_TABLES) {
      const [{ data: seen, error }, { rows: all }] = await Promise.all([
        viewer.client.from(table).select("id"),
        db.query<{ id: string }>(`SELECT id FROM public.${table} WHERE tenant_id = $1`, [a.id]),
      ]);
      expect(error, table).toBeNull();
      expect((seen ?? []).map((r) => r.id).sort(), table).toEqual(all.map((r) => r.id).sort());
    }
    await asAppUser(a, viewer.authId, async (q) => {
      await rejects(
        q("INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type) VALUES ($1, 'de-lectura', 'De lectura', 'ec_job_information')", [a.id]),
        { code: "42501" },
        "insert",
      );
      expect((await q("UPDATE public.workflow_definitions SET name = 'Cambiado' WHERE id = $1 RETURNING id", [fa.draftId])).rows).toEqual([]);
      expect((await q("UPDATE public.workflow_steps SET assignee_type = 'direct_manager' WHERE id = $1 RETURNING id", [fa.draftStepId])).rows).toEqual([]);
      await rejects(q("SELECT public.workflow_new_version($1)", [fa.code]), { code: "P0001", message: "workflow.not_allowed" }, "new version");
      await rejects(q("SELECT public.workflow_publish($1, now())", [fa.draftId]), { code: "P0001", message: "workflow.not_allowed" }, "publish");
    });
  });

  it("a configuration admin creates and edits drafts through the app, and soft-deletes them for good", async () => {
    // Since PR 6 the Data API writes no draft: only the Server Actions do, as prisma_app with the session's claims.
    const direct = await a.admin.client
      .from("workflow_definitions")
      .insert({ tenant_id: a.id, code: "alta", name: "Alta", object_type: "ec_job_information" });
    expect(direct.error?.code).toBe("42501");
    await asAppUser(a, a.admin.authId, async (q) => {
      const created = await q(
        "INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type) VALUES ($1, 'alta', 'Alta', 'ec_job_information') RETURNING id, status::text",
        [a.id],
      );
      expect(created.rows[0].status).toBe("draft");
      const id = String(created.rows[0].id);
      const step = await q(
        "INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type) VALUES ($1, $2, 1, 'second_manager') RETURNING id",
        [a.id, id],
      );
      const stepId = String(step.rows[0].id);
      const participant = await q(
        `INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, group_id)
         VALUES ($1, $2, 'contributor', 'dynamic_group', $3) RETURNING id`,
        [a.id, stepId, a.managerGroupId],
      );
      const participantId = String(participant.rows[0].id);

      const changes = [
        await q("UPDATE public.workflow_definitions SET name = 'Alta de personal' WHERE id = $1", [id]),
        await q("UPDATE public.workflow_steps SET position = 2 WHERE id = $1", [stepId]),
        await q("UPDATE public.workflow_step_participants SET participant_role = 'cc' WHERE id = $1", [participantId]),
        await q("UPDATE public.workflow_step_participants SET deleted_at = now() WHERE id = $1", [participantId]),
        await q("UPDATE public.workflow_steps SET deleted_at = now() WHERE id = $1", [stepId]),
      ];
      for (const { rowCount } of changes) expect(rowCount).toBe(1);
      const deleted = await q("UPDATE public.workflow_definitions SET deleted_at = now() WHERE id = $1 RETURNING name", [id]);
      expect(deleted.rows).toEqual([{ name: "Alta de personal" }]);
      const revivals = [
        await q("UPDATE public.workflow_definitions SET deleted_at = NULL, name = 'Revivida' WHERE id = $1", [id]),
        await q("UPDATE public.workflow_steps SET deleted_at = NULL WHERE id = $1", [stepId]),
        await q("UPDATE public.workflow_step_participants SET deleted_at = NULL WHERE id = $1", [participantId]),
      ];
      for (const { rowCount } of revivals) expect(rowCount).toBe(0);
      expect((await q("SELECT name, deleted_at IS NOT NULL AS deleted FROM public.workflow_definitions WHERE id = $1", [id])).rows)
        .toEqual([{ name: "Alta de personal", deleted: true }]);
    });
  });

  it("the database sets updated_at, and the app cannot (PR 2)", async () => {
    // Compared in the database, to the microsecond: a JavaScript Date keeps only milliseconds.
    const [{ updated_at: before }] = (await snapshot("SELECT updated_at::text FROM public.workflow_definitions WHERE id = $1", [fa.draftId])) as { updated_at: string }[];
    await asAppUser(a, a.admin.authId, async (q) => {
      const renamed = await q("UPDATE public.workflow_definitions SET name = $2 WHERE id = $1 RETURNING updated_at > $3::timestamptz AS later", [fa.draftId, NAME, before]);
      expect(renamed.rows).toEqual([{ later: true }]);
    });
    for (const table of CONFIG_TABLES) {
      const { error } = await a.admin.client.from(table).update({ updated_at: "2020-01-01T00:00:00Z" }).eq("tenant_id", a.id);
      expect(error?.code, table).toBe("42501");
    }
    await asAppUser(a, a.admin.authId, async (q) => {
      await rejects(q("UPDATE public.workflow_steps SET updated_at = now() WHERE id = $1", [fa.draftStepId]), { code: "42501" }, "prisma_app");
    });
  });

  it("the Data API sets neither states nor timestamps the database owns", async () => {
    const publish = await a.admin.client.from("workflow_definitions").update({ status: "published" }).eq("id", fa.draftId);
    expect(publish.error?.code).toBe("42501");
    const forged = [
      { status: "published", published_at: new Date().toISOString() },
      { created_at: "2020-01-01T00:00:00Z" },
      { deleted_at: new Date().toISOString() },
      { id: randomUUID() },
    ];
    for (const extra of forged) {
      const insert = await a.admin.client
        .from("workflow_definitions")
        .insert({ tenant_id: a.id, code: "directa", name: "Directa", object_type: "ec_job_information", ...extra });
      expect(insert.error?.code, JSON.stringify(extra)).toBe("42501");
    }
    expect(await snapshot("SELECT status::text FROM public.workflow_definitions WHERE id = $1", [fa.draftId])).toEqual([{ status: "draft" }]);
  });

  it("the policies keep drafts drafts even if a grant on the state columns ever opened them", async () => {
    // The draft's own columns are opened too (PR 6 revoked them from authenticated), so what refuses below is the policies.
    const setup = [
      "GRANT UPDATE (name, description, deleted_at, status, published_at, retired_at) ON public.workflow_definitions TO authenticated",
      "GRANT INSERT (tenant_id, code, version, name, description, object_type, status, published_at, deleted_at) ON public.workflow_definitions TO authenticated",
    ];
    await probe(setup, a, a.admin.authId, async (q) => {
      const draft = await q("INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type) VALUES ($1, 'zz', 'Z', 'ec_job_information') RETURNING status::text", [a.id]);
      expect(draft.rows).toEqual([{ status: "draft" }]);
      await rejects(
        q("UPDATE public.workflow_definitions SET status = 'published', published_at = now() WHERE id = $1", [fa.draftId]),
        { code: "42501" },
        "publish a draft",
      );
      const unpublish = await q("UPDATE public.workflow_definitions SET status = 'draft', published_at = NULL WHERE id = $1", [fa.publishedId]);
      expect(unpublish.rowCount).toBe(0);
      const retire = await q("UPDATE public.workflow_definitions SET status = 'retired', retired_at = now() WHERE id = $1", [fa.publishedId]);
      expect(retire.rowCount).toBe(0);
      await rejects(
        q("INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type, status, published_at) VALUES ($1, 'x', 'X', 'ec_job_information', 'published', now())", [a.id]),
        { code: "42501" },
        "insert published",
      );
      await rejects(
        q("INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type, deleted_at) VALUES ($1, 'y', 'Y', 'ec_job_information', now())", [a.id]),
        { code: "42501" },
        "insert deleted",
      );
    });
  });

  it("a published version keeps its route: no edit of the definition, its steps or their participants", async () => {
    const route = "SELECT s.position, s.deleted_at, p.participant_role::text AS role, p.deleted_at AS p_deleted FROM public.workflow_steps s JOIN public.workflow_step_participants p ON p.step_id = s.id WHERE s.definition_id = $1";
    const before = await snapshot(route, [fa.publishedId]);
    const now = new Date().toISOString();
    // The Data API writes no configuration (PR 6).
    const edits = [
      await a.admin.client.from("workflow_definitions").update({ name: "Cambiada" }).eq("id", fa.publishedId).select("id"),
      await a.admin.client.from("workflow_definitions").update({ deleted_at: now }).eq("id", fa.publishedId).select("id"),
      await a.admin.client.from("workflow_steps").update({ position: 5 }).eq("id", fa.publishedStepId).select("id"),
      await a.admin.client.from("workflow_steps").update({ deleted_at: now }).eq("id", fa.publishedStepId).select("id"),
      await a.admin.client.from("workflow_step_participants").update({ participant_role: "cc" }).eq("id", fa.publishedParticipantId).select("id"),
      await a.admin.client.from("workflow_step_participants").update({ deleted_at: now }).eq("id", fa.publishedParticipantId).select("id"),
      await a.admin.client.from("workflow_steps").insert({ tenant_id: a.id, definition_id: fa.publishedId, position: 2, assignee_type: "direct_manager" }),
      await a.admin.client.from("workflow_step_participants").insert({ tenant_id: a.id, step_id: fa.publishedStepId, participant_role: "cc", assignee_type: "direct_manager" }),
    ];
    for (const { error } of edits) expect(error?.code).toBe("42501");
    // The app's role, for the configuration admin: the draft-only policies hide the published rows, and the guard refuses new ones.
    await asAppUser(a, a.admin.authId, async (q) => {
      const updates = [
        await q("UPDATE public.workflow_definitions SET name = 'Cambiada' WHERE id = $1", [fa.publishedId]),
        await q("UPDATE public.workflow_definitions SET deleted_at = now() WHERE id = $1", [fa.publishedId]),
        await q("UPDATE public.workflow_steps SET position = 5 WHERE id = $1", [fa.publishedStepId]),
        await q("UPDATE public.workflow_step_participants SET deleted_at = now() WHERE id = $1", [fa.publishedParticipantId]),
      ];
      for (const { rowCount } of updates) expect(rowCount).toBe(0);
      await rejects(
        q("INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type) VALUES ($1, $2, 2, 'direct_manager')", [a.id, fa.publishedId]),
        { code: "P0001", message: "workflow.not_draft" },
        "prisma_app adds a step",
      );
      await rejects(
        q("INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type) VALUES ($1, $2, 'cc', 'direct_manager')", [a.id, fa.publishedStepId]),
        { code: "P0001", message: "workflow.not_draft" },
        "prisma_app adds a participant",
      );
    });
    // Not even the table's owner, past every policy: the guard triggers (PR 6). Retiring is the one change, and nothing comes back from it.
    await inRolledBackTx(db, async (q) => {
      const ownerEdits: [string, unknown[]][] = [
        ["UPDATE public.workflow_definitions SET name = 'Cambiada' WHERE id = $1", [fa.publishedId]],
        ["UPDATE public.workflow_definitions SET deleted_at = now() WHERE id = $1", [fa.publishedId]],
        ["UPDATE public.workflow_definitions SET status = 'draft', published_at = NULL WHERE id = $1", [fa.publishedId]],
        ["UPDATE public.workflow_definitions SET status = 'retired', retired_at = now(), name = 'Cambiada' WHERE id = $1", [fa.publishedId]],
        ["UPDATE public.workflow_steps SET position = 5 WHERE id = $1", [fa.publishedStepId]],
        ["UPDATE public.workflow_steps SET deleted_at = now() WHERE id = $1", [fa.publishedStepId]],
        ["UPDATE public.workflow_step_participants SET participant_role = 'cc' WHERE id = $1", [fa.publishedParticipantId]],
        ["INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type) VALUES ($1, $2, 2, 'direct_manager')", [a.id, fa.publishedId]],
        ["INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type) VALUES ($1, $2, 'cc', 'direct_manager')", [a.id, fa.publishedStepId]],
      ];
      for (const [sql, params] of ownerEdits) await rejects(q(sql, params), { code: "P0001", message: "workflow.not_draft" }, sql);
      const retired = await q("UPDATE public.workflow_definitions SET status = 'retired', retired_at = now() WHERE id = $1", [fa.publishedId]);
      expect(retired.rowCount).toBe(1);
      for (const sql of [
        "UPDATE public.workflow_definitions SET status = 'published', retired_at = NULL WHERE id = $1",
        "UPDATE public.workflow_definitions SET name = 'Cambiada' WHERE id = $1",
        "UPDATE public.workflow_steps SET position = 5 WHERE definition_id = $1",
      ]) {
        await rejects(q(sql, [fa.publishedId]), { code: "P0001", message: "workflow.not_draft" }, `retired: ${sql}`);
      }
    });
    expect(await snapshot("SELECT name, deleted_at FROM public.workflow_definitions WHERE id = $1", [fa.publishedId])).toEqual([{ name: NAME, deleted_at: null }]);
    expect(await snapshot(route, [fa.publishedId])).toEqual(before);
    expect(before).toEqual([{ position: 1, deleted_at: null, role: "contributor", p_deleted: null }]);
  });

  it("nobody writes requests, actions or the outbox through the Data API (the engine writes them, PR 2)", async () => {
    const request = await a.employee.client.from("workflow_requests").insert({
      tenant_id: a.id, definition_id: fa.publishedId, object_type: "ec_personal_information", object_id: randomUUID(),
      initiator_user_id: a.employee.userId, subject_user_id: a.employee.userId,
    });
    expect(request.error?.code).toBe("42501");
    const action = await a.employee.client
      .from("workflow_actions")
      .insert({ tenant_id: a.id, request_id: fa.requestId, step_position: 1, action: "approve", actor_user_id: a.employee.userId });
    expect(action.error?.code).toBe("42501");
    const status = await a.employee.client.from("workflow_requests").update({ status: "approved" }).eq("id", fa.requestId);
    expect(status.error?.code).toBe("42501");
    for (const client of [a.admin.client, a.employee.client]) {
      const read = await client.from("notification_outbox").select("id");
      expect(read.error?.code).toBe("42501");
      const write = await client.from("notification_outbox").insert({ tenant_id: a.id, recipient_user_id: a.admin.userId, channel: "email", event_type: "workflow.assigned" });
      expect(write.error?.code).toBe("42501");
    }
    expect(await rowCount("workflow_actions", a.id)).toBe(2);
    expect(await rowCount("notification_outbox", a.id)).toBe(1);
  });

  it("prisma_app acting for the initiator has the same limits as the Data API", async () => {
    await asAppUser(a, a.employee.authId, async (q) => {
      await rejects(q("SELECT id FROM public.notification_outbox"), { code: "42501" }, "read outbox");
      await rejects(
        q("INSERT INTO public.workflow_actions (tenant_id, request_id, step_position, action, actor_user_id) VALUES ($1, $2, 1, 'approve', $3)", [a.id, fa.requestId, a.employee.userId]),
        { code: "42501" },
        "insert action",
      );
      await rejects(q("UPDATE public.workflow_requests SET status = 'approved', completed_at = now() WHERE id = $1", [fa.requestId]), { code: "42501" }, "close request");
      // The definition of their own request, since the inbox (PR 3); never the drafts.
      expect((await q("SELECT id FROM public.workflow_definitions")).rows).toEqual([{ id: fa.publishedId }]);
      expect((await q("SELECT id FROM public.workflow_steps")).rows).toEqual([]);
    });
  });

  it("worker_app reaches none of the tables (only its functions, PR 2)", async () => {
    for (const table of TABLES) {
      await rejects(worker.query(`SELECT 1 FROM public."${table}" LIMIT 1`), { code: "42501" }, table);
    }
  });

  it("the outbox stays closed by policy too, if a grant and a permissive policy ever opened it", async () => {
    const setup = [
      "GRANT SELECT, INSERT, UPDATE ON public.notification_outbox TO authenticated",
      "CREATE POLICY d59_probe_all ON public.notification_outbox FOR ALL TO authenticated USING (true) WITH CHECK (true)",
    ];
    await probe(setup, a, a.admin.authId, async (q) => {
      expect((await q("SELECT id FROM public.notification_outbox")).rows).toEqual([]);
      const updated = await q("UPDATE public.notification_outbox SET status = 'failed', processed_at = now(), error_code = 'x.y' WHERE id = $1", [fa.outboxId]);
      expect(updated.rowCount).toBe(0);
      await rejects(
        q("INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type) VALUES ($1, $2, 'push', 'workflow.assigned')", [a.id, a.admin.userId]),
        { code: "42501" },
        "insert",
      );
    });
    expect(await snapshot("SELECT status::text FROM public.notification_outbox WHERE id = $1", [fa.outboxId])).toEqual([{ status: "pending" }]);
  });
});

describe("workflow model: no DELETE and an action log without UPDATE (D46, D59)", () => {
  it("authenticated deletes nothing from any of the tables", async () => {
    for (const table of TABLES) {
      const before = await rowCount(table, a.id);
      const { error } = await a.admin.client.from(table).delete().eq("tenant_id", a.id);
      expect(error?.code, table).toBe("42501");
      expect(await rowCount(table, a.id), table).toBe(before);
    }
  });

  it("prisma_app deletes nothing either", async () => {
    await asAppUser(a, a.admin.authId, async (q) => {
      for (const table of TABLES) {
        await rejects(q(`DELETE FROM public."${table}" WHERE tenant_id = $1`, [a.id]), { code: "42501" }, table);
      }
    });
  });

  it("the initiator reads the log but cannot change it, through the Data API or prisma_app", async () => {
    const read = await a.employee.client.from("workflow_actions").select("id").eq("id", fa.actionId);
    expect(read.data).toEqual([{ id: fa.actionId }]);
    const viaApi = await a.employee.client.from("workflow_actions").update({ comment: "editado" }).eq("id", fa.actionId);
    expect(viaApi.error?.code).toBe("42501");
    await asAppUser(a, a.employee.authId, async (q) => {
      await rejects(q("UPDATE public.workflow_actions SET comment = 'editado' WHERE id = $1", [fa.actionId]), { code: "42501" }, "comment");
      await rejects(q("UPDATE public.workflow_actions SET action = 'approve' WHERE id = $1", [fa.actionId]), { code: "42501" }, "action");
    });
    expect(await snapshot("SELECT action::text, comment FROM public.workflow_actions WHERE id = $1", [fa.actionId]))
      .toEqual([{ action: "submit", comment: null }]);
  });

  it("keeps the log's UPDATE and DELETE closed by policy too, if a grant and a permissive policy ever opened them", async () => {
    const setup = [
      "GRANT UPDATE, DELETE ON public.workflow_actions TO authenticated",
      "CREATE POLICY d59_probe_update ON public.workflow_actions FOR UPDATE TO authenticated USING (true) WITH CHECK (true)",
      "CREATE POLICY d59_probe_delete ON public.workflow_actions FOR DELETE TO authenticated USING (true)",
    ];
    await probe(setup, a, a.employee.authId, async (q) => {
      expect((await q("SELECT id FROM public.workflow_actions WHERE id = $1", [fa.actionId])).rows).toHaveLength(1);
      const updated = await q("UPDATE public.workflow_actions SET comment = 'editado' WHERE id = $1", [fa.actionId]);
      expect(updated.rowCount).toBe(0);
      const deleted = await q("DELETE FROM public.workflow_actions WHERE id = $1", [fa.actionId]);
      expect(deleted.rowCount).toBe(0);
    });
  });

  it("a definition with requests, a request with its log and a person with requests cannot be removed, even by the owner", async () => {
    await inRolledBackTx(db, async (q) => {
      await rejects(q("DELETE FROM public.workflow_definitions WHERE id = $1", [fa.publishedId]), { code: "23503", constraint: "workflow_requests_definition_fkey" }, "definition");
      await rejects(q("DELETE FROM public.workflow_requests WHERE id = $1", [fa.managerRequestId]), { code: "23503", constraint: "workflow_actions_request_fkey" }, "request");
      // A person cited only by a workflow request.
      const person = randomUUID();
      await q(
        "INSERT INTO public.users (id, tenant_id, email, first_name, last_name, status) VALUES ($1, $2, $3, 'Solo', 'Workflow', 'ACTIVE')",
        [person, a.id, `wf-${person}@example.test`],
      );
      await q(
        "INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id) VALUES ($1, $2, 'ec_personal_information', $3, $4, $5)",
        [a.id, fa.publishedId, randomUUID(), person, a.admin.userId],
      );
      await rejects(q("DELETE FROM public.users WHERE id = $1", [person]), { code: "23503", constraint: "workflow_requests_initiator_fkey" }, "person");
      // A draft without requests goes with its steps and participants (ON DELETE CASCADE).
      await q("DELETE FROM public.workflow_definitions WHERE id = $1", [fa.draftId]);
      const left = await q("SELECT count(*)::int AS n FROM public.workflow_steps WHERE id = $1 UNION ALL SELECT count(*)::int FROM public.workflow_step_participants WHERE id = $2", [fa.draftStepId, fa.draftParticipantId]);
      expect(left.rows).toEqual([{ n: 0 }, { n: 0 }]);
    });
  });

  it("the log leaves only with its tenant, with every foreign key checked", async () => {
    await inRolledBackTx(db, async (q) => {
      await q("DELETE FROM public.tenants WHERE id = $1", [b.id]);
      for (const table of TABLES) {
        const { rows } = await q(`SELECT count(*)::int AS n FROM public."${table}" WHERE tenant_id = $1`, [b.id]);
        expect(rows, table).toEqual([{ n: 0 }]);
      }
    });
    expect(await rowCount("workflow_actions", b.id)).toBe(2);
  });
});

describe("workflow model: constraints (D59)", () => {
  const definition = `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at, retired_at, deleted_at)
                      VALUES ($1, $2, $3, 'Otra', 'ec_personal_information', $4, $5, $6, $7)`;

  it("keeps one published version and one live draft per code, and one live definition per code and version, per tenant", async () => {
    await rejects(db.query(definition, [a.id, fa.code, 3, "published", "2026-11-01", null, null]), { code: "23505", constraint: "workflow_definitions_one_published_key" }, "second published");
    await rejects(db.query(definition, [a.id, fa.code, 2, "draft", null, null, null]), { code: "23505", constraint: "workflow_definitions_code_version_key" }, "same version");
    // One live draft per code (PR 6): a second draft of another version is refused too.
    await rejects(db.query(definition, [a.id, fa.code, 3, "draft", null, null, null]), { code: "23505", constraint: "workflow_definitions_one_draft_key" }, "second draft");
    await inRolledBackTx(db, async (q) => {
      // The same code and version in another tenant is another workflow (D58 transport).
      await q(definition, [b.id, fa.code, 2, "draft", null, null, null]);
      // A soft-deleted draft frees its version.
      await q("UPDATE public.workflow_definitions SET deleted_at = now() WHERE id = $1", [fa.draftId]);
      await q(definition, [a.id, fa.code, 2, "draft", null, null, null]);
    });
  });

  it("ties each state of a definition to its dates", async () => {
    const bad: [unknown[], string][] = [
      [["published", null, null, null], "workflow_definitions_published"],
      [["draft", "2026-11-01", null, null], "workflow_definitions_published"],
      [["retired", "2026-11-01", null, null], "workflow_definitions_retired"],
      [["published", "2026-11-01", "2026-11-02", null], "workflow_definitions_retired"],
      [["retired", "2026-11-02", "2026-11-01", null], "workflow_definitions_retired_after_published"],
      [["published", "2026-11-01", null, "2026-11-02"], "workflow_definitions_deleted_draft"],
    ];
    for (const [[status, published, retired, deleted], constraint] of bad) {
      await rejects(db.query(definition, [a.id, `chk-${randomUUID().slice(0, 8)}`, 1, status, published, retired, deleted]), { code: "23514", constraint }, `${status} ${constraint}`);
    }
    await inRolledBackTx(db, async (q) => {
      await q(definition, [a.id, "retirada", 1, "retired", "2026-11-01", "2026-11-02", null]);
    });
  });

  it("matches each assignee type to exactly its target, in steps and in participants", async () => {
    const step = "INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id, group_id, user_id) VALUES ($1, $2, 7, $3, $4, $5, $6)";
    const participant = "INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, role_id, group_id, user_id) VALUES ($1, $2, 'cc', $3, $4, $5, $6)";
    const bad: unknown[][] = [
      ["direct_manager", null, null, a.manager.userId],
      ["second_manager", a.adminRoleId, null, null],
      ["rbp_role", null, null, null],
      ["rbp_role", a.adminRoleId, a.adminGroupId, null],
      ["dynamic_group", null, null, a.manager.userId],
      ["dynamic_group", null, a.adminGroupId, a.manager.userId],
      ["person", null, null, null],
      ["person", a.adminRoleId, null, a.manager.userId],
    ];
    for (const target of bad) {
      await rejects(db.query(step, [a.id, fa.draftId, ...target]), { code: "23514", constraint: "workflow_steps_assignee_target" }, `step ${target[0]}`);
      await rejects(db.query(participant, [a.id, fa.draftStepId, ...target]), { code: "23514", constraint: "workflow_step_participants_assignee_target" }, `participant ${target[0]}`);
    }
  });

  it("keeps one live step per position and a participant once per step and role", async () => {
    await rejects(
      db.query("INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type) VALUES ($1, $2, 1, 'second_manager')", [a.id, fa.draftId]),
      { code: "23505", constraint: "workflow_steps_position_key" },
      "position",
    );
    await rejects(
      db.query("INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, user_id) VALUES ($1, $2, 'cc', 'person', $3)", [a.id, fa.draftStepId, a.employee.userId]),
      { code: "23505", constraint: "workflow_step_participants_once_key" },
      "participant",
    );
    await inRolledBackTx(db, async (q) => {
      // The same person as a contributor of the step is another participant.
      await q("INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, user_id) VALUES ($1, $2, 'contributor', 'person', $3)", [a.id, fa.draftStepId, a.employee.userId]);
    });
  });

  it("opens one request per change, with the object type of its definition, and closes it with its date", async () => {
    const { rows } = await db.query<{ object_id: string }>("SELECT object_id FROM public.workflow_requests WHERE id = $1", [fa.requestId]);
    const insert = `INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id, status, completed_at)
                    VALUES ($1, $2, $3, $4, $5, $5, $6, $7)`;
    await rejects(db.query(insert, [a.id, fa.publishedId, "ec_personal_information", rows[0].object_id, a.manager.userId, "pending", null]), { code: "23505", constraint: "workflow_requests_one_per_object_key" }, "same change");
    await rejects(db.query(insert, [a.id, fa.publishedId, "ec_compensation", randomUUID(), a.manager.userId, "pending", null]), { code: "23503", constraint: "workflow_requests_definition_fkey" }, "object type");
    await rejects(db.query(insert, [a.id, fa.publishedId, "ec_personal_information", randomUUID(), a.manager.userId, "approved", null]), { code: "23514", constraint: "workflow_requests_completed" }, "closed without date");
    await rejects(db.query(insert, [a.id, fa.publishedId, "ec_personal_information", randomUUID(), a.manager.userId, "pending", "2026-11-01"]), { code: "23514", constraint: "workflow_requests_completed" }, "open with date");
    await inRolledBackTx(db, async (q) => {
      await q(insert, [a.id, fa.publishedId, "ec_personal_information", randomUUID(), a.manager.userId, "rejected", "2026-11-01"]);
    });
  });

  it("keeps one open request per person and object type, and allows another once it closes (PR 2)", async () => {
    const insert = `INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id, status, completed_at)
                    VALUES ($1, $2, 'ec_personal_information', $3, $4, $4, $5, $6)`;
    await rejects(db.query(insert, [a.id, fa.publishedId, randomUUID(), a.employee.userId, "sent_back", null]), { code: "23505", constraint: "workflow_requests_one_open_key" }, "second open");
    await inRolledBackTx(db, async (q) => {
      await q("UPDATE public.workflow_requests SET status = 'approved', completed_at = now() WHERE id = $1", [fa.requestId]);
      await q(insert, [a.id, fa.publishedId, randomUUID(), a.employee.userId, "pending", null]);
    });
  });

  it("requires the delegate of a delegation and the text of a comment", async () => {
    const action = `INSERT INTO public.workflow_actions (tenant_id, request_id, step_position, action, actor_user_id, delegate_to_user_id, comment, assignee_id)
                    VALUES ($1, $2, 1, $3, $4, $5, $6, $7)`;
    const bad: [unknown[], string][] = [
      [["delegate", null, null], "workflow_actions_delegate"],
      [["approve", a.admin.userId, null], "workflow_actions_delegate"],
      [["comment", null, "   "], "workflow_actions_comment"],
      [["comment", null, null], "workflow_actions_comment"],
    ];
    for (const [[type, delegate, comment], constraint] of bad) {
      await rejects(db.query(action, [a.id, fa.requestId, type, a.manager.userId, delegate, comment, fa.assigneeId]), { code: "23514", constraint }, `${type} ${constraint}`);
    }
  });

  it("keeps the outbox state consistent and its error a safe code", async () => {
    const outbox = `INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, status, processed_at, error_code)
                    VALUES ($1, $2, 'email', 'workflow.assigned', $3, $4, $5)`;
    const bad: [unknown[], string][] = [
      [["sent", null, null], "notification_outbox_processed"],
      [["pending", "2026-11-01", null], "notification_outbox_processed"],
      [["failed", "2026-11-01", null], "notification_outbox_error"],
      [["sent", "2026-11-01", "smtp.timeout"], "notification_outbox_error"],
      [["failed", "2026-11-01", "connect ECONNREFUSED 127.0.0.1:54325"], "notification_outbox_error_code_check"],
    ];
    for (const [[status, processed, error], constraint] of bad) {
      await rejects(db.query(outbox, [a.id, a.manager.userId, status, processed, error]), { code: "23514", constraint }, `${status} ${constraint}`);
    }
    await inRolledBackTx(db, async (q) => {
      await q(outbox, [a.id, a.manager.userId, "failed", "2026-11-01", "smtp.timeout"]);
    });
  });
});
