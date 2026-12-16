import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, claimsOf, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6d-2, decision 16 as amended on 2026-12-15): «Olvidé mi
 * contraseña» against the local database and the local Auth. next/headers
 * stands in for one request at a time; Supabase Auth with its cookies, the
 * limiters, the lookups, the email queue, Auth's Send Email Hook and the
 * migration's functions (20261228000100) are the real ones. The worker's three
 * steps (prepare, Auth's /recover, the token once) run here as worker_app, as
 * the worker runs them; the worker itself, its email and the pg-boss rows it
 * leaves are in apps/worker/__tests__/integration/password-reset.test.ts.
 *
 * - The request: the same answer and no sooner than FAILED_SIGN_IN_FLOOR_MS for
 *   an account, no account, a locked account, and a failed lookup or queue;
 *   the job names the account and the request only; enqueueing takes well under
 *   the floor; the limiters per IP and per account refuse, and fail closed.
 * - The hook: every type of Auth's emails is answered on purpose (a recovery is
 *   accepted only under the worker's marker; every other type is refused with
 *   422), called directly and through Auth's own endpoints, and Mailpit
 *   receives nothing.
 * - The link: used once, refused when used, expired, unknown or of another
 *   tenant (whose session ends), and refused by the access token hook when the
 *   tenant turned self-service off after it was sent.
 * - The reset: under the tenant's policy, with no current password, ending the
 *   other sessions, clearing the required change and the lockout, audited
 *   without the password or the link; only from the session the link began.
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

/** Failures injected into the real lookup and queue, and how long each real call took. */
const inject = { lookupDown: false, queueDown: false };
const spent = { lookup: [] as number[], enqueue: [] as number[] };
vi.mock("@/lib/auth/sign-in-identifier", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/sign-in-identifier")>();
  return {
    ...actual,
    passwordResetTarget: async (...args: Parameters<typeof actual.passwordResetTarget>) => {
      if (inject.lookupDown) throw new Error("injected: the lookup is down");
      const started = performance.now();
      try {
        return await actual.passwordResetTarget(...args);
      } finally {
        spent.lookup.push(performance.now() - started);
      }
    },
  };
});
vi.mock("@/lib/email", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/email")>();
  return {
    ...actual,
    enqueueEmail: async (...args: Parameters<typeof actual.enqueueEmail>) => {
      if (inject.queueDown) throw new Error("injected: the queue is down");
      const started = performance.now();
      try {
        return await actual.enqueueEmail(...args);
      } finally {
        spent.enqueue.push(performance.now() - started);
      }
    },
  };
});

const env = integrationEnv();
function localUrl(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing: run scripts/run-integration-tests.sh, which sets the test passwords.`);
  return value;
}
const enqueuerUrl = localUrl("EMAIL_ENQUEUER_TEST_DB_URL");
const workerUrl = localUrl("WORKER_TEST_DB_URL");
const mailpitUrl = process.env.MAILPIT_URL ?? "http://127.0.0.1:54324";
// The actions read these when they are imported (Prisma) or called (Supabase, the email queue).
process.env.DATABASE_URL = env.prismaAppDbUrl;
process.env.NEXT_PUBLIC_SUPABASE_URL = env.supabaseUrl;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = env.anonKey;
process.env.EMAIL_ENQUEUE_DATABASE_URL = enqueuerUrl;
const { requestPasswordReset } = await import("@/app/login/actions");
const { confirmRecovery } = await import("@/app/auth/confirm/actions");
const { changePassword } = await import("@/app/password-change/actions");
const { FAILED_SIGN_IN_FLOOR_MS } = await import("@/lib/auth/sign-in-identifier");
const { rateLimitKey } = await import("@/lib/rate-limit");
const { messages } = await import("@/lib/i18n/es-MX");
const { setErrorReporter, jsonLogReporter } = await import("@/lib/log/report");
const { prisma } = await import("@/lib/db/tenant-client");

const SENT = { sent: true };
const LIMITED = /^Demasiados intentos\. Intenta de nuevo en \d+ (segundos|minutos?)\.$/;
const UNAVAILABLE = "No se pudo procesar la solicitud. Intenta de nuevo en 30 segundos.";
const LINK_INVALID = { ok: false, error: messages.passwordReset.linkInvalid, retry: false };
const TOKEN_HASH = /^[0-9a-f]{56}$/;
const t = messages.passwordChange;

const db = new pg.Client({ connectionString: env.dbUrl });
const worker = new pg.Client({ connectionString: workerUrl });
/** Auth's own role, on its own connection, as Auth calls the hook (the local stack gives it postgres's password). */
const authRole = (() => {
  const url = new URL(env.dbUrl);
  url.username = "supabase_auth_admin";
  return new pg.Client({ connectionString: url.toString() });
})();
await Promise.all([db.connect(), worker.connect(), authRole.connect()]);
const world = new TestWorld(env, db);
const password = (world as unknown as { password: string }).password;
const reported: { event: string; context: unknown }[] = [];
/** Every line the app logged while this file ran (console.log and console.error, D27). */
const logged: string[] = [];

let a: TestTenant;
let b: TestTenant;
let since = "";

const fresh = () => `Nueva-${randomUUID()}-Aa1`;
const newIp = () => `10.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 254) + 1}`;

/** A request on `tenant`'s subdomain (or the app host), from a fresh IP, with the middleware's request id. */
function from(tenant: TestTenant | null, ip = newIp()): string {
  const requestId = `req-${randomUUID()}`;
  request.headers = new Map([
    ["host", tenant ? `${tenant.slug}.localhost:3000` : "localhost:3000"],
    ["x-forwarded-for", ip],
    ["x-request-id", requestId],
  ]);
  request.cookies = new Map();
  return requestId;
}

/** Full buckets for the identifiers these tests use (the limiter has its own test below). */
async function refill(): Promise<void> {
  await db.query("DELETE FROM public.rate_limits WHERE action IN ('password_reset', 'password_reset_ip', 'password_reset_confirm', 'password_change')");
}

/** An employee of `tenant`, with an employee number, signed in once (world.addMember). */
async function member(tenant: TestTenant, number = `EMP-${randomUUID().slice(0, 6)}`): Promise<TestUser & { number: string }> {
  const user = await world.addMember(tenant.id, "employee");
  await db.query("UPDATE public.users SET employee_id = $2 WHERE id = $1", [user.userId, number]);
  return { ...user, number };
}

/** The reset jobs queued since the test began. */
async function resetJobs(): Promise<Record<string, unknown>[]> {
  const { rows } = await db.query<{ data: Record<string, unknown> }>(
    `SELECT data FROM pgboss.job WHERE name = 'email.send' AND data->>'template' = 'password_reset_request'
        AND created_on > $1::timestamptz ORDER BY created_on`,
    [since],
  );
  return rows.map((row) => row.data);
}

async function ask(identifier: string, tenant: TestTenant | null = a): Promise<{ answer: unknown; ms: number; requestId: string }> {
  await refill();
  const requestId = from(tenant);
  const started = performance.now();
  const answer = await requestPasswordReset({ identifier });
  return { answer, ms: performance.now() - started, requestId };
}

/** The worker's three steps, as worker_app: the marker, Auth's /recover with the public key, the token once. */
async function issueLink(user: TestUser, tenant: TestTenant = a): Promise<string> {
  const prepared = await worker.query<{ email: string; tenant_slug: string; ready: boolean }>(
    "SELECT * FROM public.password_reset_prepare($1, $2)",
    [tenant.id, user.userId],
  );
  expect(prepared.rows, "prepare").toEqual([{ email: user.email, tenant_slug: tenant.slug, ready: true }]);
  const res = await recover(user.email);
  expect(res.status, "recover").toBe(200);
  const { rows } = await worker.query<{ token: string | null }>("SELECT public.password_reset_token($1, $2) AS token", [tenant.id, user.userId]);
  expect(rows[0]!.token).toMatch(TOKEN_HASH);
  return rows[0]!.token!;
}

/** Auth's public POST /recover, as anyone can call it. */
function recover(email: string): Promise<Response> {
  return fetch(`${env.supabaseUrl}/auth/v1/recover`, {
    method: "POST",
    headers: { apikey: env.anonKey, "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
}

/** Opens the link on `tenant`'s host: confirmRecovery with this request's cookies. */
async function open(token: string, tenant: TestTenant = a): Promise<unknown> {
  await refill();
  from(tenant);
  return confirmRecovery({ tokenHash: token });
}

/** The claims of the session the actions stored in the cookies, or null without one. */
function sessionClaims(): Record<string, unknown> | null {
  const chunks = [...request.cookies].filter(([name]) => name.includes("auth-token")).sort(([x], [y]) => x.localeCompare(y));
  if (chunks.length === 0) return null;
  const raw = chunks.map(([, value]) => value).join("");
  const session = JSON.parse(Buffer.from(raw.slice("base64-".length), "base64url").toString("utf8")) as { access_token: string };
  return claimsOf(session.access_token);
}

async function mailpitCount(address: string): Promise<number> {
  const res = await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
  if (!res.ok) throw new Error(`Mailpit search failed: ${res.status}`);
  return ((await res.json()) as { messages_count: number }).messages_count;
}

async function authUser(authId: string): Promise<{ recovery_token: string; recovery_sent_at: string | null; email: string; email_change: string }> {
  const { rows } = await db.query("SELECT recovery_token, recovery_sent_at, email, email_change FROM auth.users WHERE id = $1", [authId]);
  return rows[0];
}

async function stateOf(user: TestUser): Promise<Record<string, unknown> | null> {
  const { rows } = await db.query(
    `SELECT must_change_password, must_change_reason, locked_until, login_failures, hr_recovery_pending_until, reset_link_sent_at,
            recovery_requested_until, recovery_accepted_at, temporary_password_expires_at
       FROM public.account_security_states WHERE user_id = $1`,
    [user.userId],
  );
  return rows[0] ?? null;
}

async function signsInWith(email: string, candidate: string): Promise<boolean> {
  const client = createClient(env.supabaseUrl, env.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.auth.signInWithPassword({ email, password: candidate });
  return !error && Boolean(data.session);
}

/** Whether Auth still renews a session from its refresh token. */
async function renews(refreshToken: string): Promise<boolean> {
  const client = createClient(env.supabaseUrl, env.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.auth.refreshSession({ refresh_token: refreshToken });
  return !error && Boolean(data.session);
}

const median = (values: number[]) => [...values].sort((x, y) => x - y)[Math.floor(values.length / 2)]!;

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  // Both kinds of identifier, so a number is looked up too (6c).
  await db.query("UPDATE public.tenant_login_policies SET login_identifier = 'both' WHERE tenant_id = ANY($1::uuid[])", [[a.id, b.id]]);
  setErrorReporter({ report: (event, _error, context) => reported.push({ event, context }) });
  for (const method of ["log", "error"] as const) {
    const original = console[method].bind(console);
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
      original(...args);
    });
  }
});

afterAll(async () => {
  try {
    setErrorReporter(jsonLogReporter);
    vi.restoreAllMocks();
    await refill();
    // The requests this file queued would wait for the worker suite's first worker, which runs next in CI.
    await db.query("DELETE FROM pgboss.job WHERE name = 'email.send' AND data->>'tenantId' = ANY($1::text[])", [[a.id, b.id]]);
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await Promise.all([db.end(), worker.end(), authRole.end()]);
  }
});

beforeEach(async () => {
  since = ((await db.query<{ now: string }>("SELECT now()::text AS now")).rows[0]!).now;
  inject.lookupDown = false;
  inject.queueDown = false;
  reported.length = 0;
});

describe("the request (D68, PR 6d-2)", () => {
  it("queues a job that names the account and the request, for the email or the number, and nothing else", async () => {
    const ana = await member(a);
    const byEmail = await ask(ana.email.toUpperCase());
    expect(byEmail.answer).toEqual(SENT);
    const byNumber = await ask(ana.number.toLowerCase());
    expect(byNumber.answer).toEqual(SENT);
    const jobs = await resetJobs();
    expect(jobs).toHaveLength(2);
    for (const [job, requestId] of [
      [jobs[0], byEmail.requestId],
      [jobs[1], byNumber.requestId],
    ] as const) {
      expect(Object.keys(job!).sort()).toEqual(["requestId", "requestedAt", "template", "tenantId", "userId"]);
      expect(job).toMatchObject({ template: "password_reset_request", tenantId: a.id, userId: ana.userId, requestId });
      expect(JSON.stringify(job)).not.toContain(ana.email);
      expect(JSON.stringify(job)).not.toContain(ana.number);
    }
  });

  it("queues nothing for no account, another tenant's number, a number without a tenant, or self-service off, and answers the same", async () => {
    const ana = await member(a);
    const otro = await member(b);
    await db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = false WHERE tenant_id = $1", [b.id]);
    try {
      for (const [identifier, tenant] of [
        [`nadie-${randomUUID()}@example.test`, a],
        [otro.number, a],
        [ana.number, null],
        [otro.email, null],
        [otro.email, b],
      ] as const) {
        const { answer } = await ask(identifier, tenant);
        expect(answer, identifier).toEqual(SENT);
      }
      expect(await resetJobs()).toEqual([]);
    } finally {
      await db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = true WHERE tenant_id = $1", [b.id]);
    }
  });

  it("queues nothing in the 24 h after HR reset the person's MFA, and answers the same (D68, PR 6e-3, decision 5 of 2026-12-16)", async () => {
    const ana = await member(a);
    // What mfa_factors_reset leaves on the person's row (mfa-reset-contract.test.ts runs the reset itself).
    const stamp = (at: string) =>
      db.query(
        `INSERT INTO public.account_security_states (user_id, tenant_id, mfa_factors_reset_at, updated_at) VALUES ($1, $2, ${at}, now())
         ON CONFLICT (user_id) DO UPDATE SET mfa_factors_reset_at = EXCLUDED.mfa_factors_reset_at`,
        [ana.userId, a.id],
      );
    await stamp("now() - interval '23 hours'");
    for (const identifier of [ana.email, ana.number]) expect((await ask(identifier)).answer, identifier).toEqual(SENT);
    expect(await resetJobs(), "no link within the 24 h").toEqual([]);
    // Past the 24 h the person gets a link again: the same request, now queued.
    await stamp("now() - interval '25 hours'");
    expect((await ask(ana.email)).answer).toEqual(SENT);
    expect(await resetJobs()).toHaveLength(1);
  });

  it("answers the same, no sooner than the floor, for an account, no account and a locked account; enqueueing takes well under it", async () => {
    const ana = await member(a);
    const locked = await member(a);
    await db.query(
      `INSERT INTO public.account_security_states (user_id, tenant_id, locked_until, login_failures) VALUES ($1, $2, now() + interval '15 minutes', 15)
       ON CONFLICT (user_id) DO UPDATE SET locked_until = EXCLUDED.locked_until, login_failures = EXCLUDED.login_failures`,
      [locked.userId, a.id],
    );
    // A first request warms the connections up; it is not measured.
    await ask(`warm-${randomUUID()}@example.test`);
    spent.lookup.length = 0;
    spent.enqueue.length = 0;
    const times: Record<"account" | "none" | "locked", number[]> = { account: [], none: [], locked: [] };
    for (let i = 0; i < 5; i++) {
      for (const [kind, identifier] of [
        ["account", ana.email],
        ["none", `nadie-${randomUUID()}@example.test`],
        ["locked", locked.email],
      ] as const) {
        const { answer, ms } = await ask(identifier);
        expect(answer).toEqual(SENT);
        expect(ms, `${kind} answered sooner than the floor`).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS);
        times[kind].push(ms);
      }
    }
    // The locked account gets a link too (the reset unlocks it), so its jobs are queued like any other's.
    expect((await resetJobs()).filter((job) => job.userId === locked.userId)).toHaveLength(5);
    // The floor hides the work: the medians differ by far less than the work itself could.
    const medians = Object.values(times).map(median);
    expect(Math.max(...medians) - Math.min(...medians)).toBeLessThan(60);
    // The lookup plus the enqueue, each time, well under the floor.
    const work = spent.lookup.map((ms, i) => ms + (spent.enqueue[i] ?? 0));
    expect(Math.max(...work), JSON.stringify({ lookup: spent.lookup, enqueue: spent.enqueue })).toBeLessThan(FAILED_SIGN_IN_FLOOR_MS / 2);
  });

  it("answers the same when the lookup or the queue fails, and only the server's log has it, with the request id", async () => {
    const ana = await member(a);
    inject.lookupDown = true;
    const lookup = await ask(ana.email);
    inject.lookupDown = false;
    inject.queueDown = true;
    const queue = await ask(ana.email);
    for (const { answer, ms } of [lookup, queue]) {
      expect(answer).toEqual(SENT);
      expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS);
    }
    expect(reported).toEqual([
      { event: "auth.password_reset_request_failed", context: expect.objectContaining({ requestId: lookup.requestId }) },
      { event: "auth.password_reset_request_failed", context: expect.objectContaining({ requestId: queue.requestId }) },
    ]);
    expect(await resetJobs()).toEqual([]);
  });

  it("spends a bucket per identifier as the sign-in names it (3 in 15 minutes) and per IP (10), before the lookup", async () => {
    const ana = await member(a);
    await refill();
    const answers: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      from(a, newIp());
      answers.push(await requestPasswordReset({ identifier: i % 2 ? ana.email.toUpperCase() : ana.email }));
    }
    expect(answers.slice(0, 3)).toEqual([SENT, SENT, SENT]);
    expect((answers[3] as { error: string }).error).toMatch(LIMITED);
    expect(await resetJobs()).toHaveLength(3);
    // The number is its own bucket, within the tenant (loginBucket, as the sign-in's).
    from(a, newIp());
    expect(await requestPasswordReset({ identifier: ana.number })).toEqual(SENT);
    // Per IP: ten requests for ten other identifiers, then the eleventh is refused whatever it names.
    await refill();
    const ip = newIp();
    const ipAnswers: unknown[] = [];
    for (let i = 0; i < 11; i++) {
      from(a, ip);
      ipAnswers.push(await requestPasswordReset({ identifier: `nadie-${i}-${randomUUID()}@example.test` }));
    }
    expect(ipAnswers.slice(0, 10).every((answer) => JSON.stringify(answer) === JSON.stringify(SENT))).toBe(true);
    expect((ipAnswers[10] as { error: string }).error).toMatch(LIMITED);
    const { rows } = await db.query("SELECT count(*)::int AS n FROM public.rate_limits WHERE action = 'password_reset_ip' AND key = $1", [
      rateLimitKey("password_reset_ip", [ip]),
    ]);
    expect(rows[0].n).toBe(1);
  });

  it("refuses the request and the link when the limiter cannot answer (fail closed, D28)", async () => {
    await refill();
    await db.query("REVOKE EXECUTE ON FUNCTION public.rate_limit_consume(text, text, integer, integer, uuid) FROM prisma_app");
    try {
      from(a);
      expect(await requestPasswordReset({ identifier: `nadie-${randomUUID()}@example.test` })).toEqual({ error: UNAVAILABLE });
      from(a);
      expect(await confirmRecovery({ tokenHash: randomBytes(28).toString("hex") })).toEqual({ ok: false, error: UNAVAILABLE, retry: true });
    } finally {
      await db.query("GRANT EXECUTE ON FUNCTION public.rate_limit_consume(text, text, integer, integer, uuid) TO prisma_app");
    }
    expect(reported.map((r) => r.event)).toEqual(["rate_limit.check_failed", "rate_limit.check_failed"]);
    expect(await resetJobs()).toEqual([]);
  });

  it("limits the opening of links per IP (10 in 5 minutes)", async () => {
    await refill();
    const ip = newIp();
    const answers: unknown[] = [];
    for (let i = 0; i < 11; i++) {
      from(a, ip);
      answers.push(await confirmRecovery({ tokenHash: randomBytes(28).toString("hex") }));
    }
    expect(answers.slice(0, 10).every((answer) => JSON.stringify(answer) === JSON.stringify(LINK_INVALID))).toBe(true);
    expect(answers[10]).toEqual({ ok: false, error: expect.stringMatching(LIMITED), retry: true });
  });
});

describe("Auth's Send Email Hook (D68, PR 6d-2): every type answered on purpose", () => {
  const hook = async (event: unknown) =>
    (await authRole.query<{ r: Record<string, unknown> }>("SELECT public.send_email_hook($1::jsonb) AS r", [JSON.stringify(event)])).rows[0]!.r;
  const typed = (type: unknown, userId: string = randomUUID()) => ({ user: { id: userId, email: "x@example.test" }, email_data: { email_action_type: type, token_hash: "x" } });

  it("refuses with 422 every type but a recovery, any type Auth may add, and an event without one", async () => {
    for (const type of [
      "signup",
      "invite",
      "magiclink",
      "email_change",
      "email_change_current",
      "email_change_new",
      "email",
      "reauthentication",
      "password_changed_notification",
      "email_changed_notification",
      "a_type_auth_adds_later",
      "",
      null,
      42,
    ]) {
      expect(await hook(typed(type)), String(type)).toEqual({ error: { http_code: 422, message: "This email is not sent." } });
    }
    expect(await hook({})).toEqual({ error: { http_code: 422, message: "This email is not sent." } });
    expect(await hook({ user: "not an object", email_data: [] })).toEqual({ error: { http_code: 422, message: "This email is not sent." } });
  });

  it("refuses a recovery with 403 without the worker's marker, for an unknown user, or with an id that is not a uuid", async () => {
    const ana = await member(a);
    for (const userId of [ana.authId, randomUUID(), "not-a-uuid", ""]) {
      expect(await hook(typed("recovery", userId)), userId).toEqual({
        error: { http_code: 403, message: "Password recovery is requested through the app." },
      });
    }
  });

  it("accepts a recovery only under the marker, once, and only for an account that may get a link", async () => {
    const ana = await member(a);
    await worker.query("SELECT * FROM public.password_reset_prepare($1, $2)", [a.id, ana.userId]);
    expect(await hook(typed("recovery", ana.authId))).toEqual({});
    expect(await stateOf(ana)).toMatchObject({ recovery_requested_until: null, recovery_accepted_at: expect.any(Date) });
    // The marker is spent: a second recovery is refused.
    expect((await hook(typed("recovery", ana.authId))).error).toMatchObject({ http_code: 403 });
    // A marker set and the tenant's switch turned off before Auth calls: refused.
    const bea = await member(a);
    await worker.query("SELECT * FROM public.password_reset_prepare($1, $2)", [a.id, bea.userId]);
    await db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = false WHERE tenant_id = $1", [a.id]);
    try {
      expect((await hook(typed("recovery", bea.authId))).error).toMatchObject({ http_code: 403 });
    } finally {
      await db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = true WHERE tenant_id = $1", [a.id]);
    }
  });

  it("through Auth's own endpoints: a controlled error for each, nothing sent, and nothing Auth wrote is kept", async () => {
    const ana = await member(a);
    const before = await authUser(ana.authId);
    const session = await world.session(ana.email);
    const call = (path: string, init: RequestInit & { key?: string; token?: string } = {}) =>
      fetch(`${env.supabaseUrl}/auth/v1/${path}`, {
        ...init,
        headers: {
          apikey: init.key ?? env.anonKey,
          "content-type": "application/json",
          ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
        },
      });
    const answers = {
      recovery: await recover(ana.email),
      magiclink: await call("otp", { method: "POST", body: JSON.stringify({ email: ana.email, create_user: false }) }),
      email_change: await call("user", { method: "PUT", token: session.access_token, body: JSON.stringify({ email: `nuevo-${ana.email}` }) }),
      reauthentication: await call("reauthenticate", { method: "GET", token: session.access_token }),
      invite: await call("invite", {
        method: "POST",
        key: env.serviceKey,
        token: env.serviceKey,
        body: JSON.stringify({ email: `invitada-${randomUUID()}@example.test` }),
      }),
    };
    const statuses = Object.fromEntries(await Promise.all(Object.entries(answers).map(async ([type, res]) => [type, [res.status, (await res.json()).msg]])));
    expect(statuses).toEqual({
      recovery: [403, "Password recovery is requested through the app."],
      magiclink: [422, "This email is not sent."],
      email_change: [422, "This email is not sent."],
      reauthentication: [422, "This email is not sent."],
      invite: [422, "This email is not sent."],
    });
    // Auth's transaction is rolled back with the hook's error: no token, no pending change, no invited account.
    expect(await authUser(ana.authId)).toEqual(before);
    const { rows } = await db.query("SELECT count(*)::int AS n FROM auth.users WHERE email LIKE 'invitada-%@example.test'");
    expect(rows[0].n).toBe(0);
    expect(await mailpitCount(ana.email)).toBe(0);
    expect(await mailpitCount(`nuevo-${ana.email}`)).toBe(0);

    // /signup and /resend: sign-up is open with no confirmation (enable_confirmations = false, D68), so Auth
    // sends nothing and never calls the hook. A signup's email would reach the hook's 422 (the hook's own test).
    const newcomer = `alta-${randomUUID()}@example.test`;
    const signup = await call("signup", { method: "POST", body: JSON.stringify({ email: newcomer, password: `Alta-${randomUUID()}` }) });
    const created = (await signup.json()) as { user?: { id: string } };
    try {
      expect(signup.status).toBe(200);
      const resent = await Promise.all(
        [
          { type: "signup", email: newcomer },
          { type: "signup", email: ana.email },
          { type: "email_change", email: ana.email },
        ].map(async (body) => (await call("resend", { method: "POST", body: JSON.stringify(body) })).status),
      );
      expect(resent).toEqual([200, 200, 200]);
      expect(await mailpitCount(newcomer)).toBe(0);
      expect(await mailpitCount(ana.email)).toBe(0);
      expect(await authUser(ana.authId)).toEqual(before);
    } finally {
      if (created.user) await call(`admin/users/${created.user.id}`, { method: "DELETE", key: env.serviceKey, token: env.serviceKey });
    }
  });

  it("is executable by supabase_auth_admin only, SECURITY DEFINER with an empty search_path, as every function of the reset", async () => {
    const { rows } = await db.query<{ name: string; definer: boolean; config: string[] | null; executors: string[] }>(
      `SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
              ARRAY(SELECT r.rolname::text FROM pg_roles r
                     WHERE r.rolname IN ('anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app', 'email_enqueuer', 'supabase_auth_admin')
                       AND has_function_privilege(r.rolname, p.oid, 'EXECUTE') ORDER BY 1) AS executors
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname IN ('send_email_hook', 'password_reset_account', 'password_reset_target',
              'password_reset_prepare', 'password_reset_token', 'account_password_reset_completed')
        ORDER BY 1`,
    );
    expect(rows).toEqual([
      { name: "account_password_reset_completed", definer: true, config: ['search_path=""'], executors: ["prisma_app"] },
      { name: "password_reset_account", definer: true, config: ['search_path=""'], executors: [] },
      { name: "password_reset_prepare", definer: true, config: ['search_path=""'], executors: ["worker_app"] },
      { name: "password_reset_target", definer: true, config: ['search_path=""'], executors: ["prisma_app"] },
      { name: "password_reset_token", definer: true, config: ['search_path=""'], executors: ["worker_app"] },
      { name: "send_email_hook", definer: true, config: ['search_path=""'], executors: ["supabase_auth_admin"] },
    ]);
    // The marker and the stamp are touched only by the functions above: no app role reads or writes them, and the
    // table keeps the one grant it had (service_role reads it, 6b-1).
    const columns = await db.query(
      `SELECT grantee, column_name, privilege_type FROM information_schema.column_privileges
        WHERE table_schema = 'public' AND table_name = 'account_security_states'
          AND column_name IN ('recovery_requested_until', 'recovery_accepted_at')
          AND grantee IN ('anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app', 'email_enqueuer', 'supabase_auth_admin')
        ORDER BY 1, 2, 3`,
    );
    expect(columns.rows).toEqual([
      { grantee: "service_role", column_name: "recovery_accepted_at", privilege_type: "SELECT" },
      { grantee: "service_role", column_name: "recovery_requested_until", privilege_type: "SELECT" },
    ]);
  });
});

describe("the worker's steps as worker_app (D68, PR 6d-2)", () => {
  it("prepare answers «wait» to a second marker and a second link within 60 s; the token is read once", async () => {
    const ana = await member(a);
    const wait = [{ email: null, tenant_slug: null, ready: false }];
    await worker.query("SELECT * FROM public.password_reset_prepare($1, $2)", [a.id, ana.userId]);
    // A marker is pending: no address, and no second marker.
    expect((await worker.query("SELECT * FROM public.password_reset_prepare($1, $2)", [a.id, ana.userId])).rows).toEqual(wait);
    expect((await recover(ana.email)).status).toBe(200);
    const first = await worker.query<{ token: string | null }>("SELECT public.password_reset_token($1, $2) AS token", [a.id, ana.userId]);
    expect(first.rows[0]!.token).toMatch(TOKEN_HASH);
    const second = await worker.query<{ token: string | null }>("SELECT public.password_reset_token($1, $2) AS token", [a.id, ana.userId]);
    expect(second.rows[0]!.token).toBeNull();
    // Auth recorded a recovery less than 60 s ago: the link sent stands (a retry waits for the window).
    expect((await worker.query("SELECT * FROM public.password_reset_prepare($1, $2)", [a.id, ana.userId])).rows).toEqual(wait);
    // The window has passed (Auth's stamp moved back, as the clock would): ready again, with the address.
    await db.query("UPDATE auth.users SET recovery_sent_at = recovery_sent_at - interval '61 seconds' WHERE id = $1", [ana.authId]);
    expect((await worker.query("SELECT * FROM public.password_reset_prepare($1, $2)", [a.id, ana.userId])).rows).toEqual([
      { email: ana.email, tenant_slug: a.slug, ready: true },
    ]);
    // Another tenant's id with this person's id: nothing.
    expect((await worker.query("SELECT * FROM public.password_reset_prepare($1, $2)", [b.id, ana.userId])).rows).toEqual([]);
  });

  it("finds no address for an account that may not get a link", async () => {
    const gone = await member(a);
    await db.query("UPDATE public.users SET status = 'TERMINATED' WHERE id = $1", [gone.userId]);
    expect((await worker.query("SELECT * FROM public.password_reset_prepare($1, $2)", [a.id, gone.userId])).rows).toEqual([]);
    const inactive = await member(a);
    await db.query("UPDATE public.user_tenant_memberships SET is_active = false WHERE user_id = $1", [inactive.authId]);
    expect((await worker.query("SELECT * FROM public.password_reset_prepare($1, $2)", [a.id, inactive.userId])).rows).toEqual([]);
  });
});

describe("the link (D68, PR 6d-2)", () => {
  it("opens once: a session with the required change and no tenant, then the same link is refused", async () => {
    const ana = await member(a);
    const token = await issueLink(ana);
    expect(await open(token)).toEqual({ ok: true });
    const claims = sessionClaims()!;
    expect(claims).toMatchObject({ sub: ana.authId, password_change_required: true, password_reset: true });
    expect(claims.tenant_id ?? "").toBe("");
    expect(await open(token)).toEqual(LINK_INVALID);
    expect(sessionClaims()).toBeNull();
  });

  it("refuses an expired link (15 minutes) and an unknown one, with the same text", async () => {
    const ana = await member(a);
    const token = await issueLink(ana);
    await db.query("UPDATE auth.users SET recovery_sent_at = now() - interval '16 minutes' WHERE id = $1", [ana.authId]);
    expect(await open(token)).toEqual(LINK_INVALID);
    expect(await open(randomBytes(28).toString("hex"))).toEqual(LINK_INVALID);
    expect(sessionClaims()).toBeNull();
  });

  it("refuses another tenant's link and ends the session it began; the link is spent", async () => {
    const ana = await member(a);
    const token = await issueLink(ana);
    const sessions = async () =>
      (await db.query<{ id: string }>("SELECT id::text FROM auth.sessions WHERE user_id = $1 ORDER BY id", [ana.authId])).rows.map((r) => r.id);
    const before = await sessions();
    expect(await open(token, b)).toEqual(LINK_INVALID);
    expect(sessionClaims()).toBeNull();
    // The link began a session in Auth; the refusal ended it, and the account's own sessions are untouched.
    expect(await sessions()).toEqual(before);
    expect(await open(token, a)).toEqual(LINK_INVALID);
  });

  it("is refused by the access token hook when the tenant turned self-service off after it was sent (rule 1, amr otp)", async () => {
    const ana = await member(a);
    const token = await issueLink(ana);
    await db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = false WHERE tenant_id = $1", [a.id]);
    try {
      expect(await open(token)).toEqual(LINK_INVALID);
      expect(sessionClaims()).toBeNull();
    } finally {
      await db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = true WHERE tenant_id = $1", [a.id]);
    }
  });
});

describe("the reset (D68, PR 6d-2)", () => {
  async function openedSession(user: TestUser): Promise<void> {
    const token = await issueLink(user);
    expect(await open(token)).toEqual({ ok: true });
  }

  it("sets the password under the tenant's policy with no current one, ends the other sessions, unlocks and audits", async () => {
    const ana = await member(a);
    const other = await world.session(ana.email);
    await db.query(
      `INSERT INTO public.account_security_states (user_id, tenant_id, locked_until, login_failures, must_change_password, must_change_reason)
       VALUES ($1, $2, now() + interval '15 minutes', 15, true, 'policy')
       ON CONFLICT (user_id) DO UPDATE SET locked_until = EXCLUDED.locked_until, login_failures = EXCLUDED.login_failures,
         must_change_password = true, must_change_reason = 'policy'`,
      [ana.userId, a.id],
    );
    await db.query(
      `INSERT INTO public.account_login_failures (tenant_id, user_id, ip_hash, failures, last_failure_at, lock_step, locked_until)
       VALUES ($1, $2, $3, 5, now(), 1, now() + interval '5 minutes')`,
      [a.id, ana.userId, createHash("sha256").update(JSON.stringify(["account_lockout", "192.0.2.1"])).digest("base64url")],
    );
    await db.query("UPDATE public.tenant_login_policies SET password_min_length = 30 WHERE tenant_id = $1", [a.id]);
    try {
      await openedSession(ana);
      // A current password is not asked for, and is refused if sent.
      expect(await changePassword({ currentPassword: password, newPassword: fresh(), confirmPassword: "x" })).toEqual({
        ok: false,
        error: t.invalidInput,
      });
      // The tenant's policy applies (30 characters here).
      const short = "Corta-123aA";
      expect(await changePassword({ newPassword: short, confirmPassword: short })).toMatchObject({ ok: false, field: "newPassword" });
      const chosen = `${fresh()}-mas-larga`;
      expect(await changePassword({ newPassword: chosen, confirmPassword: chosen })).toEqual({ ok: true, signInAgain: false });
    } finally {
      await db.query("UPDATE public.tenant_login_policies SET password_min_length = 8 WHERE tenant_id = $1", [a.id]);
    }

    expect(await renews(other.refresh_token)).toBe(false);
    expect(await signsInWith(ana.email, password)).toBe(false);
    expect(await stateOf(ana)).toMatchObject({
      must_change_password: false,
      must_change_reason: null,
      locked_until: null,
      login_failures: 0,
      recovery_requested_until: null,
      recovery_accepted_at: null,
    });
    const failures = await db.query("SELECT failures, lock_step, locked_until FROM public.account_login_failures WHERE user_id = $1", [ana.userId]);
    expect(failures.rows).toEqual([{ failures: 0, lock_step: 0, locked_until: null }]);
    // The renewed session reads the tenant again.
    expect(sessionClaims()).toMatchObject({ tenant_id: a.id, password_change_required: false, password_reset: false });

    const { rows } = await db.query<{ diff: unknown; actor_kind: string; user_id: string }>(
      `SELECT diff, actor_kind, user_id::text FROM public.audit_logs
        WHERE tenant_id = $1 AND action = 'PASSWORD_RESET_COMPLETED' AND created_at > $2::timestamptz`,
      [a.id, since],
    );
    expect(rows).toEqual([{ diff: { required_cleared: true, unlocked: true }, actor_kind: expect.any(String), user_id: ana.userId }]);
  });

  it("completes only from the session the link began: a password session cannot record a reset", async () => {
    const ana = await member(a);
    const { access_token } = await world.session(ana.email);
    const claims = claimsOf(access_token);
    const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await app.connect();
    try {
      await app.query("BEGIN");
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ ...claims, tenant_id: a.id })]);
      await expect(app.query("SELECT public.account_password_reset_completed($1::uuid, NULL, NULL)", [claims.session_id])).rejects.toMatchObject({
        code: "42501",
      });
      await app.query("ROLLBACK");
    } finally {
      await app.end();
    }
  });

  it("records nothing until a password is set in the link's session", async () => {
    const ana = await member(a);
    await openedSession(ana);
    const claims = sessionClaims()!;
    const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await app.connect();
    try {
      await app.query("BEGIN");
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ ...claims, tenant_id: a.id })]);
      await expect(app.query("SELECT public.account_password_reset_completed($1::uuid, NULL, NULL)", [claims.session_id])).rejects.toMatchObject({
        code: "42501",
      });
      await app.query("ROLLBACK");
    } finally {
      await app.end();
    }
  });
});

describe("what stays behind (D68, PR 6d-2)", () => {
  it("no job, log line or report of this file carries a live link", async () => {
    const ana = await member(a);
    await ask(ana.email);
    const token = await issueLink(ana);
    expect(await open(token)).toEqual({ ok: true });
    const chosen = fresh();
    expect(await changePassword({ newPassword: chosen, confirmPassword: chosen })).toEqual({ ok: true, signInAgain: false });
    // Every table of pg-boss's schema (a partitioned table with its partitions), not only pgboss.job: the queue
    // keeps no archive table today, and a later version that adds one is scanned too.
    const { rows: tables } = await db.query<{ name: string }>(
      `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'pgboss' AND c.relkind IN ('r', 'p') AND NOT c.relispartition`,
    );
    expect(tables.map((t) => t.name)).toContain("job");
    for (const { name } of tables) {
      const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pgboss."${name}" x WHERE x::text LIKE $1`, [`%${token}%`]);
      expect(rows[0]!.n, name).toBe(0);
    }
    const audits = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.audit_logs WHERE diff::text LIKE $1 OR diff::text LIKE $2", [
      `%${token}%`,
      `%${chosen}%`,
    ]);
    expect(audits.rows[0]!.n).toBe(0);
    expect(logged.filter((line) => line.includes(token) || line.includes(chosen))).toEqual([]);
    expect(JSON.stringify(reported)).not.toContain(token);
  });

  it("Postgres logs no statement or parameter that could carry the hook's payload or the token", async () => {
    // Auth calls send_email_hook with the token in its argument, and the worker reads the token as a result: the
    // database's own log keeps neither while these stay as they are (DDL only, no durations, no sampling, no bound
    // parameters on an error, pgaudit off). Turning any of them on is a decision of its own (Phase 23).
    const { rows } = await db.query<{ name: string; setting: string }>(
      `SELECT name, setting FROM pg_settings
        WHERE name IN ('log_statement', 'log_min_duration_statement', 'log_min_duration_sample', 'log_transaction_sample_rate',
                       'log_parameter_max_length_on_error', 'pgaudit.log')
        ORDER BY name`,
    );
    const settings = Object.fromEntries(rows.map((r) => [r.name, r.setting]));
    expect(["none", "ddl"]).toContain(settings.log_statement);
    expect(settings).toMatchObject({
      log_min_duration_statement: "-1",
      log_min_duration_sample: "-1",
      log_transaction_sample_rate: "0",
      log_parameter_max_length_on_error: "0",
    });
    expect(settings["pgaudit.log"] ?? "none").toBe("none");
    // Nor does a role or a database turn one of them on for itself (Auth's own role sets log_statement to none).
    const { rows: overrides } = await db.query<{ item: string }>(
      `SELECT item FROM pg_db_role_setting, unnest(setconfig) AS item
        WHERE split_part(item, '=', 1) IN ('log_statement', 'log_min_duration_statement', 'log_min_duration_sample',
                                           'log_transaction_sample_rate', 'log_parameter_max_length_on_error', 'pgaudit.log')`,
    );
    expect(overrides.map((r) => r.item).filter((item) => item !== "log_statement=none")).toEqual([]);
  });
});
