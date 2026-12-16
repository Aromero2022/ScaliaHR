import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { generateSync } from "otplib";
import { integrationEnv } from "./helpers/env";
import { TestWorld, claimsOf, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6e-3) against the local database and Auth: HR resets a
 * person's MFA through the Server Action (prisma_app with HR's claims), and the
 * person's next sign-in through the sign-in action.
 *
 * - The factor is a real one, enrolled and verified through Auth. After the
 *   reset Auth knows no factor of the person, refuses the session's refresh
 *   token, and lets the person enroll a new factor at their next sign-in,
 *   which the tenant's MFA for everyone sends to /mfa/enroll.
 * - The Owners get a notice and the person with a real address an email, both
 *   without a link or anything of the factor; HR's answer holds no address.
 * - A person without an address of their own gets the notice once, at the
 *   first page of their next sign-in (decisions 3 and 7 of 2026-12-16).
 * - The action refuses what the contract refuses, with safeError's request id
 *   and one text for a missing key and another tenant's or no person, and
 *   removes nothing; 6e-1 and 6e-2 refuse the person for 24 h after it.
 * - Nothing of the factor reaches the server's log or the error reporter.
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
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-mfa-reset" }) }));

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
// The 6e-1 action reads it when it is called; it is refused here before it reaches Auth.
process.env.SUPABASE_SERVICE_ROLE_KEY = env.serviceKey;

const { resetMfaAction } = await import("@/app/(protected)/admin-center/user-accounts/mfa-reset/actions");
const { setTemporaryPasswordAction } = await import("@/app/(protected)/admin-center/user-accounts/reset/actions");
const { requestResetLinkAction } = await import("@/app/(protected)/admin-center/user-accounts/reset-link/actions");
const { signIn } = await import("@/app/login/actions");
const { messages } = await import("@/lib/i18n/es-MX");
const { setErrorReporter, jsonLogReporter } = await import("@/lib/log/report");
const { prisma } = await import("@/lib/db/tenant-client");

const e = messages.mfaReset.errors;
/** A refusal that went through safeError: the text and the request id. */
const coded = (text: string) => `${text} Código: req-mfa-reset`;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
const worldPassword = (world as unknown as { password: string }).password;

let a: TestTenant;
let b: TestTenant;
/** admin.reset_user_access (edit) over everyone in a. */
let hr: TestUser;
/** The key at view only. */
let viewer: TestUser;
/** The key (edit) over direct reports only: nobody here reports to them. */
let narrow: TestUser;
/** The key (edit) in b. */
let hrB: TestUser;
let since = "";
const reported: { event: string; detail: string }[] = [];

function asHr(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2"): void {
  hrRequest.claims = { userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal, mfaStep: false, passwordChange: false, expiresAt: 0 };
  hrRequest.client = user.client;
}

/** The person's own request: the real getClaims and server client, reading the cookies. */
function asPerson(tenant: TestTenant): void {
  hrRequest.claims = null;
  hrRequest.client = null;
  request.headers = new Map([
    ["host", `${tenant.slug}.localhost:3000`],
    ["x-forwarded-for", `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}.${(randomBytes(1)[0]! % 250) + 1}`],
    ["user-agent", "vitest-mfa-reset-person"],
  ]);
  request.cookies = new Map();
}

const anonAuth = () => createClient(env.supabaseUrl, env.anonKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth;

interface Enrolled {
  factorId: string;
  secret: string;
  friendlyName: string;
  refreshToken: string;
}

/** Signs `email` in with the world's password, enrolls a TOTP factor through Auth and verifies it (AAL2). */
async function enrolled(email: string): Promise<Enrolled> {
  const client = createClient(env.supabaseUrl, env.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await client.auth.signInWithPassword({ email, password: worldPassword });
  if (error) throw new Error(`sign-in failed: ${error.message}`);
  const friendlyName = `it-${randomBytes(8).toString("hex")}`;
  const { data: factor, error: enrollError } = await client.auth.mfa.enroll({ factorType: "totp", friendlyName });
  if (enrollError || !factor) throw new Error(`enroll failed: ${enrollError?.message}`);
  const { data: verified, error: verifyError } = await client.auth.mfa.challengeAndVerify({
    factorId: factor.id,
    code: generateSync({ secret: factor.totp.secret }),
  });
  if (verifyError || !verified) throw new Error(`verify failed: ${verifyError?.message}`);
  return { factorId: factor.id, secret: factor.totp.secret, friendlyName, refreshToken: verified.refresh_token };
}

/** A person of `tenant` with a verified factor. */
async function personWithFactor(tenant: TestTenant): Promise<{ person: TestUser; factor: Enrolled }> {
  const person = await world.addMember(tenant.id, "employee");
  return { person, factor: await enrolled(person.email) };
}

/** Gives `user` an employee number and a reserved address (no address of their own), as 6e-1's tests do. */
async function numberOnly(user: TestUser): Promise<{ number: string; reserved: string }> {
  const number = `M-${randomUUID().slice(0, 8)}`;
  const reserved = `${randomUUID()}@accounts.invalid`;
  await db.query("UPDATE public.users SET employee_id = $2 WHERE id = $1", [user.userId, number]);
  const { error } = await world.svc.auth.admin.updateUserById(user.authId, { email: reserved, email_confirm: true });
  if (error) throw new Error(`the reserved address was refused: ${error.message}`);
  return { number, reserved };
}

async function factorsOf(user: TestUser): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM auth.mfa_factors WHERE user_id = $1", [user.authId]);
  return rows[0]!.n;
}

async function sessionsOf(user: TestUser): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM auth.sessions WHERE user_id = $1", [user.authId]);
  return rows[0]!.n;
}

async function resetsOf(person: TestUser): Promise<{ actor: string; diff: Record<string, unknown> }[]> {
  const { rows } = await db.query(
    `SELECT user_id::text AS actor, diff FROM public.audit_logs
      WHERE action = 'MFA_FACTORS_RESET' AND entity = 'user' AND entity_id = $1 AND created_at > $2::timestamptz ORDER BY created_at`,
    [person.userId, since],
  );
  return rows;
}

/** The email jobs this test queued for `tenant`, as the worker would read them. */
async function jobs(tenant: TestTenant): Promise<{ template: string; to: unknown; data: Record<string, unknown> }[]> {
  const { rows } = await db.query<{ job: { template: string; to: unknown; data: Record<string, unknown> } }>(
    `SELECT data AS job FROM pgboss.job WHERE name = 'email.send' AND data->>'tenantId' = $1 AND created_on > $2::timestamptz ORDER BY created_on`,
    [tenant.id, since],
  );
  return rows.map(({ job }) => ({ template: job.template, to: job.to, data: job.data }));
}

/** What the server wrote to its log and its reporter while `fn` ran. */
async function logged<T>(fn: () => Promise<T>): Promise<{ result: T; text: string }> {
  const lines: string[] = [];
  const keep = (...args: unknown[]) => void lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg) ?? String(arg))).join(" "));
  const spies = [
    vi.spyOn(console, "log").mockImplementation(keep),
    vi.spyOn(console, "info").mockImplementation(keep),
    vi.spyOn(console, "warn").mockImplementation(keep),
    vi.spyOn(console, "error").mockImplementation(keep),
    vi.spyOn(console, "debug").mockImplementation(keep),
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (lines.push(String(chunk)), true)),
  ];
  try {
    const result = await fn();
    return { result, text: [...lines, ...reported.map((r) => `${r.event} ${r.detail}`)].join("\n") };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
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
  // Sign-in by number for the people without an address of their own; email sign-in stays.
  await db.query("UPDATE public.tenant_login_policies SET login_identifier = 'both' WHERE tenant_id = $1", [a.id]);
  setErrorReporter({ report: (event, error, ctx) => reported.push({ event, detail: `${String(error)} ${ctx.requestId ?? ""}` }) });
}, 120_000);

beforeEach(async () => {
  since = (await db.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0]!.now;
  reported.length = 0;
  request.headers = new Map([
    ["host", "localhost:3000"],
    ["x-forwarded-for", "203.0.113.95"],
    ["user-agent", "vitest-mfa-reset-hr"],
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

describe("HR resets a person's MFA (D68, PR 6e-3)", () => {
  it("removes the factor Auth enrolled, ends the sessions, writes the entry and tells the Owners and the person, with nothing of the factor", async () => {
    const { person, factor } = await personWithFactor(a);
    expect(await factorsOf(person)).toBe(1);
    const sessions = await sessionsOf(person);
    expect(sessions).toBeGreaterThan(0);

    asHr(a, hr);
    const { result, text } = await logged(() => resetMfaAction({ personId: person.userId }));
    expect(result).toEqual({ success: true, data: { personName: "employee Integration", ownersNotified: true, personNotified: true } });
    expect(JSON.stringify(result)).not.toContain(person.email);

    expect(await factorsOf(person)).toBe(0);
    expect(await sessionsOf(person)).toBe(0);
    // The session the factor was verified in cannot be renewed: Auth no longer knows it.
    const { error: refreshError } = await anonAuth().refreshSession({ refresh_token: factor.refreshToken });
    expect(refreshError).not.toBeNull();

    expect(await resetsOf(person)).toEqual([{ actor: hr.userId, diff: { factors: 1, sessions, person_notice: "email" } }]);
    // The two are enqueued at once: in either order.
    const queued = await jobs(a);
    expect(queued).toHaveLength(2);
    expect(queued).toEqual(expect.arrayContaining([
      {
        template: "account_password_reset_notice",
        to: a.admin.email,
        data: { event: "mfa_reset", personName: "employee Integration", employeeId: null, actorName: "employee Integration" },
      },
      { template: "account_mfa_reset", to: person.email, data: {} },
    ]));
    // Nothing of the factor anywhere it went: the answer, the jobs, the log and the reporter. No link either.
    const everything = [JSON.stringify(result), JSON.stringify(queued), text].join("\n");
    for (const value of [factor.factorId, factor.secret, factor.friendlyName]) expect(everything).not.toContain(value);
    expect(JSON.stringify(queued)).not.toMatch(/https?:\/\//);
    expect(reported).toEqual([]);
  });

  it("lets the person enroll a new factor at their next sign-in when the tenant asks MFA of everyone", async () => {
    const { person } = await personWithFactor(a);
    asHr(a, hr);
    expect((await resetMfaAction({ personId: person.userId })).success).toBe(true);
    await db.query("UPDATE public.tenant_login_policies SET mfa_required_for = 'everyone' WHERE tenant_id = $1", [a.id]);
    try {
      const client = createClient(env.supabaseUrl, env.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
      const { data, error } = await client.auth.signInWithPassword({ email: person.email, password: worldPassword });
      expect(error).toBeNull();
      // The step token: MFA for everyone and no tenant until AAL2; no verified factor, so the step is to enroll.
      const claims = claimsOf(data.session!.access_token);
      expect(claims).toMatchObject({ mfa_all: true, aal: "aal1" });
      expect(claims.tenant_id || null).toBeNull();
      const { data: levels } = await client.auth.mfa.getAuthenticatorAssuranceLevel();
      expect(levels?.nextLevel).toBe("aal1");
      const { data: fresh, error: enrollError } = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: `it-${randomBytes(6).toString("hex")}` });
      expect(enrollError).toBeNull();
      const { data: verified, error: verifyError } = await client.auth.mfa.challengeAndVerify({
        factorId: fresh!.id,
        code: generateSync({ secret: fresh!.totp.secret }),
      });
      expect(verifyError).toBeNull();
      expect(claimsOf(verified!.access_token)).toMatchObject({ aal: "aal2", tenant_id: a.id });
    } finally {
      await db.query("UPDATE public.tenant_login_policies SET mfa_required_for = 'admins' WHERE tenant_id = $1", [a.id]);
    }
  });

  it("emails nobody without an address of their own: the notice waits for the person's sign-in", async () => {
    const { person } = await personWithFactor(a);
    await numberOnly(person);
    asHr(a, hr);
    expect(await resetMfaAction({ personId: person.userId })).toEqual({
      success: true,
      data: { personName: "employee Integration", ownersNotified: true, personNotified: true },
    });
    expect((await jobs(a)).map((job) => job.template)).toEqual(["account_password_reset_notice"]);
    expect((await resetsOf(person))[0]?.diff).toMatchObject({ person_notice: "sign_in" });
  });
});

describe("the person's next sign-in says it once (decisions 3 and 7 of 2026-12-16)", () => {
  it("hands the notice to the first page, /dashboard when the tenant asks no MFA of the person, and only once", async () => {
    const { person } = await personWithFactor(a);
    const { number } = await numberOnly(person);
    asHr(a, hr);
    expect((await resetMfaAction({ personId: person.userId })).success).toBe(true);

    asPerson(a);
    expect(await signIn({ identifier: number, password: worldPassword })).toEqual({
      notice: { text: messages.login.mfaResetNotice, path: "/dashboard" },
    });
    asPerson(a);
    expect(await signIn({ identifier: number, password: worldPassword })).toEqual({});
    expect(reported).toEqual([]);
  });

  it("hands it to the MFA step, to enroll, when the tenant asks MFA of everyone", async () => {
    const { person } = await personWithFactor(a);
    const { number } = await numberOnly(person);
    asHr(a, hr);
    expect((await resetMfaAction({ personId: person.userId })).success).toBe(true);
    await db.query("UPDATE public.tenant_login_policies SET mfa_required_for = 'everyone' WHERE tenant_id = $1", [a.id]);
    try {
      asPerson(a);
      expect(await signIn({ identifier: number, password: worldPassword })).toEqual({
        notice: { text: messages.login.mfaResetNotice, path: "/mfa/enroll" },
      });
    } finally {
      await db.query("UPDATE public.tenant_login_policies SET mfa_required_for = 'admins' WHERE tenant_id = $1", [a.id]);
    }
  });

  it("says nothing at the sign-in of a person with an address of their own: the email told them", async () => {
    const { person } = await personWithFactor(a);
    asHr(a, hr);
    expect((await resetMfaAction({ personId: person.userId })).success).toBe(true);
    asPerson(a);
    expect(await signIn({ identifier: person.email, password: worldPassword })).toEqual({});
  });

  it("says nothing to a refused sign-in, and keeps the notice for the next one that succeeds", async () => {
    const { person } = await personWithFactor(a);
    const { number } = await numberOnly(person);
    asHr(a, hr);
    expect((await resetMfaAction({ personId: person.userId })).success).toBe(true);
    asPerson(a);
    expect(await signIn({ identifier: number, password: `${worldPassword}-x` })).toEqual({ error: "Correo, número de empleado o contraseña incorrectos." });
    asPerson(a);
    expect((await signIn({ identifier: number, password: worldPassword })).notice?.path).toBe("/dashboard");
  });
});

describe("what the action refuses, and removes nothing (D68, PR 6e-3)", () => {
  it.each<[string, () => void, (person: TestUser) => unknown, string]>([
    ["no key", () => asHr(a, a.employee), (p) => ({ personId: p.userId }), e.noPermission],
    ["the key at view", () => asHr(a, viewer), (p) => ({ personId: p.userId }), e.noPermission],
    ["AAL1", () => asHr(a, hr, "aal1"), (p) => ({ personId: p.userId }), e.needsMfa],
    ["another tenant's HR", () => asHr(b, hrB), (p) => ({ personId: p.userId }), coded(e.noPermission)],
    ["a person that does not exist", () => asHr(a, hr), () => ({ personId: randomUUID() }), coded(e.noPermission)],
    ["a person outside the population", () => asHr(a, narrow), (p) => ({ personId: p.userId }), coded(e.codes["reset.outside_population"])],
    ["HR's own account", () => asHr(a, hr), () => ({ personId: hr.userId }), coded(e.codes["reset.self"])],
    ["an id that is not one", () => asHr(a, hr), () => ({ personId: "x" }), e.invalidInput],
    ["a key zod does not know", () => asHr(a, hr), (p) => ({ personId: p.userId, factors: "all" }), e.invalidInput],
    ["no tenant in the session", () => { asHr(a, hr); hrRequest.claims = { ...hrRequest.claims, tenantId: null }; }, (p) => ({ personId: p.userId }), e.noSession],
  ])("%s", async (_, as, input, error) => {
    const { person } = await personWithFactor(a);
    const sessions = await sessionsOf(person);
    as();
    expect(await resetMfaAction(input(person))).toEqual({ success: false, error });
    expect(await factorsOf(person)).toBe(1);
    expect(await sessionsOf(person)).toBe(sessions);
    expect(await resetsOf(person)).toEqual([]);
    expect(await jobs(a)).toEqual([]);
  });

  it("refuses a person with no factor, and a reset within 24 h of a reset of the password", async () => {
    const plain = await world.addMember(a.id, "employee");
    asHr(a, hr);
    expect(await resetMfaAction({ personId: plain.userId })).toEqual({ success: false, error: coded(e.codes["reset.no_factors"]) });
    const { person } = await personWithFactor(a);
    await db.query(
      `INSERT INTO public.account_security_states (user_id, tenant_id, password_reset_at, updated_at) VALUES ($1, $2, now(), now())
       ON CONFLICT (user_id) DO UPDATE SET password_reset_at = now()`,
      [person.userId, a.id],
    );
    const { result, text } = await logged(() => resetMfaAction({ personId: person.userId }));
    expect(result).toEqual({ success: false, error: coded(e.codes["reset.recent_password_reset"]) });
    expect(await factorsOf(person)).toBe(1);
    // The refusal is logged with its request id (what was captured is what the server wrote), and with nothing
    // of the person's account.
    expect(text).toContain("mfa_reset.reset.recent_password_reset");
    expect(text).toContain("req-mfa-reset");
    expect(text).not.toContain(person.email);
  });

  it("refuses a reset while 6e-1's temporary password is between its two steps, with its own text", async () => {
    const { person } = await personWithFactor(a);
    await db.query(
      `INSERT INTO public.account_security_states (user_id, tenant_id, temporary_password_pending_at, temporary_password_pending_by, updated_at)
       VALUES ($1, $2, now(), $3, now())
       ON CONFLICT (user_id) DO UPDATE SET temporary_password_pending_at = now(), temporary_password_pending_by = $3`,
      [person.userId, a.id, hr.userId],
    );
    asHr(a, hr);
    expect(await resetMfaAction({ personId: person.userId })).toEqual({ success: false, error: coded(e.codes["reset.in_progress"]) });
    expect(await factorsOf(person)).toBe(1);
    expect(await resetsOf(person)).toEqual([]);
  });

  it("refuses a reset after HR's real temporary password and after HR's real link, as 6e-1 and 6e-2 record them", async () => {
    // 6e-1, through its own action and Auth: the 'set' entry it writes is what the rule reads.
    const numbered = await personWithFactor(a);
    await numberOnly(numbered.person);
    asHr(a, hr);
    expect((await setTemporaryPasswordAction({ personId: numbered.person.userId })).success).toBe(true);
    asHr(a, hr);
    expect(await resetMfaAction({ personId: numbered.person.userId })).toEqual({
      success: false,
      error: coded(e.codes["reset.recent_password_reset"]),
    });
    expect(await factorsOf(numbered.person)).toBe(1);

    // 6e-2, through its own action: a link that has not failed.
    const linked = await personWithFactor(a);
    asHr(a, hr);
    expect((await requestResetLinkAction({ personId: linked.person.userId })).success).toBe(true);
    asHr(a, hr);
    expect(await resetMfaAction({ personId: linked.person.userId })).toEqual({
      success: false,
      error: coded(e.codes["reset.recent_password_reset"]),
    });
    expect(await factorsOf(linked.person)).toBe(1);
    expect(await resetsOf(numbered.person)).toEqual([]);
    expect(await resetsOf(linked.person)).toEqual([]);
  });
});

describe("6e-1 and 6e-2 after a reset of the factors (the 24 h rule the other way)", () => {
  it("refuses HR's link and the temporary password for the same person, with their own text", async () => {
    const { person } = await personWithFactor(a);
    asHr(a, hr);
    expect((await resetMfaAction({ personId: person.userId })).success).toBe(true);
    asHr(a, hr);
    expect(await requestResetLinkAction({ personId: person.userId })).toEqual({
      success: false,
      error: coded(messages.resetLink.errors.codes["reset.recent_mfa_reset"]),
    });

    const other = await personWithFactor(a);
    await numberOnly(other.person);
    asHr(a, hr);
    expect((await resetMfaAction({ personId: other.person.userId })).success).toBe(true);
    asHr(a, hr);
    expect(await setTemporaryPasswordAction({ personId: other.person.userId })).toEqual({
      success: false,
      error: coded(messages.temporaryPassword.errors.codes["reset.recent_mfa_reset"]),
    });
    const { rows } = await db.query("SELECT 1 FROM public.account_reset_links WHERE user_id = $1", [person.userId]);
    expect(rows).toEqual([]);
  });
});
