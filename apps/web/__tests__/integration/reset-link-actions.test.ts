import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6e-2, decisions 14 and 15) against the local database and
 * Auth: HR's request of a one-time link for a person with an address of their
 * own, through the Server Action (prisma_app with HR's claims), and the rules
 * the database keeps for it. The worker's side (Auth's /recover, the token,
 * the email in Mailpit, the link spent once) is apps/worker's
 * __tests__/integration/reset-link.test.ts.
 *
 * - The action queues one request with its USER_PASSWORD_RESET entry in the
 *   same transaction and tells the Owners, with the tenant's self-service
 *   reset off: HR's rule does not depend on it. The answer, the row, the entry
 *   and the notice hold no address, token or link.
 * - It refuses no key, view, AAL1, another tenant's person, HR's own account,
 *   a reserved address (@accounts.invalid), a second request while one is
 *   open, and what zod refuses, and queues nothing.
 * - reset_links_recent(): status and times for the key (view or edit), only
 *   within its population and tenant.
 * - Auth's Send Email Hook accepts HR's recovery only under the worker's
 *   marker of origin 'hr' while the request is open, once, and still refuses
 *   every other type; no marker, a closed request or a 'self' marker with the
 *   self-service reset off is refused.
 * - After HR's link, a recovery session begun before it does not complete the
 *   reset (rule 3 of item 7d).
 */

const request = { headers: new Map<string, string>(), cookies: new Map<string, string>() };
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  headers: async () => ({ get: (name: string) => request.headers.get(name.toLowerCase()) ?? null }),
  cookies: async () => ({
    get: (name: string) => (request.cookies.has(name) ? { name, value: request.cookies.get(name)! } : undefined),
    getAll: () => [...request.cookies].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string) => request.cookies.set(name, value),
    delete: (name: string) => request.cookies.delete(name),
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-reset-link" }) }));

/** HR's request: getClaims and the server client answer as HR. */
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
function localUrl(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing: run scripts/run-integration-tests.sh, which sets the test passwords.`);
  return value;
}
const enqueuerUrl = localUrl("EMAIL_ENQUEUER_TEST_DB_URL");
const workerUrl = localUrl("WORKER_TEST_DB_URL");
process.env.DATABASE_URL = env.prismaAppDbUrl;
process.env.NEXT_PUBLIC_SUPABASE_URL = env.supabaseUrl;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = env.anonKey;
process.env.EMAIL_ENQUEUE_DATABASE_URL = enqueuerUrl;

const { requestResetLinkAction } = await import("@/app/(protected)/admin-center/user-accounts/reset-link/actions");
const { loadRecentResetLinks, RESET_LINK_FAILURES, RESET_LINK_STATES } = await import("@/lib/auth/reset-link-admin");
const { messages } = await import("@/lib/i18n/es-MX");
const { setErrorReporter, jsonLogReporter } = await import("@/lib/log/report");
const { prisma } = await import("@/lib/db/tenant-client");
const { rateLimitKey } = await import("@/lib/rate-limit");

const e = messages.resetLink.errors;
/** A refusal that went through safeError: the text and the request id. */
const coded = (text: string) => `${text} Código: req-reset-link`;
const ZONE = "America/Mexico_City";

const db = new pg.Client({ connectionString: env.dbUrl });
const worker = new pg.Client({ connectionString: workerUrl });
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
/** Auth's own role, on its own connection, as Auth calls the hook (the local stack gives it postgres's password). */
const authRole = (() => {
  const url = new URL(env.dbUrl);
  url.username = "supabase_auth_admin";
  return new pg.Client({ connectionString: url.toString() });
})();
await Promise.all([db.connect(), worker.connect(), app.connect(), authRole.connect()]);
const world = new TestWorld(env, db);
const worldPassword = (world as unknown as { password: string }).password;

let a: TestTenant;
let b: TestTenant;
/** admin.reset_user_access (edit) over everyone in a. */
let hr: TestUser;
/** The key at view only. */
let viewer: TestUser;
/** The key (edit) in b. */
let hrB: TestUser;
/** The key (edit) over direct reports only: nobody here reports to them. */
let narrow: TestUser;
let since = "";
const reported: { event: string; detail: string }[] = [];

function asHr(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2"): void {
  hrRequest.claims = { userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal, mfaStep: false, passwordChange: false, expiresAt: 0 };
  hrRequest.client = user.client;
}

const scopeOf = (tenant: TestTenant, user: TestUser) => ({ userId: user.authId, tenantId: tenant.id, aal: "aal2" as const });

async function signsInWith(email: string, candidate: string): Promise<boolean> {
  const auth = createClient(env.supabaseUrl, env.anonKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth;
  const { data, error } = await auth.signInWithPassword({ email, password: candidate });
  return !error && Boolean(data.session);
}

interface LinkRow {
  id: string;
  requested_by: string;
  request_id: string;
  audit_id: string | null;
  status: string;
  failure_code: string | null;
  requested_at: Date;
  relayed_at: Date | null;
  token_at: Date | null;
  finished_at: Date | null;
}

async function linksOf(person: TestUser): Promise<LinkRow[]> {
  const { rows } = await db.query<LinkRow>(
    `SELECT id::text, requested_by::text, request_id, audit_id::text, status, failure_code, requested_at, relayed_at, token_at, finished_at
       FROM public.account_reset_links WHERE user_id = $1 ORDER BY requested_at, id`,
    [person.userId],
  );
  return rows;
}

async function auditsOf(tenant: TestTenant, person: TestUser): Promise<{ id: string; actor: string; diff: Record<string, unknown>; created_at: Date }[]> {
  const { rows } = await db.query(
    `SELECT id::text, user_id::text AS actor, diff, created_at FROM public.audit_logs
      WHERE tenant_id = $1 AND entity = 'user' AND entity_id = $2 AND action = 'USER_PASSWORD_RESET' AND created_at > $3::timestamptz
      ORDER BY created_at, id`,
    [tenant.id, person.userId, since],
  );
  return rows;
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

async function stateOf(person: TestUser): Promise<Record<string, unknown> | null> {
  const { rows } = await db.query(
    `SELECT recovery_requested_until IS NOT NULL AS marker, recovery_origin AS origin, recovery_accepted_at IS NOT NULL AS accepted,
            hr_recovery_pending_until IS NOT NULL AS pending, reset_link_sent_at IS NOT NULL AS sent
       FROM public.account_security_states WHERE user_id = $1`,
    [person.userId],
  );
  return rows[0] ?? null;
}

/** HR asks for a link for `person` and returns the open request. */
async function requested(person: TestUser): Promise<LinkRow> {
  asHr(a, hr);
  const result = await requestResetLinkAction({ personId: person.userId });
  if (!result.success) throw new Error(result.error);
  const open = (await linksOf(person)).filter((row) => row.status === "queued");
  expect(open).toHaveLength(1);
  return open[0]!;
}

/** The worker's prepare step: the marker of origin 'hr', set only while the request is open. */
async function prepared(link: LinkRow, person: TestUser): Promise<Record<string, unknown>> {
  const { rows } = await worker.query("SELECT email, tenant_slug, request_id, ready FROM public.reset_link_prepare($1, $2, $3)", [
    link.id,
    a.id,
    person.userId,
  ]);
  expect(rows).toHaveLength(1);
  return rows[0];
}

/** Runs `sql` as prisma_app with the claims of `user` in `tenant`, then rolls back. */
async function asClaims<T extends pg.QueryResultRow>(tenant: TestTenant, user: TestUser, sql: string, params: unknown[]): Promise<T[]> {
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: user.authId, tenant_id: tenant.id, role: "authenticated", aal: "aal2" }),
    ]);
    return (await app.query<T>(sql, params)).rows;
  } finally {
    await app.query("ROLLBACK");
  }
}

/** The quoted values of a CHECK on account_reset_links, as the catalog prints it back. */
async function checkValues(name: string): Promise<string[]> {
  const { rows } = await db.query<{ def: string }>(
    "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.account_reset_links'::regclass AND conname = $1",
    [name],
  );
  expect(rows, name).toHaveLength(1);
  return [...rows[0]!.def.matchAll(/'([a-z_]+)'::text/g)].map((match) => match[1]!);
}

const hook = async (event: unknown) =>
  (await authRole.query<{ r: Record<string, unknown> }>("SELECT public.send_email_hook($1::jsonb) AS r", [JSON.stringify(event)])).rows[0]!.r;
const typed = (type: string, userId: string) => ({ user: { id: userId, email: "x@example.test" }, email_data: { email_action_type: type, token_hash: "x" } });
const REFUSED_RECOVERY = { error: { http_code: 403, message: "Password recovery is requested through the app." } };
const NOT_SENT = { error: { http_code: 422, message: "This email is not sent." } };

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
  const withKey = async (tenant: TestTenant, action: "view" | "edit", population: "all" | "direct_reports" = "all") => {
    const member = await world.addMember(tenant.id, "employee");
    await world.grantRoleTo(
      tenant.id,
      await world.createCustomRole(tenant.id, [["admin_center.access", "view"], ["admin.reset_user_access", action]], population),
      member.userId,
    );
    return member;
  };
  hr = await withKey(a, "edit");
  viewer = await withKey(a, "view");
  narrow = await withKey(a, "edit", "direct_reports");
  hrB = await withKey(b, "edit");
  // HR's link does not depend on the tenant's self-service reset (decision 15): it is off in a.
  await db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = false WHERE tenant_id = $1", [a.id]);
  setErrorReporter({ report: (event, error) => reported.push({ event, detail: String(error) }) });
}, 120_000);

beforeEach(async () => {
  since = (await db.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0]!.now;
  reported.length = 0;
  request.headers = new Map([
    ["host", "localhost:3000"],
    ["x-forwarded-for", "203.0.113.91"],
    ["user-agent", "vitest-reset-link-hr"],
  ]);
  request.cookies = new Map();
});

afterAll(async () => {
  try {
    setErrorReporter(jsonLogReporter);
    vi.restoreAllMocks();
    // The notices this file queued would wait for the worker suite's first worker, which runs next in CI.
    await db.query("DELETE FROM pgboss.job WHERE name = 'email.send' AND data->>'tenantId' = ANY($1::text[])", [[a.id, b.id]]);
    await db.query("DELETE FROM public.account_reset_links WHERE tenant_id = ANY($1::uuid[])", [[a.id, b.id]]);
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await Promise.all([db.end(), worker.end(), app.end(), authRole.end()]);
  }
});

describe("HR asks for a link (D68, PR 6e-2)", () => {
  it("queues one request with its audit entry in the same transaction and tells the Owners, with no address or link", async () => {
    const person = await world.addMember(a.id, "employee");
    asHr(a, hr);
    const result = await requestResetLinkAction({ personId: person.userId });
    expect(result).toEqual({ success: true, data: { personName: "employee Integration", ownersNotified: true } });
    expect(JSON.stringify(result)).not.toContain(person.email);

    const links = await linksOf(person);
    expect(links).toEqual([
      {
        id: expect.any(String),
        requested_by: hr.userId,
        request_id: "req-reset-link",
        audit_id: expect.any(String),
        status: "queued",
        failure_code: null,
        requested_at: expect.any(Date),
        relayed_at: null,
        token_at: null,
        finished_at: null,
      },
    ]);
    // The entry names the request, never an address, a token or a link; written in the request's transaction
    // (the same now()), and the request keeps its id.
    const audits = await auditsOf(a, person);
    expect(audits).toEqual([{ id: links[0]!.audit_id, actor: hr.userId, diff: { method: "link", outcome: "queued", link_id: links[0]!.id }, created_at: links[0]!.requested_at }]);

    expect(await ownerNotices(a)).toEqual([
      { to: a.admin.email, data: { event: "reset_link_requested", personName: "employee Integration", employeeId: null, actorName: "employee Integration" } },
    ]);
    // Only the worker moves it: no marker, no job of the link, and the person's password still works until it is sent.
    expect(await stateOf(person)).toBeNull();
    const { rows: jobs } = await db.query("SELECT 1 FROM pgboss.job WHERE name = 'account.reset_link' AND data->>'userId' = $1", [person.userId]);
    expect(jobs).toEqual([]);
    expect(await signsInWith(person.email, worldPassword)).toBe(true);
    expect(reported).toEqual([]);
  });

  it("refuses a second request while one is open (reset.link_in_progress) and takes a new one once it closed", async () => {
    const person = await world.addMember(a.id, "employee");
    const first = await requested(person);
    asHr(a, hr);
    expect(await requestResetLinkAction({ personId: person.userId })).toEqual({ success: false, error: coded(e.codes["reset.link_in_progress"]) });
    expect(await linksOf(person)).toHaveLength(1);
    expect(await auditsOf(a, person)).toHaveLength(1);

    await worker.query("SELECT public.reset_link_finish($1, 'failed', 'send_failed')", [first.id]);
    await requested(person);
    expect((await linksOf(person)).map((row) => [row.status, row.failure_code])).toEqual([
      ["failed", "send_failed"],
      ["queued", null],
    ]);
  });

  it("two requests at once for one person: one is queued, the other is told a link is on its way", async () => {
    const person = await world.addMember(a.id, "employee");
    asHr(a, hr);
    const answers = await Promise.all([
      requestResetLinkAction({ personId: person.userId }),
      requestResetLinkAction({ personId: person.userId }),
    ]);
    expect(answers.filter((answer) => answer.success)).toHaveLength(1);
    expect(answers.filter((answer) => !answer.success)).toEqual([{ success: false, error: coded(e.codes["reset.link_in_progress"]) }]);
    expect((await linksOf(person)).map((row) => row.status)).toEqual(["queued"]);
    expect(await auditsOf(a, person)).toHaveLength(1);
  });

  it("closes this person's request older than the link's 15 minutes when HR asks again", async () => {
    const person = await world.addMember(a.id, "employee");
    const old = await requested(person);
    await db.query("UPDATE public.account_reset_links SET requested_at = now() - interval '16 minutes' WHERE id = $1", [old.id]);
    await requested(person);
    expect((await linksOf(person)).map((row) => [row.id === old.id, row.status, row.failure_code])).toEqual([
      [true, "failed", "expired"],
      [false, "queued", null],
    ]);
  });
});

describe("what the action refuses (D68, PR 6e-2): nothing is queued", () => {
  it("refuses a caller with no write tokens left first (limitWrite)", async () => {
    const person = await world.addMember(a.id, "employee");
    asHr(a, hr);
    const key = rateLimitKey("write", [a.id, hr.authId]);
    await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [key]);
    await db.query("INSERT INTO public.rate_limits (key, action, tokens, window_start) VALUES ($1, 'write', 100000, now())", [key]);
    try {
      expect(await requestResetLinkAction({ personId: person.userId })).toEqual({
        success: false,
        error: expect.stringMatching(/^Demasiados intentos\. Intenta de nuevo en /),
      });
    } finally {
      await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [key]);
    }
    expect(await linksOf(person)).toEqual([]);
    expect(await auditsOf(a, person)).toEqual([]);
  });

  it("refuses no key, view, AAL1, another tenant's person, HR's own account, a reserved address and what zod refuses", async () => {
    const person = await world.addMember(a.id, "employee");
    const reserved = await world.addMember(a.id, "employee");
    const { error } = await world.svc.auth.admin.updateUserById(reserved.authId, { email: `${randomUUID()}@accounts.invalid`, email_confirm: true });
    if (error) throw new Error(`the reserved address was refused: ${error.message}`);
    for (const [who, arrange, input, answer] of [
      ["no key", () => asHr(a, a.employee), { personId: person.userId }, e.noPermission],
      ["view", () => asHr(a, viewer), { personId: person.userId }, e.noPermission],
      ["the tenant's admin role without the key", () => asHr(a, a.admin), { personId: person.userId }, e.noPermission],
      ["AAL1", () => asHr(a, hr, "aal1"), { personId: person.userId }, e.needsMfa],
      ["another tenant's person", () => asHr(b, hrB), { personId: person.userId }, coded(e.noPermission)],
      ["HR's own account", () => asHr(a, hr), { personId: hr.userId }, coded(e.codes["reset.self"])],
      ["outside the population", () => asHr(a, narrow), { personId: person.userId }, coded(e.codes["reset.outside_population"])],
      ["a reserved address", () => asHr(a, hr), { personId: reserved.userId }, coded(e.codes["reset.reserved_address"])],
      ["not a uuid", () => asHr(a, hr), { personId: "not-a-uuid" }, e.invalidInput],
      ["an extra key", () => asHr(a, hr), { personId: person.userId, tenantId: b.id }, e.invalidInput],
      ["nothing", () => asHr(a, hr), null, e.invalidInput],
    ] as const) {
      arrange();
      expect(await requestResetLinkAction(input), who).toEqual({ success: false, error: answer });
    }
    for (const who of [person, reserved, hr]) {
      expect(await linksOf(who)).toEqual([]);
      expect(await auditsOf(a, who)).toEqual([]);
      expect(await auditsOf(b, who)).toEqual([]);
    }
    expect(await ownerNotices(a)).toEqual([]);
    expect(await ownerNotices(b)).toEqual([]);
  });
});

describe("the database's own checks (D68, PR 6e-2), without the action in front", () => {
  it("reset_link_request takes the tenant from the claims: another tenant's HR is refused a's person, and a's HR is not", async () => {
    const person = await world.addMember(a.id, "employee");
    const call = "SELECT link_id FROM public.reset_link_request($1, 'req-direct', NULL, NULL)";
    await expect(asClaims(b, hrB, call, [person.userId])).rejects.toMatchObject({ code: "42501" });
    // b's HR claiming a's tenant has no grant of the key there.
    await expect(asClaims(a, hrB, call, [person.userId])).rejects.toMatchObject({ code: "42501" });
    // Positive control: a's HR, rolled back.
    expect(await asClaims(a, hr, call, [person.userId])).toHaveLength(1);
    expect(await linksOf(person)).toEqual([]);
    expect(await auditsOf(a, person)).toEqual([]);
  });

  it("the worker's prepare holds the database's word, not the job's: another tenant or person gets nothing", async () => {
    const person = await world.addMember(a.id, "employee");
    const other = await world.addMember(a.id, "employee");
    const link = await requested(person);
    const prepare = "SELECT email, tenant_slug, request_id, ready FROM public.reset_link_prepare($1, $2, $3)";
    expect((await worker.query(prepare, [link.id, b.id, person.userId])).rows).toEqual([]);
    expect((await worker.query(prepare, [link.id, a.id, other.userId])).rows).toEqual([]);
    expect((await worker.query(prepare, [randomUUID(), a.id, person.userId])).rows).toEqual([]);
    expect(await stateOf(person)).toBeNull();
    expect(await stateOf(other)).toBeNull();
    expect((await linksOf(person)).map((row) => row.status)).toEqual(["queued"]);
    // Positive control: the job as the relay wrote it.
    expect(await prepared(link, person)).toMatchObject({ email: person.email, ready: true });
  });

  it("an account that lost its own address before the worker's turn closes as not_eligible, and HR reads why", async () => {
    const person = await world.addMember(a.id, "employee");
    const link = await requested(person);
    const { error } = await world.svc.auth.admin.updateUserById(person.authId, { email: `${randomUUID()}@accounts.invalid`, email_confirm: true });
    if (error) throw new Error(`the reserved address was refused: ${error.message}`);
    expect((await worker.query("SELECT ready FROM public.reset_link_prepare($1, $2, $3)", [link.id, a.id, person.userId])).rows).toEqual([]);
    expect((await linksOf(person)).map((row) => [row.status, row.failure_code])).toEqual([["failed", "not_eligible"]]);
    expect(await stateOf(person)).toBeNull();
    const recent = await loadRecentResetLinks(scopeOf(a, hr), ZONE);
    expect(recent.links?.find((view) => view.id === link.id)).toMatchObject({
      status: "failed",
      failure: messages.resetLink.failures.not_eligible,
      expiresAt: null,
    });
  });

  it("reset_link_finish: 'unknown' only from 'sending', where it cuts as 'sent' does; never with a code", async () => {
    const person = await world.addMember(a.id, "employee");
    const queued = await requested(person);
    const finish = (id: string, outcome: string, code: string | null) =>
      worker.query<{ done: boolean }>("SELECT public.reset_link_finish($1, $2, $3) AS done", [id, outcome, code]);
    expect((await finish(queued.id, "unknown", null)).rows[0]!.done).toBe(false);
    await expect(finish(queued.id, "unknown", "send_failed")).rejects.toMatchObject({ code: "22023" });
    await expect(finish(queued.id, "sent", "send_failed")).rejects.toMatchObject({ code: "22023" });
    await expect(finish(queued.id, "failed", null)).rejects.toMatchObject({ code: "22023" });

    // As reset_link_token leaves it: 'sending' with the instant Auth made the token; a session from before it.
    const sessionId = randomUUID();
    await db.query("INSERT INTO auth.sessions (id, user_id, created_at, updated_at, aal) VALUES ($1, $2, now() - interval '5 minutes', now(), 'aal1')", [
      sessionId,
      person.authId,
    ]);
    await db.query("UPDATE public.account_reset_links SET status = 'sending', token_at = now() - interval '1 minute' WHERE id = $1", [queued.id]);
    expect((await finish(queued.id, "unknown", null)).rows[0]!.done).toBe(true);
    expect((await finish(queued.id, "unknown", null)).rows[0]!.done).toBe(true);
    expect((await finish(queued.id, "sent", null)).rows[0]!.done).toBe(false);
    expect((await linksOf(person)).map((row) => [row.status, row.failure_code, row.finished_at !== null])).toEqual([["unknown", null, true]]);
    expect(await stateOf(person)).toMatchObject({ sent: true });
    expect((await db.query("SELECT 1 FROM auth.sessions WHERE id = $1", [sessionId])).rows).toEqual([]);
  });

  it("reset_link_token reads nothing for a request older than the link's 15 minutes", async () => {
    const person = await world.addMember(a.id, "employee");
    const link = await requested(person);
    await prepared(link, person);
    expect(await hook(typed("recovery", person.authId))).toEqual({});
    // Auth's token, as /recover leaves it, made just now.
    await db.query("UPDATE auth.users SET recovery_token = $1, recovery_sent_at = now() WHERE id = $2", [
      randomUUID().replaceAll("-", "").padEnd(56, "0"),
      person.authId,
    ]);
    await db.query("UPDATE public.account_reset_links SET requested_at = now() - interval '16 minutes' WHERE id = $1", [link.id]);
    expect((await worker.query("SELECT public.reset_link_token($1) AS token", [link.id])).rows).toEqual([{ token: null }]);
    expect((await linksOf(person)).map((row) => [row.status, row.token_at])).toEqual([["queued", null]]);
    // Positive control: the same request within its 15 minutes reads the token once.
    await db.query("UPDATE public.account_reset_links SET requested_at = now() WHERE id = $1", [link.id]);
    expect((await worker.query("SELECT public.reset_link_token($1) AS token", [link.id])).rows[0]!.token).toMatch(/^[0-9a-f]{56}$/);
    expect((await linksOf(person)).map((row) => row.status)).toEqual(["sending"]);
  });
});

describe("what HR reads (D68, PR 6e-2): status and times, within the key's population and tenant", () => {
  it("the web's lists of states and failure codes are the table's CHECKs, and each failure has HR's words", async () => {
    expect(await checkValues("account_reset_links_status")).toEqual([...RESET_LINK_STATES]);
    expect(await checkValues("account_reset_links_failure_code")).toEqual([...RESET_LINK_FAILURES]);
    expect(Object.keys(messages.resetLink.failures).sort()).toEqual([...RESET_LINK_FAILURES, "unknown"].sort());
  });

  it("lists the request for the key (view or edit), and refuses or leaves it out otherwise", async () => {
    const person = await world.addMember(a.id, "employee");
    const link = await requested(person);
    const view = {
      id: link.id,
      personName: "employee Integration",
      employeeId: null,
      requestedAt: expect.any(String),
      requestedBy: "employee Integration",
      status: "queued",
      failure: null,
      expiresAt: null,
    };
    for (const reader of [hr, viewer]) {
      const read = await loadRecentResetLinks(scopeOf(a, reader), ZONE);
      expect(read.error).toBeNull();
      expect(read.links).toContainEqual(view);
      expect(JSON.stringify(read)).not.toContain(person.email);
    }
    // Outside the population of their grant, or in another tenant: not listed.
    for (const [tenant, reader] of [[a, narrow], [b, hrB]] as const) {
      const read = await loadRecentResetLinks(scopeOf(tenant, reader), ZONE);
      expect(read.error).toBeNull();
      expect(read.links!.map((row) => row.id)).not.toContain(link.id);
    }
    // Without the key: refused.
    expect(await loadRecentResetLinks(scopeOf(a, a.employee), ZONE)).toEqual({ links: null, error: coded(e.noPermission) });
  });

  it("refuses at AAL1, in the database", async () => {
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: hr.authId, tenant_id: a.id, aal: "aal1", role: "authenticated" }),
      ]);
      await expect(app.query("SELECT * FROM public.reset_links_recent()")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.query("ROLLBACK");
    }
  });
});

describe("Auth's Send Email Hook with HR's origin (D68, PR 6e-2)", () => {
  it("accepts HR's recovery only under the worker's marker for an open request, once, with the self-service reset off", async () => {
    const person = await world.addMember(a.id, "employee");
    const link = await requested(person);
    // The request alone is not the marker.
    expect(await hook(typed("recovery", person.authId))).toEqual(REFUSED_RECOVERY);

    expect(await prepared(link, person)).toEqual({ email: person.email, tenant_slug: a.slug, request_id: "req-reset-link", ready: true });
    expect(await stateOf(person)).toMatchObject({ marker: true, origin: "hr", pending: true });
    // Every other type stays refused under the marker, and does not spend it.
    for (const type of ["signup", "magiclink", "invite", "email_change", "reauthentication"]) {
      expect(await hook(typed(type, person.authId)), type).toEqual(NOT_SENT);
    }
    expect(await stateOf(person)).toMatchObject({ marker: true, origin: "hr" });

    expect(await hook(typed("recovery", person.authId))).toEqual({});
    expect(await stateOf(person)).toMatchObject({ marker: false, origin: null, accepted: true });
    expect(await hook(typed("recovery", person.authId))).toEqual(REFUSED_RECOVERY);
  });

  it("refuses HR's marker once its request closed, HR's marker with no request, and a 'self' marker with the self-service reset off", async () => {
    const closed = await world.addMember(a.id, "employee");
    const link = await requested(closed);
    await prepared(link, closed);
    await worker.query("SELECT public.reset_link_finish($1, 'failed', 'send_failed')", [link.id]);
    expect(await hook(typed("recovery", closed.authId))).toEqual(REFUSED_RECOVERY);

    const mark = async (person: TestUser, origin: "hr" | "self") =>
      db.query(
        `INSERT INTO public.account_security_states AS s (user_id, tenant_id, recovery_requested_until, recovery_origin, updated_at)
         VALUES ($1, $2, now() + interval '10 seconds', $3, now())
         ON CONFLICT (user_id) DO UPDATE SET recovery_requested_until = EXCLUDED.recovery_requested_until, recovery_origin = EXCLUDED.recovery_origin`,
        [person.userId, a.id, origin],
      );
    const noRequest = await world.addMember(a.id, "employee");
    await mark(noRequest, "hr");
    expect(await hook(typed("recovery", noRequest.authId))).toEqual(REFUSED_RECOVERY);

    const own = await world.addMember(a.id, "employee");
    await mark(own, "self");
    expect(await hook(typed("recovery", own.authId))).toEqual(REFUSED_RECOVERY);
    // Positive control: the same 'self' marker is accepted once the tenant's self-service reset is on (6d-2's rule).
    await db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = true WHERE tenant_id = $1", [a.id]);
    try {
      await mark(own, "self");
      expect(await hook(typed("recovery", own.authId))).toEqual({});
    } finally {
      await db.query("UPDATE public.tenant_login_policies SET self_service_reset_enabled = false WHERE tenant_id = $1", [a.id]);
    }
  });

  it("the worker's steps and the hook are not the web's: prisma_app may not call them, nor the worker HR's", async () => {
    const person = await world.addMember(a.id, "employee");
    const link = await requested(person);
    for (const sql of [
      "SELECT public.reset_link_claim(5)",
      `SELECT * FROM public.reset_link_prepare('${link.id}', '${a.id}', '${person.userId}')`,
      `SELECT public.reset_link_token('${link.id}')`,
      `SELECT public.reset_link_finish('${link.id}', 'failed', 'send_failed')`,
      `SELECT public.send_email_hook('{}'::jsonb)`,
    ]) {
      await expect(app.query(sql), sql).rejects.toMatchObject({ code: "42501" });
    }
    await expect(worker.query(`SELECT * FROM public.reset_link_request('${person.userId}', 'x', NULL, NULL)`)).rejects.toMatchObject({ code: "42501" });
    await expect(worker.query("SELECT * FROM public.reset_links_recent()")).rejects.toMatchObject({ code: "42501" });
    expect((await linksOf(person)).map((row) => row.status)).toEqual(["queued"]);
  });
});

describe("after HR's link, the reset is completed only from a session the link began (D68, PR 6e-2, rule 3 of item 7d)", () => {
  it("refuses a recovery session begun before the link was sent, and completes one begun after (positive control)", async () => {
    const person = await world.addMember(a.id, "employee");
    const sessionId = randomUUID();
    await db.query("INSERT INTO auth.sessions (id, user_id, created_at, updated_at, aal) VALUES ($1, $2, now() - interval '2 minutes', now(), 'aal1')", [
      sessionId,
      person.authId,
    ]);
    await db.query(
      "INSERT INTO auth.mfa_amr_claims (id, session_id, created_at, updated_at, authentication_method) VALUES ($1, $2, now(), now(), 'recovery')",
      [randomUUID(), sessionId],
    );
    const complete = async () => {
      await app.query("BEGIN");
      try {
        await app.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: person.authId, tenant_id: a.id, role: "authenticated" })]);
        return (await app.query<{ done: boolean }>("SELECT public.account_password_reset_completed($1, NULL, NULL) AS done", [sessionId])).rows[0]!.done;
      } finally {
        await app.query("ROLLBACK");
      }
    };
    // HR's link was sent a minute ago, after the session began; a password was set since.
    await db.query(
      `INSERT INTO public.account_security_states (user_id, tenant_id, reset_link_sent_at, password_changed_at, updated_at)
       VALUES ($1, $2, now() - interval '1 minute', now(), now())`,
      [person.userId, a.id],
    );
    await expect(complete()).rejects.toMatchObject({ code: "42501", message: expect.stringContaining("after HR's link") });
    await db.query("UPDATE public.account_security_states SET reset_link_sent_at = now() - interval '3 minutes' WHERE user_id = $1", [person.userId]);
    await expect(complete()).resolves.toBe(true);
  });
});
