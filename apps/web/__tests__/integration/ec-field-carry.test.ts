import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import type { UserId } from "@/lib/authz/user-id";

/**
 * D73 (PR 127, PR A): a new effective-dated record carries what the writer may see but not edit, and what
 * they may not even see, from the record in force; nobody alters those fields by any path. Against the
 * local database, in two tenants, with each person's own Supabase client (RLS), the real can() and the
 * real ec_fields_in_force() through prisma_app.
 *
 *  - ec_fields_in_force() is executed by prisma_app alone, and answers nothing without a session, for
 *    another tenant's person or for a block the actor may not write.
 *  - A hidden field never reaches the dialog, is carried, and the database refuses any value for it, even
 *    the one in force.
 *  - A read-only field shows its value; a value the form sends for it is ignored (not written, not in the
 *    app's audit entry); the database refuses another value and lets the one in force pass.
 *  - A writer who may edit the field changes it; one who may edit it without an explicit view sees it with its
 *    value too (PR B of PR 127: edit implies view, as in SuccessFactors).
 *  - Another tenant's writer changes nothing.
 *  - The writer's audit entry names what changed and what was carried, never a value; a failure to write
 *    it undoes the write.
 *  - The Data API's direct door (D63's table grants) alters no field the writer may not edit: an UPDATE
 *    is compared with the row, an INSERT with the record in force on its date, and a writer with a hidden
 *    field inserts and updates none, whatever the value; the guard's function, out of the Data API's
 *    reach, answers nothing about a hidden value.
 * Values a test checks for exposure are made when it runs and compared by the database, never handed to a
 * matcher (D72: the blob report keeps a matcher's arguments).
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-ec-carry" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-ec-carry", "x-forwarded-for": "203.0.113.73" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { createJobChange, createPersonalInfoChange, loadActionOptions } = await import("@/app/(protected)/employees/[id]/actions");
const { formatDateOnly } = await import("@/lib/format/dates");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

type World = {
  tenant: TestTenant;
  department: string;
  /** A department no longer current: no list offers it, so its id reaches the browser only as a value in force. */
  retired: string;
  /** View on the whole of ec.manage_employees; edit on the job title, the phone and the names and country. */
  seer: TestUser;
  /** View on the job title and on five personal fields only, edit on the title and the phone: every other field (the manager and the RFC among them) is hidden. */
  partial: TestUser;
  /** View and edit on the whole of ec.manage_employees. */
  editor: TestUser;
  /** Edit on the whole of ec.manage_employees, no view: before PR B it edited blind; now edit implies view. */
  blind: TestUser;
  /** View on the whole of ec.manage_employees, edit on the job title only: no personal field to change. */
  titleOnly: TestUser;
};

const worlds: World[] = [];

function signIn(tenant: TestTenant, user: TestUser) {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal: "aal2" });
}

/** A day the subject's first records are in force, before any record a test writes (those start in March 2027). */
const OPENED_ON = "2026-06-01";

let day = 0;
function nextStart(): string {
  day += 1;
  return new Date(Date.UTC(2027, 2, 1) + day * 86_400_000).toISOString().slice(0, 10);
}

/** A role holding each [key, action, field_key] row, granted with «all» to a group of its own, with `user` in it. */
async function fieldRole(tenantId: string, user: TestUser, rows: ReadonlyArray<readonly [string, "view" | "edit", string | null]>) {
  const roleId = randomUUID();
  const groupId = randomUUID();
  await db.query("INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, $3, false)", [roleId, tenantId, `Arrastre ${roleId.slice(0, 8)}`]);
  await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, $3)", [groupId, tenantId, `Arrastre ${groupId.slice(0, 8)}`]);
  for (const [key, action, field] of rows) {
    await db.query("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action, field_key) VALUES ($1, $2, $3, $4, $5)", [
      tenantId,
      roleId,
      key,
      action,
      field,
    ]);
  }
  await db.query("INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'all')", [tenantId, roleId, groupId]);
  await db.query("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [tenantId, groupId, user.userId]);
}

/** A new employee with a job record (the tenant's manager, a department) and a personal record whose RFC is made now. */
async function subject(w: World, department = w.department): Promise<{ userId: UserId; rfc: string }> {
  const person = await world.addMember(w.tenant.id, "employee");
  const rfc = `RFC${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
  await db.query(
    `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, manager_id, department_id)
     VALUES ($1, $2, DATE '2026-01-01', 'Analista', $3, $4)`,
    [w.tenant.id, person.userId, w.tenant.manager.userId, department],
  );
  await db.query(
    `INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, first_name, last_name, tax_id, phone, country)
     VALUES ($1, $2, DATE '2026-01-01', 'Ana', 'Luna', $3, '5550000000', 'MX')`,
    [w.tenant.id, person.userId, rfc],
  );
  return { userId: person.userId, rfc };
}

async function openJob(userId: string) {
  const { rows } = await db.query(
    "SELECT id, job_title, manager_id, department_id, event_reason FROM public.ec_job_information WHERE user_id = $1 AND end_date IS NULL",
    [userId],
  );
  return rows[0] as { id: string; job_title: string; manager_id: string | null; department_id: string | null; event_reason: string | null };
}

/** Whether the open personal record's RFC is `rfc`, answered by the database. */
async function rfcIs(userId: string, rfc: string): Promise<boolean> {
  const { rows } = await db.query<{ same: boolean }>(
    "SELECT coalesce(tax_id = $2, false) AS same FROM public.ec_personal_information WHERE user_id = $1 AND end_date IS NULL",
    [userId, rfc],
  );
  return rows[0].same;
}

async function personalRecords(userId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.ec_personal_information WHERE user_id = $1", [userId]);
  return rows[0].n;
}

/** ec_fields_in_force() as prisma_app with the user's session claims in the tenant (null user: no claims), on `on`. */
async function fieldsInForce(tenant: TestTenant, user: TestUser | null, table: string, userId: string, on: string = nextStart()): Promise<unknown> {
  await app.query("BEGIN");
  try {
    if (user) {
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: user.authId, tenant_id: tenant.id, role: "authenticated", aal: "aal2" }),
      ]);
    }
    const { rows } = await app.query<{ r: unknown }>("SELECT public.ec_fields_in_force($1, $2::uuid, $3::date) AS r", [table, userId, on]);
    return rows[0].r;
  } finally {
    await app.query("ROLLBACK");
  }
}

async function writtenEntry(tenantId: string, recordId: string) {
  const { rows } = await db.query<{ user_id: string; diff: Record<string, unknown> }>(
    "SELECT user_id::text, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'EC_RECORD_WRITTEN' AND entity_id = $2",
    [tenantId, recordId],
  );
  return rows;
}

async function appEntry(tenantId: string, action: string, recordId: string) {
  const { rows } = await db.query<{ diff: Record<string, unknown> }>(
    "SELECT diff FROM public.audit_logs WHERE tenant_id = $1 AND action = $2 AND entity_id = $3",
    [tenantId, action, recordId],
  );
  return rows;
}

beforeAll(async () => {
  for (let i = 0; i < 2; i++) {
    const tenant = await world.createTenant();
    const department = randomUUID();
    await db.query("INSERT INTO public.departments (id, tenant_id, code, name) VALUES ($1, $2, 'DEP-73', 'Departamento 73')", [department, tenant.id]);
    const retired = randomUUID();
    await db.query("INSERT INTO public.departments (id, tenant_id, code, name, status) VALUES ($1, $2, 'DEP-73-B', 'Departamento 73 B', 'inactive')", [retired, tenant.id]);
    const seer = await world.addMember(tenant.id, "employee");
    await fieldRole(tenant.id, seer, [
      ["ec.manage_employees", "view", null],
      ["ec.manage_employees", "edit", "ec_job_information.job_title"],
      ["ec.manage_employees", "edit", "ec_personal_information.first_name"],
      ["ec.manage_employees", "edit", "ec_personal_information.last_name"],
      ["ec.manage_employees", "edit", "ec_personal_information.country"],
      ["ec.manage_employees", "edit", "ec_personal_information.phone"],
    ]);
    const partial = await world.addMember(tenant.id, "employee");
    await fieldRole(tenant.id, partial, [
      ["ec.manage_employees", "view", "ec_job_information.job_title"],
      ["ec.manage_employees", "view", "ec_personal_information.first_name"],
      ["ec.manage_employees", "view", "ec_personal_information.last_name"],
      ["ec.manage_employees", "view", "ec_personal_information.country"],
      ["ec.manage_employees", "view", "ec_personal_information.phone"],
      ["ec.manage_employees", "edit", "ec_job_information.job_title"],
      ["ec.manage_employees", "edit", "ec_personal_information.phone"],
    ]);
    const editor = await world.addMember(tenant.id, "employee");
    await fieldRole(tenant.id, editor, [
      ["ec.manage_employees", "view", null],
      ["ec.manage_employees", "edit", null],
    ]);
    const blind = await world.addMember(tenant.id, "employee");
    await fieldRole(tenant.id, blind, [["ec.manage_employees", "edit", null]]);
    const titleOnly = await world.addMember(tenant.id, "employee");
    await fieldRole(tenant.id, titleOnly, [
      ["ec.manage_employees", "view", null],
      ["ec.manage_employees", "edit", "ec_job_information.job_title"],
    ]);
    worlds.push({ tenant, department, retired, seer, partial, editor, blind, titleOnly });
  }
}, 120_000);

afterAll(async () => {
  try {
    await prisma.$disconnect();
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

describe("the functions' privileges (D73)", () => {
  it("only prisma_app executes ec_fields_in_force(); the states, the reach and the writer are executed by no role of the app", async () => {
    const { rows } = await db.query<{ fn: string; role: string; can: boolean }>(
      `SELECT f.fn, r.role, has_function_privilege(r.role, f.fn, 'EXECUTE') AS can
       FROM unnest(ARRAY[
         'public.ec_fields_in_force(text, uuid, date)',
         'public.ec_field_states(uuid, uuid, text, uuid)',
         'public.ec_writer_reaches(uuid, uuid, text, uuid)',
         'public.ec_write_effective_record(uuid, uuid, text, uuid, jsonb, date)'
       ]) AS f(fn)
       CROSS JOIN unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app']) AS r(role)
       ORDER BY 1, 2`,
    );
    const granted = rows.filter((row) => row.can).map((row) => `${row.fn} ${row.role}`);
    expect(granted).toEqual(["public.ec_fields_in_force(text, uuid, date) prisma_app"]);
    const { rows: definer } = await db.query<{ proname: string; prosecdef: boolean; proconfig: string[] }>(
      `SELECT proname, prosecdef, proconfig FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace AND proname IN ('ec_fields_in_force', 'ec_field_states', 'ec_writer_reaches', 'ec_write_effective_record')
       ORDER BY proname`,
    );
    expect(definer.map((p) => [p.proname, p.prosecdef, p.proconfig])).toEqual([
      ["ec_field_states", true, ['search_path=""']],
      ["ec_fields_in_force", true, ['search_path=""']],
      ["ec_write_effective_record", true, ['search_path=""']],
      ["ec_writer_reaches", true, ['search_path=""']],
    ]);
  });

  it("the door's guard: its function in a schema of its own, executed by the roles that write the tables, its trigger function by none", async () => {
    const { rows } = await db.query<{ fn: string; role: string; can: boolean }>(
      `SELECT f.fn, r.role, has_function_privilege(r.role, f.fn, 'EXECUTE') AS can
       FROM unnest(ARRAY['ec_field_guard.refused_fields(text, jsonb, jsonb)', 'public.ec_direct_write_fields_guard()']) AS f(fn)
       CROSS JOIN unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app']) AS r(role)
       ORDER BY 1, 2`,
    );
    expect(rows.filter((row) => row.can).map((row) => `${row.fn} ${row.role}`)).toEqual([
      "ec_field_guard.refused_fields(text, jsonb, jsonb) authenticated",
      "ec_field_guard.refused_fields(text, jsonb, jsonb) prisma_app",
    ]);
    const { rows: usage } = await db.query<{ role: string }>(
      `SELECT r.role FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app']) AS r(role)
       WHERE has_schema_privilege(r.role, 'ec_field_guard', 'USAGE') ORDER BY 1`,
    );
    expect(usage.map((row) => row.role)).toEqual(["authenticated", "prisma_app"]);
    const { rows: functions } = await db.query<{ fn: string; prosecdef: boolean; proconfig: string[] }>(
      `SELECT p.oid::regprocedure::text AS fn, p.prosecdef, p.proconfig FROM pg_proc p
       WHERE p.oid IN ('ec_field_guard.refused_fields(text, jsonb, jsonb)'::regprocedure, 'public.ec_direct_write_fields_guard()'::regprocedure)
       ORDER BY 1`,
    );
    expect(functions.map((p) => [p.fn, p.prosecdef, p.proconfig])).toEqual([
      ["ec_direct_write_fields_guard()", false, ['search_path=""']],
      ["ec_field_guard.refused_fields(text,jsonb,jsonb)", true, ['search_path=""']],
    ]);
    // The last BEFORE trigger of each table, after D66's approval guard and D65's picklist check.
    const { rows: last } = await db.query<{ tbl: string; tgname: string }>(
      `SELECT DISTINCT ON (c.relname) c.relname AS tbl, t.tgname
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal AND (t.tgtype & 2) = 2
         AND c.relname IN ('ec_job_information', 'ec_compensation', 'ec_personal_information')
       ORDER BY c.relname, t.tgname DESC`,
    );
    expect(last.map((row) => [row.tbl, row.tgname])).toEqual([
      ["ec_compensation", "rbp_field_edit_guard"],
      ["ec_job_information", "rbp_field_edit_guard"],
      ["ec_personal_information", "rbp_field_edit_guard"],
    ]);
  });

  it("the Data API does not reach ec_fields_in_force()", async () => {
    const [w] = worlds;
    const person = await subject(w);
    const { data, error } = await w.tenant.admin.client.rpc("ec_fields_in_force", { p_table: "ec_job_information", p_user_id: person.userId, p_on: "2027-01-01" });
    expect(data).toBeNull();
    expect(error).not.toBeNull();
  });
});

describe.each([0, 1])("tenant %i: what the writer may not edit is carried (D73)", (index) => {
  const w = () => worlds[index];

  it("ec_fields_in_force() answers nothing without a session, for a block the actor may not write, or for a person of another tenant", async () => {
    const person = await subject(w());
    expect(await fieldsInForce(w().tenant, null, "ec_job_information", person.userId)).toBeNull();
    // ec.manage_employees only: they may not write pay.
    expect(await fieldsInForce(w().tenant, w().editor, "ec_compensation", person.userId)).toBeNull();
    const other = worlds[1 - index];
    expect(await fieldsInForce(other.tenant, other.tenant.admin, "ec_job_information", person.userId)).toBeNull();
    // An editor of the tenant gets the record, every field seen and editable.
    expect(await fieldsInForce(w().tenant, w().editor, "ec_job_information", person.userId)).toMatchObject({
      start_date: "2026-01-01",
      values: { job_title: "Analista", manager_id: w().tenant.manager.userId },
      editable: ["department_id", "job_classification_id", "job_title", "location_id", "manager_id", "position_id"],
    });
  });

  it("a hidden field never reaches the dialog, and the new record carries it", async () => {
    const person = await subject(w(), w().retired);
    signIn(w().tenant, w().partial);
    const options = await loadActionOptions({ employeeId: person.userId, on: OPENED_ON });
    expect(options.success).toBe(true);
    if (!options.success) return;
    expect(options.data.access.personal).toEqual({ visible: ["country", "first_name", "last_name", "phone"], editable: ["phone"] });
    expect(options.data.access.job).toEqual({ visible: ["job_title"], editable: ["job_title"] });
    expect(options.data.currentJob).toEqual({ jobTitle: "Analista" });
    // Neither the RFC nor the department is anywhere in what the browser gets (the manager is, as one of
    // the people the list offers, not as this person's manager).
    const sent = JSON.stringify(options.data);
    expect([sent.includes(person.rfc), sent.includes(w().retired)]).toEqual([false, false]);
    // The writer who sees the job record gets the department in force, offered although no longer current.
    signIn(w().tenant, w().seer);
    const seen = await loadActionOptions({ employeeId: person.userId, on: OPENED_ON });
    expect(seen.success && JSON.stringify(seen.data).includes(w().retired)).toBe(true);
    signIn(w().tenant, w().partial);
    // ec_fields_in_force() does not answer them either.
    const raw = JSON.stringify(await fieldsInForce(w().tenant, w().partial, "ec_personal_information", person.userId));
    expect(raw.includes(person.rfc)).toBe(false);

    expect((await createPersonalInfoChange({ userId: person.userId, startDate: nextStart(), phone: "5551234567", eventReason: "DATA_CHANGE" })).success).toBe(true);
    expect(await rfcIs(person.userId, person.rfc)).toBe(true);
    expect((await createJobChange({ userId: person.userId, startDate: nextStart(), jobTitle: "Analista Sr", eventReason: "PROMOTION" })).success).toBe(true);
    expect(await openJob(person.userId)).toMatchObject({ job_title: "Analista Sr", manager_id: w().tenant.manager.userId, department_id: w().retired });
  });

  it("a forged value for a hidden field: the action ignores it; the database refuses any value, even the one in force", async () => {
    const person = await subject(w());
    signIn(w().tenant, w().partial);
    const forged = `RFC${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
    const start = nextStart();
    expect((await createPersonalInfoChange({ userId: person.userId, startDate: start, phone: "5559876543", taxId: forged, eventReason: "DATA_CHANGE" })).success).toBe(true);
    expect(await rfcIs(person.userId, person.rfc)).toBe(true);
    // The app's own entry records what was sent to the database, never the ignored value.
    const { id } = (await db.query<{ id: string }>("SELECT id FROM public.ec_personal_information WHERE user_id = $1 AND end_date IS NULL", [person.userId])).rows[0];
    const [entry] = await appEntry(w().tenant.id, "ec.personal_change", id);
    expect(entry.diff).not.toHaveProperty("taxId");
    expect(JSON.stringify(entry.diff).includes(forged)).toBe(false);

    const records = await personalRecords(person.userId);
    const call = (data: Record<string, unknown>) =>
      w().partial.client.rpc("insert_effective_record", { p_table: "ec_personal_information", p_user_id: person.userId, p_data: data, p_start: nextStart() });
    for (const taxId of [forged, null, person.rfc]) {
      expect((await call({ phone: "5550001111", tax_id: taxId, event_reason: "DATA_CHANGE" })).error).toMatchObject({ code: "42501", details: "tax_id" });
    }
    expect(await personalRecords(person.userId)).toBe(records);
    expect(await rfcIs(person.userId, person.rfc)).toBe(true);
  });

  it("a forged value for a read-only field: the action ignores it; the database refuses another value or clearing it and lets the one in force pass", async () => {
    const person = await subject(w());
    const other = await world.addMember(w().tenant.id, "employee");
    signIn(w().tenant, w().seer);
    const options = await loadActionOptions({ employeeId: person.userId, on: OPENED_ON });
    expect(options.success && options.data.currentJob).toMatchObject({ managerId: w().tenant.manager.userId, departmentId: w().department });
    expect(options.success && options.data.access.job?.editable).toEqual(["job_title"]);

    expect((await createJobChange({ userId: person.userId, startDate: nextStart(), jobTitle: "Analista", managerId: other.userId, eventReason: "PROMOTION" })).success).toBe(true);
    const written = await openJob(person.userId);
    expect(written).toMatchObject({ manager_id: w().tenant.manager.userId, event_reason: "PROMOTION" });
    const [entry] = await appEntry(w().tenant.id, "ec.job_change", written.id);
    expect(entry.diff).not.toHaveProperty("managerId");

    const call = (data: Record<string, unknown>) =>
      w().seer.client.rpc("insert_effective_record", { p_table: "ec_job_information", p_user_id: person.userId, p_data: data, p_start: nextStart() });
    expect((await call({ job_title: "Otro", manager_id: other.userId, event_reason: "PROMOTION" })).error).toMatchObject({ code: "42501", details: "manager_id" });
    expect((await call({ job_title: "Otro", manager_id: null, department_id: null, event_reason: "PROMOTION" })).error).toMatchObject({
      code: "42501",
      details: "department_id,manager_id",
    });
    expect(await openJob(person.userId)).toEqual(written);
    expect((await call({ job_title: "Otro", manager_id: w().tenant.manager.userId, event_reason: "PROMOTION" })).error).toBeNull();
    expect(await openJob(person.userId)).toMatchObject({ job_title: "Otro", manager_id: w().tenant.manager.userId, department_id: w().department });
    // On a date after the last record, the dialog starts from it: the next change follows it and carries from it.
    const next = await loadActionOptions({ employeeId: person.userId, on: nextStart() });
    expect(next.success && next.data.currentJob).toMatchObject({ jobTitle: "Otro", managerId: w().tenant.manager.userId, departmentId: w().department });
  });

  it("a writer who may edit the field changes it", async () => {
    const person = await subject(w());
    const other = await world.addMember(w().tenant.id, "employee");
    signIn(w().tenant, w().editor);
    expect((await createJobChange({ userId: person.userId, startDate: nextStart(), jobTitle: "Analista", managerId: other.userId, eventReason: "TRANSFER" })).success).toBe(true);
    expect(await openJob(person.userId)).toMatchObject({ job_title: "Analista", manager_id: other.userId, department_id: w().department });
    const direct = await w().editor.client.rpc("insert_effective_record", {
      p_table: "ec_personal_information",
      p_user_id: person.userId,
      p_data: { tax_id: null, event_reason: "DATA_CHANGE" },
      p_start: nextStart(),
    });
    expect(direct.error).toBeNull();
    expect(await rfcIs(person.userId, person.rfc)).toBe(false);
  });

  it("a writer who may edit without an explicit view sees every field with its value in force, and what they send is written (edit implies view)", async () => {
    const person = await subject(w());
    const other = await world.addMember(w().tenant.id, "employee");
    signIn(w().tenant, w().blind);
    const options = await loadActionOptions({ employeeId: person.userId, on: OPENED_ON });
    expect(options.success).toBe(true);
    if (!options.success) return;
    const jobFields = ["department_id", "job_classification_id", "job_title", "location_id", "manager_id", "position_id"];
    expect(options.data.access.job).toEqual({ visible: jobFields, editable: jobFields });
    expect(options.data.currentJob).toMatchObject({ jobTitle: "Analista", managerId: w().tenant.manager.userId, departmentId: w().department });
    expect(options.data.currentPersonal).toMatchObject({ firstName: "Ana", lastName: "Luna", phone: "5550000000", country: "MX" });
    // No more editing blind: the database answers them the RFC in force too (the dialog leaves it out only because
    // the platform's form configuration hides it, D66). Compared here, never handed to a matcher (D72).
    const answered = JSON.stringify(await fieldsInForce(w().tenant, w().blind, "ec_personal_information", person.userId));
    expect(answered.includes(person.rfc)).toBe(true);
    expect((await createJobChange({ userId: person.userId, startDate: nextStart(), jobTitle: "A ciegas", managerId: other.userId, eventReason: "TRANSFER" })).success).toBe(true);
    expect(await openJob(person.userId)).toMatchObject({ job_title: "A ciegas", manager_id: other.userId, department_id: w().department });
  });

  it("a writer with no field of a table to edit writes no record of it, by the action or the function, and gets no form for it", async () => {
    const person = await subject(w());
    signIn(w().tenant, w().titleOnly);
    // ec.manage_employees covers job and personal data: 'edit' on the job title alone reaches the personal record, but
    // a record with nothing the writer may change would only carry the one in force.
    expect(await fieldsInForce(w().tenant, w().titleOnly, "ec_personal_information", person.userId)).toBeNull();
    const options = await loadActionOptions({ employeeId: person.userId, on: OPENED_ON });
    expect(options.success && options.data.access).toEqual({
      job: { visible: expect.arrayContaining(["job_title", "manager_id"]), editable: ["job_title"] },
      compensation: null,
      personal: null,
    });
    const before = await personalRecords(person.userId);
    expect(await createPersonalInfoChange({ userId: person.userId, startDate: nextStart(), eventReason: "DATA_CHANGE" })).toEqual({
      success: false,
      error: "Sin permiso para gestionar empleados",
    });
    const direct = await w().titleOnly.client.rpc("insert_effective_record", {
      p_table: "ec_personal_information",
      p_user_id: person.userId,
      p_data: { event_reason: "DATA_CHANGE" },
      p_start: nextStart(),
    });
    expect(direct.error?.code).toBe("42501");
    expect(direct.error?.details ?? null).toBeNull();
    expect(await personalRecords(person.userId)).toBe(before);
    // The job record, where the title is theirs to change, is written and carries the rest.
    expect((await createJobChange({ userId: person.userId, startDate: nextStart(), jobTitle: "Analista II", eventReason: "PROMOTION" })).success).toBe(true);
    expect(await openJob(person.userId)).toMatchObject({ job_title: "Analista II", manager_id: w().tenant.manager.userId, department_id: w().department });
  });

  it("a writer of the other tenant changes nothing, by the action or the function", async () => {
    const person = await subject(w());
    const before = await openJob(person.userId);
    const other = worlds[1 - index];
    signIn(other.tenant, other.editor);
    expect(await createJobChange({ userId: person.userId, startDate: nextStart(), jobTitle: "Ajeno", eventReason: "PROMOTION" })).toEqual({
      success: false,
      error: "Sin permiso para gestionar empleados",
    });
    const direct = await other.editor.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: person.userId,
      p_data: { job_title: "Ajeno", event_reason: "PROMOTION" },
      p_start: nextStart(),
    });
    expect(direct.error?.code).toBe("42501");
    expect(direct.error?.details ?? null).toBeNull();
    expect(await openJob(person.userId)).toEqual(before);
  });

  it("the Data API's door alters no field in place the writer may not edit, and a writer with a hidden field updates none", async () => {
    const person = await subject(w());
    const other = await world.addMember(w().tenant.id, "employee");
    const before = await openJob(person.userId);
    const job = (client: SupabaseClient, values: Record<string, unknown>) => client.from("ec_job_information").update(values).eq("id", before.id);
    expect((await job(w().seer.client, { manager_id: other.userId })).error).toMatchObject({ code: "42501", details: "manager_id" });
    expect((await job(w().seer.client, { manager_id: null, department_id: null })).error).toMatchObject({ code: "42501", details: "department_id,manager_id" });
    expect(await openJob(person.userId)).toEqual(before);
    // What they may edit they change in place; the rest stays.
    expect((await job(w().seer.client, { job_title: "Analista Directo" })).error).toBeNull();
    expect(await openJob(person.userId)).toEqual({ ...before, job_title: "Analista Directo" });
    expect((await job(w().editor.client, { manager_id: other.userId })).error).toBeNull();
    expect(await openJob(person.userId)).toMatchObject({ job_title: "Analista Directo", manager_id: other.userId, department_id: w().department });
    // Moving the record's start moves the manager and the department in time: theirs to move only with edit on them.
    expect((await job(w().seer.client, { start_date: "2026-02-01" })).error).toMatchObject({ code: "42501", details: "department_id,manager_id" });
    expect((await db.query("SELECT start_date::text AS s FROM public.ec_job_information WHERE id = $1", [before.id])).rows[0].s).toBe("2026-01-01");
    expect((await job(w().editor.client, { start_date: "2026-02-01" })).error).toBeNull();
    // A record stays its person's: moved to another one, even by an editor of both, it would bring them its values.
    // (One with no record of their own, so nothing but the trigger stands in the way.)
    const second = await world.addMember(w().tenant.id, "employee");
    expect((await job(w().editor.client, { user_id: second.userId })).error).toMatchObject({ code: "42501", details: "user_id" });
    expect(await openJob(person.userId)).toMatchObject({ id: before.id, job_title: "Analista Directo" });

    const { id: personalId } = (await db.query<{ id: string }>("SELECT id FROM public.ec_personal_information WHERE user_id = $1 AND end_date IS NULL", [person.userId])).rows[0];
    const personal = (values: Record<string, unknown>) => w().partial.client.from("ec_personal_information").update(values).eq("id", personalId);
    // The RFC is hidden from this writer: a wrong guess, the right one and a change of a field they may edit
    // get the same answer, which names the hidden fields and tells nothing about their values (a writer with a
    // hidden field of the table writes no record of it through the door, as with an INSERT).
    const forged = `RFC${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
    const answers = [await personal({ tax_id: forged }), await personal({ tax_id: person.rfc }), await personal({ phone: "5552223333" })].map(
      ({ error }) => ({ code: error?.code, details: error?.details }),
    );
    expect(answers[0].code).toBe("42501");
    expect(answers[0].details?.split(",")).toContain("tax_id");
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
    expect(await rfcIs(person.userId, person.rfc)).toBe(true);
    expect((await db.query("SELECT phone FROM public.ec_personal_information WHERE id = $1", [personalId])).rows[0].phone).not.toBe("5552223333");
  });

  it("a record inserted through the Data API's door keeps the values in force on its date, and a writer with a hidden field inserts none", async () => {
    const person = await subject(w());
    const other = await world.addMember(w().tenant.id, "employee");
    const start = nextStart();
    // The door inserts only after the last record (no two overlap, and RLS closes none): close them here.
    await db.query("UPDATE public.ec_job_information SET end_date = $2 WHERE user_id = $1 AND end_date IS NULL", [person.userId, start]);
    await db.query("UPDATE public.ec_personal_information SET end_date = $2 WHERE user_id = $1 AND end_date IS NULL", [person.userId, start]);
    const row = { tenant_id: w().tenant.id, user_id: person.userId, start_date: start, event_reason: "PROMOTION" };
    const insertJob = (client: SupabaseClient, values: Record<string, unknown>) => client.from("ec_job_information").insert({ ...row, ...values });
    const jobRecords = async () =>
      (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.ec_job_information WHERE user_id = $1", [person.userId])).rows[0].n;

    // Left out or changed, the read-only manager and department would be lost or altered.
    expect((await insertJob(w().seer.client, { job_title: "Analista III" })).error).toMatchObject({ code: "42501", details: "department_id,manager_id" });
    expect((await insertJob(w().seer.client, { job_title: "Analista III", manager_id: other.userId, department_id: w().department })).error).toMatchObject({
      code: "42501",
      details: "manager_id",
    });
    expect(await jobRecords()).toBe(1);
    expect(
      (await insertJob(w().seer.client, { job_title: "Analista III", manager_id: w().tenant.manager.userId, department_id: w().department })).error,
    ).toBeNull();
    expect(await openJob(person.userId)).toMatchObject({ job_title: "Analista III", manager_id: w().tenant.manager.userId, department_id: w().department });

    // The RFC is hidden from this writer: whatever the row holds, even the value in force, it is refused.
    const insertPersonal = (values: Record<string, unknown>) =>
      w().partial.client.from("ec_personal_information").insert({ ...row, event_reason: "DATA_CHANGE", first_name: "Ana", last_name: "Luna", country: "MX", ...values });
    for (const values of [{ phone: "5554445555" }, { phone: "5554445555", tax_id: person.rfc }]) {
      const { error } = await insertPersonal(values);
      expect(error?.code).toBe("42501");
      expect(error?.details?.split(",")).toContain("tax_id");
    }
    expect(await personalRecords(person.userId)).toBe(1);
  });

  it("the Data API does not reach the door's guard, and the guard answers nothing about a hidden value", async () => {
    const person = await subject(w());
    const args = {
      p_table: "ec_personal_information",
      p_new: { user_id: person.userId, start_date: nextStart(), phone: "5550000000", tax_id: person.rfc },
      p_old: null,
    };
    // Its schema is not one PostgREST exposes, and public has no function by that name.
    for (const call of [w().partial.client.rpc("refused_fields", args), w().partial.client.schema("ec_field_guard").rpc("refused_fields", args)]) {
      const { data, error } = await call;
      expect(data).toBeNull();
      expect(error).not.toBeNull();
    }
    // As the session's role, which runs the trigger: the right RFC and a wrong one get the same answer.
    // Its own connection: once the transaction ends, a session keeps request.jwt.claims as an empty string.
    const wrong = `RFC${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
    const asSession = new pg.Client({ connectionString: env.dbUrl });
    await asSession.connect();
    try {
      await asSession.query("BEGIN");
      await asSession.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: w().partial.authId, tenant_id: w().tenant.id, role: "authenticated", aal: "aal2" }),
      ]);
      await asSession.query("SET LOCAL ROLE authenticated");
      const { rows } = await asSession.query<{ right: string[]; same: boolean }>(
        `SELECT ec_field_guard.refused_fields('ec_personal_information', $1::jsonb, NULL) AS right,
                ec_field_guard.refused_fields('ec_personal_information', $1::jsonb, NULL)
                  = ec_field_guard.refused_fields('ec_personal_information', $1::jsonb || jsonb_build_object('tax_id', $2::text), NULL) AS same`,
        [JSON.stringify(args.p_new), wrong],
      );
      expect(rows).toEqual([{ right: ["tax_id"], same: true }]);
    } finally {
      await asSession.end();
    }
  });

  it("the writer's audit entry names what the change set and what it carried, never a value", async () => {
    const person = await subject(w());
    signIn(w().tenant, w().seer);
    const start = nextStart();
    expect((await createJobChange({ userId: person.userId, startDate: start, jobTitle: "Coordinadora", eventReason: "PROMOTION" })).success).toBe(true);
    const written = await openJob(person.userId);
    const entries = await writtenEntry(w().tenant.id, written.id);
    expect(entries).toEqual([
      {
        user_id: w().seer.userId,
        diff: {
          userId: person.userId,
          startDate: start,
          eventReason: "PROMOTION",
          writerId: w().seer.userId,
          changed: ["job_title"],
          carried: ["department_id", "manager_id"],
          // PR B: where the new record ends (the next record's start), none after the last one.
          endDate: null,
        },
      },
    ]);
    const diff = JSON.stringify(entries[0].diff);
    expect([diff.includes("Coordinadora"), diff.includes(w().department), diff.includes(w().tenant.manager.userId)]).toEqual([false, false, false]);
  });
});

/** A date between the subject's first records (2026-01-01) and the later ones a test writes (March 2027). */
const MIDDLE = "2026-06-01";
/** Another, before MIDDLE: once a change starts at MIDDLE, still in the middle of the history. */
const EARLIER = "2026-03-01";

/** Every job record of the person in date order, by the fields these tests change. */
async function jobHistory(userId: string) {
  const { rows } = await db.query(
    `SELECT job_title, manager_id, department_id, start_date::text, end_date::text
     FROM public.ec_job_information WHERE user_id = $1 ORDER BY start_date, created_at`,
    [userId],
  );
  return rows as { job_title: string; manager_id: string | null; department_id: string | null; start_date: string; end_date: string | null }[];
}

/** Whether the personal record starting on `start` holds `rfc`, answered by the database. */
async function rfcOn(userId: string, start: string, rfc: string): Promise<boolean> {
  const { rows } = await db.query<{ same: boolean }>(
    "SELECT coalesce(tax_id = $3, false) AS same FROM public.ec_personal_information WHERE user_id = $1 AND start_date = $2",
    [userId, start, rfc],
  );
  return rows[0].same;
}

describe.each([0, 1])("tenant %i: a change in the middle of the history (PR B of PR 127)", (index) => {
  const w = () => worlds[index];

  /** The subject with a later job record, written by the editor: another manager from `later` on. */
  async function withLaterJob() {
    const person = await subject(w());
    const other = await world.addMember(w().tenant.id, "employee");
    const later = nextStart();
    const { error } = await w().editor.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: person.userId,
      p_data: { job_title: "Jefa", manager_id: other.userId, event_reason: "PROMOTION" },
      p_start: later,
    });
    expect(error).toBeNull();
    return { person, other, later };
  }

  it("ec_fields_in_force() says until when a date's record applies, and tells a date before the first record", async () => {
    const { person, later } = await withLaterJob();
    expect(await fieldsInForce(w().tenant, w().editor, "ec_job_information", person.userId, MIDDLE)).toMatchObject({
      start_date: "2026-01-01",
      until: later,
      values: { job_title: "Analista", manager_id: w().tenant.manager.userId },
    });
    expect(await fieldsInForce(w().tenant, w().editor, "ec_job_information", person.userId, later)).toMatchObject({ start_date: later, until: null });
    expect(await fieldsInForce(w().tenant, w().editor, "ec_job_information", person.userId, "2025-06-01")).toMatchObject({
      start_date: null,
      until: "2026-01-01",
    });
  });

  it("a read-only field: the value kept is the one in force on the change's date, so the open record's value is a forged one", async () => {
    const { person, other, later } = await withLaterJob();
    const manager = w().tenant.manager.userId;
    signIn(w().tenant, w().seer);
    // The dialog on the middle date: that date's manager, and the last day the change would apply.
    const options = await loadActionOptions({ employeeId: person.userId, on: MIDDLE });
    expect(options.success).toBe(true);
    if (!options.success) return;
    expect(options.data.currentJob).toMatchObject({ jobTitle: "Analista", managerId: manager });
    const lastDay = new Date(`${later}T00:00:00Z`);
    lastDay.setUTCDate(lastDay.getUTCDate() - 1);
    expect(options.data.periods.job).toEqual({
      beforeFirst: false,
      until: { lastDay: formatDateOnly(lastDay.toISOString().slice(0, 10)), nextStart: formatDateOnly(later) },
    });
    // The form sends the later record's manager: ignored, and the one in force on MIDDLE is carried.
    expect((await createJobChange({ userId: person.userId, startDate: MIDDLE, jobTitle: "Analista II", managerId: other.userId, eventReason: "PROMOTION" })).success).toBe(true);
    expect(await jobHistory(person.userId)).toEqual([
      { job_title: "Analista", manager_id: manager, department_id: w().department, start_date: "2026-01-01", end_date: MIDDLE },
      { job_title: "Analista II", manager_id: manager, department_id: w().department, start_date: MIDDLE, end_date: later },
      { job_title: "Jefa", manager_id: other.userId, department_id: w().department, start_date: later, end_date: null },
    ]);
    // The function, at a date still in the middle: the open record's manager is refused, the one in force there passes.
    const before = await jobHistory(person.userId);
    const call = (data: Record<string, unknown>) =>
      w().seer.client.rpc("insert_effective_record", { p_table: "ec_job_information", p_user_id: person.userId, p_data: data, p_start: EARLIER });
    expect((await call({ job_title: "Otro", manager_id: other.userId, event_reason: "PROMOTION" })).error).toMatchObject({ code: "42501", details: "manager_id" });
    expect(await jobHistory(person.userId)).toEqual(before);
    expect((await call({ job_title: "Otro", manager_id: manager, event_reason: "PROMOTION" })).error).toBeNull();
    expect((await jobHistory(person.userId)).map((r) => [r.job_title, r.manager_id, r.start_date, r.end_date])).toEqual([
      ["Analista", manager, "2026-01-01", EARLIER],
      ["Otro", manager, EARLIER, MIDDLE],
      ["Analista II", manager, MIDDLE, later],
      ["Jefa", other.userId, later, null],
    ]);
  });

  it("a hidden field at a date in the middle: the action ignores a forged value, the database refuses any, and the value in force on that date is carried", async () => {
    const person = await subject(w());
    const later = nextStart();
    const laterRfc = `RFC${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
    expect(
      (await w().editor.client.rpc("insert_effective_record", {
        p_table: "ec_personal_information",
        p_user_id: person.userId,
        p_data: { tax_id: laterRfc, event_reason: "DATA_CHANGE" },
        p_start: later,
      })).error,
    ).toBeNull();
    signIn(w().tenant, w().partial);
    const forged = `RFC${randomUUID().replace(/-/g, "").slice(0, 10).toUpperCase()}`;
    expect((await createPersonalInfoChange({ userId: person.userId, startDate: MIDDLE, phone: "5551112222", taxId: forged, eventReason: "DATA_CHANGE" })).success).toBe(true);
    expect([await rfcOn(person.userId, MIDDLE, person.rfc), await rfcOn(person.userId, later, laterRfc)]).toEqual([true, true]);
    const records = await personalRecords(person.userId);
    const call = (data: Record<string, unknown>) =>
      w().partial.client.rpc("insert_effective_record", { p_table: "ec_personal_information", p_user_id: person.userId, p_data: data, p_start: EARLIER });
    for (const taxId of [forged, person.rfc, laterRfc, null]) {
      expect((await call({ phone: "5553334444", tax_id: taxId, event_reason: "DATA_CHANGE" })).error).toMatchObject({ code: "42501", details: "tax_id" });
    }
    expect(await personalRecords(person.userId)).toBe(records);
    expect((await call({ phone: "5553334444", event_reason: "DATA_CHANGE" })).error).toBeNull();
    expect([await rfcOn(person.userId, EARLIER, person.rfc), await rfcOn(person.userId, MIDDLE, person.rfc), await rfcOn(person.userId, later, laterRfc)]).toEqual([
      true,
      true,
      true,
    ]);
  });

  it("a writer of the other tenant changes nothing at a date in the middle, by the action or the function", async () => {
    const { person } = await withLaterJob();
    const before = await jobHistory(person.userId);
    const other = worlds[1 - index];
    signIn(other.tenant, other.editor);
    expect(await createJobChange({ userId: person.userId, startDate: MIDDLE, jobTitle: "Ajeno", eventReason: "PROMOTION" })).toEqual({
      success: false,
      error: "Sin permiso para gestionar empleados",
    });
    const direct = await other.editor.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: person.userId,
      p_data: { job_title: "Ajeno", event_reason: "PROMOTION" },
      p_start: MIDDLE,
    });
    expect(direct.error?.code).toBe("42501");
    expect(direct.error?.details ?? null).toBeNull();
    expect(await jobHistory(person.userId)).toEqual(before);
  });

  it("the Data API's door writes nothing in the middle of the history: an open row overlaps the next record, a closed one is not its to insert, a closed record is not its to update, and a forged value is compared with that date's record", async () => {
    const { person, other, later } = await withLaterJob();
    const manager = w().tenant.manager.userId;
    const before = await jobHistory(person.userId);
    const row = { tenant_id: w().tenant.id, user_id: person.userId, start_date: MIDDLE, event_reason: "PROMOTION", job_title: "Por la puerta" };
    const insert = (client: SupabaseClient, values: Record<string, unknown>) => client.from("ec_job_information").insert({ ...row, ...values });
    // The values in force on MIDDLE pass every check but the EXCLUDE constraint: the row would overlap the later record.
    expect((await insert(w().editor.client, { manager_id: manager, department_id: w().department })).error).toMatchObject({ code: "23P01" });
    // Closed where the next record starts: the policies take an open row only.
    expect((await insert(w().editor.client, { manager_id: manager, department_id: w().department, end_date: later })).error).toMatchObject({ code: "42501" });
    // The seer may not edit the manager: the later record's is refused, as compared with the record in force on MIDDLE.
    expect((await insert(w().seer.client, { manager_id: other.userId, department_id: w().department })).error).toMatchObject({ code: "42501", details: "manager_id" });
    expect((await insert(w().seer.client, { manager_id: manager, department_id: w().department })).error).toMatchObject({ code: "23P01" });
    // A record already closed is out of the door's reach: no row is updated.
    const { data: firstRow } = await w().editor.client.from("ec_job_information").select("id").eq("user_id", person.userId).eq("start_date", "2026-01-01").single();
    const updated = await w().editor.client.from("ec_job_information").update({ job_title: "Corregido" }).eq("id", firstRow!.id).select("id");
    expect(updated.error).toBeNull();
    expect(updated.data).toEqual([]);
    expect(await jobHistory(person.userId)).toEqual(before);
  });

  it("'edit' implies 'view', field by field: edit without view is seen and edited, neither is hidden and carried, view without edit is read only", async () => {
    const person = await subject(w());
    const other = await world.addMember(w().tenant.id, "employee");
    const writer = await world.addMember(w().tenant.id, "employee");
    await fieldRole(w().tenant.id, writer, [
      ["ec.manage_employees", "view", "ec_job_information.job_title"],
      ["ec.manage_employees", "edit", "ec_job_information.manager_id"],
    ]);
    const { rows } = await db.query<{ field: string; visible: boolean; editable: boolean }>(
      `SELECT field, visible, editable FROM public.ec_field_states($1, $2, 'ec_job_information', $3)
       WHERE field IN ('job_title', 'manager_id', 'department_id') ORDER BY field`,
      [w().tenant.id, writer.userId, person.userId],
    );
    expect(rows).toEqual([
      { field: "department_id", visible: false, editable: false },
      { field: "job_title", visible: true, editable: false },
      { field: "manager_id", visible: true, editable: true },
    ]);
    signIn(w().tenant, writer);
    const options = await loadActionOptions({ employeeId: person.userId, on: OPENED_ON });
    expect(options.success).toBe(true);
    if (!options.success) return;
    expect(options.data.access.job).toEqual({ visible: ["job_title", "manager_id"], editable: ["manager_id"] });
    expect(options.data.currentJob).toEqual({ jobTitle: "Analista", managerId: w().tenant.manager.userId });
    expect(JSON.stringify(options.data.currentJob).includes(w().department)).toBe(false);
    // The manager is theirs to change; the title they only read and the department they do not see are kept.
    expect((await createJobChange({ userId: person.userId, startDate: nextStart(), jobTitle: "Forjado", managerId: other.userId, departmentId: null, eventReason: "TRANSFER" })).success).toBe(true);
    expect(await openJob(person.userId)).toMatchObject({ job_title: "Analista", manager_id: other.userId, department_id: w().department });
    const call = (data: Record<string, unknown>) =>
      writer.client.rpc("insert_effective_record", { p_table: "ec_job_information", p_user_id: person.userId, p_data: data, p_start: nextStart() });
    expect((await call({ job_title: "Otro", event_reason: "TRANSFER" })).error).toMatchObject({ code: "42501", details: "job_title" });
    expect((await call({ department_id: w().department, event_reason: "TRANSFER" })).error).toMatchObject({ code: "42501", details: "department_id" });
    expect((await call({ job_title: "Analista", manager_id: w().tenant.manager.userId, event_reason: "TRANSFER" })).error).toBeNull();
    expect(await openJob(person.userId)).toMatchObject({ job_title: "Analista", manager_id: w().tenant.manager.userId, department_id: w().department });
  });
});

describe("the writer's audit entry (D73)", () => {
  it("a failure to write it undoes the write and names its cause by SQLSTATE in the HINT, never a value", async () => {
    const [a, b] = worlds;
    const person = await subject(b);
    const before = await openJob(person.userId);
    const start = nextStart();
    const claims = (world: typeof a) =>
      db.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: world.editor.authId, tenant_id: world.tenant.id, role: "authenticated", aal: "aal2" }),
      ]);
    const write = (client = db) =>
      client.query("SELECT public.ec_write_effective_record($1, $2, 'ec_job_information', $3, $4::jsonb, $5::date)", [
        b.tenant.id,
        b.editor.userId,
        person.userId,
        JSON.stringify({ job_title: "Sin bitácora", event_reason: "PROMOTION" }),
        start,
      ]);
    // Without a session (a new connection, which never had claims) the fields are writable, and the tenant written is no
    // session's: write_audit_log() has none to record.
    const bare = new pg.Client({ connectionString: env.dbUrl });
    await bare.connect();
    try {
      await expect(write(bare)).rejects.toMatchObject({ code: "P0001", message: "ec.audit_failed", hint: "P0001" });
    } finally {
      await bare.end();
    }
    expect(await openJob(person.userId)).toEqual(before);
    await db.query("BEGIN");
    try {
      await db.query("SAVEPOINT write");
      // The session is of one tenant and the write of the other: since D64 (PR 3d) no field is writable there, so it never reaches the audit entry.
      await claims(a);
      await expect(write()).rejects.toMatchObject({ code: "42501" });
      await db.query("ROLLBACK TO SAVEPOINT write");
      // Its own tenant, and an audit log that refuses the entry.
      await claims(b);
      await db.query("CREATE FUNCTION pg_temp.refuse_entry() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$");
      await db.query("CREATE TRIGGER refuse_entry BEFORE INSERT ON public.audit_logs FOR EACH ROW EXECUTE FUNCTION pg_temp.refuse_entry()");
      await expect(write()).rejects.toMatchObject({ code: "P0001", message: "ec.audit_failed", hint: "P0001" });
      await db.query("ROLLBACK TO SAVEPOINT write");
      expect(await openJob(person.userId)).toEqual(before);
      // The same write is accepted once the log takes its entry.
      await claims(b);
      await write();
    } finally {
      await db.query("ROLLBACK");
    }
    expect(await writtenEntry(b.tenant.id, before.id)).toEqual([]);
  });
});
