import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { generateSync } from "otplib";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6b-2, item 4 and decision 8): the change of the person's own
 * password and the check at sign-in, end to end against the local stack: the
 * real Server Actions, Supabase Auth (GoTrue) with its cookies and the database
 * as prisma_app. next/headers stands in for one request at a time, as in
 * session-tenant.test.ts.
 *
 * - «Cambiar contraseña»: Auth checks the current password; the tenant's policy
 *   and the platform's floor refuse before Auth; the answer carries rule codes,
 *   never the policy; the change records password_changed_at and PASSWORD_CHANGED
 *   in one transaction, ends the person's other sessions and keeps this one.
 * - AAL2 when the account has a verified factor, and the limiter of its own.
 * - The required change: the token carries no tenant until the change, and the
 *   renewed token after it does.
 * - At sign-in, a password below the tenant's policy marks the account (reason
 *   'policy') with its audit entry, and cuts no open session (adjustment b).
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
const prismaAppUrl = process.env.PRISMA_APP_TEST_DB_URL;
if (!prismaAppUrl) throw new Error("PRISMA_APP_TEST_DB_URL is not set: source scripts/supabase-test-env.sh");
process.env.DATABASE_URL = prismaAppUrl;
process.env.NEXT_PUBLIC_SUPABASE_URL = env.supabaseUrl;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = env.anonKey;
const { signIn } = await import("@/app/login/actions");
const { changePassword } = await import("@/app/password-change/actions");
const { verifyMfa } = await import("@/app/(protected)/mfa/actions");
const { listMyPending } = await import("@/app/(protected)/inbox/actions");
const { saveMyNotificationPreferences } = await import("@/app/(protected)/profile/notifications/actions");
const { rateLimitKey } = await import("@/lib/rate-limit");
const { getClaims } = await import("@/lib/supabase/claims");
const { messages } = await import("@/lib/i18n/es-MX");
const { setErrorReporter, jsonLogReporter } = await import("@/lib/log/report");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.passwordChange;
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
/** The password world gives every account it creates (`It-` and a uuid: 39 characters, a symbol among them). */
const password = (world as unknown as { password: string }).password;
let tenant: TestTenant;
const reported: string[] = [];

/** A new password that meets the floor and any policy up to 40 characters with a symbol. */
const fresh = () => `Nueva-${randomUUID()}-Aa1`;

function anonClient() {
  return createClient(env.supabaseUrl, env.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
}

/** Whether Auth takes this password for the account: a separate sign-in, outside the request's cookies. */
async function signsInWith(email: string, candidate: string): Promise<boolean> {
  const { data, error } = await anonClient().auth.signInWithPassword({ email, password: candidate });
  return !error && Boolean(data.session);
}

async function setPolicy(tenantId: string, minLength: number, requireSymbol = false): Promise<void> {
  await db.query(
    `INSERT INTO public.tenant_login_policies (tenant_id, password_min_length, password_require_symbol) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id) DO UPDATE SET password_min_length = EXCLUDED.password_min_length,
       password_require_symbol = EXCLUDED.password_require_symbol`,
    [tenantId, minLength, requireSymbol],
  );
}

async function stateOf(user: TestUser): Promise<{ must_change_password: boolean; must_change_reason: string | null; changed: boolean } | null> {
  const { rows } = await db.query(
    `SELECT must_change_password, must_change_reason, password_changed_at IS NOT NULL AS changed
       FROM public.account_security_states WHERE user_id = $1`,
    [user.userId],
  );
  return rows[0] ?? null;
}

async function auditsOf(user: TestUser, action: string): Promise<{ entity: string; diff: unknown; agent: string | null }[]> {
  const { rows } = await db.query(
    `SELECT entity, diff, user_agent AS agent FROM public.audit_logs
      WHERE tenant_id = $1 AND user_id = $2 AND action = $3 ORDER BY created_at`,
    [tenant.id, user.userId, action],
  );
  return rows;
}

async function clearBucket(user: TestUser): Promise<void> {
  await db.query("DELETE FROM public.rate_limits WHERE action = 'password_change' AND key = $1", [
    rateLimitKey("password_change", [tenant.id, user.authId]),
  ]);
}

/** A member signed in through the app's own sign-in, with a fresh password bucket. */
async function signedInMember(): Promise<TestUser> {
  const user = await world.addMember(tenant.id, "employee");
  await expect(signIn({ identifier: user.email, password })).resolves.toEqual({});
  await clearBucket(user);
  return user;
}

beforeAll(async () => {
  tenant = await world.createTenant();
  setErrorReporter({ report: (event) => reported.push(event) });
});

afterAll(async () => {
  try {
    setErrorReporter(jsonLogReporter);
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await db.end();
  }
});

beforeEach(async () => {
  request.headers = new Map([
    ["host", "localhost:3000"],
    ["x-forwarded-for", `198.51.100.${Math.floor(Math.random() * 250) + 1}`],
    ["user-agent", "vitest-password-change"],
  ]);
  request.cookies = new Map();
  reported.length = 0;
  // The defaults, not no row: without a row the hook fails closed and asks MFA of everyone (PR 6b-1).
  await setPolicy(tenant.id, 8, false);
});

describe("«Cambiar contraseña» (D68, PR 6b-2, item 4)", () => {
  it("changes the password with the current one: records it, audits it, ends the other sessions and keeps this one", async () => {
    const user = await signedInMember();
    // Another session of the same person, signed in elsewhere before the change.
    const elsewhere = await world.session(user.email);
    const next = fresh();

    await expect(changePassword({ currentPassword: password, newPassword: next, confirmPassword: next })).resolves.toEqual({
      ok: true,
      signInAgain: false,
    });

    expect(await stateOf(user)).toEqual({ must_change_password: false, must_change_reason: null, changed: true });
    expect(await auditsOf(user, "PASSWORD_CHANGED")).toEqual([
      { entity: "password", diff: { required: false, others_signed_out: true }, agent: "vitest-password-change" },
    ]);
    // The other session cannot renew its token; this one still reads its own tenant.
    const { error: renewed } = await anonClient().auth.refreshSession({ refresh_token: elsewhere.refresh_token });
    expect(renewed).not.toBeNull();
    expect(await getClaims()).toMatchObject({ userId: user.authId, tenantId: tenant.id, passwordChange: false });
    expect(await signsInWith(user.email, next)).toBe(true);
    expect(await signsInWith(user.email, password)).toBe(false);
    expect(reported).toEqual([]);
  });

  it("refuses a wrong current password in Auth, and records and audits nothing", async () => {
    const user = await signedInMember();
    const next = fresh();
    await expect(changePassword({ currentPassword: `${password}x`, newPassword: next, confirmPassword: next })).resolves.toEqual({
      ok: false,
      error: t.wrongCurrent,
      field: "currentPassword",
    });
    expect(await stateOf(user)).toBeNull();
    expect(await auditsOf(user, "PASSWORD_CHANGED")).toEqual([]);
    expect(await signsInWith(user.email, password)).toBe(true);
  });

  it("refuses below the tenant's policy before Auth, answering rule codes and never the policy", async () => {
    const user = await signedInMember();
    await setPolicy(tenant.id, 23, true);
    const short = "Abcdefgh1234567890Xyz9"; // 22 characters, no symbol
    const result = await changePassword({ currentPassword: password, newPassword: short, confirmPassword: short });
    expect(result).toEqual({ ok: false, error: t.rulesError, field: "newPassword", rules: ["min_length", "symbol"] });
    expect(JSON.stringify(result)).not.toMatch(/23/);
    expect(await signsInWith(user.email, short)).toBe(false);
    expect(await signsInWith(user.email, password)).toBe(true);
    expect(await stateOf(user)).toBeNull();
  });

  it("refuses a password the platform's floor rejects, with no tenant policy", async () => {
    await signedInMember();
    const weak = "solominusculas";
    await expect(changePassword({ currentPassword: password, newPassword: weak, confirmPassword: weak })).resolves.toEqual({
      ok: false,
      error: t.rulesError,
      field: "newPassword",
      rules: ["upper", "digit"],
    });
  });

  it("refuses a mismatch, the same password and an input zod refuses, before Auth", async () => {
    const user = await signedInMember();
    const next = fresh();
    await expect(changePassword({ currentPassword: password, newPassword: next, confirmPassword: `${next}!` })).resolves.toEqual({
      ok: false,
      error: t.mismatch,
      field: "confirmPassword",
    });
    await expect(changePassword({ currentPassword: password, newPassword: password, confirmPassword: password })).resolves.toEqual({
      ok: false,
      error: t.sameAsCurrent,
      field: "newPassword",
    });
    await expect(
      changePassword({ currentPassword: password, newPassword: next, confirmPassword: next, userId: tenant.admin.userId }),
    ).resolves.toEqual({ ok: false, error: t.invalidInput });
    expect(await signsInWith(user.email, password)).toBe(true);
  });

  it("changes nothing for a suspended tenant, with a token issued before the suspension: refused before Auth", async () => {
    const user = await signedInMember();
    await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [tenant.id]);
    try {
      const next = fresh();
      await expect(changePassword({ currentPassword: password, newPassword: next, confirmPassword: next })).resolves.toEqual({
        ok: false,
        error: t.noSession,
        signInAgain: true,
      });
      expect(await signsInWith(user.email, next)).toBe(false);
      expect(await signsInWith(user.email, password)).toBe(true);
      expect(await stateOf(user)).toBeNull();
      expect(await auditsOf(user, "PASSWORD_CHANGED")).toEqual([]);
    } finally {
      await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [tenant.id]);
    }
  });

  it("spends a token of its own bucket before anything else: the sixth attempt in the window is refused", async () => {
    const user = await signedInMember();
    for (let i = 0; i < 5; i++) {
      expect(await changePassword({ currentPassword: "Mal-1234", newPassword: "x", confirmPassword: "y" })).toMatchObject({ ok: false });
    }
    const tooMany = { ok: false, error: expect.stringMatching(/^Demasiados intentos\. Intenta de nuevo en /) };
    const next = fresh();
    expect(await changePassword({ currentPassword: password, newPassword: next, confirmPassword: next })).toEqual(tooMany);
    expect(await changePassword(null)).toEqual(tooMany);
    expect(await signsInWith(user.email, password)).toBe(true);
    // The person's own bucket in their tenant: five attempts let through and the two refused ones, counted.
    const { rows } = await db.query("SELECT tokens FROM public.rate_limits WHERE action = 'password_change' AND key = $1", [
      rateLimitKey("password_change", [tenant.id, user.authId]),
    ]);
    expect(rows).toEqual([{ tokens: 7 }]);
  });

  it("asks for AAL2 when the account has a verified factor: the MFA step first, then the change", async () => {
    const user = await world.addMember(tenant.id, "employee");
    // A factor the person enrolled and verified on their own (no MFA requirement of the tenant or the role).
    const own = anonClient();
    await own.auth.signInWithPassword({ email: user.email, password });
    const { data: enrolled, error: enrollError } = await own.auth.mfa.enroll({ factorType: "totp", friendlyName: `it-${randomUUID().slice(0, 8)}` });
    if (enrollError || !enrolled) throw new Error(`mfa.enroll failed: ${enrollError?.message}`);
    const { error: verifyError } = await own.auth.mfa.challengeAndVerify({ factorId: enrolled.id, code: generateSync({ secret: enrolled.totp.secret }) });
    if (verifyError) throw new Error(`mfa.verify failed: ${verifyError.message}`);

    await expect(signIn({ identifier: user.email, password })).resolves.toEqual({});
    await clearBucket(user);
    expect(await getClaims()).toMatchObject({ aal: "aal1", mfaStep: false });
    const next = fresh();
    await expect(changePassword({ currentPassword: password, newPassword: next, confirmPassword: next })).resolves.toEqual({
      ok: false,
      error: t.mfaNeeded,
      mfaStep: true,
    });
    expect(await signsInWith(user.email, password)).toBe(true);

    // A new code: TOTP refuses the one already used in this window.
    await new Promise((resolve) => setTimeout(resolve, 31_000 - (Date.now() % 30_000)));
    await expect(verifyMfa({ factorId: enrolled.id, code: generateSync({ secret: enrolled.totp.secret }) })).resolves.toEqual({});
    await expect(changePassword({ currentPassword: password, newPassword: next, confirmPassword: next })).resolves.toEqual({
      ok: true,
      signInAgain: false,
    });
    expect(await getClaims()).toMatchObject({ aal: "aal2", tenantId: tenant.id });
    expect(await signsInWith(user.email, next)).toBe(true);
  }, 60_000);

  it("refuses the change from the MFA step's token (MFA for everyone, no factor yet): Auth keeps the password, nothing is recorded", async () => {
    const user = await world.addMember(tenant.id, "employee");
    await db.query("UPDATE public.tenant_login_policies SET mfa_required_for = 'everyone' WHERE tenant_id = $1", [tenant.id]);
    try {
      await expect(signIn({ identifier: user.email, password })).resolves.toEqual({});
      expect(await getClaims()).toMatchObject({ userId: user.authId, tenantId: null, aal: "aal1", mfaStep: true });
      const next = fresh();
      await expect(changePassword({ currentPassword: password, newPassword: next, confirmPassword: next })).resolves.toEqual({
        ok: false,
        error: t.mfaNeeded,
        mfaStep: true,
      });
      expect(await signsInWith(user.email, password)).toBe(true);
      expect(await signsInWith(user.email, next)).toBe(false);
      expect(await stateOf(user)).toBeNull();
      expect(await auditsOf(user, "PASSWORD_CHANGED")).toEqual([]);
    } finally {
      await db.query("UPDATE public.tenant_login_policies SET mfa_required_for = 'admins' WHERE tenant_id = $1", [tenant.id]);
    }
  });
});

describe("the required change of password (D68, PR 6b-2, item 4)", () => {
  it("issues a token without the tenant while the change is pending, and one with it after the change", async () => {
    const user = await world.addMember(tenant.id, "employee");
    await db.query(
      `INSERT INTO public.account_security_states (user_id, tenant_id, must_change_password, must_change_reason)
       VALUES ($1, $2, true, 'requested')`,
      [user.userId, tenant.id],
    );
    await expect(signIn({ identifier: user.email, password })).resolves.toEqual({ passwordChange: true });
    expect(await getClaims()).toMatchObject({ userId: user.authId, tenantId: null, passwordChange: true });
    await clearBucket(user);

    const next = fresh();
    await expect(changePassword({ currentPassword: password, newPassword: next, confirmPassword: next })).resolves.toEqual({
      ok: true,
      signInAgain: false,
    });
    // refreshSession() renewed the cookie: the next page reads the tenant.
    expect(await getClaims()).toMatchObject({ userId: user.authId, tenantId: tenant.id, passwordChange: false });
    expect(await stateOf(user)).toEqual({ must_change_password: false, must_change_reason: null, changed: true });
    expect(await auditsOf(user, "PASSWORD_CHANGED")).toEqual([
      { entity: "password", diff: { required: true, others_signed_out: true }, agent: "vitest-password-change" },
    ]);
    expect(reported).toEqual([]);
  });

  it("opens no Server Action while pending: a read and a write of the person's own are refused, and work after the change", async () => {
    const user = await world.addMember(tenant.id, "employee");
    await db.query(
      `INSERT INTO public.account_security_states (user_id, tenant_id, must_change_password, must_change_reason)
       VALUES ($1, $2, true, 'requested')`,
      [user.userId, tenant.id],
    );
    await expect(signIn({ identifier: user.email, password })).resolves.toEqual({ passwordChange: true });
    const choices = [{ eventType: "workflow.approved", channel: "email", choice: "off" }];
    const prefsOf = async () =>
      (await db.query("SELECT 1 FROM public.notification_preferences WHERE tenant_id = $1 AND user_id = $2", [tenant.id, user.userId])).rows;

    await expect(listMyPending()).resolves.toEqual({ success: false, error: messages.workflowErrors.noSession });
    await expect(saveMyNotificationPreferences(choices)).resolves.toEqual({ error: messages.workflowErrors.noSession });
    expect(await prefsOf()).toEqual([]);
    expect(await auditsOf(user, "NOTIFICATION_PREFERENCES_UPDATED")).toEqual([]);

    await clearBucket(user);
    const next = fresh();
    await expect(changePassword({ currentPassword: password, newPassword: next, confirmPassword: next })).resolves.toMatchObject({ ok: true });
    await expect(listMyPending()).resolves.toEqual({ success: true, data: { items: [], truncated: false } });
    await expect(saveMyNotificationPreferences(choices)).resolves.toEqual({});
    expect(await prefsOf()).toHaveLength(1);
  });
});

describe("at sign-in, a password below the tenant's policy (D68, PR 6b-2, decision 8)", () => {
  it("marks the account (reason policy) with its audit entry, and the token carries the required change", async () => {
    const user = await world.addMember(tenant.id, "employee");
    // The world's password has 39 characters.
    await setPolicy(tenant.id, 40);
    await expect(signIn({ identifier: user.email, password })).resolves.toEqual({ passwordChange: true });
    expect(await stateOf(user)).toEqual({ must_change_password: true, must_change_reason: "policy", changed: false });
    expect(await auditsOf(user, "PASSWORD_CHANGE_REQUIRED")).toEqual([
      { entity: "password", diff: { reason: "policy" }, agent: "vitest-password-change" },
    ]);
    expect(await getClaims()).toMatchObject({ userId: user.authId, tenantId: null, passwordChange: true });

    // Signed in again while pending: the token already says so, nothing is marked or audited twice.
    request.cookies = new Map();
    await expect(signIn({ identifier: user.email, password })).resolves.toEqual({ passwordChange: true });
    expect(await auditsOf(user, "PASSWORD_CHANGE_REQUIRED")).toHaveLength(1);
    expect(reported).toEqual([]);
  });

  it("a direct call to Auth asks only the platform's floor (gap 4), and the next sign-in through the app marks it", async () => {
    const user = await world.addMember(tenant.id, "employee");
    await setPolicy(tenant.id, 12, true);
    // Meets the floor (8, lower, upper, digit) but not the tenant's 12 characters with a symbol.
    const belowPolicy = ["Abcd", "1234"].join("");
    const direct = anonClient();
    expect((await direct.auth.signInWithPassword({ email: user.email, password })).error).toBeNull();
    expect((await direct.auth.updateUser({ password: belowPolicy, current_password: password })).error).toBeNull();
    expect(await signsInWith(user.email, belowPolicy)).toBe(true);
    // The trigger on auth.users records it; no app path ran, so nothing asks for a change yet.
    expect(await stateOf(user)).toEqual({ must_change_password: false, must_change_reason: null, changed: true });

    await expect(signIn({ identifier: user.email, password: belowPolicy })).resolves.toEqual({ passwordChange: true });
    expect(await stateOf(user)).toEqual({ must_change_password: true, must_change_reason: "policy", changed: true });
    expect(await getClaims()).toMatchObject({ userId: user.authId, tenantId: null, passwordChange: true });
  });

  it("asks nothing of a password that meets the policy", async () => {
    const user = await world.addMember(tenant.id, "employee");
    await setPolicy(tenant.id, 39, true);
    await expect(signIn({ identifier: user.email, password })).resolves.toEqual({});
    expect(await stateOf(user)).toBeNull();
    expect(await getClaims()).toMatchObject({ tenantId: tenant.id, passwordChange: false });
  });

  it("cuts no open session of the person (adjustment b): an earlier session still renews its token", async () => {
    const user = await world.addMember(tenant.id, "employee");
    const earlier = await world.session(user.email);
    await setPolicy(tenant.id, 40);
    await expect(signIn({ identifier: user.email, password })).resolves.toEqual({ passwordChange: true });
    const { data, error } = await anonClient().auth.refreshSession({ refresh_token: earlier.refresh_token });
    expect(error).toBeNull();
    // Its renewed token carries the required change too, from the hook.
    const claims = JSON.parse(Buffer.from(data.session!.access_token.split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({ password_change_required: true, tenant_id: "" });
  });
});
