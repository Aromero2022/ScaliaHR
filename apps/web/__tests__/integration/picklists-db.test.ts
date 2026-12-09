import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D65, Phase 11 PR 4a: the Picklist Center's guarantees, held by the
 * database and tried against the local database with the role that would
 * break them: prisma_app (the server, with a person's claims and a real
 * prisma_app session), authenticated (the Data API) and postgres (the
 * platform: migrations and the seed). Two tenants: nothing crosses.
 */

const env = integrationEnv();

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;

const TABLES = ["picklists", "picklist_labels", "picklist_values", "picklist_value_labels"] as const;

/** The user's token claims, with the assurance level asked (asSession passes the verified one). */
function claimsOf(user: TestUser, aal: "aal1" | "aal2" = "aal2"): string {
  const claims = JSON.parse(Buffer.from(user.token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
  return JSON.stringify({ ...claims, aal });
}

/** Runs `fn` as prisma_app with the user's claims, in a transaction that is rolled back. */
async function asApp<T>(user: TestUser, fn: () => Promise<T>, aal: "aal1" | "aal2" = "aal2"): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user, aal)]);
    return await fn();
  } finally {
    await app.query("ROLLBACK");
  }
}

/** Runs `fn` as postgres in a transaction that is rolled back. */
async function asPlatform<T>(fn: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    return await fn();
  } finally {
    await db.query("ROLLBACK");
  }
}

type Failure = { code?: string; message: string } | null;

/** The error of one statement, inside a savepoint so the transaction goes on. */
async function failure(client: pg.Client, sql: string, params: unknown[] = []): Promise<Failure> {
  await client.query("SAVEPOINT s");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT s");
    const e = error as { code?: string; message: string };
    return { code: e.code, message: e.message };
  }
}

/** The error of a whole transaction's COMMIT (the deferred es-MX check), or null. */
async function commitFailure(client: pg.Client, statements: [string, unknown[]][]): Promise<Failure> {
  await client.query("BEGIN");
  try {
    for (const [sql, params] of statements) await client.query(sql, params);
    await client.query("COMMIT");
    return null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    const e = error as { code?: string; message: string };
    return { code: e.code, message: e.message };
  }
}

interface Seeded {
  country: string;
  state: string;
  pa: string;
  pb: string;
  paNorth: string;
  locked: string;
}

/** A tenant's test picklists, written by the platform (as migrations and the seed write them). */
async function seed(tenantId: string): Promise<Seeded> {
  const one = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0].id;
  await db.query("BEGIN");
  try {
    const country = await one("INSERT INTO public.picklists (tenant_id, code) VALUES ($1, 'it_country') RETURNING id", [tenantId]);
    const state = await one(
      "INSERT INTO public.picklists (tenant_id, code, parent_picklist_id) VALUES ($1, 'it_state', $2) RETURNING id",
      [tenantId, country],
    );
    const value = (picklist: string, code: string, parent: string | null, locked = false) =>
      one(
        `INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code, effective_start, parent_value_id, is_locked)
         VALUES ($1, $2, $3, '2020-01-01', $4, $5) RETURNING id`,
        [tenantId, picklist, code, parent, locked],
      );
    const pa = await value(country, "PA", null);
    const pb = await value(country, "PB", null);
    const locked = await value(country, "LOCKED", null, true);
    const paNorth = await value(state, "PA-N", pa);
    for (const id of [country, state]) {
      await db.query("INSERT INTO public.picklist_labels (tenant_id, picklist_id, locale, label) VALUES ($1, $2, 'es-MX', 'Lista')", [tenantId, id]);
    }
    for (const id of [pa, pb, locked, paNorth]) {
      await db.query("INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label) VALUES ($1, $2, 'es-MX', 'Valor')", [tenantId, id]);
    }
    await db.query("COMMIT");
    return { country, state, pa, pb, paNorth, locked };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

let sa: Seeded;
let sb: Seeded;

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  sa = await seed(a.id);
  sb = await seed(b.id);
});

afterAll(async () => {
  try {
    for (const t of [a, b]) {
      if (!t) continue;
      // The platform's cleanup (no app role deletes): children before parents.
      await db.query("DELETE FROM public.picklist_value_labels WHERE tenant_id = $1", [t.id]);
      await db.query("DELETE FROM public.picklist_values WHERE tenant_id = $1 AND parent_value_id IS NOT NULL", [t.id]);
      await db.query("DELETE FROM public.picklist_values WHERE tenant_id = $1", [t.id]);
      await db.query("DELETE FROM public.picklist_labels WHERE tenant_id = $1", [t.id]);
      await db.query("DELETE FROM public.picklists WHERE tenant_id = $1 AND parent_picklist_id IS NOT NULL", [t.id]);
      await db.query("DELETE FROM public.picklists WHERE tenant_id = $1", [t.id]);
    }
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

describe("the picklist tables (D65): RLS, privileges and no DELETE", () => {
  it("have RLS enabled and forced, and tenant_id NOT NULL", async () => {
    const { rows } = await db.query<{ relname: string; rls: boolean; forced: boolean; nullable: string }>(
      `SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced, col.is_nullable AS nullable
       FROM pg_class c JOIN information_schema.columns col
         ON col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'tenant_id'
       WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) ORDER BY c.relname`,
      [TABLES],
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row, row.relname).toMatchObject({ rls: true, forced: true, nullable: "NO" });
  });

  it("grant DELETE, TRUNCATE or table-wide UPDATE to no app role, and UPDATE never on a frozen column", async () => {
    const frozen: Record<string, string[]> = {
      picklists: ["id", "tenant_id", "code", "is_system", "parent_picklist_id"],
      picklist_labels: ["tenant_id", "picklist_id", "locale"],
      picklist_values: ["id", "tenant_id", "picklist_id", "external_code", "is_locked"],
      picklist_value_labels: ["tenant_id", "value_id", "locale"],
    };
    for (const role of ["anon", "authenticated", "prisma_app", "service_role"]) {
      for (const table of TABLES) {
        const { rows } = await db.query<{ del: boolean; trunc: boolean; upd: boolean }>(
          `SELECT has_table_privilege($1, $2, 'DELETE') AS del, has_table_privilege($1, $2, 'TRUNCATE') AS trunc,
                  has_table_privilege($1, $2, 'UPDATE') AS upd`,
          [role, `public.${table}`],
        );
        expect(rows[0], `${role} on ${table}`).toEqual({ del: false, trunc: false, upd: false });
        for (const column of frozen[table]) {
          const { rows: col } = await db.query<{ upd: boolean }>("SELECT has_column_privilege($1, $2, $3, 'UPDATE') AS upd", [
            role,
            `public.${table}`,
            column,
          ]);
          expect(col[0].upd, `${role} UPDATE ${table}.${column}`).toBe(false);
        }
      }
    }
    // authenticated (the Data API) writes nothing at all.
    for (const table of TABLES) {
      const { rows } = await db.query<{ ins: boolean }>("SELECT has_any_column_privilege('authenticated', $1, 'INSERT') AS ins", [`public.${table}`]);
      expect(rows[0].ins, table).toBe(false);
    }
  });

  it("keep a RESTRICTIVE false DELETE policy and no permissive one", async () => {
    const { rows } = await db.query<{ tablename: string; permissive: string; qual: string }>(
      "SELECT tablename, permissive, qual FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1) AND cmd = 'DELETE'",
      [TABLES],
    );
    expect(rows).toHaveLength(4);
    for (const row of rows) expect(row).toMatchObject({ permissive: "RESTRICTIVE", qual: "false" });
  });

  it("refuse a DELETE from prisma_app with the key, and from the Data API", async () => {
    await asApp(a.admin, async () => {
      for (const table of TABLES) {
        expect(await failure(app, `DELETE FROM public.${table} WHERE tenant_id = $1`, [a.id]), table).toMatchObject({ code: "42501" });
      }
    });
    const viaApi = await a.admin.client.from("picklist_values").delete().eq("id", sa.pb);
    expect(viaApi.error?.code).toBe("42501");
    const { rows } = await db.query("SELECT 1 FROM public.picklist_values WHERE id = $1", [sa.pb]);
    expect(rows).toHaveLength(1);
  });
});

describe("reading (D65): every member of the tenant, nobody else", () => {
  it("an employee reads the tenant's picklists and labels through the Data API, and none of another tenant", async () => {
    const own = await a.employee.client.from("picklist_values").select("id, external_code, picklist_value_labels(locale, label)");
    expect(own.error).toBeNull();
    const ids = new Set((own.data ?? []).map((r) => r.id));
    expect(ids.has(sa.pa)).toBe(true);
    expect(ids.has(sb.pa)).toBe(false);
    const other = await a.employee.client.from("picklists").select("id").eq("id", sb.country);
    expect(other.error).toBeNull();
    expect(other.data).toEqual([]);
  });

  it("prisma_app with a person's claims sees only that person's tenant", async () => {
    await asApp(a.employee, async () => {
      const { rows } = await app.query<{ tenant_id: string }>("SELECT DISTINCT tenant_id FROM public.picklist_values");
      expect(rows.map((r) => r.tenant_id)).toEqual([a.id]);
    });
  });
});

describe("reading (D65): the Data API, value by value and label by label", () => {
  it("tenant A reads no value and no value label of tenant B, even by id", async () => {
    const values = await a.employee.client.from("picklist_values").select("id").in("id", [sb.pa, sb.paNorth]);
    expect(values.error).toBeNull();
    expect(values.data).toEqual([]);
    const labels = await a.employee.client.from("picklist_value_labels").select("value_id").in("value_id", [sb.pa, sb.paNorth]);
    expect(labels.error).toBeNull();
    expect(labels.data).toEqual([]);
    const lists = await a.employee.client.from("picklist_labels").select("picklist_id").eq("picklist_id", sb.country);
    expect(lists.error).toBeNull();
    expect(lists.data).toEqual([]);
  });

  it("anon reads nothing, and authenticated cannot select updated_by", async () => {
    for (const table of TABLES) {
      const res = await world.anon.from(table).select("tenant_id").limit(1);
      expect(res.error?.code, table).toBe("42501");
    }
    for (const table of ["picklists", "picklist_values"] as const) {
      const res = await a.admin.client.from(table).select("updated_by").limit(1);
      expect(res.error?.code, table).toBe("42501");
    }
  });
});

describe("writing (D65): admin.manage_picklists edit and AAL2, through prisma_app only", () => {
  const insertList = "INSERT INTO public.picklists (tenant_id, code) VALUES ($1, 'it_new')";

  it("the admin (edit) with AAL2 writes; with AAL1 the policy refuses", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, insertList, [a.id])).toBeNull();
      expect(await failure(app, "UPDATE public.picklist_values SET sort_order = 5 WHERE id = $1", [sa.pa])).toBeNull();
    });
    await asApp(
      a.admin,
      async () => {
        expect(await failure(app, insertList, [a.id])).toMatchObject({ code: "42501" });
        const { rowCount } = await app.query("UPDATE public.picklist_values SET sort_order = 5 WHERE id = $1", [sa.pa]);
        expect(rowCount).toBe(0);
      },
      "aal1",
    );
  });

  it("an employee without the key is refused, even with AAL2", async () => {
    await asApp(a.employee, async () => {
      expect(await failure(app, insertList, [a.id])).toMatchObject({ code: "42501" });
      const { rowCount } = await app.query("UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [sa.pa]);
      expect(rowCount).toBe(0);
    });
  });

  it("the label tables: an employee is refused, and the admin with AAL1 is refused", async () => {
    const insertListLabel = "INSERT INTO public.picklist_labels (tenant_id, picklist_id, locale, label) VALUES ($1, $2, 'en-US', 'List')";
    const insertValueLabel = "INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label) VALUES ($1, $2, 'en-US', 'Value')";
    const updateListLabel = "UPDATE public.picklist_labels SET label = 'Otra' WHERE picklist_id = $1 AND locale = 'es-MX'";
    const updateValueLabel = "UPDATE public.picklist_value_labels SET label = 'Otro' WHERE value_id = $1 AND locale = 'es-MX'";
    const refusedBy = async () => {
      expect(await failure(app, insertListLabel, [a.id, sa.country])).toMatchObject({ code: "42501" });
      expect(await failure(app, insertValueLabel, [a.id, sa.pa])).toMatchObject({ code: "42501" });
      expect((await app.query(updateListLabel, [sa.country])).rowCount).toBe(0);
      expect((await app.query(updateValueLabel, [sa.pa])).rowCount).toBe(0);
    };
    await asApp(a.employee, refusedBy);
    await asApp(a.admin, refusedBy, "aal1");
    // The same statements pass for the admin with AAL2: the refusal above is the key and AAL, not the SQL.
    await asApp(a.admin, async () => {
      expect(await failure(app, insertListLabel, [a.id, sa.country])).toBeNull();
      expect(await failure(app, insertValueLabel, [a.id, sa.pa])).toBeNull();
      expect((await app.query(updateListLabel, [sa.country])).rowCount).toBe(1);
      expect((await app.query(updateValueLabel, [sa.pa])).rowCount).toBe(1);
    });
  });

  it("requesting_aal2() is false, not an error, when the claims setting is empty", async () => {
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('request.jwt.claims', '', true)");
      const { rows } = await app.query<{ ok: boolean }>("SELECT public.requesting_aal2() AS ok");
      expect(rows[0].ok).toBe(false);
    } finally {
      await app.query("ROLLBACK");
    }
  });

  it("the admin of tenant A cannot write into tenant B, by tenant_id or by id", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, insertList, [b.id])).toMatchObject({ code: "42501" });
      const { rowCount } = await app.query("UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [sb.pa]);
      expect(rowCount).toBe(0);
    });
    const { rows } = await db.query("SELECT status FROM public.picklist_values WHERE id = $1", [sb.pa]);
    expect(rows[0].status).toBe("active");
  });

  it("the Data API cannot insert or update, whoever signs in", async () => {
    const ins = await a.admin.client.from("picklists").insert({ tenant_id: a.id, code: "it_api" });
    expect(ins.error?.code).toBe("42501");
    const upd = await a.admin.client.from("picklist_values").update({ status: "inactive" }).eq("id", sa.pa);
    expect(upd.error?.code).toBe("42501");
  });
});

describe("frozen columns (D65): column privileges, and the guard for every role", () => {
  it("prisma_app (a real session) cannot update a code, a tenant, a picklist, is_system or is_locked", async () => {
    await asApp(a.admin, async () => {
      const attempts: [string, unknown[]][] = [
        ["UPDATE public.picklists SET code = 'x_code' WHERE id = $1", [sa.country]],
        ["UPDATE public.picklists SET is_system = true WHERE id = $1", [sa.country]],
        ["UPDATE public.picklists SET tenant_id = $2 WHERE id = $1", [sa.country, b.id]],
        ["UPDATE public.picklists SET parent_picklist_id = NULL WHERE id = $1", [sa.state]],
        ["UPDATE public.picklist_values SET external_code = 'X' WHERE id = $1", [sa.pa]],
        ["UPDATE public.picklist_values SET picklist_id = $2 WHERE id = $1", [sa.pa, sa.state]],
        ["UPDATE public.picklist_values SET is_locked = true WHERE id = $1", [sa.pa]],
        ["UPDATE public.picklist_value_labels SET locale = 'en-US' WHERE value_id = $1", [sa.pa]],
        ["UPDATE public.picklist_labels SET picklist_id = $2 WHERE picklist_id = $1", [sa.country, sa.state]],
      ];
      for (const [sql, params] of attempts) expect(await failure(app, sql, params), sql).toMatchObject({ code: "42501" });
    });
  });

  it("the guard freezes codes for the platform too (an external code never changes)", async () => {
    await asPlatform(async () => {
      expect(await failure(db, "UPDATE public.picklist_values SET external_code = 'X' WHERE id = $1", [sa.pa])).toMatchObject({
        code: "42501",
        message: "picklist.value_identity_frozen",
      });
      expect(await failure(db, "UPDATE public.picklists SET code = 'x_code' WHERE id = $1", [sa.country])).toMatchObject({
        code: "42501",
        message: "picklist.identity_frozen",
      });
      expect(await failure(db, "UPDATE public.picklist_value_labels SET locale = 'en-US' WHERE value_id = $1", [sa.pa])).toMatchObject({
        message: "picklist.label_identity_frozen",
      });
    });
  });

  it("only the platform creates a system picklist or a locked value", async () => {
    await asApp(a.admin, async () => {
      // No INSERT grant on is_system / is_locked: the column privilege refuses first.
      expect(await failure(app, "INSERT INTO public.picklists (tenant_id, code, is_system) VALUES ($1, 'it_sys', true)", [a.id])).toMatchObject({ code: "42501" });
      expect(
        await failure(app, "INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code, is_locked) VALUES ($1, $2, 'L2', true)", [a.id, sa.country]),
      ).toMatchObject({ code: "42501" });
    });
  });

  it("a locked value's status and validity do not change (decision 12); its order and labels do", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, "UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [sa.locked])).toMatchObject({
        code: "42501",
        message: "picklist.value_locked",
      });
      expect(await failure(app, "UPDATE public.picklist_values SET effective_end = '2030-01-01' WHERE id = $1", [sa.locked])).toMatchObject({
        message: "picklist.value_locked",
      });
      expect(await failure(app, "UPDATE public.picklist_values SET sort_order = 99 WHERE id = $1", [sa.locked])).toBeNull();
      expect(await failure(app, "UPDATE public.picklist_value_labels SET label = 'Otro' WHERE value_id = $1", [sa.locked])).toBeNull();
    });
  });

  // D66 (PR 5c): the guard replaced the CHECK picklists_system_active. A system picklist's status is the platform's,
  // either way: the tenant cannot deactivate one (nor reactivate the retired event_reason); the platform retires one.
  it("a system picklist cannot be deactivated by the tenant; its status is the platform's", async () => {
    const { rows } = await db.query<{ id: string }>("SELECT id FROM public.picklists WHERE tenant_id = $1 AND code = 'gender' AND is_system", [a.id]);
    await asApp(a.admin, async () => {
      expect(await failure(app, "UPDATE public.picklists SET status = 'inactive' WHERE id = $1", [rows[0].id])).toMatchObject({
        code: "42501",
        message: "picklist.system_status_platform_only",
      });
    });
    await asPlatform(async () => {
      expect(await failure(db, "UPDATE public.picklists SET status = 'inactive' WHERE id = $1", [rows[0].id])).toBeNull();
      expect(
        await failure(db, "INSERT INTO public.picklists (tenant_id, code, is_system, status) VALUES ($1, 'it_sys2', true, 'inactive')", [a.id]),
      ).toBeNull();
    });
  });

  it("an inactive system picklist (the retired event_reason) is read-only for the tenant: no value, label or status change", async () => {
    // Committed in one transaction (the es-MX label is checked at commit), so the prisma_app session sees it; removed at the end.
    await db.query("BEGIN");
    const { rows: [list] } = await db.query<{ id: string }>(
      "INSERT INTO public.picklists (tenant_id, code, is_system, status) VALUES ($1, 'it_retired', true, 'inactive') RETURNING id",
      [a.id],
    );
    await db.query("INSERT INTO public.picklist_labels (tenant_id, picklist_id, locale, label) VALUES ($1, $2, 'es-MX', 'Retirada')", [a.id, list.id]);
    const { rows: [value] } = await db.query<{ id: string }>(
      "INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code) VALUES ($1, $2, 'OLD') RETURNING id",
      [a.id, list.id],
    );
    await db.query("INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label) VALUES ($1, $2, 'es-MX', 'Viejo')", [a.id, value.id]);
    await db.query("COMMIT");
    try {
      await asApp(a.admin, async () => {
        const refused = { code: "42501", message: "picklist.system_inactive" };
        expect(await failure(app, "INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code) VALUES ($1, $2, 'NEW')", [a.id, list.id])).toMatchObject(refused);
        expect(await failure(app, "UPDATE public.picklist_values SET sort_order = 5 WHERE id = $1", [value.id])).toMatchObject(refused);
        expect(await failure(app, "UPDATE public.picklist_value_labels SET label = 'Otro' WHERE value_id = $1", [value.id])).toMatchObject(refused);
        expect(await failure(app, "UPDATE public.picklist_labels SET label = 'Otra' WHERE picklist_id = $1", [list.id])).toMatchObject(refused);
        expect(await failure(app, "UPDATE public.picklists SET status = 'active' WHERE id = $1", [list.id])).toMatchObject({
          code: "42501",
          message: "picklist.system_status_platform_only",
        });
      });
    } finally {
      await db.query("DELETE FROM public.picklists WHERE id = $1", [list.id]);
    }
  });

  it("the closed system picklist ec_event takes no value from the tenant; its labels change; only the platform closes a list", async () => {
    const { rows: [list] } = await db.query<{ id: string; values_closed: boolean; value_id: string }>(
      `SELECT p.id, p.values_closed, (SELECT v.id FROM public.picklist_values v WHERE v.picklist_id = p.id AND v.external_code = 'PAY_CHANGE') AS value_id
         FROM public.picklists p WHERE p.tenant_id = $1 AND p.code = 'ec_event'`,
      [a.id],
    );
    expect(list.values_closed).toBe(true);
    await asApp(a.admin, async () => {
      expect(await failure(app, "INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code) VALUES ($1, $2, 'BONUS')", [a.id, list.id])).toMatchObject({
        code: "42501",
        message: "picklist.values_closed",
      });
      expect(await failure(app, "UPDATE public.picklist_value_labels SET label = 'Cambio salarial' WHERE value_id = $1 AND locale = 'es-MX'", [list.value_id])).toBeNull();
      expect(await failure(app, "UPDATE public.picklist_values SET status = 'inactive' WHERE id = $1", [list.value_id])).toMatchObject({
        message: "picklist.value_locked",
      });
      // No INSERT grant on values_closed, and no UPDATE of it for anyone.
      expect(await failure(app, "INSERT INTO public.picklists (tenant_id, code, values_closed) VALUES ($1, 'it_closed', true)", [a.id])).toMatchObject({ code: "42501" });
    });
    await asPlatform(async () => {
      expect(await failure(db, "UPDATE public.picklists SET values_closed = false WHERE id = $1", [list.id])).toMatchObject({
        code: "42501",
        message: "picklist.identity_frozen",
      });
    });
  });

  it("stamps updated_by with the writer and updated_at", async () => {
    await asApp(a.admin, async () => {
      await app.query("UPDATE public.picklist_values SET sort_order = 7 WHERE id = $1", [sa.pb]);
      const { rows } = await app.query<{ updated_by: string }>("SELECT updated_by FROM public.picklist_values WHERE id = $1", [sa.pb]);
      expect(rows[0].updated_by).toBe(a.admin.userId);
    });
  });
});

describe("composite foreign keys (D65): nothing points into another tenant", () => {
  it("a value, a label or a parent of tenant A cannot reference a row of tenant B", async () => {
    await asPlatform(async () => {
      const attempts: [string, unknown[]][] = [
        ["INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code) VALUES ($1, $2, 'X')", [a.id, sb.country]],
        ["INSERT INTO public.picklist_labels (tenant_id, picklist_id, locale, label) VALUES ($1, $2, 'en-US', 'X')", [a.id, sb.country]],
        ["INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label) VALUES ($1, $2, 'en-US', 'X')", [a.id, sb.pa]],
        ["INSERT INTO public.picklists (tenant_id, code, parent_picklist_id) VALUES ($1, 'it_x', $2)", [a.id, sb.country]],
      ];
      for (const [sql, params] of attempts) expect(await failure(db, sql, params), sql).toMatchObject({ code: "23503" });
      // A parent value of another tenant: the cascade guard, which runs before the key, refuses it first.
      expect(await failure(db, "UPDATE public.picklist_values SET parent_value_id = $2 WHERE id = $1", [sa.paNorth, sb.pa])).toMatchObject({
        code: "23514",
        message: "picklist.parent_wrong_picklist",
      });
    });
  });
});

describe("the cascade (D65): a child value belongs to a value of the parent picklist", () => {
  it("requires the parent in a child picklist, refuses it elsewhere and refuses a parent of another picklist", async () => {
    await asApp(a.admin, async () => {
      const ins = "INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code, parent_value_id) VALUES ($1, $2, $3, $4)";
      expect(await failure(app, ins, [a.id, sa.state, "PA-S", null])).toMatchObject({ message: "picklist.parent_required" });
      expect(await failure(app, ins, [a.id, sa.country, "PD", sa.pa])).toMatchObject({ message: "picklist.parent_not_allowed" });
      expect(await failure(app, ins, [a.id, sa.state, "PA-S", sa.paNorth])).toMatchObject({ message: "picklist.parent_wrong_picklist" });
      expect(await failure(app, "UPDATE public.picklist_values SET parent_value_id = $2 WHERE id = $1", [sa.paNorth, sa.paNorth])).toMatchObject({
        code: "23514",
      });
      expect(await failure(app, "UPDATE public.picklist_values SET parent_value_id = $2 WHERE id = $1", [sa.paNorth, sa.pb])).toBeNull();
    });
  });
});

describe("es-MX is required (D65), checked at COMMIT", () => {
  it("refuses a picklist or a value without its es-MX label, and takes them with it", async () => {
    await app.query("SELECT 1"); // the connection is idle between transactions
    const claims = claimsOf(a.admin);
    const setClaims: [string, unknown[]] = ["SELECT set_config('request.jwt.claims', $1, true)", [claims]];
    expect(await commitFailure(app, [setClaims, ["INSERT INTO public.picklists (tenant_id, code) VALUES ($1, 'it_no_label')", [a.id]]])).toMatchObject({
      code: "23514",
      message: "picklist.es_mx_required",
    });
    expect(
      await commitFailure(app, [
        setClaims,
        ["INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code) VALUES ($1, $2, 'NOLABEL')", [a.id, sa.country]],
        // An en-US label is not enough.
        [
          "INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label) SELECT $1, id, 'en-US', 'X' FROM public.picklist_values WHERE external_code = 'NOLABEL' AND tenant_id = $1",
          [a.id],
        ],
      ]),
    ).toMatchObject({ message: "picklist.es_mx_required" });
    expect(
      await commitFailure(app, [
        setClaims,
        ["INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code) VALUES ($1, $2, 'WITHLABEL')", [a.id, sa.country]],
        [
          "INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label) SELECT $1, id, 'es-MX', 'Con etiqueta' FROM public.picklist_values WHERE external_code = 'WITHLABEL' AND tenant_id = $1",
          [a.id],
        ],
      ]),
    ).toBeNull();
    const { rows } = await db.query("SELECT external_code FROM public.picklist_values WHERE tenant_id = $1 AND external_code IN ('NOLABEL', 'WITHLABEL')", [a.id]);
    expect(rows.map((r) => r.external_code)).toEqual(["WITHLABEL"]);
  });

  it("refuses a locale outside the list and a label with a control character", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, "INSERT INTO public.picklist_labels (tenant_id, picklist_id, locale, label) VALUES ($1, $2, 'fr-FR', 'X')", [a.id, sa.country])).toMatchObject({
        code: "23514",
      });
      expect(await failure(app, "UPDATE public.picklist_value_labels SET label = E'a\\nb' WHERE value_id = $1", [sa.pa])).toMatchObject({ code: "23514" });
    });
  });
});

describe("validity (D65): a window per value", () => {
  it("refuses an end before the start, and takes an open end", async () => {
    await asApp(a.admin, async () => {
      expect(await failure(app, "UPDATE public.picklist_values SET effective_end = '2019-12-31' WHERE id = $1", [sa.pb])).toMatchObject({ code: "23514" });
      expect(await failure(app, "UPDATE public.picklist_values SET effective_end = '2020-01-01' WHERE id = $1", [sa.pb])).toBeNull();
      expect(await failure(app, "UPDATE public.picklist_values SET effective_end = NULL WHERE id = $1", [sa.pb])).toBeNull();
    });
  });
});

describe("requesting_aal2() and the guards' functions", () => {
  it("run with an empty search_path; the trigger functions are executable by no app role", async () => {
    const { rows } = await db.query<{ proname: string; config: string[] | null; definer: boolean }>(
      `SELECT proname, proconfig AS config, prosecdef AS definer FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace
         AND proname IN ('requesting_aal2', 'picklists_guard', 'picklist_values_guard', 'picklist_labels_guard', 'picklists_require_es_mx')
       ORDER BY proname`,
    );
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row.config, row.proname).toContain('search_path=""');
    for (const fn of ["picklists_guard()", "picklist_values_guard()", "picklist_labels_guard()", "picklists_require_es_mx()"]) {
      for (const role of ["anon", "authenticated", "prisma_app", "service_role"]) {
        const { rows: ex } = await db.query<{ ok: boolean }>("SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok", [role, `public.${fn}`]);
        expect(ex[0].ok, `${role} ${fn}`).toBe(false);
      }
    }
    const { rows: anon } = await db.query<{ ok: boolean }>("SELECT has_function_privilege('anon', 'public.requesting_aal2()', 'EXECUTE') AS ok");
    expect(anon[0].ok).toBe(false);
  });
});
