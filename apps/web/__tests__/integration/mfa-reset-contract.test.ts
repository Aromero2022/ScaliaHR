import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6e-3, the user's decisions of 2026-12-15 and 2026-12-16)
 * against the local database: the functions of 20261231000100 through which HR
 * resets a person's MFA.
 *
 * - mfa_factors_reset(): reset_access_check(…, 'mfa'), the same checks of who
 *   may reset whom as 6e-1 and 6e-2 (42501 alike for a missing key, AAL1,
 *   another tenant), then reset.no_factors, reset.in_progress (6e-1's two steps,
 *   for everyone) and the 24 h rule, save for an Owner. Then the challenges,
 *   the factors (recovery codes by cascade), the sessions (refresh tokens and
 *   amr claims by cascade) and MFA_FACTORS_RESET with counts only.
 * - The 24 h rule the other way: 6e-1's temporary password and 6e-2's link
 *   are refused (reset.recent_mfa_reset), save for an Owner.
 * - account_mfa_reset_notice_take(): the session's own notice, once, under 30
 *   days, never a suspended tenant's.
 * - Self-service: password_reset_account() and rule 1b of the access token
 *   hook refuse a recovery in the 24 h after a reset of the factors.
 * - 6b-1's trigger stamps password_reset_at for a password set in a session a
 *   recovery link began.
 *
 * Each call runs as postgres with the claims the server sets from a verified
 * token, in a transaction rolled back at the end (the functions are SECURITY
 * DEFINER, owned by postgres, as prisma_app's call runs them). Values that look
 * like secrets (a factor's secret, a recovery code's hash) are made at run time.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** admin.reset_user_access (edit) over everyone in a, with ec.view_compensation (view) over everyone. */
let hr: TestUser;
/** The same key over everyone, and nothing sensitive. */
let plainHr: TestUser;
/** The same key, over direct reports only. */
let teamHr: TestUser;
/** The key at view only. */
let viewer: TestUser;
/** The key (edit) in b. */
let hrB: TestUser;
/** A person of a whom teamHr manages. */
let person: TestUser;
/** Another person of a, whose factors and sessions no reset of `person` may touch. */
let bystander: TestUser;
/** A tenant of its own for the test with two connections, whose steps commit. */
let c: TestTenant;
let actorC: TestUser;
let targetC: TestUser;

type Claims = Record<string, unknown> | null;
type Result<T> = { rows: T[]; error: string | null; message: string | null };

interface Tx {
  as<T extends pg.QueryResultRow = pg.QueryResultRow>(claims: Claims, sql: string, params?: unknown[]): Promise<Result<T>>;
  raw<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** Runs `fn` in one transaction that is rolled back at the end. */
async function tx<T>(fn: (t: Tx) => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  const t: Tx = {
    async as(claims, sql, params = []) {
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims ?? {})]);
      await db.query("SAVEPOINT call");
      try {
        const rows = (await db.query(sql, params)).rows;
        await db.query("RELEASE SAVEPOINT call");
        return { rows, error: null, message: null };
      } catch (e) {
        await db.query("ROLLBACK TO SAVEPOINT call");
        const err = e as { code?: string; message?: string };
        return { rows: [], error: err.code ?? "unknown", message: err.message ?? null };
      } finally {
        await db.query("SELECT set_config('request.jwt.claims', '{}', true)");
      }
    },
    async raw(sql, params = []) {
      return (await db.query(sql, params)).rows;
    },
  };
  try {
    return await fn(t);
  } finally {
    await db.query("ROLLBACK");
  }
}

const claimsOf = (tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2"): Claims => ({
  sub: user.authId,
  tenant_id: tenant.id,
  role: "authenticated",
  aal,
});

const refusal = (r: Result<unknown>) => (r.error === "P0001" ? r.message : r.error);
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

interface ResetRow {
  factors_removed: number;
  sessions_ended: number;
  person_name: string;
  employee_id: string | null;
  actor_name: string;
  owner_emails: string[];
  person_email: string | null;
}

const reset = (t: Tx, claims: Claims, target: string) =>
  t.as<ResetRow>(claims, "SELECT * FROM public.mfa_factors_reset($1, $2::inet, $3)", [target, "203.0.113.90", "vitest-mfa-reset"]);

interface Factor {
  id: string;
  secret: string;
  friendlyName: string;
}

/** A TOTP factor of `user`, with a challenge and a set of recovery codes when asked. Every value is made here. */
async function enroll(t: Tx, user: TestUser, options: { status?: "verified" | "unverified"; extras?: boolean } = {}): Promise<Factor> {
  const factor = { id: randomUUID(), secret: randomBytes(20).toString("base64url"), friendlyName: `f-${randomBytes(8).toString("hex")}` };
  await t.raw(
    `INSERT INTO auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
     VALUES ($1, $2, $3, 'totp', $4::auth.factor_status, now(), now(), $5)`,
    [factor.id, user.authId, factor.friendlyName, options.status ?? "verified", factor.secret],
  );
  if (options.extras) {
    await t.raw("INSERT INTO auth.mfa_challenges (id, factor_id, created_at, ip_address) VALUES ($1, $2, now(), '203.0.113.91')", [randomUUID(), factor.id]);
    const set = randomUUID();
    await t.raw(
      `INSERT INTO auth.mfa_recovery_code_sets (id, user_id, mfa_factor_id, failed_verification_count, created_at, updated_at)
       VALUES ($1, $2, $3, 0, now(), now())`,
      [set, user.authId, factor.id],
    );
    await t.raw("INSERT INTO auth.mfa_recovery_codes (id, mfa_recovery_code_set_id, code_hash) VALUES ($1, $2, $3)", [
      randomUUID(),
      set,
      randomBytes(24).toString("hex"),
    ]);
  }
  return factor;
}

/** A session of `user` begun with `method`, with a refresh token and its amr claim. */
async function session(t: Tx, user: TestUser, method = "password", createdAt = "now()"): Promise<string> {
  const id = randomUUID();
  await t.raw(`INSERT INTO auth.sessions (id, user_id, created_at, updated_at, aal) VALUES ($1, $2, ${createdAt}, now(), 'aal1')`, [id, user.authId]);
  await t.raw(
    `INSERT INTO auth.refresh_tokens (token, user_id, revoked, created_at, updated_at, session_id)
     VALUES ($1, $2, false, now(), now(), $3)`,
    [randomBytes(16).toString("hex"), user.authId, id],
  );
  await t.raw(
    `INSERT INTO auth.mfa_amr_claims (id, session_id, created_at, updated_at, authentication_method) VALUES ($1, $2, now(), now(), $3)`,
    [randomUUID(), id, method],
  );
  return id;
}

/** What `user` has left in Auth: factors, challenges, recovery sets and codes, sessions, refresh tokens, amr claims. */
async function authRows(t: Tx, user: TestUser) {
  const [row] = await t.raw<Record<string, number>>(
    `SELECT (SELECT count(*)::int FROM auth.mfa_factors WHERE user_id = $1) AS factors,
            (SELECT count(*)::int FROM auth.mfa_challenges c JOIN auth.mfa_factors f ON f.id = c.factor_id WHERE f.user_id = $1) AS challenges,
            (SELECT count(*)::int FROM auth.mfa_recovery_code_sets WHERE user_id = $1) AS recovery_sets,
            (SELECT count(*)::int FROM auth.mfa_recovery_codes r JOIN auth.mfa_recovery_code_sets s ON s.id = r.mfa_recovery_code_set_id
              WHERE s.user_id = $1) AS recovery_codes,
            (SELECT count(*)::int FROM auth.sessions WHERE user_id = $1) AS sessions,
            (SELECT count(*)::int FROM auth.refresh_tokens WHERE user_id = $1::text) AS refresh_tokens,
            (SELECT count(*)::int FROM auth.mfa_amr_claims m JOIN auth.sessions s ON s.id = m.session_id WHERE s.user_id = $1) AS amr_claims`,
    [user.authId],
  );
  return row!;
}

/** Orphan rows the cascades should have removed, across every user (a cascade either works or leaves these). */
async function orphans(t: Tx) {
  const [row] = await t.raw<Record<string, number>>(
    `SELECT (SELECT count(*)::int FROM auth.mfa_challenges c WHERE NOT EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.id = c.factor_id)) AS challenges,
            (SELECT count(*)::int FROM auth.mfa_recovery_code_sets s WHERE NOT EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.id = s.mfa_factor_id)) AS sets,
            (SELECT count(*)::int FROM auth.refresh_tokens r WHERE r.session_id IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM auth.sessions s WHERE s.id = r.session_id)) AS tokens,
            (SELECT count(*)::int FROM auth.mfa_amr_claims m WHERE NOT EXISTS (SELECT 1 FROM auth.sessions s WHERE s.id = m.session_id)) AS amr`,
  );
  return row!;
}

/** The person's state row, with the three instants of 6e-3 read as booleans. */
async function stateOf(t: Tx, user: TestUser) {
  const [row] = await t.raw<{ reset_recent: boolean | null; notice: boolean | null; password_reset: boolean | null }>(
    `SELECT mfa_factors_reset_at > now() - interval '1 minute' AS reset_recent,
            mfa_reset_notice_at IS NOT NULL AS notice,
            password_reset_at IS NOT NULL AS password_reset
       FROM public.account_security_states WHERE user_id = $1`,
    [user.userId],
  );
  return row ?? null;
}

/** A reserved address (no address of its own), and a tenant that signs in by number (6c). */
async function numberOnly(t: Tx, tenant: TestTenant, user: TestUser): Promise<string> {
  const reserved = `${randomUUID()}@accounts.invalid`;
  await t.raw("UPDATE auth.users SET email = $2 WHERE id = $1", [user.authId, reserved]);
  await t.raw("UPDATE public.users SET employee_id = $2 WHERE id = $1", [user.userId, `T-${randomUUID().slice(0, 8)}`]);
  await t.raw("UPDATE public.tenant_login_policies SET login_identifier = 'employee_id' WHERE tenant_id = $1", [tenant.id]);
  return reserved;
}

/** The tenant's Owner (a.admin) given the key for this transaction, as 6e-1's tests do. */
async function ownerWithKey(t: Tx, tenant: TestTenant): Promise<TestUser> {
  const role = randomUUID();
  const group = randomUUID();
  await t.raw("INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, 'Owner MFA reset', false)", [role, tenant.id]);
  await t.raw("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'Owner MFA reset')", [group, tenant.id]);
  await t.raw("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin.reset_user_access', 'edit')", [
    tenant.id,
    role,
  ]);
  await t.raw("INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'all')", [tenant.id, role, group]);
  await t.raw("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [tenant.id, group, tenant.admin.userId]);
  return tenant.admin;
}

/** An audit entry written as postgres, at `at`. */
const audit = (t: Tx, tenantId: string, userId: string | null, action: string, entityId: string | null, diff: object, at: string) =>
  t.raw(
    `INSERT INTO public.audit_logs (tenant_id, user_id, action, entity, entity_id, diff, created_at)
     VALUES ($1, $2, $3, CASE WHEN $4::text IS NULL THEN 'password' ELSE 'user' END, $4, $5::jsonb, $6)`,
    [tenantId, userId, action, entityId, JSON.stringify(diff), at],
  );

/** An HR link (6e-2) for `user` in `status`, requested and tokened at the given instants. */
async function link(t: Tx, tenant: TestTenant, user: TestUser, by: TestUser, status: string, requestedAt: string, tokenAt: string | null) {
  const open = status === "queued" || status === "sending";
  await t.raw(
    `INSERT INTO public.account_reset_links (id, tenant_id, user_id, requested_by, requested_at, request_id, status, token_at, finished_at, failure_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [randomUUID(), tenant.id, user.userId, by.userId, requestedAt, randomUUID(), status, tokenAt, open ? null : tokenAt ?? requestedAt, status === "failed" ? "send_failed" : null],
  );
}

const setState = (t: Tx, tenant: TestTenant, user: TestUser, set: string, params: unknown[] = []) =>
  t.raw(
    `INSERT INTO public.account_security_states (user_id, tenant_id, updated_at) VALUES ($1, $2, now()) ON CONFLICT (user_id) DO NOTHING;`,
    [user.userId, tenant.id],
  ).then(() => t.raw(`UPDATE public.account_security_states SET ${set} WHERE user_id = $1`, [user.userId, ...params]));

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  const withKey = async (tenant: TestTenant, keys: ReadonlyArray<readonly [string, "view" | "edit"]>, population: "all" | "direct_reports") => {
    const member = await world.addMember(tenant.id, "employee");
    await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, [["admin_center.access", "view"], ...keys], population), member.userId);
    return member;
  };
  hr = await withKey(a, [["admin.reset_user_access", "edit"], ["ec.view_compensation", "view"]], "all");
  plainHr = await withKey(a, [["admin.reset_user_access", "edit"]], "all");
  teamHr = await withKey(a, [["admin.reset_user_access", "edit"]], "direct_reports");
  viewer = await withKey(a, [["admin.reset_user_access", "view"]], "all");
  hrB = await withKey(b, [["admin.reset_user_access", "edit"]], "all");
  person = await world.addMember(a.id, "employee");
  bystander = await world.addMember(a.id, "employee");
  c = await world.createTenant();
  actorC = await withKey(c, [["admin.reset_user_access", "edit"]], "all");
  targetC = await world.addMember(c.id, "employee");
  await db.query(
    `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, manager_id) VALUES ($1, $2, DATE '2026-01-01', 'Técnico', $3)`,
    [a.id, person.userId, teamHr.userId],
  );
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
  }
});

describe("mfa_factors_reset(): what it removes, writes and answers", () => {
  it("removes every factor, challenge and recovery code, ends every session, and touches nobody else", async () => {
    await tx(async (t) => {
      // The person's own sign-in in the world (addMember) left a session already.
      const signedIn = (await authRows(t, person)).sessions;
      await enroll(t, person, { extras: true });
      await enroll(t, person, { status: "unverified" });
      await t.raw("INSERT INTO auth.mfa_challenges (id, factor_id, created_at, ip_address) SELECT $1, id, now(), '203.0.113.91' FROM auth.mfa_factors WHERE user_id = $2 AND status = 'unverified'", [randomUUID(), person.authId]);
      await session(t, person);
      await session(t, person, "totp");
      await enroll(t, bystander, { extras: true });
      await session(t, bystander);
      const before = await authRows(t, bystander);

      const r = await reset(t, claimsOf(a, hr), person.userId);
      expect(r.error).toBeNull();
      expect(r.rows).toEqual([
        {
          factors_removed: 2,
          sessions_ended: signedIn + 2,
          person_name: "employee Integration",
          employee_id: null,
          actor_name: "employee Integration",
          owner_emails: [a.admin.email],
          person_email: person.email,
        },
      ]);
      expect(await authRows(t, person)).toEqual({
        factors: 0,
        challenges: 0,
        recovery_sets: 0,
        recovery_codes: 0,
        sessions: 0,
        refresh_tokens: 0,
        amr_claims: 0,
      });
      expect(await orphans(t)).toEqual({ challenges: 0, sets: 0, tokens: 0, amr: 0 });
      expect(await authRows(t, bystander)).toEqual(before);
      // A real address: the person gets an email, so no notice waits for the sign-in.
      expect(await stateOf(t, person)).toEqual({ reset_recent: true, notice: false, password_reset: false });
    });
  });

  it("writes MFA_FACTORS_RESET with counts only, in the actor's name and tenant", async () => {
    await tx(async (t) => {
      await enroll(t, person);
      const { sessions } = await authRows(t, person);
      expect((await reset(t, claimsOf(a, hr), person.userId)).error).toBeNull();
      const rows = await t.raw(
        `SELECT tenant_id::text, user_id::text, entity, entity_id, diff, host(ip) AS ip, user_agent
           FROM public.audit_logs WHERE action = 'MFA_FACTORS_RESET' AND entity_id = $1`,
        [person.userId],
      );
      expect(rows).toEqual([
        {
          tenant_id: a.id,
          user_id: hr.userId,
          entity: "user",
          entity_id: person.userId,
          diff: { factors: 1, sessions, person_notice: "email" },
          ip: "203.0.113.90",
          user_agent: "vitest-mfa-reset",
        },
      ]);
    });
  });

  it("leaves the notice for the sign-in of a person without an address of their own, and never answers that address", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      await enroll(t, person);
      const { sessions } = await authRows(t, person);
      const r = await reset(t, claimsOf(a, hr), person.userId);
      expect(r.rows[0]?.person_email).toBeNull();
      expect(r.rows[0]?.employee_id).toMatch(/^T-/);
      expect(await stateOf(t, person)).toEqual({ reset_recent: true, notice: true, password_reset: false });
      const [entry] = await t.raw<{ diff: object }>("SELECT diff FROM public.audit_logs WHERE action = 'MFA_FACTORS_RESET' AND entity_id = $1", [
        person.userId,
      ]);
      expect(entry?.diff).toEqual({ factors: 1, sessions, person_notice: "sign_in" });
    });
  });

  it("leaves no value of a factor in any table of public, in the queue or in the answer", async () => {
    await tx(async (t) => {
      const factor = await enroll(t, person, { extras: true });
      await session(t, person);
      const r = await reset(t, claimsOf(a, hr), person.userId);
      expect(r.error).toBeNull();
      const answer = JSON.stringify(r.rows);
      const tables = await t.raw<{ name: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('public', 'pgboss') AND c.relkind IN ('r', 'p') ORDER BY 1`,
      );
      expect(tables.length).toBeGreaterThan(20);
      const sweep = async (value: string) => {
        const found: string[] = [];
        for (const { name } of tables) {
          const [{ n }] = await t.raw<{ n: number }>(`SELECT count(*)::int AS n FROM ${name} x WHERE x::text LIKE '%' || $1 || '%'`, [value]);
          if (n > 0) found.push(name);
        }
        return found;
      };
      // The sweep finds what is there: the person's own id, in their row and in the reset's audit entry.
      expect(await sweep(person.userId)).toEqual(expect.arrayContaining(["public.users", "public.audit_logs"]));
      for (const value of [factor.id, factor.secret, factor.friendlyName]) {
        expect(answer).not.toContain(value);
        expect(await sweep(value), value === factor.secret ? "the secret" : value).toEqual([]);
      }
    });
  });
});

describe("mfa_factors_reset(): who may, over whom (6e-1's checks)", () => {
  it("refuses a missing key, the key at view, AAL1, no tenant, a suspended tenant, another tenant's person and no person alike, and removes nothing", async () => {
    await tx(async (t) => {
      await enroll(t, person, { extras: true });
      await session(t, person);
      const before = await authRows(t, person);
      expect(refusal(await reset(t, claimsOf(a, a.employee), person.userId))).toBe("42501");
      expect(refusal(await reset(t, claimsOf(a, viewer), person.userId))).toBe("42501");
      expect(refusal(await reset(t, claimsOf(a, hr, "aal1"), person.userId))).toBe("42501");
      expect(refusal(await reset(t, { sub: hr.authId, role: "authenticated", aal: "aal2" }, person.userId))).toBe("42501");
      expect(refusal(await reset(t, null, person.userId))).toBe("42501");
      expect(refusal(await reset(t, claimsOf(b, hrB), person.userId))).toBe("42501");
      expect(refusal(await reset(t, claimsOf(b, hr), person.userId))).toBe("42501");
      expect(refusal(await reset(t, claimsOf(a, hr), randomUUID()))).toBe("42501");
      await t.raw("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
      expect(refusal(await reset(t, claimsOf(a, hr), person.userId))).toBe("42501");
      expect(await authRows(t, person)).toEqual(before);
      expect(await t.raw("SELECT 1 FROM public.audit_logs WHERE action = 'MFA_FACTORS_RESET' AND entity_id = $1", [person.userId])).toEqual([]);
      expect((await stateOf(t, person))?.reset_recent ?? null).not.toBe(true);
    });
  });

  it("refuses the actor's own account, a person outside the population, an inactive person and an account with no password", async () => {
    await tx(async (t) => {
      await enroll(t, hr);
      expect(refusal(await reset(t, claimsOf(a, hr), hr.userId))).toBe("reset.self");
    });
    await tx(async (t) => {
      await enroll(t, a.employee);
      await enroll(t, person);
      expect(refusal(await reset(t, claimsOf(a, teamHr), a.employee.userId))).toBe("reset.outside_population");
      expect(refusal(await reset(t, claimsOf(a, teamHr), person.userId))).toBeNull();
    });
    await tx(async (t) => {
      await enroll(t, person);
      await t.raw("UPDATE public.users SET status = 'TERMINATED' WHERE id = $1", [person.userId]);
      expect(refusal(await reset(t, claimsOf(a, hr), person.userId))).toBe("reset.person_inactive");
    });
    await tx(async (t) => {
      await enroll(t, person);
      await t.raw("UPDATE auth.users SET is_sso_user = true WHERE id = $1", [person.authId]);
      expect(refusal(await reset(t, claimsOf(a, hr), person.userId))).toBe("reset.no_account");
    });
  });

  it("leaves an administrator to an Owner, and a person with a sensitive key the actor lacks", async () => {
    await tx(async (t) => {
      await enroll(t, teamHr);
      expect(refusal(await reset(t, claimsOf(a, hr), teamHr.userId))).toBe("reset.owner_only");
      const owner = await ownerWithKey(t, a);
      expect(refusal(await reset(t, claimsOf(a, owner), teamHr.userId))).toBeNull();
    });
    await tx(async (t) => {
      await enroll(t, a.manager);
      // The manager holds ec.view_compensation (sensitive, not exempt): hr holds it too, plainHr does not.
      expect(refusal(await reset(t, claimsOf(a, plainHr), a.manager.userId))).toBe("reset.sensitive_key");
      expect(refusal(await reset(t, claimsOf(a, hr), a.manager.userId))).toBeNull();
    });
  });

  it("refuses a person with no verified factor (reset.no_factors): none at all, or one left half enrolled", async () => {
    await tx(async (t) => {
      expect(refusal(await reset(t, claimsOf(a, hr), person.userId))).toBe("reset.no_factors");
      await enroll(t, person, { status: "unverified" });
      const before = await authRows(t, person);
      expect(refusal(await reset(t, claimsOf(a, hr), person.userId))).toBe("reset.no_factors");
      expect(await authRows(t, person)).toEqual(before);
    });
  });

  it("refuses while 6e-1's temporary password is between its two steps, for everyone, an Owner included (reset.in_progress)", async () => {
    await tx(async (t) => {
      await enroll(t, person);
      const owner = await ownerWithKey(t, a);
      await setState(t, a, person, "temporary_password_pending_at = now() - interval '1 minute', temporary_password_pending_by = $2", [hr.userId]);
      expect(refusal(await reset(t, claimsOf(a, hr), person.userId))).toBe("reset.in_progress");
      expect(refusal(await reset(t, claimsOf(a, owner), person.userId))).toBe("reset.in_progress");
      // A mark over two minutes old is no attempt in progress.
      await setState(t, a, person, "temporary_password_pending_at = now() - interval '3 minutes'");
      expect(refusal(await reset(t, claimsOf(a, hr), person.userId))).toBeNull();
    });
  });
});

describe("the 24 h rule: no reset of the factors after a reset of the password (decisions 1 and 2 of 2026-12-16)", () => {
  /** Whether hr may reset `person`'s factors once `setup` ran, and whether an Owner may. */
  async function after(setup: (t: Tx) => Promise<unknown>): Promise<{ hr: string | null; owner: string | null }> {
    let hrAnswer: string | null = null;
    await tx(async (t) => {
      await enroll(t, person);
      await setup(t);
      hrAnswer = refusal(await reset(t, claimsOf(a, hr), person.userId));
    });
    let ownerAnswer: string | null = null;
    await tx(async (t) => {
      await enroll(t, person);
      await setup(t);
      ownerAnswer = refusal(await reset(t, claimsOf(a, await ownerWithKey(t, a)), person.userId));
    });
    return { hr: hrAnswer, owner: ownerAnswer };
  }
  const refused = { hr: "reset.recent_password_reset", owner: null };
  const allowed = { hr: null, owner: null };
  const temporary = (outcome: string, at: string, tenant = () => a, actor = () => hr) => (t: Tx) =>
    audit(t, tenant().id, actor().userId, "USER_PASSWORD_RESET", person.userId, { method: "temporary_password", outcome }, at);

  it("counts 6e-1's temporary password only when it was set, for 24 h", async () => {
    expect(await after(temporary("set", hoursAgo(1)))).toEqual(refused);
    expect(await after(temporary("set", hoursAgo(25)))).toEqual(allowed);
    for (const outcome of ["refused", "unknown", "not_recorded"]) {
      expect(await after(temporary(outcome, hoursAgo(1))), outcome).toEqual(allowed);
    }
  });

  it("never counts an entry another tenant wrote naming the person's id", async () => {
    // PASSWORD_RESET_COMPLETED names the person by user_id, which a foreign key ties to the person's tenant; the
    // temporary password names them by entity_id, which only the tenant_id filter keeps to this tenant.
    expect(await after(temporary("set", hoursAgo(1), () => b, () => hrB))).toEqual(allowed);
  });

  it("counts an HR link that did not fail, from the later of its request and its token", async () => {
    for (const status of ["queued", "sending", "sent", "unknown"]) {
      const tokenAt = status === "queued" ? null : hoursAgo(1);
      expect(await after((t) => link(t, a, person, hr, status, hoursAgo(1), tokenAt)), status).toEqual(refused);
    }
    expect(await after((t) => link(t, a, person, hr, "failed", hoursAgo(1), hoursAgo(1)))).toEqual(allowed);
    // Requested 30 h ago, its token made 1 h ago: the reset happened within 24 h.
    expect(await after((t) => link(t, a, person, hr, "sent", hoursAgo(30), hoursAgo(1)))).toEqual(refused);
    expect(await after((t) => link(t, a, person, hr, "sent", hoursAgo(30), hoursAgo(25)))).toEqual(allowed);
    expect(await after((t) => link(t, a, person, hr, "unknown", hoursAgo(26), hoursAgo(25)))).toEqual(allowed);
  });

  it("counts a self-service reset completed in the app (PASSWORD_RESET_COMPLETED), for 24 h", async () => {
    expect(await after((t) => audit(t, a.id, person.userId, "PASSWORD_RESET_COMPLETED", null, {}, hoursAgo(1)))).toEqual(refused);
    expect(await after((t) => audit(t, a.id, person.userId, "PASSWORD_RESET_COMPLETED", null, {}, hoursAgo(25)))).toEqual(allowed);
    // Another person's completed reset says nothing of this one.
    expect(await after((t) => audit(t, a.id, bystander.userId, "PASSWORD_RESET_COMPLETED", null, {}, hoursAgo(1)))).toEqual(allowed);
  });

  it("counts a password set in a recovery session without the app (password_reset_at), for 24 h", async () => {
    expect(await after((t) => setState(t, a, person, "password_reset_at = $2", [hoursAgo(1)]))).toEqual(refused);
    expect(await after((t) => setState(t, a, person, "password_reset_at = $2", [hoursAgo(25)]))).toEqual(allowed);
  });

  it("does not count an ordinary change of password", async () => {
    expect(await after((t) => setState(t, a, person, "password_changed_at = now()"))).toEqual(allowed);
  });
});

describe("the 24 h rule the other way: no reset of the password after a reset of the factors", () => {
  const prepare = (t: Tx, claims: Claims, target: string) => t.as(claims, "SELECT public.temporary_password_prepare($1)::text AS auth_uid", [target]);
  const set = (t: Tx, claims: Claims, target: string) =>
    t.as(claims, "SELECT * FROM public.temporary_password_set($1, $2::inet, $3)", [target, "203.0.113.92", "vitest-mfa-reset"]);
  const requestLink = (t: Tx, claims: Claims, target: string) =>
    t.as(claims, "SELECT * FROM public.reset_link_request($1, $2, $3::inet, $4)", [target, randomUUID(), "203.0.113.93", "vitest-mfa-reset"]);

  it("refuses 6e-1's temporary password, both steps, for 24 h, save for an Owner", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      await setState(t, a, person, "mfa_factors_reset_at = $2", [hoursAgo(1)]);
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBe("reset.recent_mfa_reset");
      const owner = await ownerWithKey(t, a);
      expect(refusal(await prepare(t, claimsOf(a, owner), person.userId))).toBeNull();
    });
    await tx(async (t) => {
      // The reset of the factors lands between the two steps: the record is refused too.
      await numberOnly(t, a, person);
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBeNull();
      await setState(t, a, person, "password_changed_at = clock_timestamp(), mfa_factors_reset_at = now()");
      expect(refusal(await set(t, claimsOf(a, hr), person.userId))).toBe("reset.recent_mfa_reset");
    });
    await tx(async (t) => {
      await numberOnly(t, a, person);
      await setState(t, a, person, "mfa_factors_reset_at = $2", [hoursAgo(25)]);
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBeNull();
    });
  });

  it("refuses 6e-2's link for 24 h, save for an Owner, and writes no link", async () => {
    await tx(async (t) => {
      await setState(t, a, person, "mfa_factors_reset_at = $2", [hoursAgo(1)]);
      expect(refusal(await requestLink(t, claimsOf(a, hr), person.userId))).toBe("reset.recent_mfa_reset");
      expect(await t.raw("SELECT 1 FROM public.account_reset_links WHERE user_id = $1", [person.userId])).toEqual([]);
      const owner = await ownerWithKey(t, a);
      expect(refusal(await requestLink(t, claimsOf(a, owner), person.userId))).toBeNull();
    });
    await tx(async (t) => {
      await setState(t, a, person, "mfa_factors_reset_at = $2", [hoursAgo(25)]);
      expect(refusal(await requestLink(t, claimsOf(a, hr), person.userId))).toBeNull();
    });
  });

  it("refuses the person's own «Olvidé mi contraseña» for 24 h, whoever reset the factors (decision 5)", async () => {
    const eligible = async (t: Tx) =>
      (await t.raw("SELECT user_id::text FROM public.password_reset_account($1)", [person.authId])).map((row) => row.user_id);
    const target = async (t: Tx) =>
      (await t.raw("SELECT user_id::text FROM public.password_reset_target($1, $2, NULL)", [a.slug, person.email])).map((row) => row.user_id);
    await tx(async (t) => {
      expect(await eligible(t)).toEqual([person.userId]);
      expect(await target(t)).toEqual([person.userId]);
      await setState(t, a, person, "mfa_factors_reset_at = $2", [hoursAgo(1)]);
      expect(await eligible(t)).toEqual([]);
      expect(await target(t)).toEqual([]);
      await setState(t, a, person, "mfa_factors_reset_at = $2", [hoursAgo(25)]);
      expect(await eligible(t)).toEqual([person.userId]);
    });
  });
});

describe("rule 1b of the access token hook (D68, 6e-3)", () => {
  async function hook(user: TestUser, method: string, set: string, params: unknown[] = []) {
    return tx(async (t) => {
      await t.raw("UPDATE public.tenant_login_policies SET self_service_reset_enabled = true WHERE tenant_id = $1", [a.id]);
      await setState(t, a, user, set, params);
      const payload = { user_id: user.authId, authentication_method: method, claims: { sub: user.authId, aal: "aal1", amr: [{ method, timestamp: Math.floor(Date.now() / 1000) }] } };
      const [{ r }] = await t.raw<{ r: { error?: { http_code: number; message: string }; claims?: object } }>(
        "SELECT public.custom_access_token_hook($1::jsonb) AS r",
        [JSON.stringify(payload)],
      );
      return r.error ?? null;
    });
  }
  const refusedRecovery = { http_code: 403, message: "Password recovery is not available for this account." };

  it("refuses a recovery (recovery or otp) in the 24 h after a reset of the factors", async () => {
    expect(await hook(person, "recovery", "mfa_factors_reset_at = $2", [hoursAgo(1)])).toEqual(refusedRecovery);
    expect(await hook(person, "otp", "mfa_factors_reset_at = $2", [hoursAgo(1)])).toEqual(refusedRecovery);
  });

  it("lets a recovery through while HR's own link is open, after 24 h, and never touches a password sign-in", async () => {
    expect(await hook(person, "recovery", "mfa_factors_reset_at = $2, hr_recovery_pending_until = now() + interval '10 minutes'", [hoursAgo(1)])).toBeNull();
    expect(await hook(person, "recovery", "mfa_factors_reset_at = $2", [hoursAgo(25)])).toBeNull();
    expect(await hook(person, "password", "mfa_factors_reset_at = $2", [hoursAgo(1)])).toBeNull();
  });
});

describe("6b-1's trigger tells a password set in a recovery session (password_reset_at)", () => {
  const changePassword = (t: Tx, user: TestUser) =>
    t.raw("UPDATE auth.users SET encrypted_password = $2 WHERE id = $1", [user.authId, `$2a$10$${randomBytes(40).toString("base64url").slice(0, 53)}`]);

  it("stamps it for a session begun by a recovery link (recovery or otp) in which no password was set yet", async () => {
    for (const method of ["recovery", "otp"]) {
      await tx(async (t) => {
        await session(t, person, method, "now() - interval '1 minute'");
        await changePassword(t, person);
        expect(await stateOf(t, person), method).toMatchObject({ password_reset: true });
      });
    }
  });

  it("does not stamp it for a password session, nor a second change in the same recovery session", async () => {
    await tx(async (t) => {
      await session(t, person, "password", "now() - interval '1 minute'");
      await changePassword(t, person);
      expect(await stateOf(t, person)).toMatchObject({ password_reset: false });
    });
    await tx(async (t) => {
      await session(t, person, "recovery", "now() - interval '1 minute'");
      await setState(t, a, person, "password_changed_at = now()");
      await changePassword(t, person);
      expect(await stateOf(t, person)).toMatchObject({ password_reset: false });
    });
  });
});

describe("account_mfa_reset_notice_take(): the person's notice at sign-in", () => {
  const take = (t: Tx, claims: Claims) => t.as<{ at: Date | null }>(claims, "SELECT public.account_mfa_reset_notice_take() AS at");
  // The sign-in calls it with the verified claims, before any tenant is in the token.
  const own = (user: TestUser): Claims => ({ sub: user.authId, role: "authenticated" });
  const notice = (t: Tx, user: TestUser) =>
    t.raw<{ waiting: boolean }>("SELECT mfa_reset_notice_at IS NOT NULL AS waiting FROM public.account_security_states WHERE user_id = $1", [user.userId]);

  it("is taken once by the person's own session", async () => {
    await tx(async (t) => {
      await setState(t, a, person, "mfa_reset_notice_at = $2", [hoursAgo(2)]);
      // Another person's session takes nothing, and leaves it.
      expect((await take(t, own(bystander))).rows).toEqual([{ at: null }]);
      expect(await notice(t, person)).toEqual([{ waiting: true }]);
      const first = await take(t, own(person));
      expect(first.rows[0]?.at).toBeInstanceOf(Date);
      expect((await take(t, own(person))).rows).toEqual([{ at: null }]);
      expect(await notice(t, person)).toEqual([{ waiting: false }]);
    });
  });

  it("clears a notice over 30 days old without saying it", async () => {
    await tx(async (t) => {
      await setState(t, a, person, "mfa_reset_notice_at = now() - interval '31 days'");
      expect((await take(t, own(person))).rows).toEqual([{ at: null }]);
      expect(await notice(t, person)).toEqual([{ waiting: false }]);
    });
  });

  it("says nothing to a suspended tenant's person and keeps the notice; nothing without claims", async () => {
    await tx(async (t) => {
      await setState(t, a, person, "mfa_reset_notice_at = now()");
      await t.raw("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
      expect((await take(t, own(person))).rows).toEqual([{ at: null }]);
      expect(await notice(t, person)).toEqual([{ waiting: true }]);
    });
    await tx(async (t) => {
      await setState(t, a, person, "mfa_reset_notice_at = now()");
      expect((await take(t, null)).rows).toEqual([{ at: null }]);
      expect(await notice(t, person)).toEqual([{ waiting: true }]);
    });
  });
});

describe("a password change Auth is committing while HR resets the factors (lock order)", () => {
  /**
   * The reset locks the person's state row before it reads the 24 h rule. A password set in a recovery session
   * on another connection (6b-1's trigger writes that row, with password_reset_at) holds it until it commits: the
   * reset waits, then sees it and refuses, instead of reading the state as it was before.
   */
  it("waits for the change, then refuses it as a reset within 24 h", async () => {
    const [actor, target] = [actorC, targetC];
    const factor = randomUUID();
    const recovery = randomUUID();
    await db.query(
      `INSERT INTO auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
       VALUES ($1, $2, $3, 'totp', 'verified', now(), now(), $4)`,
      [factor, target.authId, `f-${randomBytes(8).toString("hex")}`, randomBytes(20).toString("base64url")],
    );
    await db.query("INSERT INTO auth.sessions (id, user_id, created_at, updated_at, aal) VALUES ($1, $2, now() - interval '1 minute', now(), 'aal1')", [
      recovery,
      target.authId,
    ]);
    await db.query("INSERT INTO auth.mfa_amr_claims (id, session_id, created_at, updated_at, authentication_method) VALUES ($1, $2, now(), now(), 'recovery')", [
      randomUUID(),
      recovery,
    ]);
    const [{ pid }] = (await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows;
    const auth = new pg.Client({ connectionString: env.dbUrl });
    await auth.connect();
    try {
      await auth.query("BEGIN");
      await auth.query("UPDATE auth.users SET encrypted_password = $2 WHERE id = $1", [target.authId, `$2a$10$${randomBytes(40).toString("base64url").slice(0, 53)}`]);
      await db.query("BEGIN");
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claimsOf(c, actor))]);
      const resetting = db
        .query("SELECT factors_removed FROM public.mfa_factors_reset($1, $2::inet, $3)", [target.userId, "203.0.113.94", "vitest-lock-order"])
        .then(
          (r) => ({ rows: r.rows, error: null as string | null }),
          (e: { code?: string; message?: string }) => ({ rows: [], error: e.code === "P0001" ? (e.message ?? null) : (e.code ?? "unknown") }),
        );
      const deadline = Date.now() + 4_000;
      for (;;) {
        const { rows } = await auth.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND NOT granted", [pid]);
        if (rows[0]!.n > 0) break;
        if (Date.now() > deadline) throw new Error("the reset never waited on the password change");
        await new Promise((r) => setTimeout(r, 25));
      }
      await auth.query("COMMIT");
      expect(await resetting).toEqual({ rows: [], error: "reset.recent_password_reset" });
      await db.query("ROLLBACK");
      const { rows } = await db.query("SELECT count(*)::int AS n FROM auth.mfa_factors WHERE user_id = $1", [target.authId]);
      expect(rows).toEqual([{ n: 1 }]);
    } finally {
      await auth.query("ROLLBACK").catch(() => undefined);
      await auth.end();
      await db.query("ROLLBACK").catch(() => undefined);
    }
  });
});

describe("who may execute what (D68, PR 6e-3)", () => {
  const entry = ["mfa_factors_reset", "account_mfa_reset_notice_take"];
  const internal = ["reset_window_conflict", "reset_access_check", "record_password_change", "password_reset_account"];
  const roles = ["prisma_app", "authenticated", "anon", "service_role", "worker_app", "email_enqueuer", "supabase_auth_admin"];

  it("lets prisma_app run the two entry points, the hook only supabase_auth_admin, and the helpers nobody", async () => {
    const { rows } = await db.query<{ proname: string; role: string; can: boolean }>(
      `SELECT p.proname::text, r.role, has_function_privilege(r.role, p.oid, 'EXECUTE') AS can
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         CROSS JOIN unnest($2::text[]) AS r(role)
        WHERE n.nspname = 'public' AND p.proname = ANY($1::text[])
        ORDER BY 1, 2`,
      [[...entry, ...internal, "custom_access_token_hook"], roles],
    );
    expect(rows.filter((row) => row.can).map((row) => `${row.proname}:${row.role}`)).toEqual([
      "account_mfa_reset_notice_take:prisma_app",
      "custom_access_token_hook:supabase_auth_admin",
      "mfa_factors_reset:prisma_app",
    ]);
    expect(new Set(rows.map((row) => row.proname))).toEqual(new Set([...entry, ...internal, "custom_access_token_hook"]));
  });

  it("refuses worker_app for real, on its own connection (permission denied, 42501)", async () => {
    const url = process.env.WORKER_TEST_DB_URL;
    if (!url) throw new Error("WORKER_TEST_DB_URL is not set: source scripts/supabase-test-env.sh");
    const worker = new pg.Client({ connectionString: url });
    await worker.connect();
    try {
      for (const sql of ["SELECT * FROM public.mfa_factors_reset($1, NULL, NULL)", "SELECT public.account_mfa_reset_notice_take()"]) {
        const error = await worker.query(sql, sql.includes("$1") ? [person.userId] : []).then(
          () => null,
          (e: { code?: string; message?: string }) => e,
        );
        expect(error, sql).toMatchObject({ code: "42501", message: expect.stringMatching(/^permission denied for function/) });
      }
    } finally {
      await worker.end();
    }
  });

  it("lets prisma_app call it, and then the check refuses a call with no claims (42501 from the check, not the grant)", async () => {
    const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await app.connect();
    try {
      const error = await app.query("SELECT * FROM public.mfa_factors_reset($1, NULL, NULL)", [person.userId]).then(
        () => null,
        (e: { code?: string; message?: string }) => e,
      );
      expect(error).toMatchObject({ code: "42501", message: expect.stringMatching(/needs admin\.reset_user_access/) });
      expect((await app.query("SELECT public.account_mfa_reset_notice_take() AS at")).rows).toEqual([{ at: null }]);
    } finally {
      await app.end();
    }
  });

  it.each(["authenticated", "anon"])("refuses %s for real (42501), before anything is removed", async (role) => {
    await tx(async (t) => {
      await enroll(t, person);
      await t.raw(`SET LOCAL ROLE ${role}`);
      const r = await reset(t, claimsOf(a, hr), person.userId);
      const n = await t.as(null, "SELECT public.account_mfa_reset_notice_take()");
      await t.raw("RESET ROLE");
      expect(r.error).toBe("42501");
      expect(n.error).toBe("42501");
      expect(await authRows(t, person)).toMatchObject({ factors: 1 });
    });
  });

  it("is SECURITY DEFINER with an empty search_path, owned by postgres", async () => {
    const { rows } = await db.query<{ proname: string; definer: boolean; owner: string; config: string[] | null }>(
      `SELECT p.proname::text, p.prosecdef AS definer, pg_get_userbyid(p.proowner)::text AS owner, p.proconfig AS config
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = ANY($1::text[]) ORDER BY 1`,
      [[...entry, ...internal]],
    );
    expect(rows).toHaveLength(entry.length + internal.length);
    for (const row of rows) expect(row, row.proname).toMatchObject({ definer: true, owner: "postgres", config: ['search_path=""'] });
  });
});
