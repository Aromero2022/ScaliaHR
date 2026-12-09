import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5b): the in-use rule and the references to foundation
 * records, against the local database. An active record used by a current EC
 * record, a live dynamic-group criterion, another active record or an active
 * user cannot be deactivated (23514 mdf.record_in_use); only its validity can
 * end. A new or changed reference must name an active record valid on its
 * date, and is locked FOR SHARE so a deactivation and the write never commit
 * around each other. Two tenants: nothing crosses.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let editor: TestUser;

function claimsOf(user: TestUser, aal: "aal1" | "aal2" = "aal2"): string {
  const claims = JSON.parse(Buffer.from(user.token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
  return JSON.stringify({ ...claims, aal });
}

async function asApp<T>(user: TestUser, fn: () => Promise<T>): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user)]);
    return await fn();
  } finally {
    await app.query("ROLLBACK");
  }
}

type Failure = { code?: string; message: string; detail?: string } | null;
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<Failure> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; message: string; detail?: string };
    return { code: e.code, message: e.message, detail: e.detail };
  }
}

const IN_USE = { code: "23514", message: "mdf.record_in_use" };
const NOT_VALID = { code: "23514", message: "mdf.reference_not_valid" };

/** A record written as the platform (as the seed), active and valid since 2020. */
async function record(table: string, tenantId: string, code: string, extra: Record<string, unknown> = {}): Promise<string> {
  const columns = ["tenant_id", "code", "name", "effective_start", ...Object.keys(extra)];
  const values = [tenantId, code, `Registro ${code}`, "2020-01-01", ...Object.values(extra)];
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO public.${table} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
    values,
  );
  return rows[0].id;
}

/** A member with no EC record yet, so a test's record overlaps no other (ec_job_information's exclusion). */
async function person(tenantId: string): Promise<string> {
  return (await world.addMember(tenantId, "employee")).userId;
}

const deactivate = (table: string) => `UPDATE public.${table} SET status = 'inactive' WHERE id = $1`;

let day = 0;
function nextStart(): string {
  day += 1;
  return new Date(Date.UTC(2030, 0, 1) + day * 86_400_000).toISOString().slice(0, 10);
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  const role = await world.createCustomRole(a.id, [["ec.manage_org_structure", "edit"], ["admin_center.access", "view"]], "all");
  editor = a.manager;
  await world.grantRoleTo(a.id, role, editor.userId);
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

describe("the in-use rule (D66, PR 5b; as D65's decision 12)", () => {
  it("a department held by a current EC record is not deactivated; its validity can end; once the record ends, it can", async () => {
    const dept = await record("departments", a.id, "IU-EC");
    await db.query(
      "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, department_id) VALUES ($1, $2, '2025-01-01', 'Analista', $3)",
      [a.id, await person(a.id), dept],
    );
    await asApp(editor, async () => {
      expect(await failure(app, deactivate("departments"), [dept])).toMatchObject(IN_USE);
      expect(await failure(app, "UPDATE public.departments SET effective_end = current_date + 30 WHERE id = $1", [dept])).toBeNull();
    });
    // The platform is refused too: the rule is the database's, for every writer.
    await db.query("BEGIN");
    try {
      expect(await failure(db, deactivate("departments"), [dept])).toMatchObject(IN_USE);
    } finally {
      await db.query("ROLLBACK");
    }
    // A future-dated end still counts as current (D65's definition); a past one does not.
    await db.query("UPDATE public.ec_job_information SET end_date = current_date + 10 WHERE department_id = $1", [dept]);
    await asApp(editor, async () => expect(await failure(app, deactivate("departments"), [dept])).toMatchObject(IN_USE));
    await db.query("UPDATE public.ec_job_information SET end_date = current_date - 1 WHERE department_id = $1", [dept]);
    await asApp(editor, async () => expect(await failure(app, deactivate("departments"), [dept])).toBeNull());
  });

  it("a location held by a live dynamic-group criterion is not deactivated; once the criterion or its group is deleted, it can", async () => {
    const location = await record("locations", a.id, "IU-CRIT");
    const { rows: group } = await db.query<{ id: string }>(
      "INSERT INTO public.permission_groups (tenant_id, name, kind) VALUES ($1, 'IU dinámico', 'dynamic') RETURNING id",
      [a.id],
    );
    const { rows: crit } = await db.query<{ id: string }>(
      "INSERT INTO public.permission_group_criteria (tenant_id, group_id, location_id) VALUES ($1, $2, $3) RETURNING id",
      [a.id, group[0].id, location],
    );
    await asApp(editor, async () => expect(await failure(app, deactivate("locations"), [location])).toMatchObject(IN_USE));
    await db.query("UPDATE public.permission_group_criteria SET deleted_at = now() WHERE id = $1", [crit[0].id]);
    await asApp(editor, async () => expect(await failure(app, deactivate("locations"), [location])).toBeNull());
  });

  it("a legal entity held by an active business unit or department is not deactivated; an inactive child no longer holds it", async () => {
    const entity = await record("legal_entities", a.id, "IU-LE");
    const unit = await record("business_units", a.id, "IU-BU", { legal_entity_id: entity });
    await asApp(editor, async () => expect(await failure(app, deactivate("legal_entities"), [entity])).toMatchObject(IN_USE));
    await db.query("UPDATE public.business_units SET status = 'inactive' WHERE id = $1", [unit]);
    await asApp(editor, async () => expect(await failure(app, deactivate("legal_entities"), [entity])).toBeNull());
    // A child whose validity ended does not hold it either.
    const dept = await record("departments", a.id, "IU-LE-D", { legal_entity_id: entity });
    await asApp(editor, async () => expect(await failure(app, deactivate("legal_entities"), [entity])).toMatchObject(IN_USE));
    await db.query("UPDATE public.departments SET effective_end = current_date - 1 WHERE id = $1", [dept]);
    await asApp(editor, async () => expect(await failure(app, deactivate("legal_entities"), [entity])).toBeNull());
  });

  it("a department held by an active user (D47's users.department_id) or by an active child department is not deactivated", async () => {
    const parent = await record("departments", a.id, "IU-PARENT");
    await record("departments", a.id, "IU-CHILD", { parent_id: parent });
    await asApp(editor, async () => expect(await failure(app, deactivate("departments"), [parent])).toMatchObject(IN_USE));
    const dept = await record("departments", a.id, "IU-USER");
    await db.query("UPDATE public.users SET department_id = $1 WHERE id = $2", [dept, a.manager.userId]);
    await asApp(editor, async () => expect(await failure(app, deactivate("departments"), [dept])).toMatchObject(IN_USE));
    await db.query("UPDATE public.users SET department_id = NULL WHERE id = $1", [a.manager.userId]);
    await asApp(editor, async () => expect(await failure(app, deactivate("departments"), [dept])).toBeNull());
  });

  it("only records of the same tenant count: another tenant's use does not hold a record", async () => {
    const mine = await record("locations", a.id, "IU-TENANT");
    // b cannot point at a's record (composite FK), so b's same code is a different record.
    const theirs = await record("locations", b.id, "IU-TENANT");
    await db.query(
      "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, location_id) VALUES ($1, $2, '2025-01-01', 'Analista', $3)",
      [b.id, await person(b.id), theirs],
    );
    await expect(
      db.query("INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, location_id) VALUES ($1, $2, '2025-02-01', 'X', $3)", [
        b.id,
        await person(b.id),
        mine,
      ]),
    ).rejects.toMatchObject({ code: "23503" });
    await asApp(editor, async () => expect(await failure(app, deactivate("locations"), [mine])).toBeNull());
  });

  it("mdf_records_in_use() lists the active records in use, for holders of the key only", async () => {
    const used = await record("locations", a.id, "IU-LIST");
    const free = await record("locations", a.id, "IU-FREE");
    await db.query(
      "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, location_id) VALUES ($1, $2, '2025-03-01', 'Analista', $3)",
      [a.id, await person(a.id), used],
    );
    await asApp(editor, async () => {
      const { rows } = await app.query<{ id: string }>("SELECT * FROM public.mdf_records_in_use('location') AS id");
      const ids = rows.map((r) => r.id);
      expect(ids).toContain(used);
      expect(ids).not.toContain(free);
    });
    await asApp(a.employee, async () => {
      expect(await failure(app, "SELECT public.mdf_records_in_use('location')")).toMatchObject({ code: "42501", message: "mdf.in_use_forbidden" });
    });
  });
});

describe("references to foundation records (D66, PR 5b)", () => {
  it("between objects: a new reference must be active and valid on the record's start; an unchanged one is not checked again", async () => {
    const active = await record("legal_entities", a.id, "RF-ACTIVE");
    const inactive = await record("legal_entities", a.id, "RF-OFF");
    await db.query("UPDATE public.legal_entities SET status = 'inactive' WHERE id = $1", [inactive]);
    const later = await record("legal_entities", a.id, "RF-LATER");
    await db.query("UPDATE public.legal_entities SET effective_start = '2031-01-01' WHERE id = $1", [later]);
    await asApp(editor, async () => {
      const insert = "INSERT INTO public.business_units (tenant_id, code, name, legal_entity_id, effective_start) VALUES ($1, $2, 'Unidad', $3, $4)";
      expect(await failure(app, insert, [a.id, "RF-BU-1", inactive, "2026-01-01"])).toMatchObject({ ...NOT_VALID, detail: "legal_entity" });
      // Not yet valid on the unit's start.
      expect(await failure(app, insert, [a.id, "RF-BU-2", later, "2026-01-01"])).toMatchObject(NOT_VALID);
      expect(await failure(app, insert, [a.id, "RF-BU-3", active, "2026-01-01"])).toBeNull();
    });
    // A unit whose legal entity was deactivated later is still editable: its reference does not change.
    const unit = await record("business_units", a.id, "RF-BU-KEEP", { legal_entity_id: active });
    await db.query("UPDATE public.business_units SET status = 'inactive' WHERE legal_entity_id = $1 AND id <> $2", [active, unit]);
    await db.query("BEGIN");
    try {
      await db.query("UPDATE public.business_units SET status = 'inactive' WHERE id = $1", [unit]);
      await db.query("UPDATE public.legal_entities SET status = 'inactive' WHERE id = $1", [active]);
      await db.query("UPDATE public.business_units SET status = 'active' WHERE id = $1", [unit]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
    await asApp(editor, async () => {
      expect(await failure(app, "UPDATE public.business_units SET effective_end = '2035-01-01' WHERE id = $1", [unit])).toBeNull();
      // Choosing it anew is checked.
      const other = await record("legal_entities", a.id, "RF-OTHER");
      expect(await failure(app, "UPDATE public.business_units SET legal_entity_id = $2 WHERE id = $1", [unit, other])).toBeNull();
      expect(await failure(app, "UPDATE public.business_units SET legal_entity_id = $2 WHERE id = $1", [unit, active])).toMatchObject(NOT_VALID);
    });
  });

  it("from an EC record: a new or changed department or location must be active on its start date; an unchanged one passes", async () => {
    const open = await record("departments", a.id, "RF-EC-OPEN");
    const closed = await record("departments", a.id, "RF-EC-CLOSED");
    await db.query("UPDATE public.departments SET status = 'inactive' WHERE id = $1", [closed]);
    const write = (subject: string, dept: string, start = nextStart()) =>
      a.admin.client.rpc("insert_effective_record", {
        p_table: "ec_job_information",
        p_user_id: subject,
        p_data: { job_title: "Analista", event_reason: "TRANSFER", department_id: dept },
        p_start: start,
      });
    const fresh = await person(a.id);
    expect((await write(fresh, closed)).error).toMatchObject({ code: "23514", message: "mdf.reference_not_valid", details: "department_id" });
    expect((await write(fresh, open)).error).toBeNull();
    // A person whose record in effect already holds the inactive department (the platform wrote it, as
    // before D66) keeps it on the next record: unchanged, not checked again.
    const legacy = await person(a.id);
    await db.query(
      "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, department_id) VALUES ($1, $2, '2029-01-01', 'Analista', $3)",
      [a.id, legacy, closed],
    );
    expect((await write(legacy, closed)).error).toBeNull();
  });

  it("from an RBP criterion: a new criterion must name an active, currently valid record", async () => {
    const closed = await record("locations", a.id, "RF-CRIT-OFF");
    await db.query("UPDATE public.locations SET status = 'inactive' WHERE id = $1", [closed]);
    const { rows: group } = await db.query<{ id: string }>(
      "INSERT INTO public.permission_groups (tenant_id, name, kind) VALUES ($1, 'RF dinámico', 'dynamic') RETURNING id",
      [a.id],
    );
    // As the app writes criteria (prisma_app with the session), with the key the groups need.
    const role = await world.createCustomRole(a.id, [["admin.manage_permission_groups", "edit"]], "all");
    await world.grantRoleTo(a.id, role, editor.userId);
    await asApp(editor, async () => {
      expect(
        await failure(app, "INSERT INTO public.permission_group_criteria (tenant_id, group_id, location_id) VALUES ($1, $2, $3)", [a.id, group[0].id, closed]),
      ).toMatchObject({ ...NOT_VALID, detail: "location_id" });
    });
  });

  it("a writer without a tenant is refused; another tenant's row is left to RLS (42501), never told whether a record exists", async () => {
    const theirs = await record("legal_entities", b.id, "RF-B");
    await asApp(editor, async () => {
      expect(
        await failure(app, "INSERT INTO public.business_units (tenant_id, code, name, legal_entity_id) VALUES ($1, 'RF-X', 'X', $2)", [b.id, theirs]),
      ).toMatchObject({ code: "42501" });
    });
    const fresh = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await fresh.connect();
    try {
      await fresh.query("BEGIN");
      expect(
        await failure(fresh, "INSERT INTO public.business_units (tenant_id, code, name, legal_entity_id) VALUES ($1, 'RF-Y', 'Y', $2)", [b.id, theirs]),
      ).toMatchObject({ code: "42501" });
      await fresh.query("ROLLBACK");
    } finally {
      await fresh.end();
    }
  });
});

describe("FOR SHARE: a deactivation and a write that picks the record never commit around each other (D66, PR 5b)", () => {
  it("the deactivation waits for the write, then sees it and is refused", async () => {
    const dept = await record("departments", a.id, "RACE-1");
    const writer = new pg.Client({ connectionString: env.prismaAppDbUrl });
    const remover = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await writer.connect();
    await remover.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(editor)]);
      // The writer picks the department as a parent: mdf_reference_check locks it FOR SHARE.
      await writer.query("INSERT INTO public.departments (tenant_id, code, name, parent_id) VALUES ($1, 'RACE-CHILD', 'Hijo', $2)", [a.id, dept]);

      await remover.query("BEGIN");
      await remover.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(editor)]);
      const pending = remover.query(deactivate("departments"), [dept]).then(
        () => null,
        (error: { code?: string; message: string }) => ({ code: error.code, message: error.message }),
      );
      // The UPDATE waits on the writer's lock.
      await new Promise((resolve) => setTimeout(resolve, 300));
      const { rows: waiting } = await db.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'UPDATE public.departments SET status%'",
      );
      expect(waiting[0].n).toBe(1);
      await writer.query("COMMIT");
      expect(await pending).toMatchObject(IN_USE);
      await remover.query("ROLLBACK");
    } finally {
      await writer.end();
      await remover.end();
    }
  });

  it("the write waits for the deactivation, then finds the record inactive and is refused", async () => {
    const dept = await record("departments", a.id, "RACE-2");
    const remover = new pg.Client({ connectionString: env.prismaAppDbUrl });
    const writer = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await remover.connect();
    await writer.connect();
    try {
      await remover.query("BEGIN");
      await remover.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(editor)]);
      await remover.query(deactivate("departments"), [dept]);

      await writer.query("BEGIN");
      await writer.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(editor)]);
      const pending = writer
        .query("INSERT INTO public.departments (tenant_id, code, name, parent_id) VALUES ($1, 'RACE-CHILD-2', 'Hijo', $2)", [a.id, dept])
        .then(
          () => null,
          (error: { code?: string; message: string }) => ({ code: error.code, message: error.message }),
        );
      await new Promise((resolve) => setTimeout(resolve, 300));
      await remover.query("COMMIT");
      expect(await pending).toMatchObject(NOT_VALID);
      await writer.query("ROLLBACK");
    } finally {
      await remover.end();
      await writer.end();
    }
  });
});
