import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import type { UserId } from "@/lib/authz/user-id";

/**
 * #127 (D63): a change of an EC record starts from the record in force on its
 * start date, against the local database, in two tenants. The Server Actions
 * run with each person's own Supabase client (RLS) and the real can()
 * (rbp_context through prisma_app); insert_effective_record checks every
 * field it would write or drop.
 *
 *  - «Cambio de puesto» that changes only the title keeps the manager and the
 *    other fields (the bug: the employee left the manager's team); one that
 *    changes the manager saves it; a field sent as null is cleared.
 *  - Pay and personal data the same way.
 *  - A person whose role covers some fields only writes none of the others:
 *    not from the form, not carried from the record in force, not through the
 *    function called directly; the record in force stays as it was.
 *  - A writer of one tenant writes nothing of the other.
 *  - The dialog starts from the record in force on its date, with a manager
 *    who is no longer active still offered.
 *  - None starts before a record of the person; the function carries what a
 *    call leaves out, so a writer whose RLS hides the record in force (edit
 *    without view) does not empty it.
 *  - PR B of PR 127: a change in the middle of the history carries the record
 *    in force on its date and ends where the next one starts, which keeps its
 *    dates and values; only one before the person's first record is refused.
 *    A writer whose role grants edit without view gets the values in force in
 *    the dialog (edit implies view).
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-ec-fields" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-ec-fields", "x-forwarded-for": "203.0.113.127" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { createJobChange, createCompensationChange, createPersonalInfoChange, loadActionOptions } = await import(
  "@/app/(protected)/employees/[id]/actions"
);
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

type Org = { department: string; location: string; position: string; classification: string; payGroup: string };
type World = {
  tenant: TestTenant;
  org: Org;
  /** ec.manage_employees edit on job_title, phone, first_name, last_name, country only (and view on the whole key). */
  jobFieldWriter: TestUser;
  /** ec.manage_compensation edit on base_salary, currency and frequency only. */
  payFieldWriter: TestUser;
};

const worlds: World[] = [];

function signIn(tenant: TestTenant, user: TestUser) {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal: "aal2" });
}

/** A day the fixtures' records (from 2026-01-01) are in force, before any change a test writes (those start in 2027). */
const OPENED_ON = "2026-06-01";

let day = 0;
/** A distinct start date per change, after the fixtures' 2026-01-01. */
function nextStart(): string {
  day += 1;
  return new Date(Date.UTC(2027, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
}

/** A role holding each [key, action, field_key] row, granted with «all» to a group of its own, with `user` in it. */
async function fieldRole(tenantId: string, user: TestUser, rows: ReadonlyArray<readonly [string, "view" | "edit", string | null]>) {
  const roleId = randomUUID();
  const groupId = randomUUID();
  await db.query("INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, $3, false)", [roleId, tenantId, `Fields ${roleId.slice(0, 8)}`]);
  await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, $3)", [groupId, tenantId, `Fields ${groupId.slice(0, 8)}`]);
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

async function org(tenantId: string): Promise<Org> {
  const [department, location, position, family, role, classification] = Array.from({ length: 6 }, () => randomUUID());
  await db.query("INSERT INTO public.departments (id, tenant_id, code, name) VALUES ($1, $2, 'DEP-127', 'Departamento 127')", [department, tenantId]);
  await db.query("INSERT INTO public.locations (id, tenant_id, code, name) VALUES ($1, $2, 'LOC-127', 'Ubicación 127')", [location, tenantId]);
  await db.query("INSERT INTO public.positions (id, tenant_id, position_code, title) VALUES ($1, $2, 'POS-127', 'Posición 127')", [position, tenantId]);
  await db.query("INSERT INTO public.job_families (id, tenant_id, family_code, name) VALUES ($1, $2, 'FAM-127', 'Familia 127')", [family, tenantId]);
  await db.query("INSERT INTO public.job_roles (id, tenant_id, role_code, name, job_family_id) VALUES ($1, $2, 'ROL-127', 'Rol 127', $3)", [role, tenantId, family]);
  await db.query("INSERT INTO public.job_classifications (id, tenant_id, job_code, title, job_role_id) VALUES ($1, $2, 'JC-127', 'Clasificación 127', $3)", [
    classification,
    tenantId,
    role,
  ]);
  const { rows } = await db.query<{ code: string }>(
    `SELECT v.external_code AS code FROM public.picklist_values v
     JOIN public.picklists p ON p.tenant_id = v.tenant_id AND p.id = v.picklist_id
     WHERE v.tenant_id = $1 AND p.code = 'pay_group' AND v.status = 'active' ORDER BY v.sort_order LIMIT 1`,
    [tenantId],
  );
  return { department, location, position, classification, payGroup: rows[0].code };
}

/** A new employee of the tenant with a job record in force since 2026-01-01: every field set, the tenant's manager as manager. */
async function employeeWithJob(w: World, fields: { manager?: string | null; filled?: boolean } = {}): Promise<UserId> {
  const person = await world.addMember(w.tenant.id, "employee");
  const filled = fields.filled ?? true;
  await db.query(
    `INSERT INTO public.ec_job_information
       (tenant_id, user_id, start_date, job_title, manager_id, department_id, location_id, position_id, job_classification_id)
     VALUES ($1, $2, DATE '2026-01-01', 'Analista', $3, $4, $5, $6, $7)`,
    [
      w.tenant.id,
      person.userId,
      fields.manager === undefined ? w.tenant.manager.userId : fields.manager,
      filled ? w.org.department : null,
      filled ? w.org.location : null,
      filled ? w.org.position : null,
      filled ? w.org.classification : null,
    ],
  );
  return person.userId;
}

async function openJob(userId: string) {
  const { rows } = await db.query(
    `SELECT job_title, manager_id, department_id, location_id, position_id, job_classification_id, event_reason, start_date::text
     FROM public.ec_job_information WHERE user_id = $1 AND end_date IS NULL`,
    [userId],
  );
  return rows;
}

/** Every job record of the person, in date order: what a change in the middle of the history must leave as it was. */
async function jobHistory(userId: string) {
  const { rows } = await db.query(
    `SELECT job_title, manager_id, start_date::text, end_date::text
     FROM public.ec_job_information WHERE user_id = $1 ORDER BY start_date, created_at`,
    [userId],
  );
  return rows;
}

async function openRow(table: "ec_compensation" | "ec_personal_information", userId: string) {
  const { rows } = await db.query(`SELECT * FROM public."${table}" WHERE user_id = $1 AND end_date IS NULL`, [userId]);
  return rows;
}

beforeAll(async () => {
  for (let i = 0; i < 2; i++) {
    const tenant = await world.createTenant();
    const jobFieldWriter = await world.addMember(tenant.id, "employee");
    await fieldRole(tenant.id, jobFieldWriter, [
      ["ec.manage_employees", "view", null],
      ["ec.manage_employees", "edit", "ec_job_information.job_title"],
      ["ec.manage_employees", "edit", "ec_personal_information.first_name"],
      ["ec.manage_employees", "edit", "ec_personal_information.last_name"],
      ["ec.manage_employees", "edit", "ec_personal_information.country"],
      ["ec.manage_employees", "edit", "ec_personal_information.phone"],
    ]);
    const payFieldWriter = await world.addMember(tenant.id, "employee");
    await fieldRole(tenant.id, payFieldWriter, [
      ["ec.view_compensation", "view", null],
      ["ec.manage_compensation", "edit", "ec_compensation.base_salary"],
      ["ec.manage_compensation", "edit", "ec_compensation.currency"],
      ["ec.manage_compensation", "edit", "ec_compensation.frequency"],
    ]);
    worlds.push({ tenant, org: await org(tenant.id), jobFieldWriter, payFieldWriter });
  }
}, 120_000);

afterAll(async () => {
  try {
    await prisma.$disconnect();
    await world.cleanup();
  } finally {
    await db.end();
  }
});

const notPermitted = (...labels: string[]) => ({ success: false, error: messages.ecFields.notPermitted(labels) });

describe.each([0, 1])("tenant %i: a change starts from the record in force (#127)", (index) => {
  const w = () => worlds[index];

  it("a change of title only keeps the manager, department, location, position and classification", async () => {
    const employee = await employeeWithJob(w());
    signIn(w().tenant, w().tenant.admin);
    const start = nextStart();
    const result = await createJobChange({ userId: employee, startDate: start, jobTitle: "Analista Sr", eventReason: "PROMOTION" });
    expect(result.success).toBe(true);
    expect(await openJob(employee)).toEqual([
      {
        job_title: "Analista Sr",
        manager_id: w().tenant.manager.userId,
        department_id: w().org.department,
        location_id: w().org.location,
        position_id: w().org.position,
        job_classification_id: w().org.classification,
        event_reason: "PROMOTION",
        start_date: start,
      },
    ]);
    // Still on the manager's team: the population the RLS policies follow.
    const { rows } = await db.query<{ match: boolean }>(
      "SELECT public.rbp_target_in_population($1, $2, $3, 'direct_reports', NULL) AS match",
      [w().tenant.id, w().tenant.manager.userId, employee],
    );
    expect(rows[0].match).toBe(true);
  });

  it("a change of manager saves it and keeps the rest; a field sent as null is cleared", async () => {
    const employee = await employeeWithJob(w());
    const newManager = await world.addMember(w().tenant.id, "employee");
    signIn(w().tenant, w().tenant.admin);
    expect(
      (await createJobChange({ userId: employee, startDate: nextStart(), jobTitle: "Analista", managerId: newManager.userId, locationId: null, eventReason: "TRANSFER" }))
        .success,
    ).toBe(true);
    expect(await openJob(employee)).toEqual([
      expect.objectContaining({ manager_id: newManager.userId, location_id: null, department_id: w().org.department, position_id: w().org.position }),
    ]);
  });

  it("a change in the middle of the history carries the record in force on its date and ends where the next one starts, which keeps its dates and values (PR B)", async () => {
    const employee = await employeeWithJob(w());
    const newManager = await world.addMember(w().tenant.id, "employee");
    signIn(w().tenant, w().tenant.admin);
    const [first, between, second] = [nextStart(), nextStart(), nextStart()];
    expect((await createJobChange({ userId: employee, startDate: first, jobTitle: "Primero", eventReason: "PROMOTION" })).success).toBe(true);
    expect((await createJobChange({ userId: employee, startDate: second, jobTitle: "Segundo", managerId: newManager.userId, eventReason: "TRANSFER" })).success).toBe(
      true,
    );
    const open = await openJob(employee);
    // Between the two: it carries «Primero»'s manager (in force on its date), not the open record's.
    expect((await createJobChange({ userId: employee, startDate: between, jobTitle: "Intermedio", eventReason: "PROMOTION" })).success).toBe(true);
    const manager = w().tenant.manager.userId;
    expect(await jobHistory(employee)).toEqual([
      { job_title: "Analista", manager_id: manager, start_date: "2026-01-01", end_date: first },
      { job_title: "Primero", manager_id: manager, start_date: first, end_date: between },
      { job_title: "Intermedio", manager_id: manager, start_date: between, end_date: second },
      { job_title: "Segundo", manager_id: newManager.userId, start_date: second, end_date: null },
    ]);
    expect(await openJob(employee)).toEqual(open);
    // The function called directly does the same, between the first record and «Primero».
    const direct = await w().tenant.admin.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: employee,
      p_data: { job_title: "Directo", event_reason: "PROMOTION" },
      p_start: OPENED_ON,
    });
    expect(direct.error).toBeNull();
    expect((await jobHistory(employee)).map((r) => [r.job_title, r.start_date, r.end_date])).toEqual([
      ["Analista", "2026-01-01", OPENED_ON],
      ["Directo", OPENED_ON, first],
      ["Primero", first, between],
      ["Intermedio", between, second],
      ["Segundo", second, null],
    ]);
  });

  it("none starts before the person's first record: the action says so, the function refuses it, and nothing is closed (PR B)", async () => {
    const employee = await employeeWithJob(w());
    signIn(w().tenant, w().tenant.admin);
    expect((await createJobChange({ userId: employee, startDate: nextStart(), jobTitle: "Primero", eventReason: "PROMOTION" })).success).toBe(true);
    const before = await jobHistory(employee);
    expect(await createJobChange({ userId: employee, startDate: "2025-12-31", jobTitle: "Atrasado", eventReason: "PROMOTION" })).toEqual({
      success: false,
      error: messages.ecFields.startsBeforeARecord,
    });
    const direct = await w().tenant.admin.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: employee,
      p_data: { job_title: "Atrasado", event_reason: "PROMOTION" },
      p_start: "2025-06-01",
    });
    expect(direct.error).toMatchObject({ code: "22023", details: "later_record" });
    expect(await jobHistory(employee)).toEqual(before);
  });

  it("the function carries what a call leaves out, so a direct call of the title only keeps the manager", async () => {
    const employee = await employeeWithJob(w());
    const start = nextStart();
    const { error } = await w().tenant.admin.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: employee,
      p_data: { job_title: "Directo", event_reason: "PROMOTION" },
      p_start: start,
    });
    expect(error).toBeNull();
    expect(await openJob(employee)).toEqual([
      {
        job_title: "Directo",
        manager_id: w().tenant.manager.userId,
        department_id: w().org.department,
        location_id: w().org.location,
        position_id: w().org.position,
        job_classification_id: w().org.classification,
        event_reason: "PROMOTION",
        start_date: start,
      },
    ]);
  });

  it("job: an editor whose RLS hides the record still gets its values in the dialog (edit implies view), sends only the title, and keeps the rest", async () => {
    const employee = await employeeWithJob(w());
    const blindEditor = await world.addMember(w().tenant.id, "employee");
    await fieldRole(w().tenant.id, blindEditor, [["ec.manage_employees", "edit", null]]);
    // RLS reads rows by 'view' on the key: their own client still reads no record of the person.
    expect((await blindEditor.client.from("ec_job_information").select("id").eq("user_id", employee)).data).toEqual([]);
    signIn(w().tenant, blindEditor);
    const options = await loadActionOptions({ employeeId: employee, on: OPENED_ON });
    expect(options.success && options.data.currentJob).toEqual({
      jobTitle: "Analista",
      positionId: w().org.position,
      departmentId: w().org.department,
      jobClassificationId: w().org.classification,
      managerId: w().tenant.manager.userId,
      locationId: w().org.location,
    });
    // The dialog's lists start from those values and were left so: changedField sends nothing for them.
    expect((await createJobChange({ userId: employee, startDate: nextStart(), jobTitle: "Sin ver antes", eventReason: "PROMOTION" })).success).toBe(true);
    expect(await openJob(employee)).toEqual([
      expect.objectContaining({
        job_title: "Sin ver antes",
        manager_id: w().tenant.manager.userId,
        department_id: w().org.department,
        location_id: w().org.location,
        position_id: w().org.position,
        job_classification_id: w().org.classification,
      }),
    ]);
  });

  it("pay: a writer whose RLS hides the record in force (edit without view) does not empty it", async () => {
    const employee = await employeeWithJob(w());
    await db.query(
      `INSERT INTO public.ec_compensation (tenant_id, user_id, start_date, currency, base_salary, frequency, bonus_target, pay_group)
       VALUES ($1, $2, DATE '2026-01-01', 'MXN', 1000, 'biweekly', 12.5, $3)`,
      [w().tenant.id, employee, w().org.payGroup],
    );
    const blindWriter = await world.addMember(w().tenant.id, "employee");
    await fieldRole(w().tenant.id, blindWriter, [["ec.manage_compensation", "edit", null]]);
    const seen = await blindWriter.client.from("ec_compensation").select("id").eq("user_id", employee);
    expect(seen.data).toEqual([]);
    signIn(w().tenant, blindWriter);
    expect((await createCompensationChange({ userId: employee, startDate: nextStart(), baseSalary: 2000, currency: "MXN", eventReason: "PAY_CHANGE" })).success).toBe(true);
    const [row] = await openRow("ec_compensation", employee);
    expect(row).toMatchObject({ currency: "MXN", frequency: "biweekly", pay_group: w().org.payGroup, event_reason: "PAY_CHANGE" });
    expect(Number(row.base_salary)).toBe(2000);
    expect(Number(row.bonus_target)).toBe(12.5);
  });

  it("pay keeps its pay group, bonus and frequency when only the salary changes", async () => {
    const employee = await employeeWithJob(w());
    await db.query(
      `INSERT INTO public.ec_compensation (tenant_id, user_id, start_date, currency, base_salary, frequency, bonus_target, pay_group)
       VALUES ($1, $2, DATE '2026-01-01', 'MXN', 1000, 'biweekly', 12.5, $3)`,
      [w().tenant.id, employee, w().org.payGroup],
    );
    signIn(w().tenant, w().tenant.admin);
    expect((await createCompensationChange({ userId: employee, startDate: nextStart(), baseSalary: 2000, currency: "MXN", eventReason: "PAY_CHANGE" })).success).toBe(true);
    const [row] = await openRow("ec_compensation", employee);
    expect(row).toMatchObject({ currency: "MXN", frequency: "biweekly", pay_group: w().org.payGroup, event_reason: "PAY_CHANGE" });
    expect(Number(row.base_salary)).toBe(2000);
    expect(Number(row.bonus_target)).toBe(12.5);
  });

  it("personal data keeps the fields the form does not send (birth date, CURP, RFC), and an empty text clears its field", async () => {
    const employee = await employeeWithJob(w());
    await db.query(
      `INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, first_name, last_name, date_of_birth, national_id, tax_id, phone, city, country)
       VALUES ($1, $2, DATE '2026-01-01', 'Ana', 'López', DATE '1990-05-01', 'CURP127', 'RFC127', '5550001', 'Monterrey', 'MX')`,
      [w().tenant.id, employee],
    );
    signIn(w().tenant, w().tenant.admin);
    const result = await createPersonalInfoChange({
      userId: employee,
      startDate: nextStart(),
      firstName: "Ana",
      lastName: "López",
      phone: "5550002",
      city: "",
      country: "MX",
      eventReason: "DATA_CHANGE",
    });
    expect(result.success).toBe(true);
    const [row] = await openRow("ec_personal_information", employee);
    expect(row).toMatchObject({ national_id: "CURP127", tax_id: "RFC127", phone: "5550002", city: null, event_reason: "DATA_CHANGE" });
    expect((row.date_of_birth as Date).toISOString().slice(0, 10)).toBe("1990-05-01");
  });

  describe("a person whose role covers some fields only (D73: what they may not edit is carried)", () => {
    it("job: a change of title carries the manager and every field they may not edit; the dialog shows them read only", async () => {
      const employee = await employeeWithJob(w());
      const before = await openJob(employee);
      signIn(w().tenant, w().jobFieldWriter);
      const options = await loadActionOptions({ employeeId: employee, on: OPENED_ON });
      expect(options.success).toBe(true);
      if (!options.success) return;
      // They see the whole record (view on the whole key) and edit the title only.
      expect(options.data.access.job).toEqual({
        visible: ["department_id", "job_classification_id", "job_title", "location_id", "manager_id", "position_id"],
        editable: ["job_title"],
      });
      expect(options.data.currentJob).toMatchObject({ jobTitle: "Analista", managerId: w().tenant.manager.userId });
      const start = nextStart();
      expect((await createJobChange({ userId: employee, startDate: start, jobTitle: "Otro", eventReason: "PROMOTION" })).success).toBe(true);
      expect(await openJob(employee)).toEqual([{ ...before[0], job_title: "Otro", event_reason: "PROMOTION", start_date: start }]);
    });

    it("job: a manager the form sends is ignored, even on a record with no manager, and the change goes on", async () => {
      const employee = await employeeWithJob(w(), { manager: null, filled: false });
      signIn(w().tenant, w().jobFieldWriter);
      const other = await world.addMember(w().tenant.id, "employee");
      expect((await createJobChange({ userId: employee, startDate: nextStart(), jobTitle: "Otro", managerId: other.userId, eventReason: "PROMOTION" })).success).toBe(true);
      // Their own field goes through, and the empty fields stay empty.
      expect(await openJob(employee)).toEqual([expect.objectContaining({ job_title: "Otro", manager_id: null, department_id: null })]);
    });

    it("job, through the function: leaving a field out or sending its value in force carries it; another value or clearing it is refused with its columns", async () => {
      const employee = await employeeWithJob(w());
      const before = await openJob(employee);
      const call = (data: Record<string, unknown>) =>
        w().jobFieldWriter.client.rpc("insert_effective_record", { p_table: "ec_job_information", p_user_id: employee, p_data: data, p_start: nextStart() });
      const other = await world.addMember(w().tenant.id, "employee");
      const forged = await call({ job_title: "Otro", manager_id: other.userId, location_id: null, event_reason: "PROMOTION" });
      expect(forged.error).toMatchObject({ code: "42501", details: "location_id,manager_id" });
      expect(await openJob(employee)).toEqual(before);
      const carried = await call({
        job_title: "Otro",
        manager_id: w().tenant.manager.userId,
        department_id: w().org.department,
        location_id: w().org.location,
        position_id: w().org.position,
        job_classification_id: w().org.classification,
        event_reason: "PROMOTION",
      });
      expect(carried.error).toBeNull();
      const leftOut = await call({ job_title: "Otro más", event_reason: "PROMOTION" });
      expect(leftOut.error).toBeNull();
      const { event_reason: _r, start_date: _s, job_title: _t, ...kept } = before[0];
      expect(await openJob(employee)).toEqual([expect.objectContaining({ ...kept, job_title: "Otro más" })]);
    });

    it("job: a change committed while theirs waits is the one carried (the lock per person and table)", async () => {
      // In force when their call starts: no manager.
      const employee = await employeeWithJob(w(), { manager: null, filled: false });
      const adminDate = nextStart();
      const theirDate = nextStart();
      // Another change holds the person's lock, closes that record and sets a manager, uncommitted.
      const other = new pg.Client({ connectionString: env.dbUrl });
      await other.connect();
      try {
        await other.query("BEGIN");
        await other.query("SELECT pg_advisory_xact_lock(hashtextextended('ec_job_information:' || $1::text, 0))", [employee]);
        await other.query("UPDATE public.ec_job_information SET end_date = $2 WHERE user_id = $1 AND end_date IS NULL", [employee, adminDate]);
        await other.query(
          "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, manager_id) VALUES ($1, $2, $3, 'Del admin', $4)",
          [w().tenant.id, employee, adminDate, w().tenant.manager.userId],
        );
        let settled = false;
        const theirs = w()
          .jobFieldWriter.client.rpc("insert_effective_record", {
            p_table: "ec_job_information",
            p_user_id: employee,
            p_data: { job_title: "Otro", event_reason: "PROMOTION" },
            p_start: theirDate,
          })
          .then((result) => {
            settled = true;
            return result;
          });
        await new Promise((resolve) => setTimeout(resolve, 750));
        expect(settled).toBe(false);
        await other.query("COMMIT");
        // Without the lock their call read the old record and failed on the overlap (23P01);
        // with it, it reads the committed one and carries its manager.
        expect((await theirs).error).toBeNull();
      } finally {
        await other.end();
      }
      expect(await openJob(employee)).toEqual([expect.objectContaining({ job_title: "Otro", manager_id: w().tenant.manager.userId, start_date: theirDate })]);
    });

    it("pay: a change of salary carries the pay group they may not edit; one the form sends is ignored, and the function refuses it", async () => {
      const withGroup = await employeeWithJob(w());
      const without = await employeeWithJob(w());
      await db.query(
        `INSERT INTO public.ec_compensation (tenant_id, user_id, start_date, currency, base_salary, frequency, pay_group)
         VALUES ($1, $2, DATE '2026-01-01', 'MXN', 1000, 'monthly', $4), ($1, $3, DATE '2026-01-01', 'MXN', 1000, 'monthly', NULL)`,
        [w().tenant.id, withGroup, without, w().org.payGroup],
      );
      signIn(w().tenant, w().payFieldWriter);
      expect((await createCompensationChange({ userId: withGroup, startDate: nextStart(), baseSalary: 2000, currency: "MXN", eventReason: "PAY_CHANGE" })).success).toBe(true);
      expect((await openRow("ec_compensation", withGroup))[0]).toMatchObject({ pay_group: w().org.payGroup, event_reason: "PAY_CHANGE" });
      expect(Number((await openRow("ec_compensation", withGroup))[0].base_salary)).toBe(2000);
      expect(
        (await createCompensationChange({ userId: without, startDate: nextStart(), baseSalary: 2000, currency: "MXN", payGroup: w().org.payGroup, eventReason: "PAY_CHANGE" }))
          .success,
      ).toBe(true);
      expect((await openRow("ec_compensation", without))[0]).toMatchObject({ pay_group: null, bonus_target: null });
      const call = (data: Record<string, unknown>) =>
        w().payFieldWriter.client.rpc("insert_effective_record", { p_table: "ec_compensation", p_user_id: withGroup, p_data: data, p_start: nextStart() });
      // Clearing it is writing it, and so is another value.
      expect((await call({ base_salary: 3000, pay_group: null, event_reason: "PAY_CHANGE" })).error).toMatchObject({ code: "42501", details: "pay_group" });
      expect((await call({ base_salary: 3000, pay_group: "NO-ES-ESTE", event_reason: "PAY_CHANGE" })).error).toMatchObject({ code: "42501", details: "pay_group" });
      expect((await openRow("ec_compensation", withGroup))[0]).toMatchObject({ pay_group: w().org.payGroup });
      expect(Number((await openRow("ec_compensation", withGroup))[0].base_salary)).toBe(2000);
      // Leaving it out carries it.
      expect((await call({ base_salary: 3000, currency: "MXN", frequency: "monthly", event_reason: "PAY_CHANGE" })).error).toBeNull();
      expect((await openRow("ec_compensation", withGroup))[0]).toMatchObject({ pay_group: w().org.payGroup });
      expect(Number((await openRow("ec_compensation", withGroup))[0].base_salary)).toBe(3000);
    });

    it("personal data: a change carries the RFC they may not edit; one the form sends is ignored, and the function refuses another value or clearing it", async () => {
      const withRfc = await employeeWithJob(w());
      const without = await employeeWithJob(w());
      await db.query(
        `INSERT INTO public.ec_personal_information (tenant_id, user_id, start_date, first_name, last_name, tax_id, country)
         VALUES ($1, $2, DATE '2026-01-01', 'Ana', 'López', 'RFC127', 'MX'), ($1, $3, DATE '2026-01-01', 'Eva', 'Ruiz', NULL, 'MX')`,
        [w().tenant.id, withRfc, without],
      );
      signIn(w().tenant, w().jobFieldWriter);
      const change = (userId: UserId, more: { taxId?: string } = {}) =>
        createPersonalInfoChange({ userId, startDate: nextStart(), firstName: "Ana", lastName: "López", phone: "5550003", country: "MX", eventReason: "DATA_CHANGE", ...more });
      expect((await change(withRfc)).success).toBe(true);
      expect((await openRow("ec_personal_information", withRfc))[0]).toMatchObject({ tax_id: "RFC127", phone: "5550003" });
      expect((await change(without, { taxId: "RFC999" })).success).toBe(true);
      expect((await openRow("ec_personal_information", without))[0]).toMatchObject({ phone: "5550003", tax_id: null });
      // Through the function: clearing the RFC or writing another is refused; leaving it out or its value in force carry it.
      const call = (data: Record<string, unknown>) =>
        w().jobFieldWriter.client.rpc("insert_effective_record", { p_table: "ec_personal_information", p_user_id: withRfc, p_data: data, p_start: nextStart() });
      const base = { first_name: "Ana", last_name: "López", country: "MX", event_reason: "DATA_CHANGE" };
      for (const data of [{ ...base, tax_id: null }, { ...base, tax_id: "RFC000" }]) {
        expect((await call(data)).error).toMatchObject({ code: "42501", details: "tax_id" });
      }
      for (const data of [base, { ...base, tax_id: "RFC127" }]) {
        expect((await call(data)).error).toBeNull();
      }
      expect((await openRow("ec_personal_information", withRfc))[0]).toMatchObject({ tax_id: "RFC127", first_name: "Ana" });
    });
  });

  it("the dialog starts from the job record in force on its date, and a manager no longer active is still offered", async () => {
    const leaver = await world.addMember(w().tenant.id, "employee");
    const employee = await employeeWithJob(w(), { manager: leaver.userId });
    await db.query("UPDATE public.users SET status = 'INACTIVE' WHERE id = $1", [leaver.userId]);
    signIn(w().tenant, w().tenant.admin);
    const options = await loadActionOptions({ employeeId: employee, on: OPENED_ON });
    expect(options.success).toBe(true);
    if (!options.success) return;
    expect(options.data.currentJob).toEqual({
      jobTitle: "Analista",
      positionId: w().org.position,
      departmentId: w().org.department,
      jobClassificationId: w().org.classification,
      managerId: leaver.userId,
      locationId: w().org.location,
    });
    expect(options.data.managers.map((m) => m.id)).toContain(leaver.userId);
  });

  it("a job classification in force but no longer current is still offered, by its own title (PR 5d)", async () => {
    const employee = await employeeWithJob(w());
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO public.job_classifications (tenant_id, job_code, title, job_role_id, effective_start)
       SELECT tenant_id, 'JC-ENDED', 'Clasificación vencida', job_role_id, DATE '2020-01-01' FROM public.job_classifications WHERE id = $1
       RETURNING id`,
      [w().org.classification],
    );
    const ended = rows[0].id;
    await db.query("UPDATE public.ec_job_information SET job_classification_id = $2 WHERE user_id = $1 AND end_date IS NULL", [employee, ended]);
    // Its validity ends before today, so the form's list of current classifications leaves it out.
    await db.query("UPDATE public.job_classifications SET effective_end = DATE '2026-01-31' WHERE id = $1", [ended]);
    signIn(w().tenant, w().tenant.admin);
    const options = await loadActionOptions({ employeeId: employee, on: OPENED_ON });
    expect(options.success).toBe(true);
    if (!options.success) return;
    expect(options.data.currentJob?.jobClassificationId).toBe(ended);
    expect(options.data.jobClassifications).toContainEqual({ id: ended, label: "Clasificación vencida" });
    expect(options.data.jobClassifications.map((j) => j.label)).not.toContain(messages.ecFields.currentNotListed);
  });

  it("the dialog's date is a real calendar day: one that does not exist is refused before anything is read (PR B of PR 127)", async () => {
    const employee = await employeeWithJob(w());
    signIn(w().tenant, w().tenant.admin);
    for (const on of ["2027-02-31", "2026-13-01", "9999-99-99"]) {
      expect(await loadActionOptions({ employeeId: employee, on })).toEqual({ success: false, error: messages.mdf.errors.invalidDate });
    }
    // The same person on a real day reads.
    expect((await loadActionOptions({ employeeId: employee, on: "2027-02-28" })).success).toBe(true);
  });
});

describe("two tenants (#127)", () => {
  it("a writer of one tenant changes nothing of the other's employee, by the action or the function", async () => {
    const [a, b] = worlds;
    const employeeOfB = await employeeWithJob(b);
    const before = await openJob(employeeOfB);
    signIn(a.tenant, a.tenant.admin);
    // can() answers «all» without asking the target's tenant; D73: ec_fields_in_force() answers nothing for a
    // person of another tenant, so the action refuses before the RPC, as for a block the actor may not write.
    expect(await createJobChange({ userId: employeeOfB, startDate: nextStart(), jobTitle: "Ajeno", eventReason: "PROMOTION" })).toEqual({
      success: false,
      error: "Sin permiso para gestionar empleados",
    });
    // Nor does the dialog open on B's employee: RLS hides them («not found»), and nothing of their records is read.
    expect(await loadActionOptions({ employeeId: employeeOfB, on: OPENED_ON })).toEqual({ success: false, error: "Empleado no encontrado" });
    const direct = await a.tenant.admin.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: employeeOfB,
      p_data: { job_title: "Ajeno", event_reason: "PROMOTION" },
      p_start: nextStart(),
    });
    expect(direct.error?.code).toBe("42501");
    expect(direct.error?.details ?? null).toBeNull();
    // A writer of some fields of A: the same refusal, with no field named.
    const fieldScoped = await a.jobFieldWriter.client.rpc("insert_effective_record", {
      p_table: "ec_job_information",
      p_user_id: employeeOfB,
      p_data: { job_title: "Ajeno", event_reason: "PROMOTION" },
      p_start: nextStart(),
    });
    expect(fieldScoped.error?.code).toBe("42501");
    expect(fieldScoped.error?.details ?? null).toBeNull();
    expect(await openJob(employeeOfB)).toEqual(before);
  });
});
