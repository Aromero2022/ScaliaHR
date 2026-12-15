import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, claimsOf, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6e-1, decision 15) end to end against the local stack: HR's
 * Server Action with the real Auth admin API (the service_role key of the
 * local stack, as the server holds it), the database as prisma_app, and the
 * person's own sign-in and change through the app's Server Actions and Auth
 * with its cookies.
 *
 * HR's session is given to the action (getClaims and the server client stand
 * in for HR's request); the person's requests run on the real ones.
 *
 * - The action refuses without the key, with view, at AAL1, over another
 *   tenant's person, over HR's own account and for anything zod refuses, and
 *   changes nothing.
 * - The temporary password meets the tenant's policy, comes back once, ends
 *   every session of the person (Auth itself) and opens only the required
 *   change: the token has no tenant until the person sets their own password,
 *   after which the temporary one no longer signs in. Past its 24 hours, it
 *   does not sign in at all.
 * - The audit chain USER_PASSWORD_RESET → PASSWORD_CHANGED_AFTER_RESET and the
 *   Owners' two notices; no table, job, log line or report holds a password.
 * - When Auth refuses, does not answer, has no key, or the record fails after
 *   Auth set it, the outcome is audited and HR reads the matching message.
 */

const request = { headers: new Map<string, string>(), cookies: new Map<string, string>() };
vi.mock("server-only", () => ({}));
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
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-temporary-password" }) }));

/** HR's request: while set, getClaims and the server client answer as HR; otherwise the real ones read the cookies. */
const hrRequest: { claims: Record<string, unknown> | null; client: SupabaseClient | null } = { claims: null, client: null };
vi.mock("@/lib/supabase/claims", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/claims")>();
  return { ...actual, getClaims: async () => (hrRequest.claims ? hrRequest.claims : actual.getClaims()) };
});
vi.mock("@/lib/supabase/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/server")>();
  return { ...actual, createClient: async () => (hrRequest.client ? hrRequest.client : actual.createClient()) };
});

const env = integrationEnv();
const enqueuerUrl = process.env.EMAIL_ENQUEUER_TEST_DB_URL;
if (!enqueuerUrl) throw new Error("EMAIL_ENQUEUER_TEST_DB_URL is missing: run scripts/run-integration-tests.sh, which sets the test passwords.");
process.env.DATABASE_URL = env.prismaAppDbUrl;
process.env.NEXT_PUBLIC_SUPABASE_URL = env.supabaseUrl;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = env.anonKey;
process.env.EMAIL_ENQUEUE_DATABASE_URL = enqueuerUrl;
// auth-admin.ts reads it when it is called, as the server does (env.serviceKey is the local stack's).
process.env.SUPABASE_SERVICE_ROLE_KEY = env.serviceKey;

const { setTemporaryPasswordAction } = await import("@/app/(protected)/admin-center/user-accounts/reset/actions");
const { setTemporaryPassword } = await import("@/lib/auth/temporary-password-admin");
const { setAuthUserPassword } = await import("@/lib/auth/auth-admin");
const { signIn } = await import("@/app/login/actions");
const { changePassword } = await import("@/app/password-change/actions");
const { getClaims } = await import("@/lib/supabase/claims");
const { newPasswordSchema, PLATFORM_PASSWORD_FLOOR } = await import("@/lib/auth/password-policy");
const { messages } = await import("@/lib/i18n/es-MX");
const { setErrorReporter, jsonLogReporter } = await import("@/lib/log/report");
const { prisma } = await import("@/lib/db/tenant-client");
const { rateLimitKey } = await import("@/lib/rate-limit");

const e = messages.temporaryPassword.errors;
/** A refusal that went through safeError: the text and the request id. */
const coded = (text: string) => `${text} Código: req-temporary-password`;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
/** The password world gives every account it creates. */
const worldPassword = (world as unknown as { password: string }).password;

let a: TestTenant;
let b: TestTenant;
/** admin.reset_user_access (edit) over everyone in a. */
let hr: TestUser;
/** The key at view only. */
let viewer: TestUser;
/** The key (edit) in b. */
let hrB: TestUser;
/** When the running test began. */
let since = "";
/** Every report: its event, context, and the error's text and fields (where a password could leak). */
const reported: { event: string; context: unknown; detail: string }[] = [];
const logged: string[] = [];

interface Person extends TestUser {
  number: string;
  /** The reserved address Auth holds: the person signs in by number only. */
  reserved: string;
  /** A session opened before the reset. */
  earlier: { access_token: string; refresh_token: string };
}

/** A new password that meets the floor and the default policy. */
const fresh = () => `Propia-${randomUUID()}-Aa1`;

function anonAuth() {
  return createClient(env.supabaseUrl, env.anonKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth;
}

/** Whether Auth takes this password for the account: a sign-in of its own, outside the request's cookies. */
async function signsInWith(email: string, candidate: string): Promise<boolean> {
  const { data, error } = await anonAuth().signInWithPassword({ email, password: candidate });
  return !error && Boolean(data.session);
}

/** A person of `tenant` with no email of their own (6c's reserved address), signed in once before any reset. */
async function numberPerson(tenant: TestTenant = a): Promise<Person> {
  const user = await world.addMember(tenant.id, "employee");
  const number = `T-${randomUUID().slice(0, 8)}`;
  const reserved = `${randomUUID()}@accounts.invalid`;
  await db.query("UPDATE public.users SET employee_id = $2 WHERE id = $1", [user.userId, number]);
  const { error } = await world.svc.auth.admin.updateUserById(user.authId, { email: reserved, email_confirm: true });
  if (error) throw new Error(`the reserved address was refused: ${error.message}`);
  const earlier = await world.session(reserved);
  return { ...user, number, reserved, earlier };
}

/** HR's request with these claims (the action reads them as getClaims() would after verifying the token). */
function asHr(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2"): void {
  hrRequest.claims = { userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal, mfaStep: false, passwordChange: false, expiresAt: 0 };
  hrRequest.client = user.client;
}

/** The person's own request: the real claims and client, from the cookies of the app's sign-in on the tenant's host. */
function asPerson(tenant: TestTenant): void {
  hrRequest.claims = null;
  hrRequest.client = null;
  request.headers = new Map([
    ["host", `${tenant.slug}.localhost:3000`],
    ["x-forwarded-for", `198.51.100.${Math.floor(Math.random() * 250) + 1}`],
    ["user-agent", "vitest-temporary-person"],
  ]);
  request.cookies = new Map();
}

async function sessionsOf(user: TestUser): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM auth.sessions WHERE user_id = $1", [user.authId]);
  return rows[0]!.n;
}

async function auditsOf(tenant: TestTenant, person: TestUser): Promise<{ action: string; actor: string; diff: Record<string, unknown>; id: string }[]> {
  const { rows } = await db.query(
    `SELECT action, user_id::text AS actor, diff, id::text AS id FROM public.audit_logs
      WHERE tenant_id = $1 AND entity = 'user' AND entity_id = $2
        AND action IN ('USER_PASSWORD_RESET', 'PASSWORD_CHANGED_AFTER_RESET') AND created_at > $3::timestamptz
      ORDER BY created_at, id`,
    [tenant.id, person.userId, since],
  );
  return rows;
}

async function stateOf(person: TestUser): Promise<Record<string, unknown> | null> {
  const { rows } = await db.query(
    `SELECT must_change_password AS must, must_change_reason AS reason, temporary_password_expires_at IS NOT NULL AS expires,
            temporary_password_pending_at IS NOT NULL AS pending
       FROM public.account_security_states WHERE user_id = $1`,
    [person.userId],
  );
  return rows[0] ?? null;
}

async function ownerNotices(tenant: TestTenant): Promise<{ to: unknown; data: Record<string, unknown> }[]> {
  const { rows } = await db.query<{ job: { to: unknown; data: Record<string, unknown> } }>(
    `SELECT data AS job FROM pgboss.job
      WHERE name = 'email.send' AND data->>'template' = 'account_password_reset_notice' AND data->>'tenantId' = $1
        AND created_on > $2::timestamptz
      ORDER BY created_on`,
    [tenant.id, since],
  );
  return rows.map((row) => ({ to: row.job.to, data: row.job.data }));
}

/** A password HR was never shown leaves no trace: no report (its error and fields too), log line, audit entry or table. */
async function leaksNowhere(person: TestUser, password: string): Promise<void> {
  expect(password.length).toBeGreaterThan(0);
  expect(JSON.stringify(reported)).not.toContain(password);
  expect(logged.filter((line) => line.includes(password))).toEqual([]);
  expect(JSON.stringify(await auditsOf(a, person))).not.toContain(password);
  expect(await tablesHolding(password)).toEqual([]);
}

/** Every table of these schemas (a partitioned table with its partitions) whose row text holds `secret`. */
async function tablesHolding(secret: string): Promise<string[]> {
  const { rows: tables } = await db.query<{ name: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'auth', 'pgboss') AND c.relkind IN ('r', 'p') AND NOT c.relispartition`,
  );
  const holding: string[] = [];
  for (const { name } of tables) {
    const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${name} x WHERE strpos(x::text, $1) > 0`, [secret]);
    if (rows[0]!.n > 0) holding.push(name);
  }
  return holding;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  for (const tenant of [a, b]) {
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600`,
      [tenant.id],
    );
  }
  const withKey = async (tenant: TestTenant, action: "view" | "edit") => {
    const member = await world.addMember(tenant.id, "employee");
    await world.grantRoleTo(
      tenant.id,
      await world.createCustomRole(tenant.id, [["admin_center.access", "view"], ["admin.reset_user_access", action]], "all"),
      member.userId,
    );
    return member;
  };
  hr = await withKey(a, "edit");
  viewer = await withKey(a, "view");
  hrB = await withKey(b, "edit");
  // 6c: the tenants sign in by employee number only, so a reserved address has a way in.
  await db.query("UPDATE public.tenant_login_policies SET login_identifier = 'employee_id' WHERE tenant_id = ANY($1::uuid[])", [[a.id, b.id]]);
  setErrorReporter({
    report: (event, error, context, fields) =>
      reported.push({ event, context, detail: `${String(error)} ${error instanceof Error ? (error.stack ?? "") : ""} ${JSON.stringify(fields ?? {})}` }),
  });
  for (const method of ["log", "error", "warn", "info"] as const) {
    const original = console[method].bind(console);
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
      original(...args);
    });
  }
}, 120_000);

beforeEach(async () => {
  since = (await db.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0]!.now;
  reported.length = 0;
  request.headers = new Map([
    ["host", "localhost:3000"],
    ["x-forwarded-for", "203.0.113.90"],
    ["user-agent", "vitest-temporary-hr"],
  ]);
  request.cookies = new Map();
});

afterAll(async () => {
  try {
    setErrorReporter(jsonLogReporter);
    vi.restoreAllMocks();
    // The notices this file queued would wait for the worker suite's first worker, which runs next in CI.
    await db.query("DELETE FROM pgboss.job WHERE name = 'email.send' AND data->>'tenantId' = ANY($1::text[])", [[a.id, b.id]]);
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await db.end();
  }
});

describe("HR's temporary password, end to end (D68, PR 6e-1)", () => {
  it("is shown once, ends every session, opens only the required change, and stops working once the person sets their own", async () => {
    const person = await numberPerson();
    expect(await sessionsOf(person)).toBeGreaterThan(0);
    // A policy above the platform's floor: the temporary password must meet it (6b-2).
    await db.query("UPDATE public.tenant_login_policies SET password_min_length = 20, password_require_symbol = true WHERE tenant_id = $1", [a.id]);

    asHr(a, hr);
    const created = await setTemporaryPasswordAction({ personId: person.userId });
    if (!created.success) throw new Error(created.error);
    const temporary = created.data.temporaryPassword;
    expect(created.data).toEqual({
      temporaryPassword: temporary,
      personName: "employee Integration",
      expiresAt: expect.any(String),
      ownersNotified: true,
    });
    expect(newPasswordSchema({ minLength: 20, requireSymbol: true }).safeParse(temporary).success).toBe(true);

    // Auth ended every session: the one opened before cannot renew, and none is left.
    expect((await anonAuth().refreshSession({ refresh_token: person.earlier.refresh_token })).error).not.toBeNull();
    expect(await sessionsOf(person)).toBe(0);
    expect(await signsInWith(person.reserved, worldPassword)).toBe(false);
    expect(await stateOf(person)).toEqual({ must: true, reason: "reset", expires: true, pending: false });

    // The person signs in by number with it: the token carries no tenant, only the required change.
    asPerson(a);
    await expect(signIn({ identifier: person.number, password: temporary })).resolves.toEqual({ passwordChange: true });
    expect(await getClaims()).toMatchObject({ userId: person.authId, tenantId: null, passwordChange: true });
    const { data: direct } = await anonAuth().signInWithPassword({ email: person.reserved, password: temporary });
    expect(claimsOf(direct.session!.access_token)).toMatchObject({ tenant_id: "", password_change_required: true });
    // The Data API with that token: no tenant in its claims, so no person of the tenant, not even the person.
    const people = (token: string) =>
      createClient(env.supabaseUrl, env.anonKey, {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { persistSession: false, autoRefreshToken: false },
      })
        .from("users")
        .select("id");
    const temporaryRead = await people(direct.session!.access_token);
    expect(temporaryRead).toMatchObject({ error: null, data: [] });

    const own = fresh();
    await expect(changePassword({ currentPassword: temporary, newPassword: own, confirmPassword: own })).resolves.toEqual({
      ok: true,
      signInAgain: false,
    });
    expect(await getClaims()).toMatchObject({ userId: person.authId, tenantId: a.id, passwordChange: false });
    expect(await signsInWith(person.reserved, temporary)).toBe(false);
    expect(await signsInWith(person.reserved, own)).toBe(true);
    // Positive control of the Data API read above: with the person's own password the same read reaches the tenant.
    const { data: after } = await anonAuth().signInWithPassword({ email: person.reserved, password: own });
    const ownRead = await people(after.session!.access_token);
    expect(ownRead.error).toBeNull();
    expect(ownRead.data).toContainEqual({ id: person.userId });
    expect(await stateOf(person)).toEqual({ must: false, reason: null, expires: false, pending: false });

    // The audit chain: HR's entry, then the person's, which names it. No password in either.
    const audits = await auditsOf(a, person);
    expect(audits).toEqual([
      {
        action: "USER_PASSWORD_RESET",
        actor: hr.userId,
        diff: { method: "temporary_password", outcome: "set", expires_at: expect.any(String), unlocked: false },
        id: expect.any(String),
      },
      { action: "PASSWORD_CHANGED_AFTER_RESET", actor: person.userId, diff: { reset_entry: audits[0]!.id }, id: expect.any(String) },
    ]);

    // The Owners: one notice when HR set it and one when the person changed it, with no password and no link.
    const notices = await ownerNotices(a);
    expect(notices).toEqual([
      {
        to: a.admin.email,
        data: { event: "temporary_password_set", personName: "employee Integration", employeeId: person.number, actorName: "employee Integration" },
      },
      {
        to: a.admin.email,
        data: { event: "changed_after_reset", personName: "employee Integration", employeeId: person.number, actorName: null },
      },
    ]);

    // Nothing holds either password: no table of public, auth or pgboss, no log line, no report.
    expect(await tablesHolding(temporary)).toEqual([]);
    expect(await tablesHolding(own)).toEqual([]);
    expect(logged.filter((line) => line.includes(temporary) || line.includes(own))).toEqual([]);
    expect(JSON.stringify(reported)).not.toContain(temporary);
    expect(reported).toEqual([]);
  });

  it("does not sign in once its 24 hours are over (the access token hook refuses it)", async () => {
    const person = await numberPerson();
    asHr(a, hr);
    const created = await setTemporaryPasswordAction({ personId: person.userId });
    if (!created.success) throw new Error(created.error);
    await db.query(
      "UPDATE public.account_security_states SET temporary_password_expires_at = now() - interval '1 second' WHERE user_id = $1",
      [person.userId],
    );
    const { error } = await anonAuth().signInWithPassword({ email: person.reserved, password: created.data.temporaryPassword });
    expect(error?.status).toBe(403);
    expect(await sessionsOf(person)).toBe(0);
  });
});

describe("what the action refuses (D68, PR 6e-1): nothing changes", () => {
  it("refuses a caller with no write tokens left first (limitWrite): no mark, no call to Auth, no audit", async () => {
    const person = await numberPerson();
    asHr(a, hr);
    const key = rateLimitKey("write", [a.id, hr.authId]);
    await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [key]);
    await db.query("INSERT INTO public.rate_limits (key, action, tokens, window_start) VALUES ($1, 'write', 100000, now())", [key]);
    try {
      expect(await setTemporaryPasswordAction({ personId: person.userId })).toEqual({
        success: false,
        error: expect.stringMatching(/^Demasiados intentos\. Intenta de nuevo en /),
      });
    } finally {
      await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [key]);
    }
    expect(await stateOf(person)).toBeNull();
    expect(await auditsOf(a, person)).toEqual([]);
    expect(await signsInWith(person.reserved, worldPassword)).toBe(true);
    expect((await anonAuth().refreshSession({ refresh_token: person.earlier.refresh_token })).error).toBeNull();
  });

  it("refuses no key, view, AAL1, another tenant's person, HR's own account and what zod refuses", async () => {
    const person = await numberPerson();
    for (const [who, arrange, input, error] of [
      ["no key", () => asHr(a, a.employee), { personId: person.userId }, e.noPermission],
      ["view", () => asHr(a, viewer), { personId: person.userId }, e.noPermission],
      ["the tenant's admin role without the key", () => asHr(a, a.admin), { personId: person.userId }, e.noPermission],
      ["AAL1", () => asHr(a, hr, "aal1"), { personId: person.userId }, e.needsMfa],
      ["another tenant's person", () => asHr(b, hrB), { personId: person.userId }, coded(e.noPermission)],
      ["HR's own account", () => asHr(a, hr), { personId: hr.userId }, coded(e.codes["reset.self"])],
      ["not a uuid", () => asHr(a, hr), { personId: "not-a-uuid" }, e.invalidInput],
      ["an extra key", () => asHr(a, hr), { personId: person.userId, tenantId: b.id }, e.invalidInput],
      ["nothing", () => asHr(a, hr), null, e.invalidInput],
    ] as const) {
      arrange();
      expect(await setTemporaryPasswordAction(input), who).toEqual({ success: false, error });
    }
    // The person's password, sessions and state are as they were; nothing was audited or sent.
    expect(await signsInWith(person.reserved, worldPassword)).toBe(true);
    expect((await anonAuth().refreshSession({ refresh_token: person.earlier.refresh_token })).error).toBeNull();
    expect(await stateOf(person)).toBeNull();
    expect(await auditsOf(a, person)).toEqual([]);
    expect(await auditsOf(b, person)).toEqual([]);
    expect(await ownerNotices(a)).toEqual([]);
  });
});

describe("when Auth or the record fails (D68, PR 6e-1): the outcome is audited", () => {
  const scope = () => ({ userId: hr.authId, tenantId: a.id, aal: "aal2" as const });
  const outcomes = async (person: TestUser) => (await auditsOf(a, person)).map((row) => row.diff.outcome);

  it("Auth refuses: nothing changed, audited 'refused', HR reads the generic message", async () => {
    const person = await numberPerson();
    let temporary = "";
    const result = await setTemporaryPassword(scope(), person.userId, async (_authUid, password) => {
      temporary = password;
      return { ok: false, outcome: "refused", status: 422 };
    });
    expect(result).toEqual({ success: false, error: coded(e.error) });
    expect(await outcomes(person)).toEqual(["refused"]);
    expect(await stateOf(person)).toMatchObject({ must: false, pending: false });
    expect(await signsInWith(person.reserved, worldPassword)).toBe(true);
    expect(reported.map((r) => r.event)).toEqual(["temporary_password.auth_refused"]);
    await leaksNowhere(person, temporary);
  });

  it("the server has no key: nothing is sent, audited 'refused'", async () => {
    const person = await numberPerson();
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    let temporary = "";
    try {
      const result = await setTemporaryPassword(scope(), person.userId, (authUid, password, policy) => {
        temporary = password;
        return setAuthUserPassword(authUid, password, policy);
      });
      expect(result).toEqual({ success: false, error: coded(e.error) });
    } finally {
      process.env.SUPABASE_SERVICE_ROLE_KEY = key;
    }
    expect(await outcomes(person)).toEqual(["refused"]);
    expect(await signsInWith(person.reserved, worldPassword)).toBe(true);
    expect(reported.map((r) => r.event)).toEqual(["temporary_password.auth_not_configured"]);
    await leaksNowhere(person, temporary);
  });

  it("Auth does not answer and nothing changed: audited 'unknown'; if it did change, the record proves it and HR gets the password", async () => {
    const person = await numberPerson();
    let unseen = "";
    const silent = await setTemporaryPassword(scope(), person.userId, async (_authUid, password) => {
      unseen = password;
      return { ok: false, outcome: "unknown", status: null };
    });
    expect(silent).toEqual({ success: false, error: coded(e.unknown) });
    expect(await outcomes(person)).toEqual(["unknown"]);
    expect(await signsInWith(person.reserved, worldPassword)).toBe(true);
    await leaksNowhere(person, unseen);

    const late = await setTemporaryPassword(scope(), person.userId, async (...args) => {
      const set = await setAuthUserPassword(...args);
      expect(set).toEqual({ ok: true });
      return { ok: false, outcome: "unknown", status: null };
    });
    if (!late.success) throw new Error(late.error);
    expect(await outcomes(person)).toEqual(["unknown", "set"]);
    expect(await signsInWith(person.reserved, late.data.temporaryPassword)).toBe(true);
  });

  it("Auth set it but the record fails: audited 'not_recorded', HR reads that it was not recorded", async () => {
    const person = await numberPerson();
    let temporary = "";
    const result = await setTemporaryPassword(scope(), person.userId, async (authUid, password, policy) => {
      temporary = password;
      const set = await setAuthUserPassword(authUid, password, policy);
      // The mark goes stale before the record (as if the record came too late): temporary_password_set refuses.
      await db.query(
        "UPDATE public.account_security_states SET temporary_password_pending_at = now() - interval '119 seconds' WHERE user_id = $1",
        [person.userId],
      );
      await db.query("UPDATE public.account_security_states SET password_changed_at = temporary_password_pending_at WHERE user_id = $1", [
        person.userId,
      ]);
      return set;
    });
    expect(result).toEqual({ success: false, error: coded(e.notRecorded) });
    expect(await outcomes(person)).toEqual(["not_recorded"]);
    // No required change was set and the password was never shown: HR makes another one.
    expect(await stateOf(person)).toMatchObject({ must: false, expires: false, pending: false });
    await leaksNowhere(person, temporary);
  });

  it("a second attempt while one is in progress is refused (reset.in_progress) and changes nothing", async () => {
    const person = await numberPerson();
    let second: Awaited<ReturnType<typeof setTemporaryPassword>> | null = null;
    const first = await setTemporaryPassword(scope(), person.userId, async (authUid, password, policy) => {
      // Another tab of the same HR, while Auth is being called: refused before Auth is called a second time.
      second = await setTemporaryPassword(scope(), person.userId, async () => {
        throw new Error("Auth must not be called for an attempt that was refused");
      });
      return setAuthUserPassword(authUid, password, policy);
    });
    expect(second).toEqual({ success: false, error: coded(e.codes["reset.in_progress"]) });
    if (!first.success) throw new Error(first.error);
    expect(await outcomes(person)).toEqual(["set"]);
    expect(await signsInWith(person.reserved, first.data.temporaryPassword)).toBe(true);
  });

  it("the real admin API refuses an account that does not exist: 'refused' with Auth's 4xx, and nothing of the password in the answer", async () => {
    const password = `Pw1-${randomUUID()}-Aa`;
    const result = await setAuthUserPassword(randomUUID(), password, PLATFORM_PASSWORD_FLOOR);
    expect(result).toEqual({ ok: false, outcome: "refused", status: expect.any(Number) });
    if (result.ok) throw new Error("unreachable");
    expect(result.status).toBeGreaterThanOrEqual(400);
    expect(result.status).toBeLessThan(500);
    expect(JSON.stringify(result)).not.toContain(password);
    expect(logged.filter((line) => line.includes(password))).toEqual([]);
  });

  it("the trace search finds a value that is there (positive control of tablesHolding)", async () => {
    const person = await numberPerson();
    const marker = `Marca-${randomUUID()}`;
    await db.query("BEGIN");
    try {
      await db.query("UPDATE public.users SET first_name = $2 WHERE id = $1", [person.userId, marker]);
      expect(await tablesHolding(marker)).toContain("public.users");
    } finally {
      await db.query("ROLLBACK");
    }
    expect(await tablesHolding(marker)).toEqual([]);
  });
});
