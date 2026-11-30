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
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const prismaApp = new pg.Client({ connectionString: env.prismaAppDbUrl });
await prismaApp.connect();
const workerUrl = process.env.WORKER_TEST_DB_URL;
if (!workerUrl) throw new Error("WORKER_TEST_DB_URL is missing: run scripts/run-integration-tests.sh");
const worker = new pg.Client({ connectionString: workerUrl });
await worker.connect();
const world = new TestWorld(env, db);

const TABLES = [
  "workflow_definitions",
  "workflow_steps",
  "workflow_step_participants",
  "workflow_requests",
  "workflow_actions",
  "notification_outbox",
] as const;
const CONFIG_TABLES = ["workflow_definitions", "workflow_steps", "workflow_step_participants"] as const;

interface Fixtures {
  draftId: string;
  draftStepId: string;
  draftParticipantId: string;
  activeId: string;
  activeStepId: string;
  requestId: string;
  actionId: string;
  outboxId: string;
}

let a: TestTenant;
let b: TestTenant;
let fa: Fixtures;
let fb: Fixtures;

/** The tenant's admin role gets admin.manage_config (edit), the key of Admin Center's configuration. */
async function grantManageConfig(t: TestTenant): Promise<void> {
  await db.query(
    `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
     VALUES ($1, $2, 'admin.manage_config', 'edit')`,
    [t.id, t.adminRoleId],
  );
}

/** Rows written as the migration owner, with every foreign key checked: the app cannot write most of them yet. */
async function createFixtures(t: TestTenant): Promise<Fixtures> {
  const code = `onb-${randomUUID().slice(0, 8)}`;
  const one = async (sql: string, params: unknown[]): Promise<string> =>
    (await db.query<{ id: string }>(sql, params)).rows[0].id;

  const draftId = await one(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type)
     VALUES ($1, $2, 2, 'Cambio de datos personales', 'ec_personal_information') RETURNING id`,
    [t.id, code],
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
  const activeId = await one(
    `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
     VALUES ($1, $2, 1, 'Cambio de datos personales', 'ec_personal_information', 'active', now()) RETURNING id`,
    [t.id, code],
  );
  const activeStepId = await one(
    `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id)
     VALUES ($1, $2, 1, 'rbp_role', $3) RETURNING id`,
    [t.id, activeId, t.adminRoleId],
  );
  const requestId = await one(
    `INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id)
     VALUES ($1, $2, 'ec_personal_information', $3, $4, $4) RETURNING id`,
    [t.id, activeId, randomUUID(), t.employee.userId],
  );
  const actionId = await one(
    `INSERT INTO public.workflow_actions (tenant_id, request_id, step_position, action, actor_user_id)
     VALUES ($1, $2, 1, 'submit', $3) RETURNING id`,
    [t.id, requestId, t.employee.userId],
  );
  const outboxId = await one(
    `INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, workflow_request_id)
     VALUES ($1, $2, 'email', 'workflow.pending', $3) RETURNING id`,
    [t.id, t.manager.userId, requestId],
  );
  return { draftId, draftStepId, draftParticipantId, activeId, activeStepId, requestId, actionId, outboxId };
}

async function rowCount(table: string, tenantId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public."${table}" WHERE tenant_id = $1`,
    [tenantId],
  );
  return rows[0].n;
}

async function definitionName(id: string): Promise<string> {
  const { rows } = await db.query<{ name: string }>("SELECT name FROM public.workflow_definitions WHERE id = $1", [id]);
  return rows[0].name;
}

/**
 * Runs fn as prisma_app acting for a user of the tenant, as the app does: the
 * request's claims in the transaction, no SET ROLE. Always rolled back.
 */
async function asAppUser<T>(
  client: pg.Client,
  claims: { tenantId: string; authId: string },
  fn: (q: (sql: string, params?: unknown[]) => Promise<pg.QueryResult>) => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ tenant_id: claims.tenantId, app_role: "owner", sub: claims.authId, role: "authenticated" }),
    ]);
    let savepoint = 0;
    // Each statement in its own savepoint, so an expected error leaves the transaction usable.
    const q = async (sql: string, params: unknown[] = []) => {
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

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  await grantManageConfig(a);
  await grantManageConfig(b);
  fa = await createFixtures(a);
  fb = await createFixtures(b);
});

afterAll(async () => {
  await world.cleanup();
  await Promise.all([db.end(), prismaApp.end(), worker.end()]);
});

describe("workflow model: catalog (D59)", () => {
  it("every table has ENABLE + FORCE RLS", async () => {
    const { rows } = await db.query<{ relname: string; on: boolean; forced: boolean }>(
      `SELECT relname::text, relrowsecurity AS on, relforcerowsecurity AS forced
       FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1) ORDER BY relname`,
      [TABLES],
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([...TABLES].sort());
    for (const r of rows) expect({ table: r.relname, on: r.on, forced: r.forced }).toEqual({ table: r.relname, on: true, forced: true });
  });

  it("gives each role of the app only the privileges the model needs", async () => {
    const { rows } = await db.query<{ grantee: string; table_name: string; privileges: string[] }>(
      `SELECT grantee::text, table_name::text, array_agg(privilege_type::text ORDER BY privilege_type) AS privileges
       FROM information_schema.role_table_grants
       WHERE table_schema = 'public' AND table_name = ANY($1)
         AND grantee IN ('anon', 'authenticated', 'prisma_app', 'worker_app', 'email_enqueuer')
       GROUP BY grantee, table_name ORDER BY grantee, table_name`,
      [TABLES],
    );
    const expected = [];
    for (const grantee of ["authenticated", "prisma_app"]) {
      for (const table of CONFIG_TABLES) expected.push({ grantee, table_name: table, privileges: ["INSERT", "SELECT"] });
      expected.push({ grantee, table_name: "workflow_actions", privileges: ["SELECT"] });
      expected.push({ grantee, table_name: "workflow_requests", privileges: ["SELECT"] });
    }
    // anon, worker_app and email_enqueuer have nothing; nobody has UPDATE on a whole table, or DELETE.
    expect(rows).toEqual(expected.sort((x, y) => `${x.grantee}${x.table_name}`.localeCompare(`${y.grantee}${y.table_name}`)));
  });

  it("limits UPDATE to the columns a draft may change", async () => {
    const { rows } = await db.query<{ grantee: string; table_name: string; columns: string[] }>(
      `SELECT grantee::text, table_name::text, array_agg(column_name::text ORDER BY column_name) AS columns
       FROM information_schema.column_privileges
       WHERE table_schema = 'public' AND table_name = ANY($1) AND privilege_type = 'UPDATE'
         AND grantee IN ('anon', 'authenticated', 'prisma_app', 'worker_app', 'email_enqueuer')
       GROUP BY grantee, table_name ORDER BY grantee, table_name`,
      [TABLES],
    );
    const columns = {
      workflow_definitions: ["code", "deleted_at", "description", "name", "object_type", "updated_at", "version"],
      workflow_step_participants: ["assignee_type", "deleted_at", "group_id", "participant_role", "role_id", "updated_at", "user_id"],
      workflow_steps: ["assignee_type", "deleted_at", "group_id", "position", "role_id", "updated_at", "user_id"],
    };
    const expected = ["authenticated", "prisma_app"].flatMap((grantee) =>
      Object.entries(columns).map(([table_name, cols]) => ({ grantee, table_name, columns: cols })),
    );
    expect(rows).toEqual(expected);
  });
});

describe("workflow model: tenant isolation (D59)", () => {
  it("a configuration admin of A reads only A's definitions, steps and participants", async () => {
    for (const table of CONFIG_TABLES) {
      const { data, error } = await a.admin.client.from(table).select("tenant_id");
      expect(error, table).toBeNull();
      expect(data!.length, table).toBeGreaterThan(0);
      expect(new Set(data!.map((r) => r.tenant_id)), table).toEqual(new Set([a.id]));
    }
  });

  it("A cannot change B's draft, its steps or its participants", async () => {
    await a.admin.client.from("workflow_definitions").update({ name: "Tomado por A" }).eq("id", fb.draftId);
    await a.admin.client.from("workflow_steps").update({ position: 9 }).eq("id", fb.draftStepId);
    await a.admin.client.from("workflow_step_participants").update({ assignee_type: "direct_manager", user_id: null }).eq("id", fb.draftParticipantId);
    expect(await definitionName(fb.draftId)).toBe("Cambio de datos personales");
    const { rows } = await db.query(
      `SELECT s.position, p.assignee_type::text AS assignee_type FROM public.workflow_steps s
       JOIN public.workflow_step_participants p ON p.step_id = s.id WHERE s.id = $1`,
      [fb.draftStepId],
    );
    expect(rows).toEqual([{ position: 1, assignee_type: "person" }]);
  });

  it("A cannot add a step to B's draft, from the Data API or by pointing at it from A", async () => {
    const before = await rowCount("workflow_steps", b.id);
    const intoB = await a.admin.client
      .from("workflow_steps")
      .insert({ tenant_id: b.id, definition_id: fb.draftId, position: 2, assignee_type: "direct_manager" });
    expect(intoB.error?.code).toBe("42501");
    const fromA = await a.admin.client
      .from("workflow_steps")
      .insert({ tenant_id: a.id, definition_id: fb.draftId, position: 2, assignee_type: "direct_manager" });
    expect(fromA.error?.code).toBe("42501");
    expect(await rowCount("workflow_steps", b.id)).toBe(before);
  });

  it("a foreign key never crosses tenants, even for the migration owner", async () => {
    const cases: [string, unknown[]][] = [
      [`INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type) VALUES ($1, $2, 3, 'direct_manager')`, [a.id, fb.draftId]],
      [`INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id) VALUES ($1, $2, 3, 'rbp_role', $3)`, [a.id, fa.draftId, b.adminRoleId]],
      [`INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, group_id) VALUES ($1, $2, 3, 'dynamic_group', $3)`, [a.id, fa.draftId, b.adminGroupId]],
      [`INSERT INTO public.workflow_step_participants (tenant_id, step_id, participant_role, assignee_type, user_id) VALUES ($1, $2, 'cc', 'person', $3)`, [a.id, fa.draftStepId, b.employee.userId]],
      [`INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id) VALUES ($1, $2, 'ec_personal_information', $3, $4, $4)`, [a.id, fb.activeId, randomUUID(), a.employee.userId]],
      [`INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id) VALUES ($1, $2, 'ec_personal_information', $3, $4, $4)`, [a.id, fa.activeId, randomUUID(), b.employee.userId]],
      [`INSERT INTO public.workflow_actions (tenant_id, request_id, step_position, action, actor_user_id) VALUES ($1, $2, 1, 'approve', $3)`, [a.id, fb.requestId, a.manager.userId]],
      [`INSERT INTO public.workflow_actions (tenant_id, request_id, step_position, action, actor_user_id, delegate_to_user_id) VALUES ($1, $2, 1, 'delegate', $3, $4)`, [a.id, fa.requestId, a.manager.userId, b.manager.userId]],
      [`INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, workflow_request_id) VALUES ($1, $2, 'email', 'workflow.pending', $3)`, [a.id, a.manager.userId, fb.requestId]],
      [`INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type) VALUES ($1, $2, 'push', 'workflow.pending')`, [a.id, b.manager.userId]],
    ];
    for (const [sql, params] of cases) {
      await expect(db.query(sql, params), sql).rejects.toMatchObject({ code: "23503" });
    }
  });

  it("an initiator of A reads only A's own requests and their log", async () => {
    for (const [table, id] of [["workflow_requests", fa.requestId], ["workflow_actions", fa.actionId]] as const) {
      const { data, error } = await a.employee.client.from(table).select("id, tenant_id");
      expect(error, table).toBeNull();
      expect(data, table).toEqual([{ id, tenant_id: a.id }]);
    }
  });
});

describe("workflow model: privileges by role (D59)", () => {
  it("someone without admin.manage_config neither reads nor writes the configuration", async () => {
    for (const table of CONFIG_TABLES) {
      const { data, error } = await a.manager.client.from(table).select("id");
      expect(error, table).toBeNull();
      expect(data, table).toEqual([]);
    }
    const insert = await a.manager.client
      .from("workflow_definitions")
      .insert({ tenant_id: a.id, code: "sin-permiso", name: "Sin permiso", object_type: "ec_personal_information" });
    expect(insert.error?.code).toBe("42501");
  });

  it("a configuration admin creates and edits drafts, and soft-deletes them for good", async () => {
    const created = await a.admin.client
      .from("workflow_definitions")
      .insert({ tenant_id: a.id, code: "alta", name: "Alta", object_type: "ec_job_information" })
      .select("id, status")
      .single();
    expect(created.error).toBeNull();
    expect(created.data!.status).toBe("draft");
    const id = created.data!.id as string;
    const step = await a.admin.client
      .from("workflow_steps")
      .insert({ tenant_id: a.id, definition_id: id, position: 1, assignee_type: "second_manager" })
      .select("id")
      .single();
    expect(step.error).toBeNull();
    const participant = await a.admin.client
      .from("workflow_step_participants")
      .insert({ tenant_id: a.id, step_id: step.data!.id, participant_role: "contributor", assignee_type: "dynamic_group", group_id: a.managerGroupId });
    expect(participant.error).toBeNull();
    const renamed = await a.admin.client.from("workflow_definitions").update({ name: "Alta de personal" }).eq("id", id).select("id");
    expect(renamed.data).toHaveLength(1);

    const deleted = await a.admin.client.from("workflow_definitions").update({ deleted_at: new Date().toISOString() }).eq("id", id).select("id");
    expect(deleted.data).toHaveLength(1);
    const again = await a.admin.client.from("workflow_definitions").update({ deleted_at: null, name: "Revivida" }).eq("id", id).select("id");
    expect(again.error).toBeNull();
    expect(again.data).toEqual([]);
    expect(await definitionName(id)).toBe("Alta de personal");
  });

  it("nobody publishes or retires through the Data API, nor inserts anything but a draft", async () => {
    const publish = await a.admin.client.from("workflow_definitions").update({ status: "active" }).eq("id", fa.draftId);
    expect(publish.error?.code).toBe("42501");
    const insertActive = await a.admin.client
      .from("workflow_definitions")
      .insert({ tenant_id: a.id, code: "directa", name: "Directa", object_type: "ec_job_information", status: "active", published_at: new Date().toISOString() });
    expect(insertActive.error?.code).toBe("42501");
    const { rows } = await db.query<{ status: string }>("SELECT status::text FROM public.workflow_definitions WHERE id = $1", [fa.draftId]);
    expect(rows[0].status).toBe("draft");
  });

  it("a published version keeps its route: no edit of the definition, its steps or their participants", async () => {
    const definition = await a.admin.client.from("workflow_definitions").update({ name: "Cambiada" }).eq("id", fa.activeId).select("id");
    expect(definition.error).toBeNull();
    expect(definition.data).toEqual([]);
    const step = await a.admin.client.from("workflow_steps").update({ position: 5 }).eq("id", fa.activeStepId).select("id");
    expect(step.error).toBeNull();
    expect(step.data).toEqual([]);
    const addStep = await a.admin.client
      .from("workflow_steps")
      .insert({ tenant_id: a.id, definition_id: fa.activeId, position: 2, assignee_type: "direct_manager" });
    expect(addStep.error?.code).toBe("42501");
    const addParticipant = await a.admin.client
      .from("workflow_step_participants")
      .insert({ tenant_id: a.id, step_id: fa.activeStepId, participant_role: "cc", assignee_type: "direct_manager" });
    expect(addParticipant.error?.code).toBe("42501");
    expect(await definitionName(fa.activeId)).toBe("Cambio de datos personales");
    const { rows } = await db.query("SELECT position FROM public.workflow_steps WHERE definition_id = $1", [fa.activeId]);
    expect(rows).toEqual([{ position: 1 }]);
  });

  it("nobody writes requests, actions or the outbox through the Data API before the engine", async () => {
    const request = await a.employee.client.from("workflow_requests").insert({
      tenant_id: a.id, definition_id: fa.activeId, object_type: "ec_personal_information", object_id: randomUUID(),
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
      const write = await client.from("notification_outbox").insert({ tenant_id: a.id, recipient_user_id: a.admin.userId, channel: "email", event_type: "x.y" });
      expect(write.error?.code).toBe("42501");
    }
    expect(await rowCount("workflow_actions", a.id)).toBe(1);
    expect(await rowCount("notification_outbox", a.id)).toBe(1);
  });

  it("prisma_app acting for the initiator has the same limits as the Data API", async () => {
    await asAppUser(prismaApp, { tenantId: a.id, authId: a.employee.authId }, async (q) => {
      const own = await q("SELECT id FROM public.workflow_requests");
      expect(own.rows).toEqual([{ id: fa.requestId }]);
      await expect(q("SELECT id FROM public.notification_outbox")).rejects.toMatchObject({ code: "42501" });
      await expect(
        q(`INSERT INTO public.workflow_actions (tenant_id, request_id, step_position, action, actor_user_id)
           VALUES ($1, $2, 1, 'approve', $3)`, [a.id, fa.requestId, a.employee.userId]),
      ).rejects.toMatchObject({ code: "42501" });
      const config = await q("SELECT id FROM public.workflow_definitions");
      expect(config.rows).toEqual([]);
    });
  });

  it("worker_app reaches none of the tables (PR 2 gives it its functions)", async () => {
    for (const table of TABLES) {
      await expect(worker.query(`SELECT 1 FROM public."${table}" LIMIT 1`), table).rejects.toMatchObject({ code: "42501" });
    }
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
    await asAppUser(prismaApp, { tenantId: a.id, authId: a.admin.authId }, async (q) => {
      for (const table of TABLES) {
        await expect(q(`DELETE FROM public."${table}" WHERE tenant_id = $1`, [a.id]), table).rejects.toMatchObject({ code: "42501" });
      }
    });
  });

  it("the initiator reads the log but cannot change it, through the Data API or prisma_app", async () => {
    const read = await a.employee.client.from("workflow_actions").select("id").eq("id", fa.actionId);
    expect(read.data).toEqual([{ id: fa.actionId }]);
    const viaApi = await a.employee.client.from("workflow_actions").update({ comment: "editado" }).eq("id", fa.actionId);
    expect(viaApi.error?.code).toBe("42501");
    await asAppUser(prismaApp, { tenantId: a.id, authId: a.employee.authId }, async (q) => {
      await expect(q("UPDATE public.workflow_actions SET comment = 'editado' WHERE id = $1", [fa.actionId])).rejects.toMatchObject({ code: "42501" });
      await expect(q("UPDATE public.workflow_actions SET action = 'approve' WHERE id = $1", [fa.actionId])).rejects.toMatchObject({ code: "42501" });
    });
    await expect(worker.query("UPDATE public.workflow_actions SET comment = 'editado'")).rejects.toMatchObject({ code: "42501" });
    const { rows } = await db.query("SELECT action::text, comment FROM public.workflow_actions WHERE id = $1", [fa.actionId]);
    expect(rows).toEqual([{ action: "submit", comment: null }]);
  });

  it("keeps UPDATE closed by policy too, if a grant and a permissive policy ever opened it", async () => {
    await db.query("BEGIN");
    try {
      await db.query("GRANT UPDATE ON public.workflow_actions TO authenticated");
      await db.query("CREATE POLICY d59_probe_update ON public.workflow_actions FOR UPDATE TO authenticated USING (true) WITH CHECK (true)");
      await db.query("SET LOCAL ROLE authenticated");
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ tenant_id: a.id, app_role: "owner", sub: a.employee.authId, role: "authenticated" }),
      ]);
      const visible = await db.query("SELECT id FROM public.workflow_actions WHERE id = $1", [fa.actionId]);
      expect(visible.rows).toHaveLength(1);
      const updated = await db.query("UPDATE public.workflow_actions SET comment = 'editado' WHERE id = $1", [fa.actionId]);
      expect(updated.rowCount).toBe(0);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("workflow model: constraints (D59)", () => {
  async function rejects(sql: string, params: unknown[], code: string): Promise<void> {
    await expect(db.query(sql, params), sql).rejects.toMatchObject({ code });
  }

  it("keeps one published version per code and one live draft per version", async () => {
    const code = (await db.query<{ code: string }>("SELECT code FROM public.workflow_definitions WHERE id = $1", [fa.activeId])).rows[0].code;
    await rejects(
      `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type, status, published_at)
       VALUES ($1, $2, 3, 'Otra', 'ec_personal_information', 'active', now())`,
      [a.id, code],
      "23505",
    );
    await rejects(
      `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type) VALUES ($1, $2, 2, 'Otra', 'ec_personal_information')`,
      [a.id, code],
      "23505",
    );
    // The same code and version in another tenant is another workflow (D58 transport).
    await db.query("BEGIN");
    try {
      await db.query(
        `INSERT INTO public.workflow_definitions (tenant_id, code, version, name, object_type) VALUES ($1, $2, 2, 'Otra', 'ec_personal_information')`,
        [b.id, code],
      );
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("matches each assignee type to exactly its target", async () => {
    const step = `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id, group_id, user_id)
                  VALUES ($1, $2, 7, $3, $4, $5, $6)`;
    const bad: unknown[][] = [
      ["direct_manager", null, null, a.manager.userId],
      ["second_manager", a.adminRoleId, null, null],
      ["rbp_role", null, null, null],
      ["rbp_role", a.adminRoleId, a.adminGroupId, null],
      ["dynamic_group", null, null, a.manager.userId],
      ["person", null, null, null],
    ];
    for (const [type, role, group, user] of bad) {
      await rejects(step, [a.id, fa.draftId, type, role, group, user], "23514");
    }
  });

  it("opens one request per changed object, with the object type of its definition", async () => {
    const { rows } = await db.query<{ object_id: string }>("SELECT object_id FROM public.workflow_requests WHERE id = $1", [fa.requestId]);
    const insert = `INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id)
                    VALUES ($1, $2, $3, $4, $5, $5)`;
    await rejects(insert, [a.id, fa.activeId, "ec_personal_information", rows[0].object_id, a.manager.userId], "23505");
    await rejects(insert, [a.id, fa.activeId, "ec_compensation", randomUUID(), a.manager.userId], "23503");
    await rejects(
      `INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id, status)
       VALUES ($1, $2, 'ec_personal_information', $3, $4, $4, 'approved')`,
      [a.id, fa.activeId, randomUUID(), a.manager.userId],
      "23514",
    );
  });

  it("requires the delegate of a delegation and the text of a comment", async () => {
    const action = `INSERT INTO public.workflow_actions (tenant_id, request_id, step_position, action, actor_user_id, delegate_to_user_id, comment)
                    VALUES ($1, $2, 1, $3, $4, $5, $6)`;
    await rejects(action, [a.id, fa.requestId, "delegate", a.manager.userId, null, null], "23514");
    await rejects(action, [a.id, fa.requestId, "approve", a.manager.userId, a.admin.userId, null], "23514");
    await rejects(action, [a.id, fa.requestId, "comment", a.manager.userId, null, "   "], "23514");
    await rejects(action, [a.id, fa.requestId, "comment", a.manager.userId, null, null], "23514");
  });

  it("keeps the outbox state consistent and its error a safe code", async () => {
    const outbox = `INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, status, processed_at, error_code)
                    VALUES ($1, $2, 'email', 'workflow.pending', $3, $4, $5)`;
    await rejects(outbox, [a.id, a.manager.userId, "sent", null, null], "23514");
    await rejects(outbox, [a.id, a.manager.userId, "failed", new Date().toISOString(), null], "23514");
    await rejects(outbox, [a.id, a.manager.userId, "failed", new Date().toISOString(), "connect ECONNREFUSED 127.0.0.1:54325"], "23514");
  });
});
