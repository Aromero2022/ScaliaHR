import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6b-1, items 4 and 5, decision 17): what custom_access_token_hook
 * writes and refuses, with the event Auth sends (checked against the local Auth,
 * GoTrue v2.199.0): claims.aal, claims.amr[] (method and instant of the sign-in
 * that began the session) and authentication_method (password, token_refresh,
 * totp, recovery…).
 *
 * The columns of rules 1 to 3 are set from the database: their writers come in
 * PR 6d and 6e. Most calls run as postgres in a transaction that is rolled back
 * (the local postgres role may not SET ROLE supabase_auth_admin); the last block
 * calls the hook as supabase_auth_admin on its own connection, as Auth does.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;

// timestamp is unknown so a test can send what the hook must survive (not a number).
type Amr = { method: string; timestamp?: unknown };
type Event = { aal?: "aal1" | "aal2"; method?: string; amr?: Amr[] };
type Setup = [string, unknown[]][];
type HookResult = { claims?: Record<string, unknown>; error?: { http_code: number; message: string } };

const now = () => Math.floor(Date.now() / 1000);

/** JSON text in which a string "raw:<number>" becomes that bare number, for values JavaScript cannot hold (1e400). */
const jsonWithRaw = (value: unknown) => JSON.stringify(value).replace(/"raw:([-+.\de]+)"/g, "$1");

/** The hook's answer for one token request, with the rows of `setup` in place for that call only. */
async function hook(authId: string, event: Event = {}, setup: Setup = []): Promise<HookResult> {
  const method = event.method ?? "password";
  const payload = {
    user_id: authId,
    authentication_method: method,
    claims: { sub: authId, aal: event.aal ?? "aal1", amr: event.amr ?? [{ method, timestamp: now() }] },
  };
  await db.query("BEGIN");
  try {
    for (const [sql, params] of setup) await db.query(sql, params);
    const { rows } = await db.query<{ r: HookResult }>("SELECT public.custom_access_token_hook($1::jsonb) AS r", [jsonWithRaw(payload)]);
    return rows[0].r;
  } finally {
    await db.query("ROLLBACK");
  }
}

const policy = (tenantId: string, set: string): [string, unknown[]] => [
  `UPDATE public.tenant_login_policies SET ${set} WHERE tenant_id = $1`,
  [tenantId],
];

const state = (userId: string, tenantId: string, columns: Record<string, unknown>): [string, unknown[]] => {
  const names = Object.keys(columns);
  return [
    `INSERT INTO public.account_security_states (user_id, tenant_id, ${names.join(", ")})
     VALUES ($1, $2, ${names.map((_, i) => `$${i + 3}`).join(", ")})`,
    [userId, tenantId, ...Object.values(columns)],
  ];
};

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const minutesAhead = (m: number) => new Date(Date.now() + m * 60_000).toISOString();

beforeAll(async () => {
  tenant = await world.createTenant();
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
  }
});

describe("mfa_all and the tenant at AAL1 (item 5)", () => {
  it("writes mfa_all false under «admins» and keeps an employee's tenant at AAL1", async () => {
    const { claims } = await hook(tenant.employee.authId);
    expect(claims).toMatchObject({ tenant_id: tenant.id, app_role: "employee", rbp_admin: false, mfa_all: false });
  });

  it("under «everyone» writes mfa_all and no tenant in an employee's AAL1 token, and the tenant at AAL2", async () => {
    const everyone = [policy(tenant.id, "mfa_required_for = 'everyone'")];
    expect((await hook(tenant.employee.authId, {}, everyone)).claims).toMatchObject({
      tenant_id: "",
      app_role: "employee",
      mfa_all: true,
    });
    expect((await hook(tenant.manager.authId, { method: "token_refresh" }, everyone)).claims).toMatchObject({ tenant_id: "", mfa_all: true });
    expect((await hook(tenant.employee.authId, { aal: "aal2", method: "totp" }, everyone)).claims).toMatchObject({
      tenant_id: tenant.id,
      mfa_all: true,
    });
  });

  it("fails closed without the tenant's policy row: MFA for everyone", async () => {
    const noRow = [[`DELETE FROM public.tenant_login_policies WHERE tenant_id = $1`, [tenant.id]] as [string, unknown[]]];
    expect((await hook(tenant.employee.authId, {}, noRow)).claims).toMatchObject({ tenant_id: "", mfa_all: true });
    expect((await hook(tenant.employee.authId, { aal: "aal2" }, noRow)).claims).toMatchObject({ tenant_id: tenant.id, mfa_all: true });
  });

  it("gives a person without a tenant no tenant and no MFA claim, as before", async () => {
    const { authId } = await world.createAuthUser();
    expect((await hook(authId)).claims).toMatchObject({ tenant_id: "", app_role: "employee", rbp_admin: false, mfa_all: false });
  });
});

describe("administrators at AAL1 (decision 17)", () => {
  it.each(["admins", "everyone"])("writes no tenant_id in an administrator's AAL1 token under «%s»", async (value) => {
    const setup = [policy(tenant.id, `mfa_required_for = '${value}'`)];
    for (const method of ["password", "token_refresh"]) {
      expect((await hook(tenant.admin.authId, { method }, setup)).claims).toMatchObject({
        tenant_id: "",
        app_role: "employee",
        rbp_admin: true,
      });
    }
  });

  it("writes the tenant and the role in the administrator's AAL2 token", async () => {
    expect((await hook(tenant.admin.authId, { aal: "aal2", method: "totp" })).claims).toMatchObject({
      tenant_id: tenant.id,
      app_role: "owner",
      rbp_admin: true,
      mfa_all: false,
    });
  });
});

describe("item 4's refusals", () => {
  const refused = (r: HookResult) => {
    expect(r.claims).toBeUndefined();
    expect(r.error?.http_code).toBe(403);
    return r.error!.message;
  };

  it("rule 1: refuses a recovery token when self-service is off, unless HR started a recovery that has not run out", async () => {
    const off = policy(tenant.id, "self_service_reset_enabled = false");
    const { employee } = tenant;
    expect(refused(await hook(employee.authId, { method: "recovery" }, [off]))).toMatch(/recovery is not available/);
    expect(
      refused(await hook(employee.authId, { method: "recovery" }, [off, state(employee.userId, tenant.id, { hr_recovery_pending_until: minutesAgo(1) })])),
    ).toMatch(/recovery is not available/);
    expect(
      (await hook(employee.authId, { method: "recovery" }, [off, state(employee.userId, tenant.id, { hr_recovery_pending_until: minutesAhead(30) })])).claims,
    ).toMatchObject({ tenant_id: tenant.id });
    // On (today's default), and a password token with it off: issued.
    expect((await hook(employee.authId, { method: "recovery" })).claims).toMatchObject({ tenant_id: tenant.id });
    expect((await hook(employee.authId, {}, [off])).claims).toMatchObject({ tenant_id: tenant.id });
  });

  it("rule 2: an expired temporary password stops password tokens and the rest of a session that began with one", async () => {
    const { employee } = tenant;
    const expired = state(employee.userId, tenant.id, {
      temporary_password_expires_at: minutesAgo(5),
      must_change_password: true,
      must_change_reason: "reset",
    });
    const began = now() - 600;
    expect(refused(await hook(employee.authId, {}, [expired]))).toMatch(/temporary password has expired/);
    expect(
      refused(await hook(employee.authId, { method: "token_refresh", amr: [{ method: "password", timestamp: began }] }, [expired])),
    ).toMatch(/temporary password has expired/);
    // A recovery token, and a session that began with one, pass.
    expect((await hook(employee.authId, { method: "recovery" }, [expired])).claims).toMatchObject({ tenant_id: tenant.id });
    expect(
      (await hook(employee.authId, { method: "token_refresh", amr: [{ method: "recovery", timestamp: began }] }, [expired])).claims,
    ).toMatchObject({ tenant_id: tenant.id });
  });

  it("rule 2: not before it expires, nor once the change is no longer pending or is pending for another reason", async () => {
    const { employee } = tenant;
    const cases = [
      { temporary_password_expires_at: minutesAhead(60), must_change_password: true, must_change_reason: "reset" },
      { temporary_password_expires_at: minutesAgo(5), must_change_password: false, must_change_reason: null },
      { temporary_password_expires_at: minutesAgo(5), must_change_password: true, must_change_reason: "policy" },
    ];
    for (const columns of cases) {
      expect((await hook(employee.authId, {}, [state(employee.userId, tenant.id, columns)])).claims, JSON.stringify(columns)).toMatchObject({
        tenant_id: tenant.id,
      });
    }
  });

  it("rule 3: after HR sent a recovery link, password tokens and sessions that began before it stop", async () => {
    const { manager } = tenant;
    const sent = state(manager.userId, tenant.id, { reset_link_sent_at: minutesAgo(10) });
    expect(refused(await hook(manager.authId, {}, [sent]))).toMatch(/Use the recovery link/);
    expect(
      refused(await hook(manager.authId, { method: "token_refresh", amr: [{ method: "password", timestamp: now() - 3600 }] }, [sent])),
    ).toMatch(/Use the recovery link/);
    // A totp step of that older session is refused too: it is the same session.
    expect(
      refused(
        await hook(manager.authId, { aal: "aal2", method: "totp", amr: [{ method: "totp", timestamp: now() }, { method: "password", timestamp: now() - 3600 }] }, [sent]),
      ),
    ).toMatch(/Use the recovery link/);
    // The recovery itself, and a session that began after the link (with the recovery), pass.
    expect((await hook(manager.authId, { method: "recovery" }, [sent])).claims).toMatchObject({ tenant_id: tenant.id });
    expect(
      (await hook(manager.authId, { method: "token_refresh", amr: [{ method: "recovery", timestamp: now() - 60 }] }, [sent])).claims,
    ).toMatchObject({ tenant_id: tenant.id });
  });

  it("rule 3: an amr without a timestamp counts as a session that began before any instant (never fails open)", async () => {
    const { manager } = tenant;
    const sent = state(manager.userId, tenant.id, { reset_link_sent_at: minutesAgo(10) });
    expect(refused(await hook(manager.authId, { method: "token_refresh", amr: [{ method: "password" }] }, [sent]))).toMatch(/Use the recovery link/);
    expect(refused(await hook(manager.authId, { method: "token_refresh", amr: [] }, [sent]))).toMatch(/Use the recovery link/);
  });

  it("an amr timestamp that does not count neither breaks the hook nor opens a rule: a password sign-in before any instant", async () => {
    const { employee, manager } = tenant;
    const sent = state(manager.userId, tenant.id, { reset_link_sent_at: minutesAgo(10) });
    // Not a number; out of float range; negative; far in the future (it would look newer than the link).
    const odd = ["soon", "1e309", { at: 1 }, null, true, "raw:1e400", "raw:-1e400", "raw:1e-400", -1, 1e308, now() + 86_400];
    for (const timestamp of odd) {
      const amr = [{ method: "recovery", timestamp }];
      expect(refused(await hook(manager.authId, { method: "token_refresh", amr }, [sent])), JSON.stringify(timestamp)).toMatch(
        /Use the recovery link/,
      );
    }
    // Rule 2 reads the same entry as a password sign-in.
    const expired = state(employee.userId, tenant.id, {
      temporary_password_expires_at: minutesAgo(5),
      must_change_password: true,
      must_change_reason: "reset",
    });
    expect(
      refused(await hook(employee.authId, { method: "token_refresh", amr: [{ method: "recovery", timestamp: "soon" }] }, [expired])),
    ).toMatch(/temporary password has expired/);
    // Without a rule to meet, the token is issued.
    expect(
      (await hook(employee.authId, { method: "token_refresh", amr: [{ method: "password", timestamp: "soon" }] })).claims,
    ).toMatchObject({ tenant_id: tenant.id });
  });

  it("an account without a state row never meets rules 2 and 3, and passes rule 1 while self-service is on", async () => {
    const { rows } = await db.query("SELECT 1 FROM public.account_security_states WHERE user_id = $1", [tenant.employee.userId]);
    expect(rows).toEqual([]);
    for (const method of ["password", "token_refresh", "recovery"]) {
      expect((await hook(tenant.employee.authId, { method })).claims, method).toMatchObject({ tenant_id: tenant.id });
    }
  });
});

describe("who may run the hook and what it reads (CLAUDE.md, D68)", () => {
  it("is still executable only by supabase_auth_admin (and its owner), SECURITY DEFINER with an empty search_path", async () => {
    const { rows } = await db.query<{ owner: string; definer: boolean; config: string[]; acl: string }>(
      `SELECT pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig AS config,
              array_to_string(ARRAY(SELECT a::text FROM unnest(p.proacl) a ORDER BY 1), ',') AS acl
         FROM pg_proc p WHERE p.oid = 'public.custom_access_token_hook(jsonb)'::regprocedure`,
    );
    expect(rows).toEqual([
      { owner: "postgres", definer: true, config: ['search_path=""'], acl: "postgres=X/postgres,supabase_auth_admin=X/postgres" },
    ]);
  });

  it("gives supabase_auth_admin no privilege on the two tables: the hook reads them as postgres", async () => {
    const { rows } = await db.query<{ table: string; privileges: string[] }>(
      `SELECT t AS table,
              ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
                    WHERE has_table_privilege('supabase_auth_admin', ('public.' || t)::regclass, p)) AS privileges
         FROM unnest(ARRAY['tenant_login_policies','account_security_states']) t ORDER BY 1`,
    );
    expect(rows).toEqual([
      { table: "account_security_states", privileges: [] },
      { table: "tenant_login_policies", privileges: [] },
    ]);
    const { rows: columns } = await db.query(
      `SELECT table_name, column_name, privilege_type FROM information_schema.column_privileges
        WHERE grantee = 'supabase_auth_admin' AND table_schema = 'public'
          AND table_name IN ('tenant_login_policies', 'account_security_states')`,
    );
    expect(columns).toEqual([]);
  });

  it("called as supabase_auth_admin on its own connection, as Auth calls it, reads both tables that role cannot read", async () => {
    // The local stack gives supabase_auth_admin the same password as postgres.
    const url = new URL(env.dbUrl);
    url.username = "supabase_auth_admin";
    const auth = new pg.Client({ connectionString: url.toString() });
    await auth.connect();
    const { employee, manager } = tenant;
    try {
      await db.query("UPDATE public.tenant_login_policies SET mfa_required_for = 'everyone' WHERE tenant_id = $1", [tenant.id]);
      await db.query("INSERT INTO public.account_security_states (user_id, tenant_id, reset_link_sent_at) VALUES ($1, $2, $3)", [
        manager.userId,
        tenant.id,
        minutesAgo(10),
      ]);
      const call = async (authId: string) => {
        const payload = { user_id: authId, authentication_method: "password", claims: { sub: authId, aal: "aal1", amr: [{ method: "password", timestamp: now() }] } };
        const { rows } = await auth.query<{ r: HookResult }>("SELECT public.custom_access_token_hook($1::jsonb) AS r", [JSON.stringify(payload)]);
        return rows[0].r;
      };
      expect((await call(employee.authId)).claims).toMatchObject({ tenant_id: "", mfa_all: true });
      expect((await call(manager.authId)).error?.message).toMatch(/Use the recovery link/);
      for (const table of ["tenant_login_policies", "account_security_states"]) {
        await expect(auth.query(`SELECT 1 FROM public.${table} LIMIT 1`), table).rejects.toMatchObject({ code: "42501" });
      }
    } finally {
      await db.query("UPDATE public.tenant_login_policies SET mfa_required_for = 'admins' WHERE tenant_id = $1", [tenant.id]);
      await db.query("DELETE FROM public.account_security_states WHERE user_id = $1", [manager.userId]);
      await auth.end();
    }
  });
});
