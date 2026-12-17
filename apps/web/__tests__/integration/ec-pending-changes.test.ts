import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import { publishedDefinition } from "./helpers/workflows";

/**
 * D66 (Phase 11 PR 5h, decision 12): the change that waits for approval,
 * against the local database, in two tenants. The functions run as
 * prisma_app with the session's claims, as lib/ec/pending-change.ts and
 * lib/workflows/engine.ts call them.
 *
 *  - A reason with a workflow keeps the change and starts the request; the
 *    person's records do not change until the final approval, which writes
 *    the change for its initiator, with #127's inheritance.
 *  - A reason without a workflow writes at once, as before.
 *  - The initiator never approves; a route whose only approver is the
 *    initiator keeps nothing.
 *  - A rejection or a withdrawal leaves nothing written.
 *  - A record changed after the change was sent is a conflict: the later
 *    change stays.
 *  - The change is checked again on the final approval: a field the
 *    configuration published since then requires, the initiator's
 *    permission withdrawn.
 *  - The approval is not skipped: insert_effective_record and a direct
 *    write to the EC tables refuse a reason with a workflow, and a change in
 *    place of a record whose reason has one.
 *  - Any error of the data or of a constraint at the final approval closes
 *    it, not applied, with its SQLSTATE in the audit.
 *  - Who reads the change and its values (participants; readers of the
 *    block, without the values; never the person, a CC or another tenant);
 *    the employee file's blocks; delegates limited to readers of the block.
 *  - The refusals at submit keep their DETAIL; the audit entries (fields,
 *    never values); the submit's lock; one transaction per action; ARCO; the
 *    table's and functions' privileges.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

type Fixture = {
  t: TestTenant;
  /** ec.manage_employees (view, edit), ec.manage_compensation (edit) and ec.view_compensation, over everyone: the one who sends the changes. */
  hr: TestUser;
  approver1: TestUser;
  approver2: TestUser;
  /** ec.manage_employees view over everyone: permission over the person, no part in the requests. */
  viewer: TestUser;
  /** Copied (CC) on the personal-data route: told, never a reader of the change. */
  cc: TestUser;
  outsider: TestUser;
  hrRole: { roleId: string; groupId: string };
};

let a: Fixture;
let b: Fixture;

const EC_KEYS = [
  ["ec.manage_employees", "view"],
  ["ec.manage_employees", "edit"],
  ["ec.manage_compensation", "edit"],
  ["ec.view_compensation", "view"],
] as const;

async function fixture(): Promise<Fixture> {
  const t = await world.createTenant();
  const hrRole = await world.createCustomRole(t.id, EC_KEYS, "all");
  const hr = await world.addMember(t.id, "employee");
  await world.grantRoleTo(t.id, hrRole, hr.userId);
  const approver1 = await world.addMember(t.id, "employee");
  const approver2 = await world.addMember(t.id, "employee");
  const viewer = await world.addMember(t.id, "employee");
  await world.grantRoleTo(t.id, await world.createCustomRole(t.id, [["ec.manage_employees", "view"]], "all"), viewer.userId);
  const cc = await world.addMember(t.id, "employee");
  const outsider = await world.addMember(t.id, "employee");

  await publishedDefinition(db, {
    tenantId: t.id,
    code: "puesto-dos",
    objectType: "ec_job_information",
    steps: [
      { type: "person", user: approver1.userId },
      { type: "person", user: approver2.userId },
    ],
  });
  await publishedDefinition(db, { tenantId: t.id, code: "sueldo-uno", objectType: "ec_compensation", steps: [{ type: "person", user: approver1.userId }] });
  await publishedDefinition(db, {
    tenantId: t.id,
    code: "datos-uno",
    objectType: "ec_personal_information",
    steps: [{ type: "person", user: approver1.userId, participants: [{ role: "cc", type: "person", user: cc.userId }] }],
  });
  // The only approver of this route is the one who sends the change.
  await publishedDefinition(db, { tenantId: t.id, code: "solo-hr", objectType: "ec_job_information", steps: [{ type: "person", user: hr.userId }] });

  const reasons: [string, string, string | null][] = [
    ["R-PUESTO", "JOB_CHANGE", "puesto-dos"],
    ["R-DIRECTO", "JOB_CHANGE", null],
    ["R-SUELDO", "PAY_CHANGE", "sueldo-uno"],
    ["R-DATOS", "DATA_CHANGE", "datos-uno"],
    ["R-SOLO", "JOB_CHANGE", "solo-hr"],
    // A job change's reason naming a workflow of pay (PR 5f's observation).
    ["R-OTRO", "JOB_CHANGE", "sueldo-uno"],
  ];
  for (const [code, event, workflow] of reasons) {
    await db.query(
      "INSERT INTO public.event_reasons (tenant_id, code, name, event, workflow_code, effective_start) VALUES ($1, $2, $2, $3, $4, DATE '2026-01-01')",
      [t.id, code, event, workflow],
    );
  }
  return { t, hr, approver1, approver2, viewer, cc, outsider, hrRole };
}

/** Runs sql as prisma_app with the user's session claims in tenant t (AAL2 unless told otherwise), and commits. */
async function as<T = Record<string, unknown>>(t: TestTenant, user: TestUser, sql: string, params: unknown[] = [], aal: "aal1" | "aal2" = "aal2"): Promise<T[]> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: user.authId, tenant_id: t.id, role: "authenticated", aal }),
    ]);
    const { rows } = await app.query(sql, params);
    await app.query("COMMIT");
    return rows as T[];
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

type Submitted = { request_id?: string; pending_id?: string; refused?: { code: string; message: string; details: string | null; hint: string | null } };

async function submit(f: Fixture, user: TestUser, table: string, subject: string, data: Record<string, unknown>, start: string, aal: "aal1" | "aal2" = "aal2"): Promise<Submitted> {
  const [row] = await as<{ r: Submitted }>(f.t, user, "SELECT public.ec_pending_change_submit($1, $2, $3::jsonb, $4::date) AS r", [
    table,
    subject,
    JSON.stringify(data),
    start,
  ], aal);
  return row.r;
}

async function act(f: Fixture, user: TestUser, fn: "workflow_approve" | "workflow_reject" | "workflow_cancel" | "workflow_send_back" | "workflow_resubmit", requestId: string): Promise<string> {
  const [row] = await as<{ status: string }>(f.t, user, `SELECT public.${fn}($1, NULL)::text AS status`, [requestId]);
  return row.status;
}

let day = 0;
/** A start date no other test of this file uses, after the fixtures' 2026-01-01. */
function nextStart(): string {
  day += 1;
  return new Date(Date.UTC(2027, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
}

/** A new employee of the tenant with a job, a pay and a personal record in force since 2026-01-01. */
async function subjectOf(f: Fixture, job: { department?: string | null } = {}): Promise<TestUser> {
  const person = await world.addMember(f.t.id, "employee");
  await db.query(
    `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, manager_id, department_id)
     VALUES ($1, $2, DATE '2026-01-01', 'Analista', $3, $4)`,
    [f.t.id, person.userId, f.t.manager.userId, job.department ?? null],
  );
  await db.query(
    `INSERT INTO public.ec_compensation (tenant_id, user_id, start_date, base_salary, currency, frequency)
     VALUES ($1, $2, DATE '2026-01-01', 30000, 'MXN', 'monthly')`,
    [f.t.id, person.userId],
  );
  await db.query(
    `INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, first_name, last_name, phone, country)
     VALUES ($1, $2, DATE '2026-01-01', 'Ana', 'Luna', '5550000000', 'MX')`,
    [f.t.id, person.userId],
  );
  return person;
}

async function records(table: string, userId: string): Promise<Record<string, unknown>[]> {
  const { rows } = await db.query(`SELECT * FROM public.${table} WHERE user_id = $1 ORDER BY start_date, created_at`, [userId]);
  return rows;
}

async function pending(id: string): Promise<Record<string, unknown>> {
  const { rows } = await db.query(
    `SELECT status, outcome_reason, outcome_detail, applied_record_id, decided_at, data, object_type, initiator_user_id::text, subject_user_id::text
     FROM public.ec_pending_changes WHERE id = $1`,
    [id],
  );
  return rows[0];
}

async function requestStatus(id: string): Promise<{ status: string; current_step_position: number }> {
  const { rows } = await db.query("SELECT status::text, current_step_position FROM public.workflow_requests WHERE id = $1", [id]);
  return rows[0];
}

async function audit(tenantId: string, entityId: string): Promise<{ action: string; user_id: string; entity: string; diff: Record<string, unknown> }[]> {
  const { rows } = await db.query(
    "SELECT action, user_id::text, entity, diff FROM public.audit_logs WHERE tenant_id = $1 AND entity_id = $2 ORDER BY created_at, id",
    [tenantId, entityId],
  );
  return rows;
}

/** Publishes a version of `object` in the tenant (as its administrator) where `field` is required or not. */
async function publishRequired(f: Fixture, object: string, field: string, required: boolean): Promise<void> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: f.t.admin.authId, tenant_id: f.t.id, role: "authenticated", aal: "aal2" }),
    ]);
    const { rows: [draft] } = await app.query<{ id: string; updated_at: string }>(
      "INSERT INTO public.mdf_config_versions (tenant_id, object_code) VALUES ($1, $2) RETURNING id, updated_at::text AS updated_at",
      [f.t.id, object],
    );
    await app.query(
      `INSERT INTO public.mdf_field_config (tenant_id, version_id, object_code, field_code, required, visible, sort_order)
       SELECT $1, $2, x.object_code, x.field_code, $5, true, x.sort_order
       FROM public.mdf_fields x WHERE x.object_code = $3 AND x.field_code = $4`,
      [f.t.id, draft.id, object, field, required],
    );
    const { rows: [fresh] } = await app.query<{ updated_at: string }>("SELECT updated_at::text AS updated_at FROM public.mdf_config_versions WHERE id = $1", [draft.id]);
    await app.query("SELECT public.mdf_config_publish($1, $2::timestamptz)", [draft.id, fresh.updated_at]);
    await app.query("COMMIT");
  } catch (error) {
    await app.query("ROLLBACK");
    throw error;
  }
}

/** A role of the given keys (a field key per write, or null), over everyone, granted to the user alone. */
async function fieldOnlyRole(f: Fixture, user: TestUser, keys: [string, string, string | null][]): Promise<void> {
  const roleId = randomUUID();
  const groupId = randomUUID();
  await db.query("INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, $3, false)", [roleId, f.t.id, `Campos ${roleId.slice(0, 8)}`]);
  await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, $3)", [groupId, f.t.id, `Campos ${groupId.slice(0, 8)}`]);
  for (const [key, action, field] of keys) {
    await db.query("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action, field_key) VALUES ($1, $2, $3, $4, $5)", [f.t.id, roleId, key, action, field]);
  }
  await db.query("INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'all')", [f.t.id, roleId, groupId]);
  await db.query("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [f.t.id, groupId, user.userId]);
}

beforeAll(async () => {
  a = await fixture();
  b = await fixture();
}, 180_000);

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await db.end();
}, 120_000);

describe("ec_pending_changes: the table's contract", () => {
  it("RLS is enabled and forced, no role of the app writes it, and RESTRICTIVE policies refuse every INSERT, UPDATE and DELETE", async () => {
    const { rows: [rls] } = await db.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.ec_pending_changes'::regclass",
    );
    expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const { rows: tableGrants } = await db.query(
      `SELECT grantee, privilege_type FROM information_schema.role_table_grants
       WHERE table_schema = 'public' AND table_name = 'ec_pending_changes' AND grantee IN ('anon', 'authenticated', 'service_role', 'prisma_app', 'PUBLIC')`,
    );
    expect(tableGrants).toEqual([]);
    const { rows: writes } = await db.query(
      `SELECT DISTINCT grantee, privilege_type FROM information_schema.column_privileges
       WHERE table_schema = 'public' AND table_name = 'ec_pending_changes' AND privilege_type <> 'SELECT'
         AND grantee IN ('anon', 'authenticated', 'service_role', 'prisma_app', 'PUBLIC')`,
    );
    expect(writes).toEqual([]);
    const { rows: policies } = await db.query(
      "SELECT policyname, permissive, roles::text[] AS roles, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'ec_pending_changes' ORDER BY policyname",
    );
    expect(policies.map((p) => [p.policyname, p.permissive, p.roles, p.cmd, p.qual ?? p.with_check])).toEqual([
      ["ec_pending_changes_no_delete", "RESTRICTIVE", ["public"], "DELETE", "false"],
      ["ec_pending_changes_no_insert", "RESTRICTIVE", ["public"], "INSERT", "false"],
      ["ec_pending_changes_no_update", "RESTRICTIVE", ["public"], "UPDATE", "false"],
      ["ec_pending_changes_select", "PERMISSIVE", ["prisma_app"], "SELECT", expect.any(String)],
    ]);
    // Even with a grant, no role the policies answer to writes it.
    await db.query("GRANT INSERT, UPDATE, DELETE ON public.ec_pending_changes TO prisma_app");
    try {
      await expect(
        as(a.t, a.hr, "INSERT INTO public.ec_pending_changes (tenant_id, object_type, subject_user_id, initiator_user_id, workflow_request_id, start_date, data, fingerprint) VALUES ($1, 'ec_job_information', $2, $2, $3, DATE '2027-01-01', '{}', $4)", [
          a.t.id, a.hr.userId, randomUUID(), "0".repeat(32),
        ]),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await as(a.t, a.hr, "UPDATE public.ec_pending_changes SET status = 'applied' WHERE tenant_id = $1 RETURNING id", [a.t.id])).toEqual([]);
      expect(await as(a.t, a.hr, "DELETE FROM public.ec_pending_changes WHERE tenant_id = $1 RETURNING id", [a.t.id])).toEqual([]);
    } finally {
      await db.query("REVOKE INSERT, UPDATE, DELETE ON public.ec_pending_changes FROM prisma_app");
    }
  });

  it("prisma_app (and the platform's service_role, as on every tenant table) reads every column but the values and the fingerprint; no other role reads any", async () => {
    const { rows } = await db.query<{ grantee: string; column_name: string }>(
      `SELECT grantee, column_name FROM information_schema.column_privileges
       WHERE table_schema = 'public' AND table_name = 'ec_pending_changes' AND privilege_type = 'SELECT'
         AND grantee IN ('anon', 'authenticated', 'service_role', 'prisma_app', 'PUBLIC')
       ORDER BY column_name`,
    );
    expect(new Set(rows.map((r) => r.grantee))).toEqual(new Set(["prisma_app", "service_role"]));
    expect(rows.filter((r) => r.grantee === "service_role").map((r) => r.column_name)).toEqual(
      rows.filter((r) => r.grantee === "prisma_app").map((r) => r.column_name),
    );
    expect(rows.filter((r) => r.grantee === "prisma_app").map((r) => r.column_name)).toEqual(
      [
        "applied_record_id", "created_at", "decided_at", "id", "initiator_user_id", "object_type", "outcome_detail",
        "outcome_reason", "start_date", "status", "subject_user_id", "tenant_id", "updated_at", "workflow_request_id",
      ],
    );
  });

  it("only prisma_app sends a change and reads its values and blocks; the writer, the fingerprint, the checks and the triggers are executed by no role of the app", async () => {
    const { rows } = await db.query<{ proname: string; acl: string }>(
      `SELECT p.proname, coalesce(array_to_string(p.proacl, ' '), '') AS acl FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
         'ec_pending_change_submit', 'ec_pending_change_values', 'ec_pending_blocks', 'ec_pending_block_readable',
         'ec_write_effective_record', 'ec_record_fingerprint', 'ec_pending_change_settle', 'ec_pending_changes_anonymize',
         'ec_pending_changes_delegate_check', 'ec_effective_record_approval_guard', 'insert_effective_record')
       ORDER BY p.proname`,
    );
    const roles = (acl: string) =>
      acl.split(" ").filter(Boolean).map((entry) => entry.split("=")[0]).filter((role) => role !== "postgres").sort();
    expect(Object.fromEntries(rows.map((r) => [r.proname, roles(r.acl)]))).toEqual({
      ec_effective_record_approval_guard: [],
      ec_pending_block_readable: [],
      ec_pending_blocks: ["prisma_app"],
      ec_pending_change_settle: [],
      ec_pending_change_submit: ["prisma_app"],
      ec_pending_change_values: ["prisma_app"],
      ec_pending_changes_anonymize: [],
      ec_pending_changes_delegate_check: [],
      ec_record_fingerprint: [],
      ec_write_effective_record: [],
      // Its grants as they were: authenticated, and prisma_app since S1.
      insert_effective_record: ["authenticated", "prisma_app"],
    });
    const { rows: fns } = await db.query<{ proname: string; prosecdef: boolean; config: string[] }>(
      `SELECT proname, prosecdef, proconfig AS config FROM pg_proc WHERE pronamespace = 'public'::regnamespace
       AND proname = ANY ($1)`,
      [rows.map((r) => r.proname)],
    );
    expect(fns).toHaveLength(11);
    for (const fn of fns) {
      // The guard runs as the role that writes (its current_user is the question); every other one as its owner.
      expect(fn.prosecdef, fn.proname).toBe(fn.proname !== "ec_effective_record_approval_guard");
      expect(fn.config, fn.proname).toEqual(['search_path=""']);
    }
  });

  it("the authenticated role reads nothing of it through the Data API", async () => {
    const { data, error } = await a.hr.client.from("ec_pending_changes").select("id");
    expect(data).toBeNull();
    expect(error?.code).toBe("42501");
  });
});

describe("a reason without a workflow writes at once", () => {
  it("insert_effective_record writes the record and keeps nothing", async () => {
    const subject = await subjectOf(a);
    const start = nextStart();
    const { error } = await a.hr.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: subject.userId,
      p_data: { job_title: "Coordinadora", event_reason: "R-DIRECTO" },
      p_start: start,
    });
    expect(error).toBeNull();
    const rows = await records("ec_job_information", subject.userId);
    expect(rows.map((r) => r.job_title)).toEqual(["Analista", "Coordinadora"]);
    expect(rows[1].manager_id).toBe(a.t.manager.userId);
    const { rows: kept } = await db.query("SELECT 1 FROM public.ec_pending_changes WHERE subject_user_id = $1", [subject.userId]);
    expect(kept).toEqual([]);
  });

  it("ec_pending_change_submit refuses a reason without a workflow (ec_pending.no_workflow) and keeps nothing", async () => {
    const subject = await subjectOf(a);
    await expect(
      submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-DIRECTO" }, nextStart()),
    ).rejects.toMatchObject({ code: "P0001", message: "ec_pending.no_workflow" });
    expect((await db.query("SELECT 1 FROM public.ec_pending_changes WHERE subject_user_id = $1", [subject.userId])).rows).toEqual([]);
  });
});

describe("the approval is not skipped", () => {
  it("insert_effective_record refuses a reason with a workflow (ec_pending.approval_required): the Data API writes nothing", async () => {
    const subject = await subjectOf(a);
    const { error } = await a.hr.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: subject.userId,
      p_data: { job_title: "Gerente", event_reason: "R-PUESTO" },
      p_start: nextStart(),
    });
    expect(error).toMatchObject({ code: "P0001", message: "ec_pending.approval_required" });
    expect((await records("ec_job_information", subject.userId)).map((r) => r.job_title)).toEqual(["Analista"]);
  });

  it("a direct write to an EC table with a reason with a workflow is refused, through the Data API and through prisma_app", async () => {
    const subject = await subjectOf(a);
    const { error } = await a.hr.client.from("ec_compensation").insert({
      tenant_id: a.t.id,
      user_id: subject.userId,
      start_date: nextStart(),
      base_salary: 99000,
      currency: "MXN",
      frequency: "monthly",
      event_reason: "R-SUELDO",
    });
    expect(error).toMatchObject({ code: "P0001", message: "ec_pending.approval_required" });
    await expect(
      as(a.t, a.hr, "UPDATE public.ec_job_information SET job_title = 'Directora', event_reason = 'R-PUESTO' WHERE tenant_id = $1 AND user_id = $2", [a.t.id, subject.userId]),
    ).rejects.toMatchObject({ code: "P0001", message: "ec_pending.approval_required" });
    expect((await records("ec_compensation", subject.userId)).map((r) => Number(r.base_salary))).toEqual([30000]);
    expect((await records("ec_job_information", subject.userId)).map((r) => [r.job_title, r.event_reason])).toEqual([["Analista", null]]);
  });

  it("a record whose reason has a workflow is not changed in place: neither its values nor its reason, dropped or replaced; one whose reason has none is corrected as before (D63)", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart());
    await act(a, a.approver1, "workflow_approve", sent.request_id!);
    expect(await act(a, a.approver2, "workflow_approve", sent.request_id!)).toBe("approved");

    const { error } = await a.hr.client.from("ec_job_information").update({ event_reason: null }).eq("user_id", subject.userId).is("end_date", null);
    expect(error).toMatchObject({ code: "P0001", message: "ec_pending.approval_required" });
    for (const set of ["event_reason = 'R-DIRECTO'", "event_reason = NULL, job_title = 'Directora'", "job_title = 'Directora'"]) {
      await expect(
        as(a.t, a.hr, `UPDATE public.ec_job_information SET ${set} WHERE tenant_id = $1 AND user_id = $2 AND end_date IS NULL`, [a.t.id, subject.userId]),
      ).rejects.toMatchObject({ code: "P0001", message: "ec_pending.approval_required" });
    }
    expect((await records("ec_job_information", subject.userId)).map((r) => [r.job_title, r.event_reason])).toEqual([
      ["Analista", null],
      ["Gerente", "R-PUESTO"],
    ]);

    const other = await subjectOf(a);
    const corrected = await a.hr.client.from("ec_job_information").update({ job_title: "Analista Sr" }).eq("user_id", other.userId).is("end_date", null);
    expect(corrected.error).toBeNull();
    expect((await records("ec_job_information", other.userId)).map((r) => r.job_title)).toEqual(["Analista Sr"]);
  });
});

describe("a reason with a workflow: kept until the final approval", () => {
  it("nothing is written on the first approval; the final one writes the change for its initiator, with the fields in force", async () => {
    const subject = await subjectOf(a);
    const start = nextStart();
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, {
      job_title: "Gerente",
      manager_id: a.t.manager.userId,
      event_reason: "R-PUESTO",
    }, start);
    expect(sent.refused).toBeUndefined();
    const requestId = sent.request_id!;
    const pendingId = sent.pending_id!;

    // Only what changes is kept (the manager is the one in force), with its reason.
    expect(await pending(pendingId)).toMatchObject({
      status: "pending",
      object_type: "ec_job_information",
      data: { job_title: "Gerente", event_reason: "R-PUESTO" },
      initiator_user_id: a.hr.userId,
      subject_user_id: subject.userId,
      decided_at: null,
    });
    expect(await requestStatus(requestId)).toEqual({ status: "pending", current_step_position: 10 });
    expect((await records("ec_job_information", subject.userId)).map((r) => r.job_title)).toEqual(["Analista"]);
    // D73: the submit's dry run wrote nothing, so it audited no write either.
    const written = async () =>
      (await db.query("SELECT 1 FROM public.audit_logs WHERE tenant_id = $1 AND action = 'EC_RECORD_WRITTEN' AND diff ->> 'userId' = $2", [a.t.id, subject.userId])).rows;
    expect(await written()).toEqual([]);

    expect(await act(a, a.approver1, "workflow_approve", requestId)).toBe("pending");
    expect(await requestStatus(requestId)).toEqual({ status: "pending", current_step_position: 20 });
    expect((await records("ec_job_information", subject.userId)).map((r) => r.job_title)).toEqual(["Analista"]);
    expect((await pending(pendingId)).status).toBe("pending");

    expect(await act(a, a.approver2, "workflow_approve", requestId)).toBe("approved");
    const rows = await records("ec_job_information", subject.userId);
    expect(rows.map((r) => [r.job_title, r.end_date ? String((r.end_date as Date).toISOString().slice(0, 10)) : null])).toEqual([
      ["Analista", start],
      ["Gerente", null],
    ]);
    expect(rows[1]).toMatchObject({ manager_id: a.t.manager.userId, event_reason: "R-PUESTO" });
    const done = await pending(pendingId);
    expect(done).toMatchObject({ status: "applied", applied_record_id: rows[1].id, outcome_reason: null });
    expect(done.decided_at).not.toBeNull();

    const entries = await audit(a.t.id, pendingId);
    expect(entries.map((e) => [e.action, e.user_id, e.entity])).toEqual([
      ["EC_PENDING_CHANGE_SUBMITTED", a.hr.userId, "ec_job_information"],
      ["EC_PENDING_CHANGE_APPLIED", a.approver2.userId, "ec_job_information"],
    ]);
    // The fields, never their values (D10: the log keeps no proposed value).
    expect(entries[0].diff).toEqual({ userId: subject.userId, startDate: start, requestId, eventReason: "R-PUESTO", fields: ["job_title"] });
    expect(entries[1].diff).toEqual({ userId: subject.userId, requestId, recordId: rows[1].id, initiatorId: a.hr.userId });
    // D73: the writer's own entry, in the approval's transaction: the approver is the actor, the initiator
    // the writer whose permissions wrote it; what changed and what was carried, by name only.
    expect(await audit(a.t.id, rows[1].id as string)).toEqual([
      {
        action: "EC_RECORD_WRITTEN",
        user_id: a.approver2.userId,
        entity: "ec_job_information",
        diff: { userId: subject.userId, startDate: start, eventReason: "R-PUESTO", writerId: a.hr.userId, changed: ["job_title"], carried: ["manager_id"], endDate: null },
      },
    ]);
  });

  it("a pay change and a personal change wait and are written the same way", async () => {
    const subject = await subjectOf(a);
    const pay = await submit(a, a.hr, "ec_compensation", subject.userId, { base_salary: 42000, event_reason: "R-SUELDO" }, nextStart());
    const personal = await submit(a, a.hr, "ec_personal_information", subject.userId, { phone: "5551112222", event_reason: "R-DATOS" }, nextStart());
    expect((await records("ec_compensation", subject.userId)).map((r) => Number(r.base_salary))).toEqual([30000]);
    expect((await records("ec_personal_information", subject.userId)).map((r) => r.phone)).toEqual(["5550000000"]);

    expect(await act(a, a.approver1, "workflow_approve", pay.request_id!)).toBe("approved");
    expect(await act(a, a.approver1, "workflow_approve", personal.request_id!)).toBe("approved");
    const payRows = await records("ec_compensation", subject.userId);
    expect(payRows.map((r) => [Number(r.base_salary), r.currency, r.frequency])).toEqual([
      [30000, "MXN", "monthly"],
      [42000, "MXN", "monthly"],
    ]);
    const personalRows = await records("ec_personal_information", subject.userId);
    expect(personalRows.map((r) => [r.phone, r.first_name, r.last_name])).toEqual([
      ["5550000000", "Ana", "Luna"],
      ["5551112222", "Ana", "Luna"],
    ]);
    expect((await pending(pay.pending_id!)).status).toBe("applied");
    expect((await pending(personal.pending_id!)).status).toBe("applied");
  });

  it("a request sent back keeps the change waiting; resubmitted and approved, it is written", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_compensation", subject.userId, { base_salary: 35000, event_reason: "R-SUELDO" }, nextStart());
    expect(await act(a, a.approver1, "workflow_send_back", sent.request_id!)).toBe("sent_back");
    expect((await pending(sent.pending_id!)).status).toBe("pending");
    expect(await act(a, a.hr, "workflow_resubmit", sent.request_id!)).toBe("pending");
    expect(await act(a, a.approver1, "workflow_approve", sent.request_id!)).toBe("approved");
    expect((await records("ec_compensation", subject.userId)).map((r) => Number(r.base_salary))).toEqual([30000, 35000]);
  });

  it("one change at a time per person and table: a second one is refused (workflow.already_open) and not kept", async () => {
    const subject = await subjectOf(a);
    await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart());
    await expect(
      submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Directora", event_reason: "R-PUESTO" }, nextStart()),
    ).rejects.toMatchObject({ code: "P0001", message: "workflow.already_open" });
    const { rows } = await db.query("SELECT data->>'job_title' AS title FROM public.ec_pending_changes WHERE subject_user_id = $1", [subject.userId]);
    expect(rows).toEqual([{ title: "Gerente" }]);
  });

  it("a request started without a change of its own closes as before, and nothing is written", async () => {
    const subject = await subjectOf(a);
    const [row] = await as<{ id: string }>(a.t, a.hr, "SELECT public.workflow_start('puesto-dos', $1, $2, NULL)::text AS id", [randomUUID(), subject.userId]);
    expect(await act(a, a.approver1, "workflow_approve", row.id)).toBe("pending");
    expect(await act(a, a.approver2, "workflow_approve", row.id)).toBe("approved");
    expect((await records("ec_job_information", subject.userId)).map((r) => r.job_title)).toEqual(["Analista"]);
  });
});

describe("the initiator never approves", () => {
  it("the initiator is no approver of the request: workflow_approve refuses them (workflow.not_your_step) and nothing is written", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_compensation", subject.userId, { base_salary: 50000, event_reason: "R-SUELDO" }, nextStart());
    await expect(act(a, a.hr, "workflow_approve", sent.request_id!)).rejects.toMatchObject({ code: "P0001", message: "workflow.not_your_step" });
    expect((await pending(sent.pending_id!)).status).toBe("pending");
    expect((await records("ec_compensation", subject.userId)).map((r) => Number(r.base_salary))).toEqual([30000]);
  });

  it("a route whose only approver is the initiator is refused at submit (workflow.no_assignee): no request, nothing kept", async () => {
    const subject = await subjectOf(a);
    await expect(
      submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-SOLO" }, nextStart()),
    ).rejects.toMatchObject({ code: "P0001", message: "workflow.no_assignee" });
    expect((await db.query("SELECT 1 FROM public.ec_pending_changes WHERE subject_user_id = $1", [subject.userId])).rows).toEqual([]);
    expect((await db.query("SELECT 1 FROM public.workflow_requests WHERE subject_user_id = $1", [subject.userId])).rows).toEqual([]);
    expect((await db.query("SELECT 1 FROM public.audit_logs WHERE tenant_id = $1 AND action = 'EC_PENDING_CHANGE_SUBMITTED' AND diff->>'userId' = $2", [a.t.id, subject.userId])).rows).toEqual([]);
  });
});

describe("a rejection or a withdrawal leaves nothing written", () => {
  it("rejected: the change is closed as rejected, the records are as they were, and the rejection is audited", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart());
    expect(await act(a, a.approver1, "workflow_reject", sent.request_id!)).toBe("rejected");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "rejected", applied_record_id: null, outcome_reason: null });
    expect((await pending(sent.pending_id!)).decided_at).not.toBeNull();
    expect((await records("ec_job_information", subject.userId)).map((r) => r.job_title)).toEqual(["Analista"]);
    expect((await audit(a.t.id, sent.pending_id!)).map((e) => [e.action, e.user_id])).toEqual([
      ["EC_PENDING_CHANGE_SUBMITTED", a.hr.userId],
      ["EC_PENDING_CHANGE_REJECTED", a.approver1.userId],
    ]);
  });

  it("withdrawn by its initiator: the change is closed as cancelled and the records are as they were", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_personal_information", subject.userId, { phone: "5559998888", event_reason: "R-DATOS" }, nextStart());
    expect(await act(a, a.hr, "workflow_cancel", sent.request_id!)).toBe("cancelled");
    expect((await pending(sent.pending_id!)).status).toBe("cancelled");
    expect((await records("ec_personal_information", subject.userId)).map((r) => r.phone)).toEqual(["5550000000"]);
    expect((await audit(a.t.id, sent.pending_id!)).map((e) => e.action)).toEqual(["EC_PENDING_CHANGE_SUBMITTED", "EC_PENDING_CHANGE_CANCELLED"]);
    // A closed change is not written by a later approval attempt either.
    await expect(act(a, a.approver1, "workflow_approve", sent.request_id!)).rejects.toMatchObject({ message: "workflow.invalid_state" });
  });
});

describe("a record changed after the change was sent is a conflict", () => {
  it("the final approval does not overwrite the later change: not applied, with the reason, and audited as a conflict", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart());
    // Meanwhile, a change with a reason without a workflow writes at once.
    const { error } = await a.hr.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: subject.userId,
      p_data: { job_title: "Coordinadora", event_reason: "R-DIRECTO" },
      p_start: nextStart(),
    });
    expect(error).toBeNull();

    expect(await act(a, a.approver1, "workflow_approve", sent.request_id!)).toBe("pending");
    expect(await act(a, a.approver2, "workflow_approve", sent.request_id!)).toBe("approved");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "not_applied", outcome_reason: "conflict", outcome_detail: null, applied_record_id: null });
    expect((await records("ec_job_information", subject.userId)).map((r) => r.job_title)).toEqual(["Analista", "Coordinadora"]);
    const entries = await audit(a.t.id, sent.pending_id!);
    expect(entries.map((e) => [e.action, e.user_id])).toEqual([
      ["EC_PENDING_CHANGE_SUBMITTED", a.hr.userId],
      ["EC_PENDING_CHANGE_CONFLICT", a.approver2.userId],
    ]);
    expect(entries[1].diff).toMatchObject({ reason: "conflict", requestId: sent.request_id });
  });

  it("a correction in place of the record in force is a later change too: not applied, and the correction stays", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart());
    // Its reason has no workflow (D63's policies let its editor correct it).
    await as(a.t, a.hr, "UPDATE public.ec_job_information SET job_title = 'Analista Sr' WHERE tenant_id = $1 AND user_id = $2 AND end_date IS NULL", [a.t.id, subject.userId]);

    await act(a, a.approver1, "workflow_approve", sent.request_id!);
    expect(await act(a, a.approver2, "workflow_approve", sent.request_id!)).toBe("approved");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "not_applied", outcome_reason: "conflict" });
    expect((await records("ec_job_information", subject.userId)).map((r) => r.job_title)).toEqual(["Analista Sr"]);
  });
});

describe("PR B of PR 127: a change that waits in the middle of the history", () => {
  const dates = (rows: Record<string, unknown>[]) =>
    rows.map((r) => [r.job_title, (r.start_date as Date).toISOString().slice(0, 10), r.end_date ? (r.end_date as Date).toISOString().slice(0, 10) : null]);

  it("approved, it is written on its date, carries what is in force there and ends where the next record starts; that one keeps its dates and values", async () => {
    const subject = await subjectOf(a);
    const later = nextStart();
    const direct = await a.hr.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: subject.userId,
      p_data: { job_title: "Coordinadora", event_reason: "R-DIRECTO" },
      p_start: later,
    });
    expect(direct.error).toBeNull();
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, "2026-06-01");
    expect(sent.refused).toBeUndefined();
    await act(a, a.approver1, "workflow_approve", sent.request_id!);
    expect(await act(a, a.approver2, "workflow_approve", sent.request_id!)).toBe("approved");
    const rows = await records("ec_job_information", subject.userId);
    expect(dates(rows)).toEqual([
      ["Analista", "2026-01-01", "2026-06-01"],
      ["Gerente", "2026-06-01", later],
      ["Coordinadora", later, null],
    ]);
    expect(rows[1]).toMatchObject({ manager_id: a.t.manager.userId, event_reason: "R-PUESTO" });
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "applied", applied_record_id: rows[1].id });
    // The writer's entry says where the record ends: the next record's start.
    expect((await audit(a.t.id, rows[1].id as string))[0].diff).toMatchObject({ startDate: "2026-06-01", endDate: later });
  });

  it("another record written before its date while it waits is a conflict, as in D66: not applied, and the records stay as they are", async () => {
    const subject = await subjectOf(a);
    const later = nextStart();
    expect(
      (await a.hr.client.rpc("insert_effective_record", {
        p_table: "ec_job_information",
        p_user_id: subject.userId,
        p_data: { job_title: "Coordinadora", event_reason: "R-DIRECTO" },
        p_start: later,
      })).error,
    ).toBeNull();
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, "2026-06-01");
    expect(sent.refused).toBeUndefined();
    // Meanwhile, a record before its date: what is in force on 2026-06-01 is no longer what was sent against.
    expect(
      (await a.hr.client.rpc("insert_effective_record", {
        p_table: "ec_job_information",
        p_user_id: subject.userId,
        p_data: { job_title: "Analista Sr", event_reason: "R-DIRECTO" },
        p_start: "2026-03-01",
      })).error,
    ).toBeNull();
    const before = dates(await records("ec_job_information", subject.userId));
    expect(before).toEqual([
      ["Analista", "2026-01-01", "2026-03-01"],
      ["Analista Sr", "2026-03-01", later],
      ["Coordinadora", later, null],
    ]);
    await act(a, a.approver1, "workflow_approve", sent.request_id!);
    expect(await act(a, a.approver2, "workflow_approve", sent.request_id!)).toBe("approved");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "not_applied", outcome_reason: "conflict", applied_record_id: null });
    expect(dates(await records("ec_job_information", subject.userId))).toEqual(before);
  });
});

describe("the change is checked again on the final approval", () => {
  it("a field the configuration published since then requires: not applied (field_required, with the field), records as they were", async () => {
    const subject = await subjectOf(a, { department: null });
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart());
    await publishRequired(a, "ec_job_information", "department", true);
    try {
      // At submit, the same field is already refused, with its DETAIL.
      const other = await subjectOf(a, { department: null });
      const refused = await submit(a, a.hr, "ec_job_information", other.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart());
      expect(refused).toEqual({ refused: { code: "23514", message: "mdf.field_required", details: "department", hint: "ec_job_information" } });
      expect((await db.query("SELECT 1 FROM public.workflow_requests WHERE subject_user_id = $1", [other.userId])).rows).toEqual([]);

      expect(await act(a, a.approver1, "workflow_approve", sent.request_id!)).toBe("pending");
      expect(await act(a, a.approver2, "workflow_approve", sent.request_id!)).toBe("approved");
      expect(await pending(sent.pending_id!)).toMatchObject({ status: "not_applied", outcome_reason: "field_required", outcome_detail: "department" });
      expect((await records("ec_job_information", subject.userId)).map((r) => r.job_title)).toEqual(["Analista"]);
      expect((await audit(a.t.id, sent.pending_id!)).map((e) => e.action)).toEqual(["EC_PENDING_CHANGE_SUBMITTED", "EC_PENDING_CHANGE_NOT_APPLIED"]);
    } finally {
      await publishRequired(a, "ec_job_information", "department", false);
    }
  });

  it("an initiator who left since then: not applied (initiator_unavailable), records as they were", async () => {
    const sender = await world.addMember(a.t.id, "employee");
    await world.grantRoleTo(a.t.id, await world.createCustomRole(a.t.id, EC_KEYS, "all"), sender.userId);
    const subject = await subjectOf(a);
    const sent = await submit(a, sender, "ec_compensation", subject.userId, { base_salary: 52000, event_reason: "R-SUELDO" }, nextStart());
    await db.query("UPDATE public.users SET status = 'TERMINATED' WHERE id = $1", [sender.userId]);

    expect(await act(a, a.approver1, "workflow_approve", sent.request_id!)).toBe("approved");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "not_applied", outcome_reason: "initiator_unavailable", outcome_detail: null });
    expect((await records("ec_compensation", subject.userId)).map((r) => Number(r.base_salary))).toEqual([30000]);
    expect((await audit(a.t.id, sent.pending_id!))[1].diff).toMatchObject({ reason: "initiator_unavailable" });
  });

  it("the initiator's permission withdrawn since then: not applied (not_authorized), records as they were", async () => {
    const sender = await world.addMember(a.t.id, "employee");
    const role = await world.createCustomRole(a.t.id, EC_KEYS, "all");
    await world.grantRoleTo(a.t.id, role, sender.userId);
    const subject = await subjectOf(a);
    const sent = await submit(a, sender, "ec_compensation", subject.userId, { base_salary: 61000, event_reason: "R-SUELDO" }, nextStart());
    await db.query("UPDATE public.group_members SET deleted_at = now() WHERE tenant_id = $1 AND group_id = $2 AND user_id = $3", [a.t.id, role.groupId, sender.userId]);

    expect(await act(a, a.approver1, "workflow_approve", sent.request_id!)).toBe("approved");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "not_applied", outcome_reason: "not_authorized", outcome_detail: null });
    expect((await records("ec_compensation", subject.userId)).map((r) => Number(r.base_salary))).toEqual([30000]);
    const entries = await audit(a.t.id, sent.pending_id!);
    expect(entries.map((e) => [e.action, e.user_id])).toEqual([
      ["EC_PENDING_CHANGE_SUBMITTED", sender.userId],
      ["EC_PENDING_CHANGE_NOT_APPLIED", a.approver1.userId],
    ]);
    expect(entries[1].diff).toMatchObject({ reason: "not_authorized", sqlstate: "42501" });
  });

  it("a field the initiator may no longer write: not applied (fields_not_permitted, with the column), records as they were", async () => {
    const sender = await world.addMember(a.t.id, "employee");
    const role = await world.createCustomRole(a.t.id, EC_KEYS, "all");
    await world.grantRoleTo(a.t.id, role, sender.userId);
    const subject = await subjectOf(a);
    const newManager = await world.addMember(a.t.id, "employee");
    const sent = await submit(a, sender, "ec_job_information", subject.userId, { job_title: "Gerente", manager_id: newManager.userId, event_reason: "R-PUESTO" }, nextStart());
    expect(sent.refused).toBeUndefined();
    // Now the sender may write the title only: the manager the change sets is no longer theirs to write.
    await db.query("UPDATE public.group_members SET deleted_at = now() WHERE tenant_id = $1 AND group_id = $2 AND user_id = $3", [a.t.id, role.groupId, sender.userId]);
    await fieldOnlyRole(a, sender, [["ec.manage_employees", "view", null], ["ec.manage_employees", "edit", "ec_job_information.job_title"]]);

    await act(a, a.approver1, "workflow_approve", sent.request_id!);
    expect(await act(a, a.approver2, "workflow_approve", sent.request_id!)).toBe("approved");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "not_applied", outcome_reason: "fields_not_permitted", outcome_detail: "manager_id" });
    expect((await records("ec_job_information", subject.userId)).map((r) => r.job_title)).toEqual(["Analista"]);
  });

  it("D73: a change of the fields the initiator may still write is applied, carrying the ones they may no longer write", async () => {
    const sender = await world.addMember(a.t.id, "employee");
    const role = await world.createCustomRole(a.t.id, EC_KEYS, "all");
    await world.grantRoleTo(a.t.id, role, sender.userId);
    const subject = await subjectOf(a);
    const [inForce] = await records("ec_job_information", subject.userId);
    const sent = await submit(a, sender, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart());
    expect(sent.refused).toBeUndefined();
    await db.query("UPDATE public.group_members SET deleted_at = now() WHERE tenant_id = $1 AND group_id = $2 AND user_id = $3", [a.t.id, role.groupId, sender.userId]);
    await fieldOnlyRole(a, sender, [["ec.manage_employees", "view", null], ["ec.manage_employees", "edit", "ec_job_information.job_title"]]);

    await act(a, a.approver1, "workflow_approve", sent.request_id!);
    expect(await act(a, a.approver2, "workflow_approve", sent.request_id!)).toBe("approved");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "applied", outcome_reason: null });
    const rows = await records("ec_job_information", subject.userId);
    expect(rows.map((r) => r.job_title)).toEqual(["Analista", "Gerente"]);
    expect(rows[1]).toMatchObject({ manager_id: inForce.manager_id, event_reason: "R-PUESTO" });
  });

  it("a reason deactivated since then: not applied (reason_not_valid), records as they were", async () => {
    await db.query(
      "INSERT INTO public.event_reasons (tenant_id, code, name, event, workflow_code, effective_start) VALUES ($1, 'R-BAJA', 'R-BAJA', 'JOB_CHANGE', 'puesto-dos', DATE '2026-01-01')",
      [a.t.id],
    );
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-BAJA" }, nextStart());
    expect(sent.refused).toBeUndefined();
    await db.query("UPDATE public.event_reasons SET status = 'inactive' WHERE tenant_id = $1 AND code = 'R-BAJA'", [a.t.id]);

    await act(a, a.approver1, "workflow_approve", sent.request_id!);
    expect(await act(a, a.approver2, "workflow_approve", sent.request_id!)).toBe("approved");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "not_applied", outcome_reason: "reason_not_valid", outcome_detail: null });
    expect((await records("ec_job_information", subject.userId)).map((r) => r.job_title)).toEqual(["Analista"]);
  });

  it("any other error of the data at the final approval still closes it: not applied (invalid), with its SQLSTATE and never the value", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_compensation", subject.userId, { base_salary: 70000, event_reason: "R-SUELDO" }, nextStart());
    // A value the column no longer takes (as a later migration could leave it): only the database writes the change.
    await db.query("UPDATE public.ec_pending_changes SET data = jsonb_set(data, '{base_salary}', '\"setenta mil\"') WHERE id = $1", [sent.pending_id]);

    expect(await act(a, a.approver1, "workflow_approve", sent.request_id!)).toBe("approved");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "not_applied", outcome_reason: "invalid", outcome_detail: null });
    expect((await records("ec_compensation", subject.userId)).map((r) => Number(r.base_salary))).toEqual([30000]);
    const entries = await audit(a.t.id, sent.pending_id!);
    expect(entries.map((e) => e.action)).toEqual(["EC_PENDING_CHANGE_SUBMITTED", "EC_PENDING_CHANGE_NOT_APPLIED"]);
    expect(entries[1].diff).toEqual({ userId: subject.userId, requestId: sent.request_id, reason: "invalid", sqlstate: "22P02" });
  });
});

describe("who reads a change that waits", () => {
  it("participants read it and its values; a holder of the key over the person reads it without its values; nobody else reads it", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_personal_information", subject.userId, { phone: "5553334444", event_reason: "R-DATOS" }, nextStart());
    const row = "SELECT id::text, status FROM public.ec_pending_changes WHERE id = $1";
    const values = "SELECT object_type, data FROM public.ec_pending_change_values($1)";

    for (const participant of [a.hr, a.approver1]) {
      expect(await as(a.t, participant, row, [sent.pending_id])).toEqual([{ id: sent.pending_id, status: "pending" }]);
      expect(await as(a.t, participant, values, [sent.request_id])).toEqual([
        { object_type: "ec_personal_information", data: { phone: "5553334444", event_reason: "R-DATOS" } },
      ]);
    }
    // Permission over the person: the change, not its values.
    expect(await as(a.t, a.viewer, row, [sent.pending_id])).toEqual([{ id: sent.pending_id, status: "pending" }]);
    expect(await as(a.t, a.viewer, values, [sent.request_id])).toEqual([]);
    await expect(as(a.t, a.viewer, "SELECT data FROM public.ec_pending_changes WHERE id = $1", [sent.pending_id])).rejects.toMatchObject({ code: "42501" });
    // Neither the person, a CC of the request, nor anyone else of the tenant.
    expect((await db.query("SELECT 1 FROM public.workflow_request_assignees WHERE request_id = $1 AND kind = 'cc' AND user_id = $2", [sent.request_id, a.cc.userId])).rows).toHaveLength(1);
    for (const other of [subject, a.cc, a.outsider, a.approver2]) {
      expect(await as(a.t, other, row, [sent.pending_id])).toEqual([]);
      expect(await as(a.t, other, values, [sent.request_id])).toEqual([]);
    }
    await act(a, a.hr, "workflow_cancel", sent.request_id!);
    // Closed, it stays with its participants only.
    expect(await as(a.t, a.viewer, row, [sent.pending_id])).toEqual([]);
    expect(await as(a.t, a.hr, row, [sent.pending_id])).toEqual([{ id: sent.pending_id, status: "cancelled" }]);
  });

  it("participants read the names of the records a change points to, with its values", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Jefa", manager_id: a.viewer.userId, event_reason: "R-PUESTO" }, nextStart());
    const name = (await db.query<{ n: string }>("SELECT first_name || ' ' || last_name AS n FROM public.users WHERE id = $1", [a.viewer.userId])).rows[0].n;
    const labels = "SELECT labels FROM public.ec_pending_change_values($1)";
    expect(await as(a.t, a.approver1, labels, [sent.request_id])).toEqual([{ labels: { manager_id: name } }]);
    expect(await as(a.t, a.viewer, labels, [sent.request_id])).toEqual([]);
    await act(a, a.hr, "workflow_cancel", sent.request_id!);
  });

  it("the person does not read a change about them, even holding the key over themselves", async () => {
    // The viewer holds ec.manage_employees view over everyone, themselves included.
    await db.query(
      `INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, first_name, last_name, phone)
       VALUES ($1, $2, DATE '2026-01-01', 'Vera', 'Sol', '5550000001')`,
      [a.t.id, a.viewer.userId],
    );
    const sent = await submit(a, a.hr, "ec_personal_information", a.viewer.userId, { phone: "5552223333", event_reason: "R-DATOS" }, nextStart());
    expect(await as(a.t, a.viewer, "SELECT id FROM public.ec_pending_changes WHERE id = $1", [sent.pending_id])).toEqual([]);
    expect(await as(a.t, a.viewer, "SELECT * FROM public.ec_pending_blocks($1)", [a.viewer.userId])).toEqual([]);
    await act(a, a.hr, "workflow_cancel", sent.request_id!);
  });

  it("the employee file's blocks: the block and its date to readers of it, the request only to its participants, and only while it waits", async () => {
    const subject = await subjectOf(a);
    const start = nextStart();
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, start);
    const blocks = "SELECT object_type, start_date::text AS start_date, workflow_request_id::text AS request_id FROM public.ec_pending_blocks($1)";
    for (const participant of [a.hr, a.approver1]) {
      expect(await as(a.t, participant, blocks, [subject.userId])).toEqual([{ object_type: "ec_job_information", start_date: start, request_id: sent.request_id }]);
    }
    expect(await as(a.t, a.viewer, blocks, [subject.userId])).toEqual([{ object_type: "ec_job_information", start_date: start, request_id: null }]);
    // The second step's approver takes part once the request reaches it (D59).
    for (const other of [subject, a.outsider, a.cc, a.approver2]) {
      expect(await as(a.t, other, blocks, [subject.userId])).toEqual([]);
    }
    expect(await as(b.t, b.hr, blocks, [subject.userId])).toEqual([]);
    // A pay change is read with ec.view_compensation: the viewer (no such key) does not see that block.
    const pay = await submit(a, a.hr, "ec_compensation", subject.userId, { base_salary: 33000, event_reason: "R-SUELDO" }, nextStart());
    expect((await as<{ object_type: string }>(a.t, a.viewer, blocks, [subject.userId])).map((r) => r.object_type)).toEqual(["ec_job_information"]);
    await act(a, a.hr, "workflow_cancel", pay.request_id!);
    await act(a, a.hr, "workflow_cancel", sent.request_id!);
    expect(await as(a.t, a.hr, blocks, [subject.userId])).toEqual([]);
  });

  it("nothing of another tenant: its rows, its values, and its people are out of reach", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart());
    for (const user of [b.hr, b.viewer, b.approver1]) {
      expect(await as(b.t, user, "SELECT id FROM public.ec_pending_changes WHERE id = $1", [sent.pending_id])).toEqual([]);
      expect(await as(b.t, user, "SELECT count(*)::int AS n FROM public.ec_pending_changes WHERE tenant_id = $1", [a.t.id])).toEqual([{ n: 0 }]);
      expect(await as(b.t, user, "SELECT data FROM public.ec_pending_change_values($1)", [sent.request_id])).toEqual([]);
    }
    // B's writer sending a change of A's person: refused as the write refuses it, nothing kept in either tenant.
    const crossed = await submit(b, b.hr, "ec_job_information", subject.userId, { job_title: "Intrusa", event_reason: "R-PUESTO" }, nextStart());
    expect(crossed.refused?.code).toBe("42501");
    const { rows } = await db.query("SELECT tenant_id::text FROM public.ec_pending_changes WHERE subject_user_id = $1", [subject.userId]);
    expect(rows).toEqual([{ tenant_id: a.t.id }]);
    // A's approver acting from B's session finds nothing.
    await expect(as(b.t, a.approver1, "SELECT public.workflow_approve($1, NULL)", [sent.request_id])).rejects.toMatchObject({ code: "P0001" });
    expect((await pending(sent.pending_id!)).status).toBe("pending");
    await act(a, a.hr, "workflow_cancel", sent.request_id!);
  });
});

describe("delegates (D59's open point)", () => {
  it("a step of a request with a change that waits is delegated only to someone who may read the block (workflow.invalid_delegate)", async () => {
    const subject = await subjectOf(a);
    const job = await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart());
    const delegate = "SELECT public.workflow_delegate($1, $2, NULL)::text AS status";
    await expect(as(a.t, a.approver1, delegate, [job.request_id, a.outsider.userId])).rejects.toMatchObject({ code: "P0001", message: "workflow.invalid_delegate" });
    // The viewer reads job information (ec.manage_employees view): the step goes to them.
    expect(await as(a.t, a.approver1, delegate, [job.request_id, a.viewer.userId])).toEqual([{ status: "pending" }]);
    expect(await as(a.t, a.viewer, "SELECT data FROM public.ec_pending_change_values($1)", [job.request_id])).toEqual([
      { data: { job_title: "Gerente", event_reason: "R-PUESTO" } },
    ]);
    // Pay is read with ec.view_compensation, which the viewer does not hold.
    const pay = await submit(a, a.hr, "ec_compensation", subject.userId, { base_salary: 39000, event_reason: "R-SUELDO" }, nextStart());
    await expect(as(a.t, a.approver1, delegate, [pay.request_id, a.viewer.userId])).rejects.toMatchObject({ message: "workflow.invalid_delegate" });
    await act(a, a.hr, "workflow_cancel", job.request_id!);
    await act(a, a.hr, "workflow_cancel", pay.request_id!);
  });

  it("a request without a change delegates as before", async () => {
    const subject = await subjectOf(a);
    const [row] = await as<{ id: string }>(a.t, a.hr, "SELECT public.workflow_start('puesto-dos', $1, $2, NULL)::text AS id", [randomUUID(), subject.userId]);
    expect(await as(a.t, a.approver1, "SELECT public.workflow_delegate($1, $2, NULL)::text AS status", [row.id, a.outsider.userId])).toEqual([{ status: "pending" }]);
    await act(a, a.hr, "workflow_cancel", row.id);
  });
});

describe("the submit's lock and its dry run", () => {
  it("the person and table stay locked until the submit commits, and the rolled-back check queues no group refresh", async () => {
    const subject = await subjectOf(a);
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: a.hr.authId, tenant_id: a.t.id, role: "authenticated", aal: "aal2" }),
      ]);
      const { rows: [tx] } = await app.query<{ txid: string }>("SELECT txid_current()::text AS txid");
      const { rows: [sent] } = await app.query<{ r: Submitted }>("SELECT public.ec_pending_change_submit($1, $2, $3::jsonb, $4::date) AS r", [
        "ec_job_information", subject.userId, JSON.stringify({ job_title: "Gerente", event_reason: "R-PUESTO" }), nextStart(),
      ]);
      expect(sent.r.request_id).toEqual(expect.any(String));
      const { rows: [lock] } = await db.query<{ got: boolean }>(
        "SELECT pg_try_advisory_xact_lock(pg_catalog.hashtextextended($1::text, 0)) AS got",
        [`ec_job_information:${subject.userId}`],
      );
      expect(lock.got).toBe(false);
      const { rows: [queued] } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM rbp_refresh.queue WHERE txid = $1::bigint", [tx.txid]);
      expect(queued.n).toBe(0);
    } finally {
      await app.query("ROLLBACK");
    }
    expect((await db.query("SELECT 1 FROM public.ec_pending_changes WHERE subject_user_id = $1", [subject.userId])).rows).toEqual([]);
  });
});

describe("the refusals at submit", () => {
  it("come back with their SQLSTATE, message and DETAIL, and nothing is kept", async () => {
    const subject = await subjectOf(a);
    // Before the person's record in force (2026-01-01).
    expect(await submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, "2025-06-01")).toEqual({
      refused: { code: "22023", message: "A record of ec_job_information starts after 2025-06-01", details: "later_record", hint: null },
    });
    // A field the sender may not write.
    const fieldOnly = await world.addMember(a.t.id, "employee");
    const roleId = randomUUID();
    const groupId = randomUUID();
    await db.query("INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, $3, false)", [roleId, a.t.id, `Campos ${roleId.slice(0, 8)}`]);
    await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, $3)", [groupId, a.t.id, `Campos ${groupId.slice(0, 8)}`]);
    for (const [key, action, field] of [
      ["ec.manage_employees", "view", null],
      ["ec.manage_employees", "edit", "ec_job_information.job_title"],
    ] as const) {
      await db.query("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action, field_key) VALUES ($1, $2, $3, $4, $5)", [a.t.id, roleId, key, action, field]);
    }
    await db.query("INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'all')", [a.t.id, roleId, groupId]);
    await db.query("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [a.t.id, groupId, fieldOnly.userId]);
    // D73: a value they may not write (the manager in force is carried; another one is refused).
    const other = await world.addMember(a.t.id, "employee");
    expect(
      await submit(a, fieldOnly, "ec_job_information", subject.userId, { job_title: "Gerente", manager_id: other.userId, event_reason: "R-PUESTO" }, nextStart()),
    ).toEqual({
      refused: { code: "42501", message: "Not authorized to write ec_job_information for this person", details: "manager_id", hint: null },
    });
    expect((await db.query("SELECT 1 FROM public.ec_pending_changes WHERE subject_user_id = $1", [subject.userId])).rows).toEqual([]);
    expect((await db.query("SELECT 1 FROM public.workflow_requests WHERE subject_user_id = $1", [subject.userId])).rows).toEqual([]);
  });

  it("a change of one's own job or pay: an administrator sends it, anyone else is refused as the write refuses it", async () => {
    expect((await submit(a, a.hr, "ec_job_information", a.hr.userId, { job_title: "Jefa", event_reason: "R-PUESTO" }, nextStart())).refused).toMatchObject({ code: "42501" });
    const own = await submit(a, a.t.admin, "ec_job_information", a.t.admin.userId, { job_title: "Directora", event_reason: "R-PUESTO" }, nextStart());
    expect(own.refused).toBeUndefined();
    await act(a, a.t.admin, "workflow_cancel", own.request_id!);
  });

  it("a reason whose workflow is of another object is refused (ec_pending.workflow_mismatch)", async () => {
    const subject = await subjectOf(a);
    await expect(
      submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-OTRO" }, nextStart()),
    ).rejects.toMatchObject({ code: "P0001", message: "ec_pending.workflow_mismatch" });
  });

  it("asks AAL2 (ec_pending.aal2_required)", async () => {
    const subject = await subjectOf(a);
    await expect(
      submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart(), "aal1"),
    ).rejects.toMatchObject({ code: "42501", message: "ec_pending.aal2_required" });
  });
});

describe("one transaction per action", () => {
  it("a failed audit entry at submit leaves no request and no change", async () => {
    const subject = await subjectOf(a);
    const fn = `pg_temp_fail_${randomUUID().replaceAll("-", "")}`;
    await db.query(`CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.tenant_id = '${a.t.id}' AND NEW.action = 'EC_PENDING_CHANGE_SUBMITTED' THEN RAISE EXCEPTION 'audit down'; END IF;
        RETURN NEW;
      END $$`);
    await db.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION public.${fn}()`);
    try {
      await expect(
        submit(a, a.hr, "ec_job_information", subject.userId, { job_title: "Gerente", event_reason: "R-PUESTO" }, nextStart()),
      ).rejects.toMatchObject({ message: "audit down" });
    } finally {
      await db.query(`DROP TRIGGER ${fn} ON public.audit_logs`);
      await db.query(`DROP FUNCTION public.${fn}()`);
    }
    expect((await db.query("SELECT 1 FROM public.ec_pending_changes WHERE subject_user_id = $1", [subject.userId])).rows).toEqual([]);
    expect((await db.query("SELECT 1 FROM public.workflow_requests WHERE subject_user_id = $1", [subject.userId])).rows).toEqual([]);
  });

  it("a failed audit entry at apply leaves the approval undone: the request waits at its step, nothing is written", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_compensation", subject.userId, { base_salary: 47000, event_reason: "R-SUELDO" }, nextStart());
    const fn = `pg_temp_fail_${randomUUID().replaceAll("-", "")}`;
    await db.query(`CREATE FUNCTION public.${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.tenant_id = '${a.t.id}' AND NEW.action = 'EC_PENDING_CHANGE_APPLIED' THEN RAISE EXCEPTION 'audit down'; END IF;
        RETURN NEW;
      END $$`);
    await db.query(`CREATE TRIGGER ${fn} BEFORE INSERT ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION public.${fn}()`);
    try {
      await expect(act(a, a.approver1, "workflow_approve", sent.request_id!)).rejects.toMatchObject({ message: "audit down" });
    } finally {
      await db.query(`DROP TRIGGER ${fn} ON public.audit_logs`);
      await db.query(`DROP FUNCTION public.${fn}()`);
    }
    expect(await requestStatus(sent.request_id!)).toEqual({ status: "pending", current_step_position: 10 });
    expect((await pending(sent.pending_id!)).status).toBe("pending");
    expect((await records("ec_compensation", subject.userId)).map((r) => Number(r.base_salary))).toEqual([30000]);
    // Once the audit is back, the same approval writes it.
    expect(await act(a, a.approver1, "workflow_approve", sent.request_id!)).toBe("approved");
    expect((await records("ec_compensation", subject.userId)).map((r) => Number(r.base_salary))).toEqual([30000, 47000]);
  });
});

describe("ARCO (D10)", () => {
  it("anonymizing the person empties the change's values, and the final approval does not write it", async () => {
    const subject = await subjectOf(a);
    const sent = await submit(a, a.hr, "ec_personal_information", subject.userId, { phone: "5557776666", event_reason: "R-DATOS" }, nextStart());
    const { rows: [arco] } = await db.query<{ id: string }>(
      `INSERT INTO public.arco_requests (tenant_id, requester_id, subject_id, request_type, description, due_date)
       VALUES ($1, $2, $2, 'cancelacion', 'Integration fixture', DATE '2026-12-31') RETURNING id`,
      [a.t.id, subject.userId],
    );
    const { error } = await a.t.admin.client.rpc("anonymize_user", { p_user_id: subject.userId, p_arco_request_id: arco.id });
    expect(error).toBeNull();
    expect((await pending(sent.pending_id!)).data).toEqual({});

    expect(await act(a, a.approver1, "workflow_approve", sent.request_id!)).toBe("approved");
    expect(await pending(sent.pending_id!)).toMatchObject({ status: "not_applied", outcome_reason: "subject_unavailable" });
    expect((await records("ec_personal_information", subject.userId)).every((r) => r.phone !== "5557776666")).toBe(true);
  });
});
