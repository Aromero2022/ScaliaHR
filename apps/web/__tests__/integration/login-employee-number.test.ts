import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomInt, randomUUID } from "node:crypto";
import pg from "pg";
import { AuthClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, claimsOf, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6c, item 6, decision 12; D21): sign-in by employee number,
 * against the local database and the local Auth. next/headers stands in for one
 * request at a time; Supabase Auth, the limiter, the hook and the lookups are
 * the real ones.
 *
 * - The lookups (20261226000100): a number resolves to Auth's address only in
 *   the tenant named, in any case, when the tenant allows numbers and the
 *   person and the account can sign in; never without a tenant; an email is
 *   refused only where its tenant signs in by number alone. prisma_app alone
 *   runs them. The format CHECK and the unique index per tenant.
 * - The action: a number signs in on the tenant's subdomain and with the
 *   company code, with the tenant in the token and the login audited as by
 *   number; every failure in a tenant's context (unknown number, wrong
 *   password, another tenant's number, numbers or email off, suspended tenant,
 *   inactive person) gets one text, one call to Auth and no sooner than the
 *   floor; the limiter by (tenant, number) and by email, failing closed; the
 *   lookups failing closed; 6b's chain (password change, decision 17, MFA for
 *   everyone) unchanged by number.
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

const env = integrationEnv();
// The actions read these when they are imported (Prisma) or called (Supabase).
process.env.DATABASE_URL = env.prismaAppDbUrl;
process.env.NEXT_PUBLIC_SUPABASE_URL = env.supabaseUrl;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = env.anonKey;
const { signIn } = await import("@/app/login/actions");
const { FAILED_SIGN_IN_FLOOR_MS, RESERVED_ACCOUNT_DOMAIN } = await import("@/lib/auth/sign-in-identifier");
const { rateLimitKey } = await import("@/lib/rate-limit");
const { COMPANY_CODE_COOKIE } = await import("@/lib/tenant/host");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await db.connect();
await app.connect();
const world = new TestWorld(env, db);
const password = (world as unknown as { password: string }).password;

const IN_TENANT = "Correo, número de empleado o contraseña incorrectos.";
const NO_TENANT = "Correo o contraseña incorrectos.";
const LIMITED = /^Demasiados intentos\. Intenta de nuevo en \d+ segundos\.$/;
const LOOKUP_FAILED = /^No se pudo iniciar sesión\. Intenta de nuevo\. Código: req-[0-9a-f-]{36}$/;
const ROLES = ["anon", "authenticated", "service_role", "prisma_app", "worker_app", "email_enqueuer", "supabase_auth_admin"];
const FUNCTIONS = [
  "login_email_allowed(text)",
  "login_email_for(text,text)",
  "login_policy_accounts_without_number()",
];

/** Every call the action makes to Auth's password sign-in, with what it sent. */
const authCalls = vi.spyOn(AuthClient.prototype, "signInWithPassword");
const sent = () => authCalls.mock.calls.map(([credentials]) => credentials as { email: string; password: string });

let a: TestTenant;
let b: TestTenant;
/** People of a for the cases that change a person for good: deleted, anonymized, an inactive membership. */
let gone: TestUser;
let anonymized: TestUser;
let idle: TestUser;
/** When the running test began: the audit log is append-only. */
let since = "";

async function setNumber(userId: string, value: string | null): Promise<void> {
  await db.query("UPDATE public.users SET employee_id = $2 WHERE id = $1", [userId, value]);
}

async function setPolicy(tenantId: string, column: string, value: string | number): Promise<void> {
  await db.query(`UPDATE public.tenant_login_policies SET ${column} = $2 WHERE tenant_id = $1`, [tenantId, value]);
}

async function setStatus(userId: string, status: string): Promise<void> {
  await db.query(`UPDATE public.users SET status = $2::"EmployeeStatus" WHERE id = $1`, [userId, status]);
}

/** A new request from its own client IP, on `host`, with the company code cookie when given and the middleware's request id. */
function from(host: string, companyCode?: string): void {
  request.headers = new Map([
    ["host", host],
    ["x-forwarded-for", `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`],
    ["x-request-id", `req-${randomUUID()}`],
  ]);
  request.cookies = new Map(companyCode ? [[COMPANY_CODE_COOKIE, companyCode]] : []);
}
const onSubdomain = (tenant: TestTenant) => from(`${tenant.slug}.localhost:3000`);
const onAppHost = (companyCode?: string) => from("localhost:3000", companyCode);

/** The claims of the session the action stored in the cookies, or null without one. */
function sessionClaims(): Record<string, unknown> | null {
  const chunks = [...request.cookies].filter(([name]) => name.includes("auth-token")).sort(([x], [y]) => x.localeCompare(y));
  if (chunks.length === 0) return null;
  const raw = chunks.map(([, value]) => value).join("");
  const session = JSON.parse(Buffer.from(raw.slice("base64-".length), "base64url").toString("utf8")) as { access_token: string };
  return claimsOf(session.access_token);
}

async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = performance.now();
  const result = await fn();
  return { result, ms: performance.now() - started };
}

async function logins(tenantId: string, userId: string): Promise<unknown[]> {
  const { rows } = await db.query<{ diff: unknown }>(
    `SELECT diff FROM public.audit_logs WHERE tenant_id = $1 AND user_id = $2 AND action = 'AUTH_LOGIN'
        AND created_at > $3::timestamptz ORDER BY created_at`,
    [tenantId, userId, since],
  );
  return rows.map((row) => row.diff);
}

async function emailFor(slug: string | null, number: string | null): Promise<string | null> {
  const { rows } = await app.query<{ email: string | null }>("SELECT public.login_email_for($1, $2) AS email", [slug, number]);
  return rows[0]!.email;
}

async function emailAllowed(email: string): Promise<boolean> {
  const { rows } = await app.query<{ allowed: boolean }>("SELECT public.login_email_allowed($1) AS allowed", [email]);
  return rows[0]!.allowed;
}

/** The SQLSTATE a statement fails with as postgres, or null. */
async function attempt(sql: string, params: unknown[] = []): Promise<string | null> {
  try {
    await db.query(sql, params);
    return null;
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  }
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  gone = await world.addMember(a.id, "employee");
  anonymized = await world.addMember(a.id, "employee");
  idle = await world.addMember(a.id, "employee");
  await setNumber(a.employee.userId, "EMP-A1");
  await setNumber(a.manager.userId, "N-100");
  await setNumber(a.admin.userId, "ADM-1");
  await setNumber(b.employee.userId, "N-100");
  await setNumber(gone.userId, "GONE-1");
  await setNumber(anonymized.userId, "ANON-1");
  await setNumber(idle.userId, "IDLE-1");
  await db.query("UPDATE public.users SET deleted_at = now() WHERE id = $1", [gone.userId]);
  await db.query("UPDATE public.users SET is_anonymized = true WHERE id = $1", [anonymized.userId]);
  await db.query("UPDATE public.user_tenant_memberships SET is_active = false WHERE user_id = $1 AND tenant_id = $2", [idle.authId, a.id]);
}, 120_000);

beforeEach(async () => {
  for (const tenant of [a, b]) {
    await db.query(
      `UPDATE public.tenant_login_policies SET login_identifier = 'both', password_min_length = 8, mfa_required_for = 'admins'
        WHERE tenant_id = $1`,
      [tenant.id],
    );
    await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [tenant.id]);
  }
  for (const user of [a.employee, a.manager, a.admin, b.employee]) await setStatus(user.userId, "ACTIVE");
  // Full login buckets for every identifier these tests use.
  const buckets = [
    ...[a, b].flatMap((tenant) => ["emp-a1", "n-100", "adm-1", "nobody-1"].map((number) => [tenant.slug, number])),
    ["", "emp-a1"],
    ...[a.employee, a.manager, a.admin, b.employee].map((user) => [user.email]),
  ];
  await db.query("DELETE FROM public.rate_limits WHERE action = 'login' AND key = ANY($1)", [
    buckets.map((parts) => rateLimitKey("login", parts)),
  ]);
  authCalls.mockClear();
  since = (await db.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0].now;
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    authCalls.mockRestore();
    await prisma.$disconnect();
    await app.end();
    await db.end();
  }
});

describe("the lookups (20261226000100)", () => {
  it("login_email_for answers Auth's address of the number in the tenant named, in any case, and nothing without a tenant", async () => {
    // Auth's address (D57), not users.email: they differ here.
    await db.query("UPDATE public.users SET email = $2 WHERE id = $1", [a.employee.userId, `hr-${randomUUID()}@example.test`]);
    try {
      expect(await emailFor(a.slug, "EMP-A1")).toBe(a.employee.email);
    } finally {
      await db.query("UPDATE public.users SET email = $2 WHERE id = $1", [a.employee.userId, a.employee.email]);
    }
    expect(await emailFor(a.slug.toUpperCase(), " emp-a1 ")).toBe(a.employee.email);
    expect(await emailFor(` ${a.slug} `, "Emp-A1")).toBe(a.employee.email);
    // One number in two tenants: each tenant's own person.
    expect(await emailFor(a.slug, "n-100")).toBe(a.manager.email);
    expect(await emailFor(b.slug, "N-100")).toBe(b.employee.email);
    // Another tenant's number, an unknown one, and no tenant at all.
    expect(await emailFor(b.slug, "EMP-A1")).toBeNull();
    expect(await emailFor(a.slug, "EMP-A2")).toBeNull();
    for (const slug of [null, "", "   ", `nope-${randomUUID().slice(0, 8)}`]) {
      expect(await emailFor(slug, "EMP-A1"), String(slug)).toBeNull();
    }
    for (const number of [null, "", "   "]) {
      expect(await emailFor(a.slug, number), String(number)).toBeNull();
    }
  });

  it("login_email_for answers nothing when the tenant does not allow numbers or is suspended, or the person or account cannot sign in", async () => {
    await setPolicy(a.id, "login_identifier", "email");
    expect(await emailFor(a.slug, "EMP-A1")).toBeNull();
    await setPolicy(a.id, "login_identifier", "employee_id");
    expect(await emailFor(a.slug, "EMP-A1")).toBe(a.employee.email);
    await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
    expect(await emailFor(a.slug, "EMP-A1")).toBeNull();
    await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [a.id]);
    for (const status of ["INACTIVE", "TERMINATED"]) {
      await setStatus(a.employee.userId, status);
      expect(await emailFor(a.slug, "EMP-A1"), status).toBeNull();
    }
    // Decision 3: the rule of session_account_tenant(), as for email: on leave signs in.
    await setStatus(a.employee.userId, "ON_LEAVE");
    expect(await emailFor(a.slug, "EMP-A1")).toBe(a.employee.email);
    expect(await emailFor(a.slug, "GONE-1"), "deleted").toBeNull();
    expect(await emailFor(a.slug, "ANON-1"), "anonymized").toBeNull();
    expect(await emailFor(a.slug, "IDLE-1"), "inactive membership").toBeNull();
    // A person without an account.
    const noAccount = randomUUID();
    await db.query(
      `INSERT INTO public.users (id, tenant_id, email, first_name, last_name, employee_id) VALUES ($1, $2, $3, 'No', 'Account', 'NO-AUTH')`,
      [noAccount, a.id, `no-auth-${noAccount}@example.test`],
    );
    expect(await emailFor(a.slug, "NO-AUTH"), "no auth_uid").toBeNull();
  });

  it("login_email_allowed refuses an Auth address only where its tenant signs in by number alone", async () => {
    expect(await emailAllowed(a.employee.email)).toBe(true);
    await setPolicy(a.id, "login_identifier", "employee_id");
    for (const email of [a.employee.email, a.employee.email.toUpperCase(), ` ${a.employee.email} `]) {
      expect(await emailAllowed(email), email).toBe(false);
    }
    // Another tenant's account, an unknown address and an account without a person are not this policy's.
    expect(await emailAllowed(b.employee.email)).toBe(true);
    expect(await emailAllowed(`nobody-${randomUUID()}@example.test`)).toBe(true);
    const loose = await world.userWithoutTenant();
    expect(await emailAllowed(loose.email)).toBe(true);
    await setPolicy(a.id, "login_identifier", "email");
    expect(await emailAllowed(a.employee.email)).toBe(true);
  });

  it("leave out SSO accounts, which Auth's password sign-in never matches: no address by number, no refusal by email", async () => {
    await setPolicy(a.id, "login_identifier", "employee_id");
    expect(await emailFor(a.slug, "EMP-A1")).toBe(a.employee.email);
    expect(await emailAllowed(a.employee.email)).toBe(false);
    await db.query("UPDATE auth.users SET is_sso_user = true WHERE id = $1", [a.employee.authId]);
    try {
      expect(await emailFor(a.slug, "EMP-A1")).toBeNull();
      expect(await emailAllowed(a.employee.email)).toBe(true);
    } finally {
      await db.query("UPDATE auth.users SET is_sso_user = false WHERE id = $1", [a.employee.authId]);
    }
    expect(await emailFor(a.slug, "EMP-A1")).toBe(a.employee.email);
  });

  it("are SECURITY DEFINER, owned by postgres, STABLE, with an empty search_path, and run by prisma_app only", async () => {
    const { rows } = await db.query(
      `SELECT p.oid::regprocedure::text AS fn, p.prosecdef AS definer, pg_get_userbyid(p.proowner) AS owner, p.provolatile AS volatility,
              p.proconfig AS config,
              ARRAY(SELECT r FROM unnest($1::text[]) r WHERE has_function_privilege(r, p.oid, 'EXECUTE') ORDER BY 1) AS executors
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('login_email_for', 'login_email_allowed', 'login_policy_accounts_without_number')
        ORDER BY 1`,
      [ROLES],
    );
    expect(rows).toEqual(
      FUNCTIONS.map((fn) => ({ fn, definer: true, owner: "postgres", volatility: "s", config: ['search_path=""'], executors: ["prisma_app"] })),
    );
  });

  it("answer nobody but prisma_app: authenticated and the Data API are refused", async () => {
    await db.query("BEGIN");
    try {
      await db.query("SET LOCAL ROLE authenticated");
      await expect(db.query("SELECT public.login_email_for($1, 'EMP-A1')", [a.slug])).rejects.toMatchObject({ code: "42501" });
    } finally {
      await db.query("ROLLBACK");
    }
    for (const client of [world.anon, a.employee.client]) {
      const byNumber = await client.rpc("login_email_for", { p_tenant_slug: a.slug, p_employee_id: "EMP-A1" });
      expect(byNumber.data).toBeNull();
      expect(byNumber.error?.code).toBe("42501");
      const byEmail = await client.rpc("login_email_allowed", { p_email: a.employee.email });
      expect(byEmail.data).toBeNull();
      expect(byEmail.error?.code).toBe("42501");
    }
  });

  it("keeps a number unique per tenant without regard to case, and in the format the sign-in takes", async () => {
    const number = (userId: string, value: string) => attempt("UPDATE public.users SET employee_id = $2 WHERE id = $1", [userId, value]);
    expect(await number(a.admin.userId, "emp-a1")).toBe("23505");
    expect(await number(a.admin.userId, " EMP-A1")).toBe("23514");
    expect(await number(b.admin.userId, "emp-a1")).toBeNull();
    // A deleted row does not hold its number.
    expect(await number(gone.userId, "EMP-A1")).toBeNull();
    for (const value of [
      "",
      " X",
      "X ",
      "A\tB",
      "A\u0085B",
      "A\u007fB",
      "a@b",
      "X".repeat(65),
      // Unicode spaces and zero-width characters, at an end or inside: the form's trim and btrim differ on them.
      "\u00a0X",
      "X\u3000",
      "A\u2007B",
      "A\u200bB",
      "A\u2060B",
      "\ufeffX",
      // With the cases above: each single character of the CHECK's class and both ends of each of its ranges.
      "A\u0001B",
      "A\u001fB",
      "A\u009fB",
      "A\u1680B",
      "A\u2000B",
      "A\u200dB",
      "A\u2028B",
      "A\u2029B",
      "A\u202fB",
      "A\u205fB",
      "\u{1F600}".repeat(65),
    ]) {
      expect(await number(b.admin.userId, value), JSON.stringify(value)).toBe("23514");
    }
    // 64 characters, counted in code points as the sign-in's zod counts them.
    for (const value of ["X".repeat(64), "\u{1F600}".repeat(64), "Ñúñez 01", "7"]) {
      expect(await number(b.admin.userId, value), value).toBeNull();
    }
    await setNumber(b.admin.userId, null);
    await setNumber(gone.userId, "GONE-1");
  });
});

describe("signIn by number (D68, PR 6c)", () => {
  it("signs in by number on the tenant's subdomain, in any case, with the tenant in the token and the login audited as by number", async () => {
    for (const typed of ["EMP-A1", " emp-a1 "]) {
      onSubdomain(a);
      await expect(signIn({ identifier: typed, password })).resolves.toEqual({});
      expect(sessionClaims()).toMatchObject({ sub: a.employee.authId, tenant_id: a.id });
    }
    expect(sent()).toEqual([
      { email: a.employee.email, password },
      { email: a.employee.email, password },
    ]);
    expect(await logins(a.id, a.employee.userId)).toEqual([{ identifier: "employee_id" }, { identifier: "employee_id" }]);
  });

  it("signs in by number with the company code on the app host, and by email still as by email", async () => {
    onAppHost(a.slug.toUpperCase());
    await expect(signIn({ identifier: "emp-a1", password })).resolves.toEqual({});
    expect(sessionClaims()).toMatchObject({ sub: a.employee.authId, tenant_id: a.id });
    onSubdomain(a);
    await expect(signIn({ identifier: a.employee.email.toUpperCase(), password })).resolves.toEqual({});
    expect(await logins(a.id, a.employee.userId)).toEqual([{ identifier: "employee_id" }, { identifier: "email" }]);
  });

  it("signs one number in to each tenant's own person", async () => {
    onSubdomain(a);
    await expect(signIn({ identifier: "N-100", password })).resolves.toEqual({});
    expect(sessionClaims()).toMatchObject({ sub: a.manager.authId, tenant_id: a.id });
    onSubdomain(b);
    await expect(signIn({ identifier: "N-100", password })).resolves.toEqual({});
    expect(sessionClaims()).toMatchObject({ sub: b.employee.authId, tenant_id: b.id });
  });

  it("never resolves a number without a company: the app host without a code refuses it with the email-only text", async () => {
    onAppHost();
    const { result, ms } = await timed(() => signIn({ identifier: "EMP-A1", password }));
    expect(result).toEqual({ error: NO_TENANT });
    expect(sessionClaims()).toBeNull();
    expect(sent()).toEqual([{ email: expect.stringMatching(new RegExp(`^[0-9a-f-]{36}@${RESERVED_ACCOUNT_DOMAIN.replace(".", "\\.")}$`)), password }]);
    expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
  });

  it("answers every failure in a tenant's context with one text, one call to Auth and no sooner than the floor", async () => {
    const reserved = expect.stringMatching(new RegExp(`@${RESERVED_ACCOUNT_DOMAIN.replace(".", "\\.")}$`));
    const unknownEmail = `nobody-${randomUUID()}@example.test`;
    const cases: [string, () => Promise<void>, string, { email: unknown; password: unknown }][] = [
      ["an unknown number", async () => onSubdomain(a), "NOBODY-1", { email: reserved, password }],
      ["a wrong password", async () => onSubdomain(a), "EMP-A1", { email: a.employee.email, password: "wrong-password" }],
      ["another tenant's number", async () => onSubdomain(b), "EMP-A1", { email: reserved, password }],
      [
        "a number where the tenant takes only email",
        async () => {
          onSubdomain(a);
          await setPolicy(a.id, "login_identifier", "email");
        },
        "EMP-A1",
        { email: reserved, password },
      ],
      [
        "an email where the tenant takes only numbers",
        async () => {
          onSubdomain(a);
          await setPolicy(a.id, "login_identifier", "employee_id");
        },
        a.employee.email,
        { email: a.employee.email, password: expect.not.stringMatching(`^${password}$`) },
      ],
      [
        "a suspended tenant",
        async () => {
          onAppHost(a.slug);
          await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
        },
        "EMP-A1",
        { email: reserved, password },
      ],
      [
        "an inactive person",
        async () => {
          onSubdomain(a);
          await setStatus(a.employee.userId, "INACTIVE");
        },
        "EMP-A1",
        { email: reserved, password },
      ],
      // A company code no tenant has: the same text, the reserved address.
      ["a company code of no tenant", async () => onAppHost(`nadie-${randomInt(1_000_000_000)}`), "EMP-A1", { email: reserved, password }],
      // The email's own failures in the same context say the same.
      ["an unknown email", async () => onSubdomain(a), unknownEmail, { email: unknownEmail, password }],
      ["a wrong password for an email", async () => onSubdomain(a), a.employee.email, { email: a.employee.email, password: "wrong-password" }],
    ];
    for (const [what, arrange, identifier, call] of cases) {
      await arrange();
      authCalls.mockClear();
      const typed = what.startsWith("a wrong password") ? "wrong-password" : password;
      const { result, ms } = await timed(() => signIn({ identifier, password: typed }));
      expect(result, what).toEqual({ error: IN_TENANT });
      expect(sessionClaims(), what).toBeNull();
      expect(sent(), what).toEqual([call]);
      expect(ms, what).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
      // The next case starts from the defaults of beforeEach.
      await setPolicy(a.id, "login_identifier", "both");
      await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [a.id]);
      await setStatus(a.employee.userId, "ACTIVE");
    }
    expect(await logins(a.id, a.employee.userId)).toEqual([]);
  });

  it("takes numbers alone where the tenant signs in by number, refuses the email there and on the app host, and lets a person on leave in", async () => {
    await setPolicy(a.id, "login_identifier", "employee_id");
    onSubdomain(a);
    await expect(signIn({ identifier: "EMP-A1", password })).resolves.toEqual({});
    onAppHost();
    await expect(signIn({ identifier: a.employee.email, password })).resolves.toEqual({ error: NO_TENANT });
    await setStatus(a.employee.userId, "ON_LEAVE");
    onSubdomain(a);
    await expect(signIn({ identifier: "EMP-A1", password })).resolves.toEqual({});
  });

  it("refuses anything zod does not take before the limiter and Auth, with the context's text", async () => {
    onSubdomain(a);
    for (const input of [
      { email: a.employee.email, password },
      { identifier: "EMP-A1", password, tenant: b.slug },
      { identifier: "EMP\u0085A1", password },
      { identifier: "X".repeat(65), password },
      { identifier: "", password },
      { identifier: "EMP-A1", password: "" },
      null,
    ]) {
      expect(await signIn(input), JSON.stringify(input)).toEqual({ error: IN_TENANT });
    }
    expect(sent()).toEqual([]);
  });

  it("limits a number per tenant without regard to case, apart from the same number in another tenant and from the IP", async () => {
    for (let i = 0; i < 5; i++) {
      onSubdomain(a);
      await expect(signIn({ identifier: i % 2 ? "n-100" : "N-100", password: "wrong-password" })).resolves.toEqual({ error: IN_TENANT });
    }
    authCalls.mockClear();
    onAppHost(a.slug);
    const sixth = await signIn({ identifier: " N-100 ", password });
    expect(sixth.error).toMatch(LIMITED);
    expect(sent()).toEqual([]);
    onSubdomain(b);
    await expect(signIn({ identifier: "N-100", password })).resolves.toEqual({});
  });

  it("limits an email by itself, whatever the host or the company named", async () => {
    for (const tenant of [a, b, a, b, a]) {
      onSubdomain(tenant);
      await expect(signIn({ identifier: a.employee.email, password: "wrong-password" })).resolves.toEqual({ error: IN_TENANT });
    }
    onAppHost();
    const sixth = await signIn({ identifier: a.employee.email, password });
    expect(sixth.error).toMatch(LIMITED);
    // The number of the same person keeps its own bucket.
    onSubdomain(a);
    await expect(signIn({ identifier: "EMP-A1", password })).resolves.toEqual({});
  });

  it("fails closed when a lookup cannot answer: no call to Auth, the request id in the text", async () => {
    for (const [fn, identifier] of [
      ["public.login_email_for(text, text)", "EMP-A1"],
      ["public.login_email_allowed(text)", a.employee.email],
    ] as const) {
      await db.query(`REVOKE EXECUTE ON FUNCTION ${fn} FROM prisma_app`);
      try {
        onSubdomain(a);
        authCalls.mockClear();
        const { result, ms } = await timed(() => signIn({ identifier, password }));
        expect(result.error, fn).toMatch(LOOKUP_FAILED);
        expect(sent(), fn).toEqual([]);
        expect(ms, fn).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
      } finally {
        await db.query(`GRANT EXECUTE ON FUNCTION ${fn} TO prisma_app`);
      }
    }
  });

  it("fails closed when Auth throws instead of answering: no session, no audit, the request id in the text, after the floor", async () => {
    onSubdomain(a);
    authCalls.mockRejectedValueOnce(new Error("fetch failed"));
    const { result, ms } = await timed(() => signIn({ identifier: "EMP-A1", password }));
    expect(result.error).toMatch(LOOKUP_FAILED);
    expect(sent()).toEqual([{ email: a.employee.email, password }]);
    expect(sessionClaims()).toBeNull();
    expect(await logins(a.id, a.employee.userId)).toEqual([]);
    expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    // The next attempt reaches the real Auth again.
    onSubdomain(a);
    await expect(signIn({ identifier: "EMP-A1", password })).resolves.toEqual({});
  });

  it("keeps 6b by number: the password change below the policy, decision 17's step token, MFA for everyone", async () => {
    // 6b-2, decision 8: a password below the tenant's policy asks for a change, whatever the identifier.
    await setPolicy(a.id, "password_min_length", 64);
    onSubdomain(a);
    await expect(signIn({ identifier: "EMP-A1", password })).resolves.toEqual({ passwordChange: true });
    const { rows: pending } = await db.query(
      "SELECT must_change_password AS pending FROM public.account_security_states WHERE user_id = $1",
      [a.employee.userId],
    );
    expect(pending).toEqual([{ pending: true }]);
    await db.query("DELETE FROM public.account_security_states WHERE user_id = $1", [a.employee.userId]);
    await setPolicy(a.id, "password_min_length", 8);

    // Decision 17: an administrator's password token carries no tenant until the MFA step; the login is still audited in a.
    onSubdomain(a);
    await expect(signIn({ identifier: "adm-1", password })).resolves.toEqual({});
    expect(sessionClaims()).toMatchObject({ sub: a.admin.authId, rbp_admin: true, aal: "aal1", tenant_id: "" });
    expect(await logins(a.id, a.admin.userId)).toEqual([{ identifier: "employee_id" }]);

    // MFA for everyone: the employee's password token waits for the step too.
    await setPolicy(a.id, "mfa_required_for", "everyone");
    onSubdomain(a);
    await expect(signIn({ identifier: "EMP-A1", password })).resolves.toEqual({});
    expect(sessionClaims()).toMatchObject({ sub: a.employee.authId, mfa_all: true, aal: "aal1", tenant_id: "" });
  });

  it("stores no number or email in the buckets", async () => {
    const { rows } = await db.query(
      "SELECT 1 FROM public.rate_limits WHERE key ILIKE ANY($1)",
      [["%emp-a1%", "%n-100%", "%@%", `%${a.slug}%`]],
    );
    expect(rows).toEqual([]);
  });
});
