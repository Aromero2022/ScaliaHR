import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  LOGIN_POLICY_LOCKOUT_STEPS,
  LOGIN_POLICY_LOCKOUT_THRESHOLD,
  LOGIN_POLICY_MAX_AGE_DAYS,
  LOGIN_POLICY_MIN_LENGTH,
  UpdateLoginPolicy,
} from "@/lib/auth/login-policy-settings";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6b-1, item 4): the contract of tenant_login_policies and
 * account_security_states against the local database: their CHECKs, the date
 * the database sets, RLS, who holds which privilege (in 6b-1 no app role read
 * them: only the hook, as postgres; since 6b-3 prisma_app reads
 * tenant_login_policies and updates five of its columns, and nothing else
 * changed), no DELETE for anyone, the backfill, and session_account_tenant(),
 * the person's tenant through users.auth_uid. Since 6b-3 also: the app's
 * bounds (zod) are the CHECKs' own, prisma_app's UPDATE takes no updated_by
 * but the caller's, and the two counts of the screen keep their contract.
 * Since 6c prisma_app also updates login_identifier, under the same policy,
 * since 6d-1 lockout_threshold and lockout_steps_minutes, and since 6d-2
 * self_service_reset_enabled.
 */

/**
 * D68: the columns of tenant_login_policies prisma_app may update: five since
 * 6b-3 (20261225000200), login_identifier since 6c (20261226000100), the
 * lockout's two since 6d-1 (20261227000300), and self_service_reset_enabled
 * since 6d-2 (20261228000200).
 */
const PRISMA_APP_UPDATES = [
  "lockout_steps_minutes",
  "lockout_threshold",
  "login_identifier",
  "mfa_required_for",
  "password_max_age_days",
  "password_min_length",
  "password_require_symbol",
  "self_service_reset_enabled",
  "updated_by",
];

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const prismaAppUrl = process.env.PRISMA_APP_TEST_DB_URL;
if (!prismaAppUrl) throw new Error("PRISMA_APP_TEST_DB_URL is not set: source scripts/supabase-test-env.sh");
const app = new pg.Client({ connectionString: prismaAppUrl });
await app.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;

const TABLES = ["account_security_states", "tenant_login_policies"] as const;
const ALL_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];

/** Runs `sql` in a transaction that is rolled back; the SQLSTATE it failed with, or null. */
async function attempt(client: pg.Client, sql: string, params: unknown[] = []): Promise<string | null> {
  await client.query("BEGIN");
  try {
    await client.query(sql, params);
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  } finally {
    await client.query("ROLLBACK");
  }
}

beforeAll(async () => {
  tenant = await world.createTenant();
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

describe("tenant_login_policies: the CHECKs", () => {
  const update = (set: string) => attempt(db, `UPDATE public.tenant_login_policies SET ${set} WHERE tenant_id = $1`, [tenant.id]);

  it.each([
    ["password_min_length = 7", "23514"],
    ["password_min_length = 65", "23514"],
    ["password_min_length = 8", null],
    ["password_min_length = 64", null],
    ["password_max_age_days = 29", "23514"],
    ["password_max_age_days = 366", "23514"],
    ["password_max_age_days = 30", null],
    ["password_max_age_days = 365", null],
    ["password_max_age_days = NULL", null],
    ["mfa_required_for = 'all'", "23514"],
    ["mfa_required_for = 'everyone'", null],
    ["login_identifier = 'phone'", "23514"],
    ["login_identifier = 'both'", null],
    ["lockout_threshold = 2", "23514"],
    ["lockout_threshold = 21", "23514"],
    ["lockout_threshold = NULL", null],
    ["lockout_steps_minutes = '{5,1}'", "23514"],
    ["lockout_steps_minutes = '{1,1}'", "23514"],
    ["lockout_steps_minutes = '{}'", "23514"],
    ["lockout_steps_minutes = '{0}'", "23514"],
    ["lockout_steps_minutes = '{61}'", "23514"],
    ["lockout_steps_minutes = '{1,2,3,4,5,6}'", "23514"],
    ["lockout_steps_minutes = '{1,NULL}'", "23514"],
    ["lockout_steps_minutes = '{{1,2},{3,4}}'", "23514"],
    ["lockout_steps_minutes = '{1,2,3,4,60}'", null],
  ])("%s → %s", async (set, expected) => {
    expect(await update(set)).toBe(expected);
  });
});

describe("tenant_login_policies: the app's bounds are the CHECKs' own (6b-3, 6c, 6d-1, 6d-2)", () => {
  const VALID = {
    minLength: 8,
    requireSymbol: false,
    maxAgeDays: null,
    mfaRequiredFor: "admins",
    loginIdentifier: "email",
    lockoutThreshold: 5,
    lockoutStepsMinutes: [1, 5, 15],
    selfServiceResetEnabled: true,
  } as const;
  const update = (set: string) => attempt(db, `UPDATE public.tenant_login_policies SET ${set} WHERE tenant_id = $1`, [tenant.id]);

  it("takes and refuses the same minimum lengths and expiries as the database", async () => {
    expect(LOGIN_POLICY_MIN_LENGTH).toEqual({ min: 8, max: 64 });
    expect(LOGIN_POLICY_MAX_AGE_DAYS).toEqual({ min: 30, max: 365 });
    for (const minLength of [7, 8, 64, 65]) {
      const zod = UpdateLoginPolicy.safeParse({ ...VALID, minLength }).success;
      expect(zod, `zod and the CHECK, password_min_length = ${minLength}`).toBe((await update(`password_min_length = ${minLength}`)) === null);
    }
    for (const maxAgeDays of [29, 30, 365, 366, null]) {
      const zod = UpdateLoginPolicy.safeParse({ ...VALID, maxAgeDays }).success;
      expect(zod, `zod and the CHECK, password_max_age_days = ${maxAgeDays}`).toBe(
        (await update(`password_max_age_days = ${maxAgeDays ?? "NULL"}`)) === null,
      );
    }
  });

  it("takes and refuses the same ways to sign in as the database", async () => {
    for (const loginIdentifier of ["email", "employee_id", "both", "phone", "EMAIL"]) {
      const zod = UpdateLoginPolicy.safeParse({ ...VALID, loginIdentifier }).success;
      expect(zod, `zod and the CHECK, login_identifier = ${loginIdentifier}`).toBe(
        (await update(`login_identifier = '${loginIdentifier}'`)) === null,
      );
    }
    await update("login_identifier = 'email'");
  });

  it("takes and refuses the same lockouts as the database (6d-1)", async () => {
    expect(LOGIN_POLICY_LOCKOUT_THRESHOLD).toEqual({ min: 3, max: 20 });
    expect(LOGIN_POLICY_LOCKOUT_STEPS).toEqual({ minSteps: 1, maxSteps: 5, min: 1, max: 60 });
    for (const lockoutThreshold of [2, 3, 20, 21, null]) {
      const zod = UpdateLoginPolicy.safeParse({ ...VALID, lockoutThreshold }).success;
      expect(zod, `zod and the CHECK, lockout_threshold = ${lockoutThreshold}`).toBe(
        (await update(`lockout_threshold = ${lockoutThreshold ?? "NULL"}`)) === null,
      );
    }
    for (const steps of [[], [0], [1], [60], [61], [5, 5], [5, 1], [1, 2, 3, 4, 60], [1, 2, 3, 4, 5, 6]]) {
      const zod = UpdateLoginPolicy.safeParse({ ...VALID, lockoutStepsMinutes: steps }).success;
      expect(zod, `zod and the CHECK, lockout_steps_minutes = {${steps.join(",")}}`).toBe(
        (await update(`lockout_steps_minutes = '{${steps.join(",")}}'`)) === null,
      );
    }
    await update("lockout_threshold = 5, lockout_steps_minutes = '{1,5,15}'");
  });

  it("takes and refuses the same switch of «¿Olvidaste tu contraseña?» as the database (6d-2): on, off, never NULL", async () => {
    for (const selfServiceResetEnabled of [true, false, null]) {
      const zod = UpdateLoginPolicy.safeParse({ ...VALID, selfServiceResetEnabled }).success;
      expect(zod, `zod and NOT NULL, self_service_reset_enabled = ${selfServiceResetEnabled}`).toBe(
        (await update(`self_service_reset_enabled = ${selfServiceResetEnabled ?? "NULL"}`)) === null,
      );
    }
    expect(await update("self_service_reset_enabled = NULL")).toBe("23502");
  });
});

describe("tenant_login_policies: prisma_app's UPDATE takes the caller as updated_by only (6b-3)", () => {
  it("refuses another person's id in updated_by (WITH CHECK), and takes the caller's", async () => {
    const own = await world.createTenant();
    const editor = await world.addMember(own.id, "employee");
    await world.grantRoleTo(
      own.id,
      await world.createCustomRole(own.id, [["admin_center.access", "view"], ["admin.manage_login_policy", "edit"]], "self"),
      editor.userId,
    );
    // Its own prisma_app connection: once a transaction set the claims, the session keeps them as an empty string,
    // which the shared connection's tests without claims would read.
    const session = new pg.Client({ connectionString: prismaAppUrl });
    await session.connect();
    const as = async (updatedBy: string): Promise<string | number> => {
      await session.query("BEGIN");
      try {
        const claims = JSON.stringify({ sub: editor.authId, tenant_id: own.id, role: "authenticated", aal: "aal2" });
        await session.query("SELECT set_config('request.jwt.claims', $1, true)", [claims]);
        const { rowCount } = await session.query(
          "UPDATE public.tenant_login_policies SET password_min_length = 9, updated_by = $2 WHERE tenant_id = $1",
          [own.id, updatedBy],
        );
        return rowCount ?? 0;
      } catch (error) {
        return (error as { code?: string }).code ?? "unknown";
      } finally {
        await session.query("ROLLBACK");
      }
    };
    try {
      expect(await as(own.admin.userId), "another person of the tenant").toBe("42501");
      expect(await as(editor.userId), "the caller").toBe(1);
    } finally {
      await session.end();
    }
  });
});

describe("tenant_login_policies: policy_started_at is the database's", () => {
  async function inTransaction(steps: string[]): Promise<{ started: string | null; now: string }[]> {
    await db.query("BEGIN");
    try {
      const out: { started: string | null; now: string }[] = [];
      for (const set of steps) {
        const { rows } = await db.query<{ started: string | null; now: string }>(
          `UPDATE public.tenant_login_policies SET ${set} WHERE tenant_id = $1
           RETURNING policy_started_at::text AS started, now()::text AS now`,
          [tenant.id],
        );
        out.push(rows[0]);
      }
      return out;
    } finally {
      await db.query("ROLLBACK");
    }
  }

  it("is now() when expiry turns on, whatever the writer sends, kept while it stays on, and cleared when it turns off", async () => {
    const [on, changed, off, written] = await inTransaction([
      "password_max_age_days = 90, policy_started_at = '2000-01-01'",
      "password_max_age_days = 120, policy_started_at = '2001-01-01'",
      "password_max_age_days = NULL",
      "policy_started_at = '2002-01-01'",
    ]);
    expect(on.started).toBe(on.now);
    expect(changed.started).toBe(on.now);
    expect(off.started).toBeNull();
    expect(written.started).toBeNull();
  });

  it("is set on INSERT with expiry and left out without it", async () => {
    const other = await world.createTenant();
    const insert = (columns: string, values: string) =>
      db.query<{ started: string | null; now: string }>(
        `INSERT INTO public.tenant_login_policies (tenant_id${columns}) VALUES ($1${values})
         RETURNING policy_started_at::text AS started, now()::text AS now`,
        [other.id],
      );
    await db.query("BEGIN");
    try {
      await db.query("DELETE FROM public.tenant_login_policies WHERE tenant_id = $1", [other.id]);
      const { rows: [withExpiry] } = await insert(", password_max_age_days, policy_started_at", ", 90, '2000-01-01'");
      expect(withExpiry.started).toBe(withExpiry.now);
      await db.query("DELETE FROM public.tenant_login_policies WHERE tenant_id = $1", [other.id]);
      const { rows: [without] } = await insert(", policy_started_at", ", '2000-01-01'");
      expect(without.started).toBeNull();
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("account_security_states: its CHECKs and its tenant", () => {
  const insert = (columns: Record<string, unknown>, tenantId = tenant.id, userId = tenant.employee.userId) => {
    const names = Object.keys(columns);
    return attempt(
      db,
      `INSERT INTO public.account_security_states (user_id, tenant_id${names.map((n) => `, ${n}`).join("")})
       VALUES ($1, $2${names.map((_, i) => `, $${i + 3}`).join("")})`,
      [userId, tenantId, ...Object.values(columns)],
    );
  };

  it("needs a reason exactly while a change is required, from the closed list", async () => {
    expect(await insert({ must_change_password: true, must_change_reason: null })).toBe("23514");
    expect(await insert({ must_change_password: false, must_change_reason: "reset" })).toBe("23514");
    expect(await insert({ must_change_password: true, must_change_reason: "other" })).toBe("23514");
    for (const reason of ["reset", "expired", "policy", "requested"]) {
      expect(await insert({ must_change_password: true, must_change_reason: reason }), reason).toBeNull();
    }
    expect(await insert({})).toBeNull();
  });

  it("belongs to the account's own tenant", async () => {
    const other = await world.createTenant();
    expect(await insert({}, other.id)).toBe("23503");
  });

  it("leaves with its tenant, both tables, like the other tenant-scoped rows", async () => {
    const other = await world.createTenant();
    await db.query("BEGIN");
    try {
      await db.query(
        "INSERT INTO public.account_security_states (user_id, tenant_id, password_changed_at) VALUES ($1, $2, now())",
        [other.employee.userId, other.id],
      );
      await db.query("DELETE FROM public.tenants WHERE id = $1", [other.id]);
      const { rows } = await db.query(
        `SELECT (SELECT count(*) FROM public.tenant_login_policies WHERE tenant_id = $1)::int AS policies,
                (SELECT count(*) FROM public.account_security_states WHERE tenant_id = $1)::int AS states`,
        [other.id],
      );
      expect(rows).toEqual([{ policies: 0, states: 0 }]);
    } finally {
      await db.query("ROLLBACK");
    }
  });
});

describe("RLS and privileges", () => {
  it("has ENABLE and FORCE ROW LEVEL SECURITY on both tables", async () => {
    const { rows } = await db.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE oid IN ('public.tenant_login_policies'::regclass, 'public.account_security_states'::regclass) ORDER BY relname`,
    );
    expect(rows).toEqual(TABLES.map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true })));
  });

  it("gives no app role a privilege on either table, by table or by column, but prisma_app's read and the screen's columns of tenant_login_policies (6b-3, 6c, 6d-1, 6d-2); service_role only reads", async () => {
    const roles = ["anon", "authenticated", "prisma_app", "worker_app", "email_enqueuer", "supabase_auth_admin", "authenticator", "service_role"];
    const { rows } = await db.query<{ role: string; table: string; privileges: string[] }>(
      `SELECT r AS role, t AS table,
              ARRAY(SELECT p FROM unnest($3::text[]) p WHERE has_table_privilege(r, ('public.' || t)::regclass, p)) AS privileges
         FROM unnest($1::text[]) r CROSS JOIN unnest($2::text[]) t ORDER BY 1, 2`,
      [roles, TABLES, ALL_PRIVILEGES],
    );
    for (const row of rows) {
      const reads = row.role === "service_role" || (row.role === "prisma_app" && row.table === "tenant_login_policies");
      expect(row.privileges, `${row.role} on ${row.table}`).toEqual(reads ? ["SELECT"] : []);
    }
    // By column: prisma_app's SELECT of every column (its table grant) and UPDATE of exactly PRISMA_APP_UPDATES; nobody else any.
    const { rows: columns } = await db.query<{ grantee: string; table_name: string; column_name: string; privilege_type: string }>(
      `SELECT grantee, table_name, column_name, privilege_type FROM information_schema.column_privileges
        WHERE table_schema = 'public' AND table_name = ANY($1) AND grantee = ANY($2) AND grantee <> 'service_role'
        ORDER BY 1, 2, 4, 3`,
      [TABLES, roles],
    );
    const { rows: all } = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'tenant_login_policies' ORDER BY 1`,
    );
    const grant = (privilege_type: string) => (column_name: string) => ({
      grantee: "prisma_app",
      table_name: "tenant_login_policies",
      column_name,
      privilege_type,
    });
    expect(columns).toEqual([...all.map((c) => c.column_name).map(grant("SELECT")), ...PRISMA_APP_UPDATES.map(grant("UPDATE"))]);
  });

  it("lets nobody delete a row: a RESTRICTIVE policy, and no other policy but prisma_app's SELECT and UPDATE of 6b-3", async () => {
    const { rows } = await db.query(
      `SELECT tablename, policyname, permissive, cmd, roles::text[] AS roles, qual, with_check FROM pg_policies
        WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY tablename, policyname`,
      [TABLES],
    );
    // 6b-3's two: the tenant's row with the key (view or edit); the UPDATE with the key (edit), AAL2 and the caller as
    // updated_by. Their behavior is login-policy-actions.test.ts's; here, that they are the only ones.
    const [select, update] = rows.splice(2, 2);
    expect(select).toMatchObject({ policyname: "tenant_login_policies_select", permissive: "PERMISSIVE", cmd: "SELECT", roles: ["prisma_app"], with_check: null });
    expect(select.qual).toContain("rbp_has_permission('admin.manage_login_policy'::text, 'view'::rbp_action)");
    expect(update).toMatchObject({ policyname: "tenant_login_policies_update", permissive: "PERMISSIVE", cmd: "UPDATE", roles: ["prisma_app"] });
    for (const text of [update.qual, update.with_check]) {
      expect(text).toContain("rbp_has_permission('admin.manage_login_policy'::text, 'edit'::rbp_action)");
      expect(text).toContain("requesting_aal2()");
      expect(text).not.toContain("'view'");
    }
    expect(update.with_check).toContain("updated_by = ( SELECT current_app_user_id()");
    expect(rows).toEqual([
      {
        tablename: "account_security_states",
        policyname: "account_security_states_no_direct_access",
        permissive: "RESTRICTIVE",
        cmd: "ALL",
        roles: ["public"],
        qual: "false",
        with_check: "false",
      },
      {
        tablename: "tenant_login_policies",
        policyname: "tenant_login_policies_no_delete",
        permissive: "RESTRICTIVE",
        cmd: "DELETE",
        roles: ["public"],
        qual: "false",
        with_check: null,
      },
    ]);
  });

  it("refuses the Data API both tables, whatever the token", async () => {
    const admin = world.clientFor(tenant.admin.token);
    const employee = world.clientFor(tenant.employee.token);
    for (const table of TABLES) {
      for (const [who, client] of [["admin", admin], ["employee", employee], ["anon", world.anon]] as const) {
        const { data, error } = await client.from(table).select("*");
        expect(data, `${who} on ${table}`).toBeNull();
        expect(error?.code, `${who} on ${table}`).toBe("42501");
      }
    }
  });

  it("lets prisma_app neither read nor write account_security_states, nor insert, delete or update another column of tenant_login_policies", async () => {
    expect(await attempt(app, "SELECT 1 FROM public.account_security_states")).toBe("42501");
    expect(await attempt(app, "INSERT INTO public.tenant_login_policies (tenant_id) VALUES ($1)", [tenant.id])).toBe("42501");
    expect(await attempt(app, "DELETE FROM public.tenant_login_policies")).toBe("42501");
    // login_identifier left this list in 6c, lockout_threshold in 6d-1 and self_service_reset_enabled in 6d-2: prisma_app
    // updates them, and only the UPDATE policy decides which row (next test).
    for (const column of ["policy_started_at", "updated_at", "tenant_id"]) {
      const value = { policy_started_at: "now()", updated_at: "now()", tenant_id: "tenant_id" }[column];
      expect(await attempt(app, `UPDATE public.tenant_login_policies SET ${column} = ${value}`), column).toBe("42501");
    }
  });

  it("shows prisma_app no row, and lets it update none, without the claims of a session that holds the key", async () => {
    await app.query("BEGIN");
    try {
      expect((await app.query("SELECT tenant_id FROM public.tenant_login_policies")).rows).toEqual([]);
      expect((await app.query("UPDATE public.tenant_login_policies SET password_min_length = 12")).rowCount).toBe(0);
      expect((await app.query("UPDATE public.tenant_login_policies SET login_identifier = 'both'")).rowCount).toBe(0);
      expect((await app.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = false")).rowCount).toBe(0);
    } finally {
      await app.query("ROLLBACK");
    }
  });
});

describe("the backfill and the seed", () => {
  it("gives every tenant its row", async () => {
    const { rows } = await db.query(
      "SELECT t.id FROM public.tenants t WHERE NOT EXISTS (SELECT 1 FROM public.tenant_login_policies p WHERE p.tenant_id = t.id)",
    );
    expect(rows).toEqual([]);
  });

  it("keeps today's behavior in the demo tenant: length 8, no symbol, no expiry, MFA for administrators, email, self-service", async () => {
    const { rows } = await db.query(
      `SELECT password_min_length, password_require_symbol, password_max_age_days, policy_started_at, mfa_required_for,
              login_identifier, lockout_threshold, lockout_steps_minutes, self_service_reset_enabled
         FROM public.tenant_login_policies WHERE tenant_id = 'a0000000-0000-0000-0000-000000000001'`,
    );
    expect(rows).toEqual([
      {
        password_min_length: 8,
        password_require_symbol: false,
        password_max_age_days: null,
        policy_started_at: null,
        mfa_required_for: "admins",
        login_identifier: "email",
        lockout_threshold: 5,
        lockout_steps_minutes: [1, 5, 15],
        self_service_reset_enabled: true,
      },
    ]);
  });
});

describe("session_account_tenant(): the person's tenant through users.auth_uid", () => {
  /** What prisma_app gets for the claims the server sets from a verified token. */
  async function lookup(claims: Record<string, unknown> | null) {
    await app.query("BEGIN");
    try {
      if (claims) await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
      const { rows } = await app.query(
        "SELECT tenant_id::text, user_id::text, tenant_suspended FROM public.session_account_tenant()",
      );
      return rows;
    } finally {
      await app.query("ROLLBACK");
    }
  }

  it("answers the account of sub, with its tenant, whatever tenant_id the claims carry", async () => {
    const expected = [{ tenant_id: tenant.id, user_id: tenant.admin.userId, tenant_suspended: false }];
    expect(await lookup({ sub: tenant.admin.authId, role: "authenticated" })).toEqual(expected);
    expect(await lookup({ sub: tenant.admin.authId, tenant_id: "", role: "authenticated" })).toEqual(expected);
  });

  it("answers nothing without claims, for an account without a person, or for an inactive or terminated person", async () => {
    expect(await lookup(null)).toEqual([]);
    const { authId } = await world.createAuthUser();
    expect(await lookup({ sub: authId })).toEqual([]);
    const member = await world.addMember(tenant.id, "employee");
    for (const status of ["INACTIVE", "TERMINATED"]) {
      await db.query("UPDATE public.users SET status = $1 WHERE id = $2", [status, member.userId]);
      expect(await lookup({ sub: member.authId }), status).toEqual([]);
    }
    await db.query("UPDATE public.users SET status = 'ACTIVE' WHERE id = $1", [member.userId]);
    await db.query("UPDATE public.user_tenant_memberships SET is_active = false WHERE user_id = $1", [member.authId]);
    expect(await lookup({ sub: member.authId })).toEqual([]);
  });

  it("says when the tenant is suspended", async () => {
    const other = await world.createTenant();
    await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [other.id]);
    expect(await lookup({ sub: other.employee.authId })).toEqual([
      { tenant_id: other.id, user_id: other.employee.userId, tenant_suspended: true },
    ]);
  });

  it("is executable by prisma_app only, SECURITY DEFINER with an empty search_path", async () => {
    const { rows } = await db.query<{ role: string; can: boolean }>(
      `SELECT r AS role, has_function_privilege(r, 'public.session_account_tenant()', 'EXECUTE') AS can
         FROM unnest(ARRAY['anon','authenticated','service_role','prisma_app','worker_app','email_enqueuer','supabase_auth_admin']) r
        ORDER BY 1`,
    );
    expect(rows.filter((r) => r.can).map((r) => r.role)).toEqual(["prisma_app"]);
    const { rows: fn } = await db.query(
      "SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = 'public.session_account_tenant()'::regprocedure",
    );
    expect(fn).toEqual([{ definer: true, config: ['search_path=""'] }]);
  });

  it("keeps the two counts of the screen (6b-3) SECURITY DEFINER, owned by postgres, STABLE, with an empty search_path and run by prisma_app only", async () => {
    const counts = ["public.login_policy_accounts_without_mfa()", "public.login_policy_password_change_reach()"];
    const { rows } = await db.query(
      `SELECT p.oid::regprocedure::text AS fn, p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner, p.provolatile AS volatility,
              p.prorettype::regtype::text AS returns, p.proconfig AS config,
              ARRAY(SELECT r FROM unnest(ARRAY['anon','authenticated','service_role','prisma_app','worker_app','email_enqueuer','supabase_auth_admin']) r
                     WHERE has_function_privilege(r, p.oid, 'EXECUTE') ORDER BY 1) AS executors
         FROM pg_proc p WHERE p.oid::regprocedure::text = ANY($1) ORDER BY 1`,
      [counts.map((c) => c.replace("public.", ""))],
    );
    expect(rows).toEqual(
      counts.map((c) => ({
        fn: c.replace("public.", ""),
        definer: true,
        owner: "postgres",
        volatility: "s",
        returns: "integer",
        config: ['search_path=""'],
        executors: ["prisma_app"],
      })),
    );
  });

  it("lets prisma_app alone run the lockout steps check, as its UPDATE of the row needs", async () => {
    const { rows } = await db.query<{ role: string; can: boolean }>(
      `SELECT r AS role, has_function_privilege(r, 'public.login_policy_lockout_steps_valid(smallint[])', 'EXECUTE') AS can
         FROM unnest(ARRAY['anon','authenticated','service_role','prisma_app','worker_app','email_enqueuer','supabase_auth_admin']) r
        ORDER BY 1`,
    );
    expect(rows.filter((r) => r.can).map((r) => r.role)).toEqual(["prisma_app"]);
    const { rows: checked } = await app.query<{ ok: boolean; bad: boolean }>(
      "SELECT public.login_policy_lockout_steps_valid('{1,5,15}') AS ok, public.login_policy_lockout_steps_valid('{5,1}') AS bad",
    );
    expect(checked).toEqual([{ ok: true, bad: false }]);
  });

  it("leaves the trigger functions to no app role", async () => {
    const { rows } = await db.query<{ fn: string; role: string }>(
      `SELECT f AS fn, r AS role FROM unnest(ARRAY[
          'public.tenant_login_policies_started_at()',
          'public.record_password_change()']) f
        CROSS JOIN unnest(ARRAY['anon','authenticated','service_role','prisma_app','worker_app','email_enqueuer']) r
        WHERE has_function_privilege(r, f, 'EXECUTE')`,
    );
    expect(rows).toEqual([]);
  });
});
