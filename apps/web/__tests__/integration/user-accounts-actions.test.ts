import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, claimsOf, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6d-1, item 7b): «Cuentas de usuario», the unlock by HR,
 * against the local database, with each person's own session (claims,
 * Supabase client and prisma_app with the claims).
 *
 * - locked_accounts() lists the tenant's locked accounts (a whole-account lock
 *   or address locks) to admin.manage_user_accounts at view or edit, at AAL2;
 *   never another tenant's, never an Owner's account-wide lock (it never
 *   applies).
 * - The action unlocks with the key at edit and AAL2: every lock and count of
 *   the account goes, and ACCOUNT_UNLOCKED says who, when and from where, in
 *   the same transaction; the person can sign in again. Nothing locked: no
 *   change, no audit.
 * - View, no key, the tenant's admin role without it, AAL1 and anything zod
 *   refuses change nothing. Another tenant's account and an id of no account
 *   are refused as a missing key is, and stay locked. The database refuses
 *   what got past the app.
 * - D68 adjustment b: a lock and an unlock never end an open session. One
 *   opened before the lock renews its token during the lock and after the
 *   unlock, through Auth itself.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-user-accounts" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-user-accounts", "x-forwarded-for": "203.0.113.70" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { unlockAccountAction } = await import("@/app/(protected)/admin-center/user-accounts/actions");
const { loadLockedAccounts, unlockAccount } = await import("@/lib/auth/user-accounts-admin");
const { messages } = await import("@/lib/i18n/es-MX");
const { rateLimitKey } = await import("@/lib/rate-limit");
const { prisma } = await import("@/lib/db/tenant-client");

const e = messages.userAccounts.errors;
/** A refusal that went through safeError: the text and the request id. */
const coded = (text: string) => `${text} Código: req-user-accounts`;

const db = new pg.Client({ connectionString: env.dbUrl });
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await db.connect();
await app.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** admin.manage_user_accounts (edit) in a and in b; (view) in a. */
let editorA: TestUser;
let editorB: TestUser;
let viewer: TestUser;
/** When the running test began: the audit log is append-only. */
let since = "";

const hashOf = (ip: string) => createHash("sha256").update(JSON.stringify(["account_lockout", ip])).digest("base64url");
const scopeOf = (tenant: TestTenant, user: TestUser) => ({ userId: user.authId, tenantId: tenant.id, aal: "aal2" as const });

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

/** Locks `ip` out of the account as three failures do (T = 3), through the function the sign-in calls. */
async function lockIp(user: TestUser, ip: string): Promise<void> {
  for (let i = 0; i < 3; i++) await app.query("SELECT * FROM public.record_login_failure($1, $2)", [user.email, hashOf(ip)]);
}

/** A whole-account lock, as 3·T failures leave it, and a count of the next window. */
async function lockAccount(tenant: TestTenant, user: TestUser): Promise<void> {
  await db.query(
    `INSERT INTO public.account_security_states (user_id, tenant_id, locked_until, login_failures, login_failures_since)
     VALUES ($1, $2, now() + interval '15 minutes', 2, now())
     ON CONFLICT (user_id) DO UPDATE SET locked_until = EXCLUDED.locked_until, login_failures = 2, login_failures_since = now()`,
    [user.userId, tenant.id],
  );
}

async function locked(user: TestUser, ip: string): Promise<boolean> {
  const { rows } = await app.query<{ locked: boolean }>("SELECT public.login_locked($1, $2) AS locked", [user.email, hashOf(ip)]);
  return rows[0]!.locked;
}

/** Every lock and count the account holds. */
async function holds(user: TestUser): Promise<{ addresses: unknown[]; state: unknown }> {
  const { rows: addresses } = await db.query(
    `SELECT failures, lock_step, locked_until IS NOT NULL AS locked FROM public.account_login_failures WHERE user_id = $1 ORDER BY ip_hash`,
    [user.userId],
  );
  const { rows: state } = await db.query(
    `SELECT login_failures, login_failures_since IS NOT NULL AS counting, locked_until IS NOT NULL AS locked
       FROM public.account_security_states WHERE user_id = $1`,
    [user.userId],
  );
  return { addresses, state: state[0] ?? null };
}

async function unlocks(tenantId: string): Promise<unknown[]> {
  const { rows } = await db.query(
    `SELECT actor_kind, user_id::text, entity, entity_id, diff, host(ip) AS ip, user_agent FROM public.audit_logs
      WHERE tenant_id = $1 AND action = 'ACCOUNT_UNLOCKED' AND created_at > $2::timestamptz ORDER BY created_at, id`,
    [tenantId, since],
  );
  return rows;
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
  const role = async (tenantId: string, action: "view" | "edit") => {
    const member = await world.addMember(tenantId, "employee");
    await world.grantRoleTo(
      tenantId,
      await world.createCustomRole(tenantId, [["admin_center.access", "view"], ["admin.manage_user_accounts", action]], "self"),
      member.userId,
    );
    return member;
  };
  editorA = await role(a.id, "edit");
  editorB = await role(b.id, "edit");
  viewer = await role(a.id, "view");
}, 120_000);

beforeEach(async () => {
  await db.query("UPDATE public.tenant_login_policies SET lockout_threshold = 3, lockout_steps_minutes = '{1,5,15}' WHERE tenant_id = ANY($1::uuid[])", [
    [a.id, b.id],
  ]);
  await db.query("DELETE FROM public.account_login_failures WHERE tenant_id = ANY($1::uuid[])", [[a.id, b.id]]);
  await db.query(
    `UPDATE public.account_security_states SET login_failures = 0, login_failures_since = NULL, locked_until = NULL, lock_notified_at = NULL
      WHERE tenant_id = ANY($1::uuid[])`,
    [[a.id, b.id]],
  );
  since = (await db.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0].now;
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end(), prisma.$disconnect()]);
  }
});

describe("«Cuentas de usuario»: the list (locked_accounts)", () => {
  it("lists the tenant's locked accounts to the key at view or edit: address locks and whole-account locks, never another tenant's nor an Owner's account-wide lock", async () => {
    await lockIp(a.employee, "198.51.100.1");
    await lockIp(a.employee, "198.51.100.2");
    await lockAccount(a, a.manager);
    // An Owner's account-wide lock never applies, so it is not listed; another tenant's locks are not a's.
    await lockAccount(a, a.admin);
    await lockIp(b.employee, "198.51.100.1");
    for (const user of [editorA, viewer]) {
      const read = await loadLockedAccounts(scopeOf(a, user));
      expect(read.error, user.email).toBeNull();
      const byUser = new Map(read.accounts!.map((account) => [account.userId, account]));
      expect([...byUser.keys()].sort()).toEqual([a.employee.userId, a.manager.userId].sort());
      expect(byUser.get(a.employee.userId)).toMatchObject({ accountLockedUntil: null, lockedAddresses: 2, addressLockedUntil: expect.any(Date) });
      expect(byUser.get(a.manager.userId)).toMatchObject({ accountLockedUntil: expect.any(Date), lockedAddresses: 0, addressLockedUntil: null });
    }
    const readB = await loadLockedAccounts(scopeOf(b, editorB));
    expect(readB.accounts?.map((account) => account.userId)).toEqual([b.employee.userId]);
    // A lock that ended is not listed.
    await db.query("UPDATE public.account_security_states SET locked_until = now() - interval '1 second' WHERE user_id = $1", [a.manager.userId]);
    expect((await loadLockedAccounts(scopeOf(a, editorA))).accounts?.map((account) => account.userId)).toEqual([a.employee.userId]);
  });

  it("lists nothing while the tenant's lockout is off, as login_locked then applies no lock; turned on again, a lock not yet ended is listed again", async () => {
    await lockIp(a.employee, "198.51.100.8");
    await lockAccount(a, a.manager);
    await db.query("UPDATE public.tenant_login_policies SET lockout_threshold = NULL WHERE tenant_id = $1", [a.id]);
    expect(await locked(a.employee, "198.51.100.8")).toBe(false);
    expect(await loadLockedAccounts(scopeOf(a, editorA))).toEqual({ error: null, accounts: [] });
    await db.query("UPDATE public.tenant_login_policies SET lockout_threshold = 3 WHERE tenant_id = $1", [a.id]);
    expect(await locked(a.employee, "198.51.100.8")).toBe(true);
    expect((await loadLockedAccounts(scopeOf(a, editorA))).accounts?.map((account) => account.userId).sort()).toEqual(
      [a.employee.userId, a.manager.userId].sort(),
    );
  });

  it("refuses the list without the key, to the tenant's admin role without it, at AAL1 and to the Data API", async () => {
    await lockIp(a.employee, "198.51.100.3");
    for (const scope of [
      scopeOf(a, a.employee),
      scopeOf(a, a.admin),
      { ...scopeOf(a, editorA), aal: "aal1" as never },
      // The key in b does not read a.
      scopeOf(a, editorB),
    ]) {
      expect(await loadLockedAccounts(scope), JSON.stringify(scope)).toEqual({ accounts: null, error: coded(e.noPermissionView) });
    }
    for (const client of [world.anon, editorA.client]) {
      const call = await client.rpc("locked_accounts");
      expect(call.data).toBeNull();
      expect(call.error?.code).toBe("42501");
    }
  });
});

describe("«Cuentas de usuario»: the unlock (unlockAccountAction)", () => {
  it("unlocks an account of the tenant with the key at edit and AAL2: every lock and count goes, audited with who and from where, and the person signs in again", async () => {
    await lockIp(a.employee, "198.51.100.4");
    await lockAccount(a, a.employee);
    expect(await locked(a.employee, "198.51.100.4")).toBe(true);
    expect(await locked(a.employee, "198.51.100.99")).toBe(true);
    signIn(a, editorA);
    expect(await unlockAccountAction({ userId: a.employee.userId })).toEqual({ success: true, data: { unlocked: true } });
    expect(await holds(a.employee)).toEqual({
      addresses: [{ failures: 0, lock_step: 0, locked: false }],
      state: { login_failures: 0, counting: false, locked: false },
    });
    expect(await locked(a.employee, "198.51.100.4")).toBe(false);
    expect(await unlocks(a.id)).toEqual([
      {
        actor_kind: "user",
        user_id: editorA.userId,
        entity: "user",
        entity_id: a.employee.userId,
        diff: { account: true, addresses: 1 },
        ip: "203.0.113.70",
        user_agent: "vitest-user-accounts",
      },
    ]);
    // A second unlock finds nothing locked: no change, no audit.
    expect(await unlockAccountAction({ userId: a.employee.userId })).toEqual({ success: true, data: { unlocked: false } });
    expect(await unlocks(a.id)).toHaveLength(1);
  });

  it("unlocks address locks alone, and says nothing was locked for an Owner's account-wide lock, which never applied", async () => {
    await lockIp(a.manager, "198.51.100.5");
    signIn(a, editorA);
    expect(await unlockAccountAction({ userId: a.manager.userId })).toEqual({ success: true, data: { unlocked: true } });
    expect(await unlocks(a.id)).toEqual([expect.objectContaining({ entity_id: a.manager.userId, diff: { account: false, addresses: 1 } })]);
    await lockAccount(a, a.admin);
    const owner = await holds(a.admin);
    expect(await unlockAccountAction({ userId: a.admin.userId })).toEqual({ success: true, data: { unlocked: false } });
    expect(await unlocks(a.id)).toHaveLength(1);
    // Nothing that applied was locked, so nothing changed: no count cleared without its audit entry.
    expect(await holds(a.admin)).toEqual(owner);
    // The same for an account with counts and no lock.
    await app.query("SELECT * FROM public.record_login_failure($1, $2)", [a.manager.email, hashOf("198.51.100.6")]);
    const counted = await holds(a.manager);
    expect(await unlockAccountAction({ userId: a.manager.userId })).toEqual({ success: true, data: { unlocked: false } });
    expect(await holds(a.manager)).toEqual(counted);
    expect(await unlocks(a.id)).toHaveLength(1);
  });

  it("never ends an open session (D68 adjustment b): one opened before the lock renews during it and after the unlock", async () => {
    const person = await world.addMember(a.id, "employee");
    const earlier = await world.session(person.email);
    await lockAccount(a, person);
    await lockIp(person, "198.51.100.71");
    expect(await locked(person, "198.51.100.71")).toBe(true);
    expect(await locked(person, "198.51.100.72"), "the whole account is locked").toBe(true);

    const auth = createClient(env.supabaseUrl, env.anonKey, { auth: { persistSession: false, autoRefreshToken: false } }).auth;
    const during = await auth.refreshSession({ refresh_token: earlier.refresh_token });
    expect(during.error).toBeNull();
    expect(claimsOf(during.data.session!.access_token)).toMatchObject({ sub: person.authId, tenant_id: a.id });
    const read = await world.clientFor(during.data.session!.access_token).from("users").select("id").eq("id", person.userId);
    expect(read, "the renewed token reads as before").toMatchObject({ error: null, data: [{ id: person.userId }] });

    signIn(a, editorA);
    expect(await unlockAccountAction({ userId: person.userId })).toEqual({ success: true, data: { unlocked: true } });
    const after = await auth.refreshSession({ refresh_token: during.data.session!.refresh_token });
    expect(after.error).toBeNull();
    expect(claimsOf(after.data.session!.access_token)).toMatchObject({ sub: person.authId, tenant_id: a.id });
  });

  it("spends a write token before anything else: a refused token unlocks nothing and audits nothing (D28)", async () => {
    await lockIp(a.manager, "198.51.100.7");
    signIn(a, editorA);
    const bucket = rateLimitKey("write", [a.id, editorA.authId]);
    await db.query("UPDATE public.tenant_rate_limits SET max_tokens = 1 WHERE tenant_id = $1 AND action = 'write'", [a.id]);
    await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [bucket]);
    try {
      // The limiter answers before zod: an input zod refuses spends the one token.
      expect(await unlockAccountAction({ userId: "not-a-guid" })).toMatchObject({ success: false });
      const before = await holds(a.manager);
      expect(await unlockAccountAction({ userId: a.manager.userId })).toEqual({
        success: false,
        error: expect.stringMatching(/^Demasiados intentos\. Intenta de nuevo en /),
      });
      expect(await holds(a.manager)).toEqual(before);
      expect(await locked(a.manager, "198.51.100.7")).toBe(true);
      expect(await unlocks(a.id)).toEqual([]);
    } finally {
      await db.query("UPDATE public.tenant_rate_limits SET max_tokens = 600 WHERE tenant_id = $1 AND action = 'write'", [a.id]);
      await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [bucket]);
    }
  });

  it("changes nothing for view, no key, the tenant's admin role without the key, AAL1 or what zod refuses", async () => {
    await lockIp(a.employee, "198.51.100.6");
    const before = await holds(a.employee);
    for (const [who, arrange, input, error] of [
      ["view", () => signIn(a, viewer), { userId: a.employee.userId }, e.noPermission],
      ["no key", () => signIn(a, a.manager), { userId: a.employee.userId }, e.noPermission],
      ["the tenant's admin role", () => signIn(a, a.admin), { userId: a.employee.userId }, e.noPermission],
      ["AAL1", () => signIn(a, editorA, "aal1"), { userId: a.employee.userId }, e.needsMfa],
      ["not a uuid", () => signIn(a, editorA), { userId: "not-a-uuid" }, e.invalidInput],
      ["an extra key", () => signIn(a, editorA), { userId: a.employee.userId, tenantId: b.id }, e.invalidInput],
      ["nothing", () => signIn(a, editorA), null, e.invalidInput],
    ] as const) {
      arrange();
      expect(await unlockAccountAction(input), who).toEqual({ success: false, error });
    }
    expect(await holds(a.employee)).toEqual(before);
    expect(await unlocks(a.id)).toEqual([]);
  });

  it("refuses another tenant's account and an id of no account as a missing key is, and leaves them locked", async () => {
    await lockIp(b.employee, "198.51.100.7");
    const before = await holds(b.employee);
    signIn(a, editorA);
    for (const userId of [b.employee.userId, randomUUID()]) {
      expect(await unlockAccountAction({ userId }), userId).toEqual({ success: false, error: coded(e.noPermission) });
    }
    expect(await holds(b.employee)).toEqual(before);
    expect(await locked(b.employee, "198.51.100.7")).toBe(true);
    expect([...(await unlocks(a.id)), ...(await unlocks(b.id))]).toEqual([]);
  });

  it("refuses in the database what got past the app: view, no key and AAL1 call unlock_account and change nothing", async () => {
    await lockIp(a.employee, "198.51.100.8");
    const before = await holds(a.employee);
    for (const scope of [scopeOf(a, viewer), scopeOf(a, a.manager), { ...scopeOf(a, editorA), aal: "aal1" as never }, scopeOf(a, editorB)]) {
      expect(await unlockAccount(scope, a.employee.userId), JSON.stringify(scope)).toEqual({ success: false, error: coded(e.noPermission) });
    }
    expect(await holds(a.employee)).toEqual(before);
    for (const client of [world.anon, editorA.client]) {
      const call = await client.rpc("unlock_account", { p_user_id: a.employee.userId, p_ip: "203.0.113.70", p_user_agent: "x" });
      expect(call.error?.code).toBe("42501");
    }
    expect(await holds(a.employee)).toEqual(before);
    expect(await unlocks(a.id)).toEqual([]);
  });
});
