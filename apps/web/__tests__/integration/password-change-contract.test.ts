import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6b-2, item 4, decisions 7 and 8) against the local database:
 * the four functions of 20261224000100.
 * - tenant_login_policy(): the policy a password must meet. Always one row of
 *   the same shape; the platform's floor (8, no symbol) for an unknown,
 *   suspended or absent tenant.
 * - account_require_password_change('policy') and
 *   account_password_change_recorded(): the session's own account only, never a
 *   pending reason overwritten, nothing for a suspended tenant.
 * - request_password_change_all(): only with PR 6b-3's key at edit (view only
 *   is refused); the caller's tenant only, never the caller.
 *
 * The functions are SECURITY DEFINER, owned by postgres: each call runs as
 * postgres (the local postgres role may not SET ROLE prisma_app) with the claims
 * the server sets from a verified token, in a transaction that is rolled back,
 * which is what prisma_app's call runs as. The last block shows prisma_app,
 * on its own connection, runs them and nobody else may.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const prismaAppUrl = process.env.PRISMA_APP_TEST_DB_URL;
if (!prismaAppUrl) throw new Error("PRISMA_APP_TEST_DB_URL is not set: source scripts/supabase-test-env.sh");
const app = new pg.Client({ connectionString: prismaAppUrl });
await app.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;
let other: TestTenant;

type Setup = [string, unknown[]][];
type Claims = Record<string, unknown> | null;

/** What `sql` answers with these claims, after `setup`; the state rows after it, and the SQLSTATE if it failed. */
async function asApp<T extends pg.QueryResultRow>(
  claims: Claims,
  sql: string,
  params: unknown[] = [],
  setup: Setup = [],
): Promise<{ rows: T[]; error: string | null; states: StateRow[] }> {
  await db.query("BEGIN");
  try {
    for (const [s, p] of setup) await db.query(s, p);
    if (claims) await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    let rows: T[] = [];
    let error: string | null = null;
    await db.query("SAVEPOINT call");
    try {
      rows = (await db.query<T>(sql, params)).rows;
    } catch (e) {
      error = (e as { code?: string }).code ?? "unknown";
      await db.query("ROLLBACK TO SAVEPOINT call");
    }
    const states = (
      await db.query<StateRow>(
        `SELECT user_id::text, tenant_id::text, must_change_password, must_change_reason,
                password_changed_at IS NOT NULL AS changed, password_changed_at >= now() AS changed_now,
                temporary_password_expires_at IS NOT NULL AS temporary, reset_link_sent_at IS NOT NULL AS link_sent
           FROM public.account_security_states WHERE tenant_id = ANY($1::uuid[]) ORDER BY user_id`,
        [[tenant.id, other.id]],
      )
    ).rows;
    return { rows, error, states };
  } finally {
    await db.query("ROLLBACK");
  }
}

type StateRow = {
  user_id: string;
  tenant_id: string;
  must_change_password: boolean;
  must_change_reason: string | null;
  changed: boolean;
  changed_now: boolean | null;
  temporary: boolean;
  link_sent: boolean;
};

const state = (userId: string, tenantId: string, columns: Record<string, unknown>): [string, unknown[]] => {
  const names = Object.keys(columns);
  return [
    `INSERT INTO public.account_security_states (user_id, tenant_id, ${names.join(", ")})
     VALUES ($1, $2, ${names.map((_, i) => `$${i + 3}`).join(", ")})`,
    [userId, tenantId, ...Object.values(columns)],
  ];
};

const suspend = (tenantId: string): [string, unknown[]] => ["UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [tenantId]];
const strictPolicy = (tenantId: string): [string, unknown[]] => [
  "UPDATE public.tenant_login_policies SET password_min_length = 12, password_require_symbol = true WHERE tenant_id = $1",
  [tenantId],
];

const FLOOR = [{ min_length: 8, require_symbol: false }];
const STRICT = [{ min_length: 12, require_symbol: true }];

beforeAll(async () => {
  tenant = await world.createTenant();
  other = await world.createTenant();
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

describe("tenant_login_policy(): the policy a password must meet (decision 7)", () => {
  const read = (claims: Claims, slug: string | null, setup: Setup = []) =>
    asApp<{ min_length: number; require_symbol: boolean }>(claims, "SELECT * FROM public.tenant_login_policy($1)", [slug], setup);

  it("answers the session's own tenant, through users.auth_uid, whatever tenant_id the claims carry", async () => {
    expect((await read({ sub: tenant.employee.authId }, null)).rows).toEqual(FLOOR);
    expect((await read({ sub: tenant.employee.authId }, null, [strictPolicy(tenant.id)])).rows).toEqual(STRICT);
    expect((await read({ sub: tenant.employee.authId, tenant_id: other.id }, null, [strictPolicy(tenant.id)])).rows).toEqual(STRICT);
    expect((await read({ sub: other.employee.authId, tenant_id: tenant.id }, null, [strictPolicy(tenant.id)])).rows).toEqual(FLOOR);
  });

  it("answers the tenant of a slug (the request's host or company code), not the session's", async () => {
    expect((await read(null, tenant.slug, [strictPolicy(tenant.id)])).rows).toEqual(STRICT);
    expect((await read({ sub: other.employee.authId }, tenant.slug, [strictPolicy(tenant.id)])).rows).toEqual(STRICT);
    expect((await read({ sub: tenant.employee.authId }, other.slug, [strictPolicy(tenant.id)])).rows).toEqual(FLOOR);
  });

  it("answers the same shape with the platform's floor for an unknown, empty, suspended or absent tenant", async () => {
    const setup = [strictPolicy(tenant.id), suspend(tenant.id)];
    expect((await read(null, "no-such-tenant", setup)).rows).toEqual(FLOOR);
    expect((await read(null, "", setup)).rows).toEqual(FLOOR);
    expect((await read(null, tenant.slug, setup)).rows).toEqual(FLOOR);
    expect((await read({ sub: tenant.employee.authId }, null, setup)).rows).toEqual(FLOOR);
    expect((await read(null, null, setup)).rows).toEqual(FLOOR);
    const { authId } = await world.createAuthUser();
    expect((await read({ sub: authId }, null, setup)).rows).toEqual(FLOOR);
    // A tenant without its policy row (the hook fails closed on MFA; a password gets the floor).
    const noRow: Setup = [["DELETE FROM public.tenant_login_policies WHERE tenant_id = $1", [other.id]]];
    expect((await read(null, other.slug, noRow)).rows).toEqual(FLOOR);
  });

  it("never reads the old key security.password_policy of system_configurations", async () => {
    const { rows } = await db.query<{ src: string }>("SELECT prosrc AS src FROM pg_proc WHERE oid = 'public.tenant_login_policy(text)'::regprocedure");
    expect(rows[0].src).not.toMatch(/system_configurations|password_policy'/);
  });
});

describe("account_require_password_change(): decision 8 marks the session's own account", () => {
  const mark = (claims: Claims, reason: string | null, setup: Setup = []) =>
    asApp<{ marked: boolean }>(claims, "SELECT public.account_require_password_change($1) AS marked", [reason], setup);

  it("marks the session's account with the reason policy, and only it", async () => {
    const r = await mark({ sub: tenant.employee.authId, tenant_id: other.id }, "policy");
    expect(r.rows).toEqual([{ marked: true }]);
    expect(r.states).toEqual([
      expect.objectContaining({ user_id: tenant.employee.userId, tenant_id: tenant.id, must_change_password: true, must_change_reason: "policy" }),
    ]);
  });

  it.each(["requested", "reset", "expired", "anything", null])("refuses the reason %s (22023)", async (reason) => {
    const r = await mark({ sub: tenant.employee.authId }, reason);
    expect(r.error).toBe("22023");
    expect(r.states).toEqual([]);
  });

  it("never overwrites a pending reason, and keeps the other columns", async () => {
    const pending = state(tenant.employee.userId, tenant.id, {
      must_change_password: true,
      must_change_reason: "reset",
      temporary_password_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const r = await mark({ sub: tenant.employee.authId }, "policy", [pending]);
    expect(r.rows).toEqual([{ marked: true }]);
    expect(r.states).toEqual([expect.objectContaining({ must_change_reason: "reset", temporary: true })]);

    const changed = state(tenant.employee.userId, tenant.id, { password_changed_at: "2026-01-01T00:00:00Z", reset_link_sent_at: "2026-01-02T00:00:00Z" });
    const again = await mark({ sub: tenant.employee.authId }, "policy", [changed]);
    expect(again.states).toEqual([expect.objectContaining({ must_change_password: true, must_change_reason: "policy", changed: true, link_sent: true })]);
  });

  it("does nothing without a session account or for a suspended tenant", async () => {
    expect(await mark(null, "policy")).toMatchObject({ rows: [{ marked: false }], states: [] });
    const { authId } = await world.createAuthUser();
    expect(await mark({ sub: authId }, "policy")).toMatchObject({ rows: [{ marked: false }], states: [] });
    expect(await mark({ sub: tenant.employee.authId }, "policy", [suspend(tenant.id)])).toMatchObject({ rows: [{ marked: false }], states: [] });
  });
});

describe("account_password_change_recorded(): the change is recorded and the required change cleared", () => {
  const recorded = (claims: Claims, setup: Setup = []) =>
    asApp<{ recorded: boolean }>(claims, "SELECT recorded FROM public.account_password_change_recorded(NULL, NULL)", [], setup);

  it.each(["policy", "requested", "reset"])("clears a pending change (reason %s) and records the instant", async (reason) => {
    const pending = state(tenant.manager.userId, tenant.id, {
      must_change_password: true,
      must_change_reason: reason,
      password_changed_at: "2026-01-01T00:00:00Z",
      reset_link_sent_at: "2026-01-02T00:00:00Z",
    });
    // D68 (PR 6e-1): after HR's 'reset' the function also writes PASSWORD_CHANGED_AFTER_RESET through
    // write_audit_log(), which takes the tenant from the claims: the app's inAccountScope() sets the account's own.
    const claimsTenant = reason === "reset" ? tenant.id : other.id;
    const r = await recorded({ sub: tenant.manager.authId, tenant_id: claimsTenant }, [pending]);
    expect(r.rows).toEqual([{ recorded: true }]);
    // The 6d/6e columns stay: only the app's flows for them clear them.
    expect(r.states).toEqual([
      expect.objectContaining({ user_id: tenant.manager.userId, must_change_password: false, must_change_reason: null, changed_now: true, link_sent: true }),
    ]);
  });

  it("refuses HR's 'reset' under another tenant's claims (42501) and leaves the pending change as it was", async () => {
    const pending = state(tenant.manager.userId, tenant.id, { must_change_password: true, must_change_reason: "reset" });
    const r = await recorded({ sub: tenant.manager.authId, tenant_id: other.id }, [pending]);
    expect(r).toMatchObject({ rows: [], error: "42501" });
    expect(r.states).toEqual([
      expect.objectContaining({ user_id: tenant.manager.userId, must_change_password: true, must_change_reason: "reset", changed: false }),
    ]);
  });

  it("creates the row for an account without one", async () => {
    const r = await recorded({ sub: tenant.manager.authId });
    expect(r.states).toEqual([
      expect.objectContaining({ user_id: tenant.manager.userId, tenant_id: tenant.id, must_change_password: false, changed_now: true }),
    ]);
  });

  it("does nothing without a session account or for a suspended tenant", async () => {
    expect(await recorded(null)).toMatchObject({ rows: [{ recorded: false }], states: [] });
    expect(await recorded({ sub: tenant.manager.authId }, [suspend(tenant.id)])).toMatchObject({ rows: [{ recorded: false }], states: [] });
  });
});

describe("request_password_change_all(): only with PR 6b-3's key at edit", () => {
  const call = (claims: Claims, setup: Setup = []) =>
    asApp<{ marked: number }>(claims, "SELECT public.request_password_change_all() AS marked", [], setup);
  const owner = () => ({ sub: tenant.admin.authId, tenant_id: tenant.id, aal: "aal2" });
  /** PR 6b-3's key, given to the tenant's admin role at `action`, for this call only. */
  const withKey = (action: "view" | "edit" = "edit"): Setup => [
    [
      `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin.manage_login_policy', $3)`,
      [tenant.id, tenant.adminRoleId, action],
    ],
  ];

  it("refuses without the key, and with the key at view only", async () => {
    const { rows } = await db.query(
      "SELECT 1 FROM public.role_permissions WHERE role_id = $1 AND permission_key = 'admin.manage_login_policy'",
      [tenant.adminRoleId],
    );
    expect(rows).toEqual([]);
    expect(await call(owner())).toMatchObject({ error: "42501", states: [] });
    expect(await call(owner(), withKey("view"))).toMatchObject({ error: "42501", states: [] });
  });

  it("with the key, marks every active account of the caller's tenant except the caller, never overwriting a pending reason", async () => {
    const { employee, manager, admin } = tenant;
    const setup = [...withKey(), state(manager.userId, tenant.id, { must_change_password: true, must_change_reason: "reset" })];
    const r = await call(owner(), setup);
    expect(r.error).toBeNull();
    // The employee is marked; the manager keeps 'reset' (not counted); the caller and the other tenant are untouched.
    expect(r.rows).toEqual([{ marked: 1 }]);
    expect(r.states.map((s) => [s.user_id, s.must_change_reason])).toEqual(
      [
        [employee.userId, "requested"],
        [manager.userId, "reset"],
      ].sort((a, b) => a[0]!.localeCompare(b[0]!)),
    );
    expect(r.states.some((s) => s.user_id === admin.userId)).toBe(false);
  });

  it("with the key, skips accounts that are not active", async () => {
    const setup: Setup = [
      ...withKey(),
      ["UPDATE public.users SET status = 'TERMINATED' WHERE id = $1", [tenant.employee.userId]],
      ["UPDATE public.user_tenant_memberships SET is_active = false WHERE user_id = $1", [tenant.manager.authId]],
    ];
    expect(await call(owner(), setup)).toMatchObject({ rows: [{ marked: 0 }], states: [] });
  });

  it("with the key, marks nothing for a suspended tenant (read live, not from the claims)", async () => {
    const setup: Setup = [...withKey(), ["UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [tenant.id]]];
    expect(await call(owner(), setup)).toMatchObject({ error: null, rows: [{ marked: 0 }], states: [] });
  });

  it("with the key, still refuses at AAL1, without the tenant claim, and to a person without the key", async () => {
    expect(await call({ ...owner(), aal: "aal1" }, withKey())).toMatchObject({ error: "42501", states: [] });
    expect(await call({ ...owner(), tenant_id: "" }, withKey())).toMatchObject({ error: "42501", states: [] });
    expect(await call({ sub: tenant.admin.authId, tenant_id: other.id, aal: "aal2" }, withKey())).toMatchObject({ error: "42501", states: [] });
    expect(await call({ sub: tenant.employee.authId, tenant_id: tenant.id, aal: "aal2" }, withKey())).toMatchObject({ error: "42501", states: [] });
  });
});

describe("who may run them (D42's pattern, CLAUDE.md)", () => {
  const FUNCTIONS = [
    "public.tenant_login_policy(text)",
    "public.account_require_password_change(text)",
    "public.account_password_change_recorded(inet, text)",
    "public.request_password_change_all()",
  ];

  it.each(FUNCTIONS)("%s: EXECUTE for prisma_app only, SECURITY DEFINER with an empty search_path, owned by postgres", async (fn) => {
    const { rows } = await db.query<{ role: string; can: boolean }>(
      `SELECT r AS role, has_function_privilege(r, $1, 'EXECUTE') AS can
         FROM unnest(ARRAY['anon','authenticated','service_role','prisma_app','worker_app','email_enqueuer','supabase_auth_admin']) r
        ORDER BY 1`,
      [fn],
    );
    expect(rows.filter((r) => r.can).map((r) => r.role)).toEqual(["prisma_app"]);
    const { rows: def } = await db.query(
      "SELECT pg_get_userbyid(proowner) AS owner, prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure",
      [fn],
    );
    expect(def).toEqual([{ owner: "postgres", definer: true, config: ['search_path=""'] }]);
  });

  it("prisma_app runs them on its own connection, with the claims the server sets", async () => {
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: tenant.employee.authId })]);
      expect((await app.query("SELECT * FROM public.tenant_login_policy(NULL)")).rows).toEqual(FLOOR);
      expect((await app.query("SELECT * FROM public.tenant_login_policy($1)", [tenant.slug])).rows).toEqual(FLOOR);
      expect((await app.query("SELECT public.account_require_password_change('policy') AS r")).rows).toEqual([{ r: true }]);
      expect((await app.query("SELECT recorded AS r FROM public.account_password_change_recorded(NULL, NULL)")).rows).toEqual([{ r: true }]);
      await expect(app.query("SELECT public.request_password_change_all()")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.query("ROLLBACK");
    }
    // Nor does prisma_app read the table those calls wrote.
    await expect(app.query("SELECT 1 FROM public.account_security_states LIMIT 1")).rejects.toMatchObject({ code: "42501" });
  });

  it("gives no app role a privilege on account_security_states, and on tenant_login_policies only PR 6b-3's to prisma_app", async () => {
    const { rows } = await db.query(
      `SELECT DISTINCT grantee, table_name, privilege_type FROM information_schema.column_privileges
        WHERE table_schema = 'public' AND table_name IN ('account_security_states', 'tenant_login_policies')
          AND grantee IN ('anon', 'authenticated', 'prisma_app', 'worker_app', 'email_enqueuer', 'supabase_auth_admin')
        ORDER BY 1, 2, 3`,
    );
    // PR 6b-3's screen reads the row and changes five columns of it (login-policy-contract.test.ts pins which).
    expect(rows).toEqual([
      { grantee: "prisma_app", table_name: "tenant_login_policies", privilege_type: "SELECT" },
      { grantee: "prisma_app", table_name: "tenant_login_policies", privilege_type: "UPDATE" },
    ]);
  });
});
