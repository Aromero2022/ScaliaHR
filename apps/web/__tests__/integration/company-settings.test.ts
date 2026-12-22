import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { canonicalTimeZone } from "@/lib/format/dates";
import { COMPANY_SETTING_KEYS, POSTGRES_UNKNOWN, companyTimeZones } from "@/lib/tenant/company-settings";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11, PR 6a): the contract of system_configurations for
 * «Configuración de la empresa» (20261222000200), against the local database,
 * with the role that would break each rule: prisma_app (a real session with a
 * person's claims), authenticated and anon (the Data API) and postgres (the
 * platform). Two tenants: nothing crosses.
 *
 * - prisma_app updates value_json (updated_at is the guard's) of
 *   platform.timezone and platform.locale only, in its tenant, with
 *   admin.manage_company_settings (edit) and AAL2; nobody of the app inserts
 *   or deletes, and every other key stays unwritable.
 * - The key at view or edit reads the two rows; view writes nothing. From
 *   PR 6b-3 it read company.branding too (D68 decision 6), until PR 7e-2b
 *   retired that key: its row, put back here, is read by nobody of the app.
 * - The guard refuses a zone or a language outside its rule on every write,
 *   the platform's included, and the identity columns never change.
 * - Every zone the screen offers passes the guard: the list leaves out what
 *   Intl knows and this Postgres does not.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** admin.manage_company_settings (edit), in tenant a and in tenant b. */
let editorA: TestUser;
let editorB: TestUser;
/** admin.manage_company_settings (view) only, in tenant a. */
let viewer: TestUser;
/** admin.manage_config (edit), the key of «Límites de solicitudes» and of the retired «Configuración del sistema», without the new key, in tenant a. */
let configOnly: TestUser;

const TZ = COMPANY_SETTING_KEYS.timeZone;
const LOCALE = COMPANY_SETTING_KEYS.locale;

function claimsOf(user: TestUser, tenantId: string, aal: "aal1" | "aal2"): string {
  const claims = JSON.parse(Buffer.from(user.token.split(".")[1], "base64url").toString()) as Record<string, unknown>;
  return JSON.stringify({ ...claims, tenant_id: tenantId, aal });
}

/** Runs `fn` as prisma_app with the user's claims, in a transaction that is rolled back. */
async function asApp<T>(user: TestUser, tenantId: string, fn: () => Promise<T>, aal: "aal1" | "aal2" = "aal2"): Promise<T> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [claimsOf(user, tenantId, aal)]);
    return await fn();
  } finally {
    await app.query("ROLLBACK");
  }
}

type Failure = { code?: string; message: string; detail?: string } | null;

/** The error of one statement, inside a savepoint so the transaction goes on. */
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

/** Rows changed by one statement (0 when the policies hide the row). */
async function changed(client: pg.Client, sql: string, params: unknown[] = []): Promise<number> {
  return (await client.query(sql, params)).rowCount ?? 0;
}

const SET_VALUE = "UPDATE public.system_configurations SET value_json = $3::jsonb WHERE tenant_id = $1 AND key = $2";
const READ = "SELECT tenant_id, key, value_json #>> '{}' AS value FROM public.system_configurations WHERE tenant_id = ANY($1::uuid[]) ORDER BY tenant_id, key";

async function stored(tenantId: string, key: string): Promise<string | null> {
  const { rows } = await db.query<{ value: string }>(
    "SELECT value_json #>> '{}' AS value FROM public.system_configurations WHERE tenant_id = $1 AND key = $2",
    [tenantId, key],
  );
  return rows[0]?.value ?? null;
}

const INVALID_TIME_ZONE = { code: "23514", message: "config.invalid_time_zone" };
const INVALID_LOCALE = { code: "23514", message: "config.invalid_locale" };
const FROZEN = { code: "42501", message: "config.identity_frozen" };

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  // As create-tenant.ts writes them for a new tenant (the test world's tenants start without).
  for (const tenant of [a, b]) {
    await db.query(
      `INSERT INTO public.system_configurations (tenant_id, key, value_json)
       VALUES ($1, 'platform.timezone', '"America/Mexico_City"'), ($1, 'platform.locale', '"es"'),
              ($1, 'company.branding', '{"color": "#123456"}')`,
      // PR 7e-2b retired company.branding: this row is one that comes back, and no policy names it.
      [tenant.id],
    );
  }
  const role = async (tenantId: string, key: string, action: "view" | "edit") => {
    const member = await world.addMember(tenantId, "employee");
    await world.grantRoleTo(tenantId, await world.createCustomRole(tenantId, [["admin_center.access", "view"], [key, action]], "self"), member.userId);
    return member;
  };
  editorA = await role(a.id, "admin.manage_company_settings", "edit");
  editorB = await role(b.id, "admin.manage_company_settings", "edit");
  viewer = await role(a.id, "admin.manage_company_settings", "view");
  configOnly = await role(a.id, "admin.manage_config", "edit");
}, 120_000);

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await db.end();
});

describe("system_configurations: schema and privileges (D68, PR 6a)", () => {
  it("has FORCE RLS, one write policy (UPDATE of the two keys, for prisma_app) and a RESTRICTIVE USING (false) DELETE policy", async () => {
    const { rows: rls } = await db.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.system_configurations'::regclass");
    expect(rls).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    const { rows: policies } = await db.query(
      `SELECT policyname, cmd, permissive, roles::text[] AS roles, qual, with_check FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'system_configurations' ORDER BY policyname`,
    );
    expect(policies.map(({ policyname, cmd, permissive, roles }) => ({ policyname, cmd, permissive, roles }))).toEqual([
      { policyname: "no_hard_delete_authenticated", cmd: "DELETE", permissive: "RESTRICTIVE", roles: ["authenticated"] },
      { policyname: "system_configurations_company_update", cmd: "UPDATE", permissive: "PERMISSIVE", roles: ["prisma_app"] },
      // One SELECT policy (D25): the key's two rows only (PR 7e-2b retired company.branding). PR 6b-3 retired
      // «Configuración del sistema» and, with it, the tenant admins' reading of every key (D68, decision 6).
      { policyname: "system_configurations_select", cmd: "SELECT", permissive: "PERMISSIVE", roles: ["public"] },
    ]);
    expect(policies[0].qual).toBe("false");
    const select = policies[2].qual;
    expect(select).toContain("requesting_tenant_id()");
    expect(select).not.toContain("is_tenant_admin()");
    expect(select).toContain("ARRAY['platform.timezone'::text, 'platform.locale'::text])");
    expect(select).not.toContain("company.branding");
    expect(select).toContain("rbp_has_permission('admin.manage_company_settings'::text, 'view'::rbp_action)");
    expect(select).toContain("rbp_has_permission('admin.manage_company_settings'::text, 'edit'::rbp_action)");
    const update = policies[1];
    for (const clause of [update.qual, update.with_check]) {
      expect(clause).toContain("requesting_tenant_id()");
      expect(clause).toContain("'platform.timezone'::text, 'platform.locale'::text");
      expect(clause).toContain("rbp_has_permission('admin.manage_company_settings'::text, 'edit'::rbp_action)");
      expect(clause).toContain("requesting_aal2()");
    }
  });

  it("grants UPDATE of value_json and updated_at to prisma_app only; nobody of the app inserts, deletes or truncates; anon gets nothing", async () => {
    const columns = ["created_at", "id", "key", "tenant_id", "updated_at", "value_json"];
    const privileges = async (role: string) => {
      const out: Record<string, string[] | boolean> = {};
      for (const privilege of ["SELECT", "INSERT", "UPDATE"]) {
        const { rows } = await db.query<{ col: string }>(
          `SELECT c AS col FROM unnest($1::text[]) AS c WHERE has_column_privilege($2, 'public.system_configurations', c, $3) ORDER BY c`,
          [columns, role, privilege],
        );
        out[privilege] = rows.map((r) => r.col);
      }
      const { rows } = await db.query(
        `SELECT has_table_privilege($1, 'public.system_configurations', 'DELETE') AS d,
                has_table_privilege($1, 'public.system_configurations', 'TRUNCATE') AS t`,
        [role],
      );
      return { ...out, DELETE: rows[0].d, TRUNCATE: rows[0].t };
    };
    expect(await privileges("prisma_app")).toEqual({ SELECT: columns, INSERT: [], UPDATE: ["updated_at", "value_json"], DELETE: false, TRUNCATE: false });
    expect(await privileges("authenticated")).toEqual({ SELECT: columns, INSERT: [], UPDATE: [], DELETE: false, TRUNCATE: false });
    expect(await privileges("service_role")).toEqual({ SELECT: columns, INSERT: [], UPDATE: [], DELETE: false, TRUNCATE: false });
    for (const role of ["anon", "worker_app", "email_enqueuer"]) {
      expect(await privileges(role), role).toEqual({ SELECT: [], INSERT: [], UPDATE: [], DELETE: false, TRUNCATE: false });
    }
  });

  it("runs the guard on every INSERT and UPDATE; neither the guard nor its rule is executable by a role of the app", async () => {
    const { rows: triggers } = await db.query(
      "SELECT tgname, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'public.system_configurations'::regclass AND NOT tgisinternal",
    );
    expect(triggers).toEqual([
      {
        tgname: "system_configurations_guard",
        def: "CREATE TRIGGER system_configurations_guard BEFORE INSERT OR UPDATE ON public.system_configurations FOR EACH ROW EXECUTE FUNCTION system_configuration_guard()",
      },
    ]);
    const functions = ["public.system_configuration_guard()", "public.system_configuration_value_error(text, jsonb)"];
    const { rows } = await db.query(
      `SELECT f AS fn,
              ARRAY(SELECT r FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app']) AS r
                    WHERE has_function_privilege(r, f::regprocedure, 'EXECUTE')) AS roles,
              p.prosecdef AS definer, p.proconfig AS config
       FROM unnest($1::text[]) AS f JOIN pg_proc p ON p.oid = f::regprocedure`,
      [functions],
    );
    expect(rows).toEqual([
      { fn: functions[0], roles: [], definer: true, config: ['search_path=""'] },
      { fn: functions[1], roles: [], definer: false, config: ['search_path=""'] },
    ]);
  });
});

describe("who reads and who writes the two rows (D68, PR 6a)", () => {
  it("edit with AAL2 reads its tenant's two rows, not company.branding (retired, PR 7e-2b), and updates the two rows only", async () => {
    await asApp(editorA, a.id, async () => {
      const { rows } = await app.query(READ, [[a.id, b.id]]);
      expect(rows).toEqual([
        { tenant_id: a.id, key: LOCALE, value: "es" },
        { tenant_id: a.id, key: TZ, value: "America/Mexico_City" },
      ]);
      expect(await changed(app, SET_VALUE, [a.id, TZ, '"Asia/Tokyo"'])).toBe(1);
      expect(await changed(app, SET_VALUE, [a.id, LOCALE, '"en"'])).toBe(1);
      expect(await changed(app, SET_VALUE, [a.id, "company.branding", '{"color": "#ff0000"}'])).toBe(0);
      const { rows: after } = await app.query(READ, [[a.id]]);
      expect(after.map((r) => r.value)).toEqual(["en", "Asia/Tokyo"]);
    });
    // Rolled back: nothing stayed.
    expect(await stored(a.id, TZ)).toBe("America/Mexico_City");
  });

  it("refuses AAL1: the same person reads, and the UPDATE finds no row", async () => {
    await asApp(
      editorA,
      a.id,
      async () => {
        expect((await app.query(READ, [[a.id]])).rows.map((r) => r.key)).toEqual([LOCALE, TZ]);
        expect(await changed(app, SET_VALUE, [a.id, TZ, '"Asia/Tokyo"'])).toBe(0);
        expect(await changed(app, SET_VALUE, [a.id, LOCALE, '"en"'])).toBe(0);
      },
      "aal1",
    );
    expect(await stored(a.id, TZ)).toBe("America/Mexico_City");
  });

  it("view reads the two rows, not company.branding (retired, PR 7e-2b), and writes nothing", async () => {
    await asApp(viewer, a.id, async () => {
      expect((await app.query(READ, [[a.id, b.id]])).rows.map((r) => r.key)).toEqual([LOCALE, TZ]);
      expect(await changed(app, SET_VALUE, [a.id, TZ, '"Asia/Tokyo"'])).toBe(0);
      expect(await changed(app, SET_VALUE, [a.id, LOCALE, '"en"'])).toBe(0);
    });
  });

  it("admin.manage_config (edit) alone neither reads nor writes them, and a person without any key sees nothing", async () => {
    for (const user of [configOnly, a.employee]) {
      await asApp(user, a.id, async () => {
        expect((await app.query(READ, [[a.id, b.id]])).rows).toEqual([]);
        expect(await changed(app, SET_VALUE, [a.id, TZ, '"Asia/Tokyo"'])).toBe(0);
      });
    }
  });

  it("nothing crosses tenants: a's editor neither reads nor writes b's rows, even naming b's tenant id", async () => {
    await asApp(editorA, a.id, async () => {
      expect((await app.query(READ, [[b.id]])).rows).toEqual([]);
      expect(await changed(app, SET_VALUE, [b.id, TZ, '"Asia/Tokyo"'])).toBe(0);
    });
    // Claims that name b for a person who is not b's: no permission there.
    await asApp(editorA, b.id, async () => {
      expect((await app.query(READ, [[b.id]])).rows).toEqual([]);
      expect(await changed(app, SET_VALUE, [b.id, TZ, '"Asia/Tokyo"'])).toBe(0);
    });
    await asApp(editorB, b.id, async () => {
      expect(await changed(app, SET_VALUE, [a.id, TZ, '"Asia/Tokyo"'])).toBe(0);
      expect(await changed(app, SET_VALUE, [b.id, TZ, '"Asia/Tokyo"'])).toBe(1);
    });
    expect(await stored(a.id, TZ)).toBe("America/Mexico_City");
    expect(await stored(b.id, TZ)).toBe("America/Mexico_City");
  });

  it("every other key stays unwritable from the app, even with the key and AAL2", async () => {
    await asApp(editorA, a.id, async () => {
      expect(await changed(app, SET_VALUE, [a.id, "company.branding", '{"color": "#ff0000"}'])).toBe(0);
      // Nor can a row become one of the two keys, or move to another tenant: those columns are not granted.
      for (const sql of [
        "UPDATE public.system_configurations SET key = 'platform.locale' WHERE tenant_id = $1 AND key = 'company.branding'",
        "UPDATE public.system_configurations SET tenant_id = $1 WHERE tenant_id = $1 AND key = 'platform.timezone'",
        "UPDATE public.system_configurations SET created_at = now() WHERE tenant_id = $1 AND key = 'platform.timezone'",
      ]) {
        expect(await failure(app, sql, [a.id]), sql).toMatchObject({ code: "42501" });
      }
    });
    const { rows } = await db.query("SELECT value_json FROM public.system_configurations WHERE tenant_id = $1 AND key = 'company.branding'", [a.id]);
    expect(rows).toEqual([{ value_json: { color: "#123456" } }]);
  });

  it("nobody of the app inserts or deletes a row: prisma_app with the key, and the Data API", async () => {
    await asApp(editorA, a.id, async () => {
      expect(await failure(app, "INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES ($1, 'platform.extra', '\"x\"')", [a.id])).toMatchObject({
        code: "42501",
      });
      expect(await failure(app, "DELETE FROM public.system_configurations WHERE tenant_id = $1", [a.id])).toMatchObject({ code: "42501" });
    });
    const client = editorA.client;
    const insert = await client.from("system_configurations").insert({ tenant_id: a.id, key: "platform.extra", value_json: "x" });
    expect(insert.error?.code).toBe("42501");
    const update = await client.from("system_configurations").update({ value_json: "Asia/Tokyo" }).eq("key", TZ);
    expect(update.error?.code).toBe("42501");
    const remove = await client.from("system_configurations").delete().eq("key", TZ);
    expect(remove.error?.code).toBe("42501");
    // The Data API reads the two rows with the key, as the screen does; anon reads nothing.
    const read = await client.from("system_configurations").select("key, value_json").in("key", [TZ, LOCALE]).order("key");
    expect(read).toMatchObject({ error: null, data: [{ key: LOCALE, value_json: "es" }, { key: TZ, value_json: "America/Mexico_City" }] });
    const anon = await world.anon.from("system_configurations").select("key");
    expect(anon.error?.code).toBe("42501");
    expect(await stored(a.id, TZ)).toBe("America/Mexico_City");
  });

  it("who reads which row: the key (view or edit) its tenant's two rows; nobody else any, a tenant admin without the key included (6b-3), and nobody company.branding (7e-2b)", async () => {
    // Each of a's and b's rows the session sees, as "<a|b> <key>". Both tenants have the two keys and company.branding.
    const seen = (rows: { tenant_id: string; key: string }[]) =>
      rows.map((r) => `${r.tenant_id === a.id ? "a" : r.tenant_id === b.id ? "b" : r.tenant_id} ${r.key}`).sort();
    const two = (t: "a" | "b") => [`${t} ${LOCALE}`, `${t} ${TZ}`];
    const readers: [string, TestUser, TestTenant, string[]][] = [
      // 6a's reading: the key, at view or edit, those rows of its tenant only. company.branding, read from 6b-3, is
      // retired by 7e-2b: its row stays in the table, and no reader gets it.
      ["edit", editorA, a, two("a")],
      ["view", viewer, a, two("a")],
      ["b's edit", editorB, b, two("b")],
      // Nobody else: a tenant admin without the key (every key of its tenant until 6b-3 retired «Configuración del
      // sistema», D68 decision 6), that tool's key alone, a manager, an employee.
      ["a's tenant admin without the key", a.admin, a, []],
      ["b's tenant admin without the key", b.admin, b, []],
      ["admin.manage_config (edit) alone", configOnly, a, []],
      ["a manager", a.manager, a, []],
      ["an employee", a.employee, a, []],
    ];
    for (const [who, user, tenant, rows] of readers) {
      // The reading asks for no AAL, as before 6a; the write does (above).
      for (const aal of ["aal1", "aal2"] as const) {
        const read = await asApp(user, tenant.id, async () => (await app.query(READ, [[a.id, b.id]])).rows, aal);
        expect(seen(read), `${who}, prisma_app, ${aal}`).toEqual(rows);
      }
      const api = await user.client.from("system_configurations").select("tenant_id, key").in("tenant_id", [a.id, b.id]);
      expect(api.error, `${who}, Data API`).toBeNull();
      expect(seen(api.data ?? []), `${who}, Data API`).toEqual(rows);
    }
    const anon = await world.anon.from("system_configurations").select("tenant_id, key").in("tenant_id", [a.id, b.id]);
    expect(anon.error?.code, "anon").toBe("42501");
  });
});

describe("the guard (D68, PR 6a)", () => {
  const badZones = ["Mars/Olympus", "EST", "UTC", "GMT", "CET", "est", "posix/America/Cancun", "right/UTC", "posixrules", "", "America/Mexico_City "];

  it("refuses a zone the database does not know by its full name, or an abbreviation, to the platform itself", async () => {
    await db.query("BEGIN");
    try {
      for (const zone of badZones) {
        expect(await failure(db, SET_VALUE, [a.id, TZ, JSON.stringify(zone)]), zone).toMatchObject({ ...INVALID_TIME_ZONE, detail: TZ });
      }
      // Not a JSON string.
      for (const value of ["123", "null", '["America/Mexico_City"]', '{"zone": "America/Mexico_City"}']) {
        expect(await failure(db, SET_VALUE, [a.id, TZ, value]), value).toMatchObject(INVALID_TIME_ZONE);
      }
      // A new row is checked as well.
      expect(await failure(db, "INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES ($1, $2, '\"EST\"')", [b.id, "platform.timezone"])).toMatchObject(
        INVALID_TIME_ZONE,
      );
      expect(await changed(db, SET_VALUE, [a.id, TZ, '"Asia/Kolkata"'])).toBe(1);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("refuses a language other than es or en, to the platform itself", async () => {
    await db.query("BEGIN");
    try {
      for (const value of ['"fr"', '"ES"', '"es-MX"', '"en-US"', '""', "1", "null"]) {
        expect(await failure(db, SET_VALUE, [a.id, LOCALE, value]), value).toMatchObject({ ...INVALID_LOCALE, detail: LOCALE });
      }
      // A new row is checked as well.
      expect(await failure(db, "INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES ($1, $2, '\"fr\"')", [b.id, LOCALE])).toMatchObject(
        INVALID_LOCALE,
      );
      expect(await changed(db, SET_VALUE, [a.id, LOCALE, '"en"'])).toBe(1);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("refuses the same values to prisma_app with the key and AAL2", async () => {
    await asApp(editorA, a.id, async () => {
      expect(await failure(app, SET_VALUE, [a.id, TZ, '"EST"'])).toMatchObject(INVALID_TIME_ZONE);
      expect(await failure(app, SET_VALUE, [a.id, TZ, '"Mars/Olympus"'])).toMatchObject(INVALID_TIME_ZONE);
      expect(await failure(app, SET_VALUE, [a.id, LOCALE, '"fr"'])).toMatchObject(INVALID_LOCALE);
    });
  });

  it("never lets id, tenant_id, key or created_at change, and writes updated_at with the database's clock", async () => {
    await db.query("BEGIN");
    try {
      for (const set of ["id = gen_random_uuid()", `tenant_id = '${b.id}'`, "key = 'platform.other'", "created_at = now() - interval '1 day'"]) {
        expect(await failure(db, `UPDATE public.system_configurations SET ${set} WHERE tenant_id = $1 AND key = 'platform.timezone'`, [a.id]), set).toMatchObject(FROZEN);
      }
      await db.query(
        "UPDATE public.system_configurations SET value_json = '\"Europe/Madrid\"', updated_at = '2000-01-01' WHERE tenant_id = $1 AND key = 'platform.timezone'",
        [a.id],
      );
      const { rows } = await db.query<{ same: boolean }>(
        "SELECT updated_at = now() AS same FROM public.system_configurations WHERE tenant_id = $1 AND key = 'platform.timezone'",
        [a.id],
      );
      expect(rows).toEqual([{ same: true }]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("has no rule for the other keys: the platform still writes them", async () => {
    await db.query("BEGIN");
    try {
      expect(await changed(db, SET_VALUE, [a.id, "company.branding", '{"color": "#000000"}'])).toBe(1);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("the zones the screen offers (D68, PR 6a)", () => {
  it("every one passes the guard, and the zones Intl knows and this Postgres does not stay out of the list", async () => {
    const listed = companyTimeZones();
    expect(listed.length).toBeGreaterThan(300);
    expect(listed).toContain("America/Mexico_City");
    const refusedOf = async (zones: readonly string[]) =>
      (
        await db.query<{ zone: string }>(
          "SELECT z AS zone FROM unnest($1::text[]) AS z WHERE public.system_configuration_value_error('platform.timezone', to_jsonb(z)) IS NOT NULL ORDER BY z",
          [zones],
        )
      ).rows.map((r) => r.zone);
    // A zone listed here that the guard refuses goes into POSTGRES_UNKNOWN (lib/tenant/company-settings.ts).
    expect(await refusedOf(listed)).toEqual([]);
    // Intl's own zones in the list's form (canonical, Area/Location): the ones this Postgres refuses are exactly
    // POSTGRES_UNKNOWN, and none of them is offered. A stale entry, or a new zone the guard refuses, fails here.
    const candidates = Intl.supportedValuesOf("timeZone").filter((zone) => zone.includes("/") && canonicalTimeZone(zone) === zone);
    const refusedByPostgres = await refusedOf(candidates);
    expect(refusedByPostgres).toEqual([...POSTGRES_UNKNOWN].sort());
    expect(listed.filter((zone) => refusedByPostgres.includes(zone))).toEqual([]);
    expect([...listed]).toEqual(candidates.filter((zone) => !POSTGRES_UNKNOWN.has(zone)).sort());
    // Each listed zone through a real UPDATE, the trigger's path, in one transaction rolled back.
    await db.query("BEGIN");
    try {
      for (const zone of listed) {
        expect(await changed(db, SET_VALUE, [a.id, TZ, JSON.stringify(zone)]), zone).toBe(1);
      }
    } finally {
      await db.query("ROLLBACK");
    }
    // About 1,250 guard calls (418 zones, three checks each), and each one reads the whole tz database:
    // pg_timezone_names is a function scan, built in full even when EXISTS stops at the first match. In CI
    // the test can pass the suite's 30-second default, hence its own 120 seconds.
  }, 120_000);
});
