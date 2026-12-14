import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomInt, randomUUID } from "node:crypto";
import pg from "pg";
import { AuthClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, claimsOf, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6d-1, item 7a, decision 13): the lockout of the sign-in,
 * against the local database and the local Auth. next/headers stands in for
 * one request at a time; Supabase Auth, the limiters, the lookups, the
 * lockout's functions (20261227000200) and the email queue are the real ones.
 *
 * - Counted per account, not per identifier typed: the email and the number of
 *   one person add up to one count, per client IP and for the account.
 * - T failures from one IP lock that IP for the next step; 3·T from any IP lock
 *   the account from every IP (never an Owner); a lock ends with its time, a
 *   step starts again after a day; the window is fixed (15 minutes); attempts
 *   during a lock are not counted; a sign-in resets its IP and the account.
 * - A locked account answers as a wrong password and an unknown account do:
 *   the same text, one call to Auth (with a random password), no sooner than
 *   FAILED_SIGN_IN_FLOOR_MS, no session. The person learns of it by email (at
 *   most once in 24 h, without a link); ACCOUNT_LOCKED is audited as the
 *   platform.
 * - An identifier of no account writes nothing, nor does an email the tenant's
 *   policy refuses (it can never sign in). A limiter's refusal (D28) and an
 *   Auth failure that is not a refusal of the credentials are not counted.
 *   With the lockout off nothing is counted and a stored lock does not apply.
 * - When the lockout cannot answer: a lock check that fails refuses (fails
 *   closed); a count or a reset that fails is reported and changes no answer.
 *   The answer never waits past the floor for the count.
 * - The functions and the table: SECURITY DEFINER, empty search_path,
 *   prisma_app alone executes the ones the app calls, nobody the helpers; the
 *   table denies every direct access.
 */

const request = { headers: new Map<string, string>(), cookies: new Map<string, string>() };
vi.mock("next/headers", () => ({
  headers: async () => ({ get: (name: string) => request.headers.get(name.toLowerCase()) ?? null }),
  cookies: async () => ({
    get: (name: string) => (request.cookies.has(name) ? { name, value: request.cookies.get(name)! } : undefined),
    getAll: () => [...request.cookies].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string, options?: { maxAge?: number }) => {
      if (options?.maxAge === 0) request.cookies.delete(name);
      else request.cookies.set(name, value);
    },
    delete: (name: string) => request.cookies.delete(name),
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

/**
 * The count after a refusal (record_login_failure, then the email) may end after the answer, which leaves at
 * the floor: attempt() waits for it, so what a test reads after an attempt is what that attempt wrote. The
 * functions called are the real ones; only their promises are tracked.
 */
const inFlight = new Set<Promise<unknown>>();
function track<T>(promise: Promise<T>): Promise<T> {
  inFlight.add(promise);
  const done = () => void inFlight.delete(promise);
  promise.then(done, done);
  return promise;
}
vi.mock("@/lib/auth/sign-in-lockout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/sign-in-lockout")>();
  return { ...actual, recordLoginFailure: (...args: Parameters<typeof actual.recordLoginFailure>) => track(actual.recordLoginFailure(...args)) };
});
vi.mock("@/lib/email", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/email")>();
  return { ...actual, enqueueEmail: (...args: Parameters<typeof actual.enqueueEmail>) => track(actual.enqueueEmail(...args)) };
});
/** Resolves once no count of an earlier attempt is still running (its email included). */
async function settle(): Promise<void> {
  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
    // Lets the count go on to its email, if it has one, before looking again.
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const env = integrationEnv();
const enqueuerUrl = process.env.EMAIL_ENQUEUER_TEST_DB_URL;
if (!enqueuerUrl) {
  throw new Error("EMAIL_ENQUEUER_TEST_DB_URL is missing: run scripts/run-integration-tests.sh, which sets the email_enqueuer test password.");
}
// The actions read these when they are imported (Prisma) or called (Supabase, the email queue).
process.env.DATABASE_URL = env.prismaAppDbUrl;
process.env.NEXT_PUBLIC_SUPABASE_URL = env.supabaseUrl;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = env.anonKey;
process.env.EMAIL_ENQUEUE_DATABASE_URL = enqueuerUrl;
const { signIn } = await import("@/app/login/actions");
const { FAILED_SIGN_IN_FLOOR_MS, RESERVED_ACCOUNT_DOMAIN } = await import("@/lib/auth/sign-in-identifier");
const { rateLimitKey } = await import("@/lib/rate-limit");
const { jsonLogReporter, setErrorReporter } = await import("@/lib/log/report");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await db.connect();
await app.connect();
const world = new TestWorld(env, db);
const password = (world as unknown as { password: string }).password;

const FAILED = "Correo, número de empleado o contraseña incorrectos.";
const CHECK_FAILED = /^No se pudo iniciar sesión\. Intenta de nuevo\. Código: req-[0-9a-f-]{36}$/;
const LIMITED = /^Demasiados intentos\. Intenta de nuevo en \d+ segundos\.$/;
const ROLES = ["anon", "authenticated", "service_role", "prisma_app", "worker_app", "email_enqueuer", "supabase_auth_admin"];
const WRONG = "wrong-password";

/** Every call the action makes to Auth's password sign-in, with what it sent. */
const authCalls = vi.spyOn(AuthClient.prototype, "signInWithPassword");
const sent = () => authCalls.mock.calls.map(([credentials]) => credentials as { email: string; password: string });

let a: TestTenant;
let b: TestTenant;
/** The person whose account these tests lock: email and number EMP-L1 in a. */
let victim: TestUser;
/** When the running test began: the audit log and the queue are append-only here. */
let since = "";
/** The client IPs a test used, for their buckets. */
const used = new Set<string>();

/** The hash the lockout keeps for an IP: base64url SHA-256, as the app computes it (never the address). */
const hashOf = (ip: string) => createHash("sha256").update(JSON.stringify(["account_lockout", ip])).digest("base64url");
const newIp = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;

/** A request from `ip` on a's subdomain, with the middleware's request id. */
function from(ip: string, tenant: TestTenant = a): void {
  used.add(ip);
  request.headers = new Map([
    ["host", `${tenant.slug}.localhost:3000`],
    ["x-forwarded-for", ip],
    ["x-request-id", `req-${randomUUID()}`],
  ]);
  request.cookies = new Map();
}

/** Full buckets for the identifiers and IPs these tests use: the limiter (D28) is not what is tested here. */
async function refill(): Promise<void> {
  const keys = [
    ...[...used].map((ip) => rateLimitKey("login_ip", [ip])),
    ...[victim, a.admin, a.manager, b.employee].map((user) => rateLimitKey("login", [user.email])),
    ...["emp-l1", "adm-l1", "nobody-l1"].map((number) => rateLimitKey("login", [a.slug, number])),
  ];
  await db.query("DELETE FROM public.rate_limits WHERE action IN ('login', 'login_ip') AND key = ANY($1)", [keys]);
}

async function attempt(identifier: string, typed: string, ip: string): Promise<{ result: { error?: string }; ms: number }> {
  await refill();
  from(ip);
  authCalls.mockClear();
  const started = performance.now();
  const result = await signIn({ identifier, password: typed });
  const ms = performance.now() - started;
  await settle();
  return { result, ms };
}

/** `n` refused attempts from `ip`, alternating the email and the number of the victim. */
async function failures(n: number, ip: string, user: TestUser = victim, number = "EMP-L1"): Promise<void> {
  for (let i = 0; i < n; i++) {
    const { result } = await attempt(i % 2 ? number : user.email, WRONG, ip);
    expect(result, `failure ${i + 1} from ${ip}`).toEqual({ error: FAILED });
  }
}

/** The claims of the session the action stored in the cookies, or null without one. */
function sessionClaims(): Record<string, unknown> | null {
  const chunks = [...request.cookies].filter(([name]) => name.includes("auth-token")).sort(([x], [y]) => x.localeCompare(y));
  if (chunks.length === 0) return null;
  const raw = chunks.map(([, value]) => value).join("");
  const session = JSON.parse(Buffer.from(raw.slice("base64-".length), "base64url").toString("utf8")) as { access_token: string };
  return claimsOf(session.access_token);
}

interface IpRow {
  failures: number;
  lock_step: number;
  locked: boolean;
  minutes: number | null;
}

/** This IP's count, step and lock on the account (the lock's length in whole minutes), or null without a row. */
async function ipRow(userId: string, ip: string): Promise<IpRow | null> {
  const { rows } = await db.query<IpRow>(
    `SELECT failures, lock_step, coalesce(locked_until > now(), false) AS locked,
            round(extract(epoch FROM locked_until - last_failure_at) / 60)::int AS minutes
       FROM public.account_login_failures WHERE user_id = $1 AND ip_hash = $2`,
    [userId, hashOf(ip)],
  );
  return rows[0] ?? null;
}

interface StateRow {
  login_failures: number;
  locked: boolean;
  minutes: number | null;
  notified: boolean;
}

async function stateOf(userId: string): Promise<StateRow | null> {
  const { rows } = await db.query<StateRow>(
    `SELECT login_failures, coalesce(locked_until > now(), false) AS locked,
            round(extract(epoch FROM locked_until - updated_at) / 60)::int AS minutes, lock_notified_at IS NOT NULL AS notified
       FROM public.account_security_states WHERE user_id = $1`,
    [userId],
  );
  return rows[0] ?? null;
}

/** ACCOUNT_LOCKED entries written since the test began. */
async function locks(userId: string): Promise<unknown[]> {
  const { rows } = await db.query(
    `SELECT tenant_id::text, actor_kind, user_id, entity, diff FROM public.audit_logs
      WHERE action = 'ACCOUNT_LOCKED' AND entity_id = $1 AND created_at > $2::timestamptz ORDER BY created_at, id`,
    [userId, since],
  );
  return rows;
}

/** The lock warnings queued since the test began, for an address. */
async function notices(to: string): Promise<unknown[]> {
  const { rows } = await db.query<{ data: unknown }>(
    `SELECT data FROM pgboss.job WHERE name = 'email.send' AND data->>'template' = 'account_locked' AND data->>'to' = $1
        AND created_on > $2::timestamptz ORDER BY created_on`,
    [to, since],
  );
  return rows.map((row) => row.data);
}

async function setLockout(threshold: number | null, steps = "{1,5,15}"): Promise<void> {
  await db.query("UPDATE public.tenant_login_policies SET lockout_threshold = $2, lockout_steps_minutes = $3 WHERE tenant_id = $1", [
    a.id,
    threshold,
    steps,
  ]);
}

/** As if the locks had ended: every lock of the account in the past. */
async function expire(userId: string): Promise<void> {
  await db.query("UPDATE public.account_login_failures SET locked_until = now() - interval '1 second' WHERE user_id = $1 AND locked_until IS NOT NULL", [userId]);
  await db.query("UPDATE public.account_security_states SET locked_until = now() - interval '1 second' WHERE user_id = $1 AND locked_until IS NOT NULL", [userId]);
}

async function clearLockout(): Promise<void> {
  await db.query("DELETE FROM public.account_login_failures WHERE tenant_id = ANY($1::uuid[])", [[a.id, b.id]]);
  await db.query(
    `UPDATE public.account_security_states
        SET login_failures = 0, login_failures_since = NULL, locked_until = NULL, lock_notified_at = NULL
      WHERE tenant_id = ANY($1::uuid[])`,
    [[a.id, b.id]],
  );
}

async function tableCounts(): Promise<{ failures: number; states: number; locked: number }> {
  const { rows } = await db.query<{ failures: number; states: number; locked: number }>(
    `SELECT (SELECT count(*)::int FROM public.account_login_failures) AS failures,
            (SELECT count(*)::int FROM public.account_security_states) AS states,
            (SELECT count(*)::int FROM public.audit_logs WHERE action = 'ACCOUNT_LOCKED') AS locked`,
  );
  return rows[0]!;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  victim = a.employee;
  await db.query("UPDATE public.users SET employee_id = 'EMP-L1' WHERE id = $1", [victim.userId]);
  await db.query("UPDATE public.users SET employee_id = 'ADM-L1' WHERE id = $1", [a.admin.userId]);
}, 120_000);

beforeEach(async () => {
  await db.query("UPDATE public.tenant_login_policies SET login_identifier = 'both', mfa_required_for = 'admins' WHERE tenant_id = ANY($1::uuid[])", [
    [a.id, b.id],
  ]);
  await setLockout(3);
  await clearLockout();
  await refill();
  authCalls.mockClear();
  since = (await db.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0].now;
});

afterAll(async () => {
  try {
    await db.query("DELETE FROM pgboss.job WHERE name = 'email.send' AND data->>'tenantId' = ANY($1)", [[a.id, b.id]]);
    await world.cleanup();
  } finally {
    authCalls.mockRestore();
    await prisma.$disconnect();
    await app.end();
    await db.end();
  }
});

describe("the lockout's functions and table (20261227000200)", () => {
  it("are SECURITY DEFINER, owned by postgres, with an empty search_path; prisma_app alone runs the five the app calls, nobody the helpers", async () => {
    const { rows } = await db.query(
      `SELECT p.oid::regprocedure::text AS fn, p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS config,
              ARRAY(SELECT r FROM unnest($1::text[]) r WHERE has_function_privilege(r, p.oid, 'EXECUTE') ORDER BY 1) AS executors
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('login_lockout_account', 'login_lockout_is_owner', 'login_locked', 'record_login_failure',
                            'record_login_success', 'locked_accounts', 'unlock_account')
        ORDER BY 1`,
      [ROLES],
    );
    const fn = (name: string, executors: string[]) => ({ fn: name, definer: true, owner: "postgres", config: ['search_path=""'], executors });
    expect(rows).toEqual([
      fn("locked_accounts()", ["prisma_app"]),
      fn("login_locked(text,text)", ["prisma_app"]),
      fn("login_lockout_account(text)", []),
      fn("login_lockout_is_owner(uuid,uuid)", []),
      fn("record_login_failure(text,text)", ["prisma_app"]),
      fn("record_login_success(text,text)", ["prisma_app"]),
      fn("unlock_account(uuid,inet,text)", ["prisma_app"]),
    ]);
  });

  it("keeps account_login_failures behind ENABLE and FORCE RLS, with no grant but service_role's SELECT and no DELETE for authenticated", async () => {
    const { rows } = await db.query(
      `SELECT c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
              ARRAY(SELECT r || ':' || p FROM unnest($1::text[]) r, unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p
                     WHERE has_table_privilege(r, c.oid, p) ORDER BY 1) AS privileges,
              ARRAY(SELECT polname || ':' || polpermissive::text FROM pg_policy WHERE polrelid = c.oid ORDER BY 1) AS policies
         FROM pg_class c WHERE c.oid = 'public.account_login_failures'::regclass`,
      [ROLES.filter((role) => role !== "supabase_auth_admin")],
    );
    expect(rows).toEqual([
      { enabled: true, forced: true, privileges: ["service_role:SELECT"], policies: ["account_login_failures_no_direct_access:false"] },
    ]);
    await failures(1, newIp());
    // Neither the Data API nor prisma_app reads or writes the counts; only the functions do.
    for (const client of [world.anon, victim.client, a.admin.client]) {
      const read = await client.from("account_login_failures").select("*");
      expect(read.data).toBeNull();
      expect(read.error?.code).toBe("42501");
    }
    await expect(app.query("SELECT * FROM public.account_login_failures")).rejects.toMatchObject({ code: "42501" });
    await expect(app.query("UPDATE public.account_security_states SET locked_until = NULL")).rejects.toMatchObject({ code: "42501" });
    // The Data API cannot call them either.
    for (const client of [world.anon, victim.client]) {
      const call = await client.rpc("record_login_failure", { p_email: victim.email, p_ip_hash: hashOf("10.0.0.1") });
      expect(call.error?.code, "record_login_failure").toBe("42501");
      const locked = await client.rpc("login_locked", { p_email: victim.email, p_ip_hash: hashOf("10.0.0.1") });
      expect(locked.error?.code, "login_locked").toBe("42501");
    }
  });

  it("writes nothing for an identifier of no account: no row, no audit, no email, and login_locked answers false", async () => {
    const before = await tableCounts();
    const unknownEmail = `nobody-${randomUUID()}@example.test`;
    const ip = newIp();
    for (let i = 0; i < 4; i++) {
      for (const identifier of [unknownEmail, "NOBODY-L1"]) {
        const { result } = await attempt(identifier, WRONG, ip);
        expect(result).toEqual({ error: FAILED });
      }
    }
    expect(await tableCounts()).toEqual(before);
    const { rows } = await app.query(
      `SELECT public.login_locked($1, $2) AS locked,
              (SELECT count(*)::int FROM public.record_login_failure($1, $2)) AS notices`,
      [unknownEmail, hashOf(ip)],
    );
    expect(rows).toEqual([{ locked: false, notices: 0 }]);
    expect(await tableCounts()).toEqual(before);
  });
});

describe("signIn with the lockout (D68, PR 6d-1)", () => {
  it("counts per account: the email and the number of one person add up, and T failures lock that IP alone", async () => {
    const x = newIp();
    await failures(2, x);
    expect(await ipRow(victim.userId, x)).toMatchObject({ failures: 2, lock_step: 0, locked: false });
    expect(await stateOf(victim.userId)).toMatchObject({ login_failures: 2, locked: false });
    // The third, by number: the IP is locked for the first step (1 minute).
    await failures(1, x, victim, "emp-l1");
    expect(await ipRow(victim.userId, x)).toEqual({ failures: 0, lock_step: 1, locked: true, minutes: 1 });
    expect(await stateOf(victim.userId)).toMatchObject({ login_failures: 3, locked: false, notified: true });
    expect(await locks(victim.userId)).toEqual([
      { tenant_id: a.id, actor_kind: "platform", user_id: null, entity: "user", diff: { scope: "ip", minutes: 1 } },
    ]);
    expect(await notices(victim.email)).toEqual([{ tenantId: a.id, to: victim.email, template: "account_locked", data: { lockedForMinutes: 1 } }]);

    // The right password from that IP, by email and by number: refused as a wrong one, with a random password.
    for (const identifier of [victim.email, "EMP-L1"]) {
      const { result, ms } = await attempt(identifier, password, x);
      expect(result, identifier).toEqual({ error: FAILED });
      expect(sessionClaims(), identifier).toBeNull();
      expect(sent(), identifier).toEqual([{ email: victim.email, password: expect.not.stringMatching(`^${password}$`) }]);
      expect(ms, identifier).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    }
    // Another IP is not locked out: the right password signs in there.
    const y = newIp();
    await refill();
    from(y);
    await expect(signIn({ identifier: "EMP-L1", password })).resolves.toEqual({});
    expect(sessionClaims()).toMatchObject({ sub: victim.authId, tenant_id: a.id });
    // Its sign-in reset the account's count, not x's lock.
    expect(await stateOf(victim.userId)).toMatchObject({ login_failures: 0 });
    expect(await ipRow(victim.userId, x)).toMatchObject({ lock_step: 1, locked: true });
  });

  it("does not count attempts during a lock, and a lock ends with its time; each lock of an IP takes the next step, up to the last", async () => {
    const x = newIp();
    await failures(3, x);
    await failures(4, x);
    expect(await ipRow(victim.userId, x)).toEqual({ failures: 0, lock_step: 1, locked: true, minutes: 1 });
    expect(await stateOf(victim.userId)).toMatchObject({ login_failures: 3 });
    for (const [step, minutes] of [
      [2, 5],
      [3, 15],
      [3, 15],
    ] as const) {
      await expire(victim.userId);
      await failures(3, x);
      expect(await ipRow(victim.userId, x), `step ${step}`).toEqual({ failures: 0, lock_step: step, locked: true, minutes });
    }
    // When it ends, the right password signs in from that IP, and its count and step start again.
    await expire(victim.userId);
    await refill();
    from(x);
    await expect(signIn({ identifier: victim.email, password })).resolves.toEqual({});
    expect(await ipRow(victim.userId, x)).toEqual({ failures: 0, lock_step: 0, locked: false, minutes: null });
  });

  it("counts in a fixed window of 15 minutes, and starts the steps again after a day without failures from the IP", async () => {
    const x = newIp();
    await failures(2, x);
    await db.query(
      "UPDATE public.account_login_failures SET window_started_at = now() - interval '15 minutes 1 second' WHERE user_id = $1",
      [victim.userId],
    );
    await failures(1, x);
    expect(await ipRow(victim.userId, x)).toMatchObject({ failures: 1, lock_step: 0, locked: false });
    await failures(2, x);
    expect(await ipRow(victim.userId, x)).toMatchObject({ lock_step: 1, locked: true });
    await expire(victim.userId);
    await failures(3, x);
    expect(await ipRow(victim.userId, x)).toMatchObject({ lock_step: 2, minutes: 5 });
    // A day without failures from x: its row goes, and the next lock is the first step again. (The account-wide
    // count, 8 by now, would lock the account at the next failure: it is not what this part is about.)
    await expire(victim.userId);
    await db.query("UPDATE public.account_security_states SET login_failures = 0, login_failures_since = NULL WHERE user_id = $1", [
      victim.userId,
    ]);
    await db.query("UPDATE public.account_login_failures SET last_failure_at = now() - interval '1 day 1 second' WHERE user_id = $1", [
      victim.userId,
    ]);
    await failures(3, x);
    expect(await ipRow(victim.userId, x)).toEqual({ failures: 0, lock_step: 1, locked: true, minutes: 1 });
  });

  it("locks the account from every IP after 3·T failures from any IP, for least(15, the last step), and warns the person once in 24 h", async () => {
    // Two failures from each of four IPs, then one more: 9 = 3·T, no IP reaching T.
    const ips = [newIp(), newIp(), newIp(), newIp(), newIp()];
    for (const ip of ips.slice(0, 4)) await failures(2, ip);
    expect(await stateOf(victim.userId)).toMatchObject({ login_failures: 8, locked: false });
    await failures(1, ips[4]!);
    expect(await stateOf(victim.userId)).toMatchObject({ login_failures: 0, locked: true, minutes: 15, notified: true });
    expect(await locks(victim.userId)).toEqual([
      expect.objectContaining({ actor_kind: "platform", user_id: null, diff: { scope: "account", minutes: 15 } }),
    ]);
    // A new IP with the right password: refused as a wrong one.
    const fresh = newIp();
    const { result, ms } = await attempt("EMP-L1", password, fresh);
    expect(result).toEqual({ error: FAILED });
    expect(sessionClaims()).toBeNull();
    expect(sent()).toEqual([{ email: victim.email, password: expect.not.stringMatching(`^${password}$`) }]);
    expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    // One email, to the account's address, with the lock's minutes and no link.
    expect(await notices(victim.email)).toEqual([{ tenantId: a.id, to: victim.email, template: "account_locked", data: { lockedForMinutes: 15 } }]);
    expect(JSON.stringify(await notices(victim.email))).not.toMatch(/https?:/);

    // With a shorter last step the account's lock is that step; a second lock within 24 h is audited, not emailed again.
    await expire(victim.userId);
    await setLockout(3, "{1,2}");
    for (const ip of [newIp(), newIp(), newIp(), newIp()]) await failures(2, ip);
    await failures(1, newIp());
    expect(await stateOf(victim.userId)).toMatchObject({ locked: true, minutes: 2 });
    expect(await locks(victim.userId)).toHaveLength(2);
    expect(await notices(victim.email)).toHaveLength(1);
  });

  it("never locks an Owner's whole account, though an IP of theirs is locked as anyone's", async () => {
    const owner = a.admin;
    for (const ip of [newIp(), newIp(), newIp(), newIp(), newIp()]) await failures(2, ip, owner, "ADM-L1");
    // No account-wide count is kept for an Owner.
    expect(await stateOf(owner.userId)).toMatchObject({ login_failures: 0, locked: false });
    await refill();
    from(newIp());
    await expect(signIn({ identifier: "ADM-L1", password })).resolves.toEqual({});
    // Decision 17: the Owner's password token waits for the MFA step.
    expect(sessionClaims()).toMatchObject({ sub: owner.authId, aal: "aal1" });

    const x = newIp();
    await failures(3, x, owner, "ADM-L1");
    expect(await ipRow(owner.userId, x)).toMatchObject({ lock_step: 1, locked: true });
    const { result } = await attempt(owner.email, password, x);
    expect(result).toEqual({ error: FAILED });
    expect(await locks(owner.userId)).toEqual([expect.objectContaining({ diff: { scope: "ip", minutes: 1 } })]);
    // A lock stored for an Owner before they became one does not apply.
    await db.query(
      `INSERT INTO public.account_security_states (user_id, tenant_id, locked_until) VALUES ($1, $2, now() + interval '10 minutes')
       ON CONFLICT (user_id) DO UPDATE SET locked_until = EXCLUDED.locked_until`,
      [owner.userId, a.id],
    );
    await refill();
    from(newIp());
    await expect(signIn({ identifier: owner.email, password })).resolves.toEqual({});
  });

  it("answers a locked account, an unknown account and a wrong password alike: one text, one call to Auth, no sooner than the floor", async () => {
    const x = newIp();
    await failures(3, x);
    const reserved = expect.stringMatching(new RegExp(`@${RESERVED_ACCOUNT_DOMAIN.replace(".", "\\.")}$`));
    const unknownEmail = `nobody-${randomUUID()}@example.test`;
    const cases: [string, string, string, string, { email: unknown; password: unknown }][] = [
      ["a locked account, the right password, by email", victim.email, password, x, { email: victim.email, password: expect.not.stringMatching(`^${password}$`) }],
      ["a locked account, the right password, by number", "EMP-L1", password, x, { email: victim.email, password: expect.not.stringMatching(`^${password}$`) }],
      ["a locked account, a wrong password", victim.email, WRONG, x, { email: victim.email, password: expect.not.stringMatching(`^${WRONG}$`) }],
      ["an unknown email", unknownEmail, password, newIp(), { email: unknownEmail, password }],
      ["an unknown number", "NOBODY-L1", password, newIp(), { email: reserved, password }],
      ["a wrong password", a.manager.email, WRONG, newIp(), { email: a.manager.email, password: WRONG }],
    ];
    for (const [what, identifier, typed, ip, call] of cases) {
      const { result, ms } = await attempt(identifier, typed, ip);
      expect(result, what).toEqual({ error: FAILED });
      expect(sessionClaims(), what).toBeNull();
      expect(sent(), what).toEqual([call]);
      expect(ms, what).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    }
    // The attempts during the lock were not counted.
    expect(await ipRow(victim.userId, x)).toMatchObject({ failures: 0, lock_step: 1, locked: true });

    // The whole account locked (3·T = 9 counted failures from any IP): a new address meets it alike.
    await failures(3, newIp());
    await failures(3, newIp());
    expect(await stateOf(victim.userId)).toMatchObject({ locked: true });
    for (const identifier of [victim.email, "EMP-L1"]) {
      const what = `the whole account locked, the right password, from a new IP, by ${identifier}`;
      const { result, ms } = await attempt(identifier, password, newIp());
      expect(result, what).toEqual({ error: FAILED });
      expect(sessionClaims(), what).toBeNull();
      expect(sent(), what).toEqual([{ email: victim.email, password: expect.not.stringMatching(`^${password}$`) }]);
      expect(ms, what).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    }
  });

  it("never counts an email the tenant refuses (sign-in by number only): it can never sign in, so it writes nothing, as an identifier of no account", async () => {
    await db.query("UPDATE public.tenant_login_policies SET login_identifier = 'employee_id' WHERE tenant_id = $1", [a.id]);
    const x = newIp();
    const before = await tableCounts();
    for (let i = 0; i < 4; i++) {
      const { result, ms } = await attempt(victim.email, password, x);
      expect(result).toEqual({ error: FAILED });
      expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    }
    expect(await tableCounts()).toEqual(before);
    expect(await ipRow(victim.userId, x)).toBeNull();
    expect(await notices(victim.email)).toEqual([]);
    // The number, which the policy lets in, was never locked by them.
    const { result } = await attempt("EMP-L1", password, x);
    expect(result).toEqual({});
  });

  it("never counts a limiter's refusal (D28) nor an Auth failure that is not a refusal of the credentials", async () => {
    const x = newIp();
    // Five attempts spend the email's bucket; the sixth is the limiter's, before the lookup.
    for (let i = 0; i < 5; i++) {
      from(x);
      if (i === 0) await refill();
      const result = await signIn({ identifier: victim.email, password: WRONG });
      if (i < 3) expect(result).toEqual({ error: FAILED });
    }
    // T = 3: the third locked x; the two during the lock were not counted.
    expect(await ipRow(victim.userId, x)).toMatchObject({ failures: 0, lock_step: 1, locked: true });
    await expire(victim.userId);
    from(x);
    authCalls.mockClear();
    const limited = await signIn({ identifier: victim.email, password: WRONG });
    expect(limited.error).toMatch(LIMITED);
    expect(sent()).toEqual([]);
    expect(await ipRow(victim.userId, x)).toMatchObject({ failures: 0, lock_step: 1, locked: false });

    // Auth's own limiter (429) or Auth failing (500): logged, not counted.
    for (const status of [429, 500]) {
      const ip = newIp();
      await refill();
      from(ip);
      authCalls.mockResolvedValueOnce({ data: { user: null, session: null }, error: Object.assign(new Error("auth"), { status, name: "AuthApiError" }) } as never);
      await expect(signIn({ identifier: victim.email, password: WRONG }), String(status)).resolves.toMatchObject({ error: expect.any(String) });
      expect(await ipRow(victim.userId, ip), String(status)).toBeNull();
    }
  });

  it("with the lockout off counts nothing, and a lock stored before does not apply", async () => {
    const x = newIp();
    await failures(3, x);
    expect(await ipRow(victim.userId, x)).toMatchObject({ locked: true });
    await setLockout(null);
    const before = await tableCounts();
    await failures(4, newIp());
    expect(await tableCounts()).toEqual(before);
    await refill();
    from(x);
    await expect(signIn({ identifier: victim.email, password })).resolves.toEqual({});
  });

  it("keeps one tenant's count off another's: b's person is not locked by a's failures", async () => {
    const x = newIp();
    await failures(3, x);
    await refill();
    from(x, b);
    await expect(signIn({ identifier: b.employee.email, password })).resolves.toEqual({});
    expect(await stateOf(b.employee.userId)).toBeNull();
  });
});

describe("signIn when the lockout cannot answer (D68, PR 6d-1)", () => {
  const reports: string[] = [];
  const collect = { report: (event: string) => void reports.push(event) };

  beforeAll(() => {
    setErrorReporter(collect);
  });
  afterAll(() => {
    setErrorReporter(jsonLogReporter);
  });
  beforeEach(() => {
    reports.length = 0;
  });

  /** Runs `fn` while prisma_app cannot execute `fn`, as if the function were broken. */
  async function withoutExecute<T>(fn: string, body: () => Promise<T>): Promise<T> {
    await db.query(`REVOKE EXECUTE ON FUNCTION ${fn} FROM prisma_app`);
    try {
      return await body();
    } finally {
      await db.query(`GRANT EXECUTE ON FUNCTION ${fn} TO prisma_app`);
    }
  }

  it("refuses when whether a lock applies is unknown (fails closed): no call to Auth, the request id in the text, after the floor", async () => {
    await withoutExecute("public.login_locked(text, text)", async () => {
      for (const identifier of [victim.email, "EMP-L1"]) {
        const { result, ms } = await attempt(identifier, password, newIp());
        expect(result.error, identifier).toMatch(CHECK_FAILED);
        expect(sent(), identifier).toEqual([]);
        expect(ms, identifier).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
      }
    });
    expect(reports).toEqual(["auth.lockout_check_failed", "auth.lockout_check_failed"]);
  });

  it("answers a failure it cannot count as any wrong password, and reports it; nothing is kept", async () => {
    const x = newIp();
    await withoutExecute("public.record_login_failure(text, text)", async () => {
      const { result, ms } = await attempt(victim.email, WRONG, x);
      expect(result).toEqual({ error: FAILED });
      expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    });
    expect(reports).toEqual(["auth.lockout_record_failed"]);
    expect(await ipRow(victim.userId, x)).toBeNull();
  });

  it("keeps the answer of any wrong password when even the reporter fails while counting", async () => {
    setErrorReporter({
      report: () => {
        throw new Error("the reporter is down");
      },
    });
    try {
      await withoutExecute("public.record_login_failure(text, text)", async () => {
        const { result, ms } = await attempt(victim.email, WRONG, newIp());
        expect(result).toEqual({ error: FAILED });
        expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
      });
    } finally {
      setErrorReporter(collect);
    }
  });

  it("signs in when the count cannot be reset, and reports it; the count stays until its window ends", async () => {
    const x = newIp();
    await failures(1, x);
    await withoutExecute("public.record_login_success(text, text)", async () => {
      const { result } = await attempt(victim.email, password, x);
      expect(result).toEqual({});
    });
    expect(reports).toEqual(["auth.lockout_reset_failed"]);
    expect(await ipRow(victim.userId, x)).toMatchObject({ failures: 1 });
  });

  it("answers at the floor when counting is slow, and the count lands after the answer", async () => {
    const x = newIp();
    await db.query("INSERT INTO public.account_security_states (user_id, tenant_id) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING", [
      victim.userId,
      a.id,
    ]);
    // Another transaction holds the account's row, so record_login_failure waits on it for 2 s.
    const blocker = new pg.Client({ connectionString: env.dbUrl });
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM public.account_security_states WHERE user_id = $1 FOR UPDATE", [victim.userId]);
      const released = new Promise<void>((resolve, reject) => {
        setTimeout(() => blocker.query("COMMIT").then(() => resolve(), reject), 2_000);
      });
      const { result, ms } = await attempt(victim.email, WRONG, x);
      expect(result).toEqual({ error: FAILED });
      expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
      expect(ms, "the answer does not wait for the count past the floor").toBeLessThan(1_500);
      await released;
      await expect.poll(async () => (await ipRow(victim.userId, x))?.failures, { timeout: 5_000 }).toBe(1);
      expect(await stateOf(victim.userId)).toMatchObject({ login_failures: 1 });
    } finally {
      await blocker.end();
    }
    expect(reports).toEqual([]);
  });
});
