import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D63, Phase 11 PR 2c: EC writes authorize by RBP, not app_role, against the
 * local database. insert_effective_record and the RESTRICTIVE policies of
 * ec_job_information, ec_compensation and ec_personal_information ask the
 * table's key (ec.manage_employees, or ec.manage_compensation for pay) with
 * the subject in the writer's population; nobody writes their own pay or job
 * record unless they pass is_tenant_admin(); a direct write never closes a
 * record, so a writer scoped to direct reports writes only through the function.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let tenant: TestTenant;
let otherTenant: TestTenant;
let jobWriter: TestUser; // ec.manage_employees (edit), all
let viewOnly: TestUser; // ec.manage_employees (view), all
let trimmedHrAdmin: TestUser; // app_role hr_admin, RBP without edit keys
let fullWriter: TestUser; // ec.manage_employees + ec.manage_compensation (edit), all; not an admin role

type Table = "ec_job_information" | "ec_compensation" | "ec_personal_information";

const DATA: Record<Table, Record<string, unknown>> = {
  ec_job_information: { job_title: "Changed", event_reason: "PROMOTION" },
  ec_compensation: { base_salary: 1000, currency: "MXN", frequency: "monthly", event_reason: "PAY_CHANGE" },
  ec_personal_information: { first_name: "Ana", last_name: "Prueba", nationality: "MX", event_reason: "DATA_CHANGE" },
};

let day = 0;
/** A distinct start date per call, so successive records never collide. */
function nextStart(): string {
  day += 1;
  const d = new Date(Date.UTC(2027, 0, 1) + day * 86_400_000);
  return d.toISOString().slice(0, 10);
}

async function write(user: TestUser, table: Table, subject: string, data: Record<string, unknown> = DATA[table]) {
  return user.client.rpc("insert_effective_record", {
    p_table: table,
    p_user_id: subject,
    p_data: data,
    p_start: nextStart(),
  });
}

async function openRows(table: Table, subject: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public."${table}" WHERE user_id = $1 AND end_date IS NULL`,
    [subject],
  );
  return rows[0].n;
}

beforeAll(async () => {
  tenant = await world.createTenant();
  otherTenant = await world.createTenant();

  jobWriter = await world.addMember(tenant.id, "employee");
  await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, [["ec.manage_employees", "edit"]], "all"), jobWriter.userId);

  viewOnly = await world.addMember(tenant.id, "employee");
  await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, [["ec.manage_employees", "view"]], "all"), viewOnly.userId);

  trimmedHrAdmin = await world.addMember(tenant.id, "hr_admin");
  await world.grantRoleTo(
    tenant.id,
    await world.createCustomRole(tenant.id, [["admin_center.access", "view"], ["ec.manage_employees", "view"]], "all"),
    trimmedHrAdmin.userId,
  );

  fullWriter = await world.addMember(tenant.id, "employee");
  await world.grantRoleTo(
    tenant.id,
    await world.createCustomRole(tenant.id, [["ec.manage_employees", "edit"], ["ec.manage_compensation", "edit"]], "all"),
    fullWriter.userId,
  );
}, 60_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
  }
});

describe("insert_effective_record by RBP key (D63, PR 2c)", () => {
  it("a custom role with ec.manage_employees (edit) writes job and personal records; without the key, refused", async () => {
    expect((await write(jobWriter, "ec_job_information", tenant.employee.userId, { ...DATA.ec_job_information, manager_id: tenant.manager.userId })).error).toBeNull();
    expect((await write(jobWriter, "ec_personal_information", tenant.employee.userId)).error).toBeNull();

    for (const table of ["ec_job_information", "ec_personal_information"] as const) {
      const { error } = await write(viewOnly, table, tenant.employee.userId);
      expect(error?.code, table).toBe("42501");
    }
  });

  it("an hr_admin by app_role whose RBP lacks the edit keys no longer passes", async () => {
    for (const table of ["ec_job_information", "ec_compensation", "ec_personal_information"] as const) {
      const { error } = await write(trimmedHrAdmin, table, tenant.employee.userId);
      expect(error?.code, table).toBe("42501");
    }
  });

  it("ec.manage_employees alone does not edit pay; ec.manage_compensation does", async () => {
    const before = await openRows("ec_compensation", tenant.employee.userId);
    const { error } = await write(jobWriter, "ec_compensation", tenant.employee.userId);
    expect(error?.code).toBe("42501");

    const direct = await jobWriter.client.from("ec_compensation").insert({
      tenant_id: tenant.id,
      user_id: tenant.manager.userId,
      start_date: nextStart(),
      base_salary: 1,
      currency: "MXN",
      frequency: "monthly",
    });
    expect(direct.error?.code).toBe("42501");
    expect(await openRows("ec_compensation", tenant.employee.userId)).toBe(before);

    expect((await write(fullWriter, "ec_compensation", tenant.employee.userId)).error).toBeNull();
  });
});

describe("one's own records: pay and job refused, personal data allowed (one test per table)", () => {
  it("ec_compensation: refused through the function and directly, unless is_tenant_admin()", async () => {
    expect((await write(fullWriter, "ec_compensation", fullWriter.userId)).error?.code).toBe("42501");
    const direct = await fullWriter.client.from("ec_compensation").insert({
      tenant_id: tenant.id,
      user_id: fullWriter.userId,
      start_date: nextStart(),
      base_salary: 999999,
      currency: "MXN",
      frequency: "monthly",
    });
    expect(direct.error?.code).toBe("42501");
    expect(await openRows("ec_compensation", fullWriter.userId)).toBe(0);

    // The tenant's administrator (is_tenant_admin) still can, as owner and hr_admin could before.
    expect((await write(tenant.admin, "ec_compensation", tenant.admin.userId)).error).toBeNull();
  });

  it("ec_job_information: refused through the function and directly, so nobody rewrites their own reporting line", async () => {
    const { error } = await write(fullWriter, "ec_job_information", fullWriter.userId, {
      job_title: "Self-promoted",
      manager_id: tenant.admin.userId,
    });
    expect(error?.code).toBe("42501");
    const direct = await fullWriter.client.from("ec_job_information").insert({
      tenant_id: tenant.id,
      user_id: fullWriter.userId,
      start_date: nextStart(),
      job_title: "Self-promoted",
      manager_id: tenant.admin.userId,
    });
    expect(direct.error?.code).toBe("42501");
    expect(await openRows("ec_job_information", fullWriter.userId)).toBe(0);

    expect((await write(tenant.admin, "ec_job_information", tenant.admin.userId)).error).toBeNull();
  });

  it("a direct UPDATE of one's own current pay or job record is refused too", async () => {
    // The tenant's administrator writes the writer's records, as HR would.
    expect((await write(tenant.admin, "ec_compensation", fullWriter.userId)).error).toBeNull();
    expect((await write(tenant.admin, "ec_job_information", fullWriter.userId)).error).toBeNull();

    const pay = await fullWriter.client
      .from("ec_compensation")
      .update({ base_salary: 999999 })
      .eq("user_id", fullWriter.userId)
      .is("end_date", null)
      .select("id");
    expect(pay.error).toBeNull();
    expect(pay.data).toEqual([]);
    const job = await fullWriter.client
      .from("ec_job_information")
      .update({ manager_id: tenant.admin.userId })
      .eq("user_id", fullWriter.userId)
      .is("end_date", null)
      .select("id");
    expect(job.error).toBeNull();
    expect(job.data).toEqual([]);

    const { rows } = await db.query<{ base_salary: string; manager_id: string | null }>(
      `SELECT c.base_salary, j.manager_id
       FROM public.ec_compensation c, public.ec_job_information j
       WHERE c.user_id = $1 AND c.end_date IS NULL AND j.user_id = $1 AND j.end_date IS NULL`,
      [fullWriter.userId],
    );
    expect(Number(rows[0].base_salary)).toBe(1000);
    expect(rows[0].manager_id).not.toBe(tenant.admin.userId);
  });

  it("ec_personal_information: one's own personal data stays writable with the key (it changes no population)", async () => {
    expect((await write(fullWriter, "ec_personal_information", fullWriter.userId)).error).toBeNull();
  });
});

describe("a writer scoped to direct reports writes only through the function", () => {
  let manager: TestUser;

  beforeAll(async () => {
    manager = tenant.manager;
    await world.grantRoleTo(
      tenant.id,
      await world.createCustomRole(tenant.id, [["ec.manage_employees", "edit"]], "direct_reports"),
      manager.userId,
    );
  });

  it("writes a report's new job record through the function, not someone else's", async () => {
    const { error } = await write(manager, "ec_job_information", tenant.employee.userId, {
      job_title: "Analyst II",
      manager_id: manager.userId,
    });
    expect(error).toBeNull();
    expect(await openRows("ec_job_information", tenant.employee.userId)).toBe(1);

    expect((await write(manager, "ec_job_information", tenant.admin.userId)).error?.code).toBe("42501");
  });

  it("cannot close the report's current record directly, nor invent a closed one", async () => {
    const close = await manager.client
      .from("ec_job_information")
      .update({ end_date: nextStart() })
      .eq("user_id", tenant.employee.userId)
      .is("end_date", null);
    expect(close.error?.code).toBe("42501");
    expect(await openRows("ec_job_information", tenant.employee.userId)).toBe(1);

    const history = await manager.client.from("ec_job_information").insert({
      tenant_id: tenant.id,
      user_id: tenant.employee.userId,
      start_date: "2020-01-01",
      end_date: "2020-06-01",
      job_title: "Invented",
    });
    expect(history.error?.code).toBe("42501");
    const { rows } = await db.query("SELECT 1 FROM public.ec_job_information WHERE job_title = 'Invented'");
    expect(rows).toEqual([]);
  });

  it("cannot edit or reopen a closed record directly", async () => {
    // The report's earlier records were closed by the function.
    const { rows: closed } = await db.query<{ id: string }>(
      "SELECT id FROM public.ec_job_information WHERE user_id = $1 AND end_date IS NOT NULL",
      [tenant.employee.userId],
    );
    expect(closed.length).toBeGreaterThan(0);
    const reopen = await manager.client
      .from("ec_job_information")
      .update({ end_date: null, job_title: "Rewritten" })
      .in("id", closed.map((row) => row.id))
      .select("id");
    expect(reopen.error).toBeNull();
    expect(reopen.data).toEqual([]);
    const { rows } = await db.query("SELECT 1 FROM public.ec_job_information WHERE job_title = 'Rewritten'");
    expect(rows).toEqual([]);
  });
});

describe("tenant isolation", () => {
  it("another tenant's administrator, holding every key, writes nothing here", async () => {
    for (const table of ["ec_job_information", "ec_compensation", "ec_personal_information"] as const) {
      const { error } = await write(otherTenant.admin, table, tenant.employee.userId);
      expect(error?.code, table).toBe("42501");
    }
    const direct = await otherTenant.admin.client.from("ec_personal_information").insert({
      tenant_id: tenant.id,
      user_id: tenant.manager.userId,
      start_date: nextStart(),
      nationality: "XX",
    });
    expect(direct.error?.code).toBe("42501");
    const { rows } = await db.query("SELECT 1 FROM public.ec_personal_information WHERE nationality = 'XX'");
    expect(rows).toEqual([]);
  });
});

describe("revocation", () => {
  it("a revoked key stops at the next call", async () => {
    const writer = await world.addMember(tenant.id, "employee");
    const role = await world.createCustomRole(tenant.id, [["ec.manage_employees", "edit"]], "all");
    await world.grantRoleTo(tenant.id, role, writer.userId);
    expect((await write(writer, "ec_personal_information", tenant.manager.userId)).error).toBeNull();

    await db.query("DELETE FROM public.role_permissions WHERE role_id = $1", [role.roleId]);
    expect((await write(writer, "ec_personal_information", tenant.manager.userId)).error?.code).toBe("42501");
  });
});
