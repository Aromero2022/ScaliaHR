import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { UpdateLoginPolicyInput } from "@/lib/auth/login-policy-settings";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6b-3, items 4 and 5): the Server Actions of «Contraseña e
 * inicio de sesión» and their reads, against the local database, with each
 * person's own session (claims, Supabase client and prisma_app with the claims).
 *
 * - A save writes the changed columns and LOGIN_POLICY_UPDATED (the old and the
 *   new value of each) in one transaction; nothing when nothing changed.
 * - AAL1, view, a person without the key, the tenant's admin role without it
 *   and anything zod refuses write nothing; RLS and the CHECKs refuse what got
 *   past the app (view, AAL1, another tenant, a bound zod would have refused).
 * - «Pedir a todos cambiar de contraseña» marks what its confirmation counted,
 *   with PASSWORD_CHANGE_REQUESTED_ALL; the count of accounts without a factor
 *   is the tenant's.
 * - A refused write leaves neither the change nor its audit entry. Nothing
 *   crosses tenants. D58's transport reads with the same zod and writes
 *   through the same CHECKs, without policy_started_at.
 * - D68 (PR 6c): the way people sign in (correo, número o ambos) saves and is
 *   audited as the other settings; «solo número» is refused, with nothing
 *   written, while an active account of the tenant has no number, which the
 *   screen counts with the same rules as the sign-in.
 * - D68 (PR 6d-2): the switch of «¿Olvidaste tu contraseña?» saves, audits,
 *   travels and is refused as the other settings, and password_reset_account
 *   (the one rule of who may get a link) follows it.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-login-policy" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-login-policy", "x-forwarded-for": "203.0.113.69" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { updateLoginPolicyAction, requestPasswordChangeAllAction, readLoginPolicyCountAction } = await import(
  "@/app/(protected)/admin-center/login-policy/actions"
);
const { loadLoginPolicy, updateLoginPolicy, requestPasswordChangeAll, readLoginPolicyCount } = await import("@/lib/auth/login-policy-admin");
const { PortableLoginPolicy, toPortableLoginPolicy } = await import("@/lib/auth/login-policy-settings");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");
const { rateLimitKey } = await import("@/lib/rate-limit");

const t = messages.loginPolicy;
const e = t.errors;
/** A refusal that went through safeError: the text and the request id. */
const refused = (text: string) => ({ success: false, error: `${text} Código: req-login-policy` });

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** admin.manage_login_policy (edit), in tenant a and in tenant b. */
let editorA: TestUser;
let editorB: TestUser;
/** admin.manage_login_policy (view) only, in tenant a. */
let viewer: TestUser;

const DEFAULTS: UpdateLoginPolicyInput = {
  minLength: 8,
  requireSymbol: false,
  maxAgeDays: null,
  mfaRequiredFor: "admins",
  loginIdentifier: "email",
  lockoutThreshold: 5,
  lockoutStepsMinutes: [1, 5, 15],
  selfServiceResetEnabled: true,
};
const STRICTER: UpdateLoginPolicyInput = {
  minLength: 12,
  requireSymbol: true,
  maxAgeDays: 90,
  mfaRequiredFor: "everyone",
  loginIdentifier: "email",
  lockoutThreshold: 3,
  lockoutStepsMinutes: [5, 30, 60],
  selfServiceResetEnabled: false,
};

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

const scopeOf = (tenant: TestTenant, user: TestUser) => ({ userId: user.authId, tenantId: tenant.id, aal: "aal2" as const });

interface PolicyRow {
  password_min_length: number;
  password_require_symbol: boolean;
  password_max_age_days: number | null;
  mfa_required_for: string;
  login_identifier: string;
  lockout_threshold: number | null;
  lockout_steps_minutes: number[];
  self_service_reset_enabled: boolean;
  updated_by: string | null;
  started: boolean;
}

async function policyOf(tenantId: string): Promise<PolicyRow> {
  const { rows } = await db.query<PolicyRow>(
    `SELECT password_min_length, password_require_symbol, password_max_age_days, mfa_required_for, login_identifier,
            lockout_threshold, lockout_steps_minutes, self_service_reset_enabled, updated_by::text,
            policy_started_at IS NOT NULL AS started
       FROM public.tenant_login_policies WHERE tenant_id = $1`,
    [tenantId],
  );
  return rows[0]!;
}

interface AuditRow {
  action: string;
  entity: string;
  entity_id: string;
  actor_kind: string;
  user_id: string | null;
  diff: Record<string, unknown>;
  ip: string | null;
  user_agent: string | null;
}

/** When the running test began: the audit log is append-only, so each test reads the entries written since. */
let since = "";

async function audits(tenantId: string, action = "LOGIN_POLICY_UPDATED"): Promise<AuditRow[]> {
  const { rows } = await db.query<AuditRow>(
    `SELECT action, entity, entity_id, actor_kind, user_id, diff, host(ip) AS ip, user_agent FROM public.audit_logs
     WHERE tenant_id = $1 AND action = $2 AND created_at > $3::timestamptz ORDER BY created_at, id`,
    [tenantId, action, since],
  );
  return rows;
}

/** The accounts of the tenant with a pending change, and why. */
async function pending(tenantId: string): Promise<{ user_id: string; reason: string | null }[]> {
  const { rows } = await db.query(
    `SELECT user_id::text, must_change_reason AS reason FROM public.account_security_states
      WHERE tenant_id = $1 AND must_change_password ORDER BY user_id`,
    [tenantId],
  );
  return rows;
}

async function reset(tenantId: string): Promise<void> {
  await db.query(
    `UPDATE public.tenant_login_policies
        SET password_min_length = 8, password_require_symbol = false, password_max_age_days = NULL,
            mfa_required_for = 'admins', login_identifier = 'email', lockout_threshold = 5,
            lockout_steps_minutes = '{1,5,15}', self_service_reset_enabled = true, updated_by = NULL
      WHERE tenant_id = $1`,
    [tenantId],
  );
  await db.query("DELETE FROM public.account_security_states WHERE tenant_id = $1", [tenantId]);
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
      await world.createCustomRole(tenantId, [["admin_center.access", "view"], ["admin.manage_login_policy", action]], "self"),
      member.userId,
    );
    return member;
  };
  editorA = await role(a.id, "edit");
  editorB = await role(b.id, "edit");
  viewer = await role(a.id, "view");
}, 120_000);

beforeEach(async () => {
  await reset(a.id);
  await reset(b.id);
  since = (await db.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0].now;
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("«Contraseña e inicio de sesión»: saving (D68, PR 6b-3, item 4)", () => {
  it("saves the eight settings with their audit entry (before and after) in one transaction, and the screen reads them", async () => {
    signIn(a, editorA);
    const bBefore = await policyOf(b.id);
    expect(await updateLoginPolicyAction(STRICTER)).toEqual({ success: true, data: { changed: true, message: t.saved } });
    expect(await policyOf(a.id)).toEqual({
      password_min_length: 12,
      password_require_symbol: true,
      password_max_age_days: 90,
      mfa_required_for: "everyone",
      login_identifier: "email",
      lockout_threshold: 3,
      lockout_steps_minutes: [5, 30, 60],
      self_service_reset_enabled: false,
      updated_by: editorA.userId,
      // The trigger sets it when expiry turns on (20261223000100), never the app.
      started: true,
    });
    expect(await audits(a.id)).toEqual([
      {
        action: "LOGIN_POLICY_UPDATED",
        entity: "login_policy",
        entity_id: a.id,
        actor_kind: "user",
        user_id: editorA.userId,
        diff: {
          password_min_length: { before: 8, after: 12 },
          password_require_symbol: { before: false, after: true },
          password_max_age_days: { before: null, after: 90 },
          mfa_required_for: { before: "admins", after: "everyone" },
          lockout_threshold: { before: 5, after: 3 },
          lockout_steps_minutes: { before: [1, 5, 15], after: [5, 30, 60] },
          self_service_reset_enabled: { before: true, after: false },
        },
        ip: "203.0.113.69",
        user_agent: "vitest-login-policy",
      },
    ]);
    // One transaction: the entry carries the time the trigger wrote in the row (now()).
    const { rows } = await db.query<{ same: boolean }>(
      `SELECT (SELECT max(created_at) FROM public.audit_logs WHERE tenant_id = $1 AND action = 'LOGIN_POLICY_UPDATED')
            = (SELECT updated_at FROM public.tenant_login_policies WHERE tenant_id = $1) AS same`,
      [a.id],
    );
    expect(rows[0].same).toBe(true);
    // The other tenant: nothing moved, nothing audited.
    expect(await policyOf(b.id)).toEqual(bBefore);
    expect(await audits(b.id)).toEqual([]);
    expect(await loadLoginPolicy(scopeOf(a, editorA))).toEqual({ settings: STRICTER, error: null });
  });

  it("audits only the columns that changed", async () => {
    signIn(a, editorA);
    expect(await updateLoginPolicyAction({ ...DEFAULTS, minLength: 10 })).toMatchObject({ success: true, data: { changed: true } });
    expect((await audits(a.id)).map((row) => row.diff)).toEqual([{ password_min_length: { before: 8, after: 10 } }]);
    expect(await policyOf(a.id)).toMatchObject({ started: false });
  });

  it("turns the lockout off and on again (PR 6d-1): off keeps the steps, and each save audits only what changed", async () => {
    signIn(a, editorA);
    expect(await updateLoginPolicyAction({ ...DEFAULTS, lockoutThreshold: null })).toMatchObject({ success: true, data: { changed: true } });
    expect(await policyOf(a.id)).toMatchObject({ lockout_threshold: null, lockout_steps_minutes: [1, 5, 15], updated_by: editorA.userId });
    expect(await updateLoginPolicyAction({ ...DEFAULTS, lockoutThreshold: 20, lockoutStepsMinutes: [1, 2, 3, 4, 60] })).toMatchObject({
      success: true,
      data: { changed: true },
    });
    expect(await policyOf(a.id)).toMatchObject({ lockout_threshold: 20, lockout_steps_minutes: [1, 2, 3, 4, 60] });
    // The same list again is no change: compared item by item, never as the same array.
    expect(await updateLoginPolicyAction({ ...DEFAULTS, lockoutThreshold: 20, lockoutStepsMinutes: [1, 2, 3, 4, 60] })).toEqual({
      success: true,
      data: { changed: false, message: t.unchanged },
    });
    expect((await audits(a.id)).map((row) => row.diff)).toEqual([
      { lockout_threshold: { before: 5, after: null } },
      { lockout_threshold: { before: null, after: 20 }, lockout_steps_minutes: { before: [1, 5, 15], after: [1, 2, 3, 4, 60] } },
    ]);
  });

  it("turns «¿Olvidaste tu contraseña?» off and on again (PR 6d-2): who may get a link follows it, and each save audits only the switch", async () => {
    /** The accounts of a the reset's one rule lets get a link (20261228000100), as postgres: no role may run it. */
    const resettable = async () =>
      (
        await db.query<{ user_id: string }>("SELECT user_id::text FROM public.password_reset_account($1)", [a.employee.authId])
      ).rows;
    signIn(a, editorA);
    expect(await resettable(), "on by default (decision 16)").toEqual([{ user_id: a.employee.userId }]);
    expect(await updateLoginPolicyAction({ ...DEFAULTS, selfServiceResetEnabled: false })).toEqual({
      success: true,
      data: { changed: true, message: t.saved },
    });
    expect(await policyOf(a.id)).toMatchObject({ self_service_reset_enabled: false, updated_by: editorA.userId });
    expect(await resettable(), "off, no account of the tenant gets a link").toEqual([]);
    expect(await loadLoginPolicy(scopeOf(a, editorA))).toEqual({ settings: { ...DEFAULTS, selfServiceResetEnabled: false }, error: null });
    // The other tenant keeps its own switch.
    expect(await policyOf(b.id)).toMatchObject({ self_service_reset_enabled: true, updated_by: null });
    expect(await updateLoginPolicyAction({ ...DEFAULTS, selfServiceResetEnabled: false })).toEqual({
      success: true,
      data: { changed: false, message: t.unchanged },
    });
    expect(await updateLoginPolicyAction(DEFAULTS)).toMatchObject({ success: true, data: { changed: true } });
    expect(await policyOf(a.id)).toMatchObject({ self_service_reset_enabled: true });
    expect(await resettable()).toEqual([{ user_id: a.employee.userId }]);
    expect((await audits(a.id)).map((row) => row.diff)).toEqual([
      { self_service_reset_enabled: { before: true, after: false } },
      { self_service_reset_enabled: { before: false, after: true } },
    ]);
    expect(await audits(b.id)).toEqual([]);
  });

  it("writes nothing and audits nothing when all eight already are as asked", async () => {
    signIn(a, editorA);
    expect(await updateLoginPolicyAction(DEFAULTS)).toEqual({ success: true, data: { changed: false, message: t.unchanged } });
    expect(await policyOf(a.id)).toMatchObject({ password_min_length: 8, updated_by: null });
    expect(await audits(a.id)).toEqual([]);
  });
});

describe("«Contraseña e inicio de sesión»: refusals (D68, PR 6b-3)", () => {
  it("refuses AAL1, view, a person without the key and the tenant's own admin role without it, before writing anything", async () => {
    signIn(a, editorA, "aal1");
    expect(await updateLoginPolicyAction(STRICTER)).toEqual({ success: false, error: e.needsMfa });
    expect(await requestPasswordChangeAllAction({ confirmed: true })).toEqual({ success: false, error: e.needsMfa });
    expect(await readLoginPolicyCountAction({ count: "accounts_without_mfa" })).toEqual({ success: false, error: e.needsMfa });
    for (const user of [viewer, a.employee, a.admin]) {
      signIn(a, user);
      expect(await updateLoginPolicyAction(STRICTER), user.email).toEqual({ success: false, error: e.noPermission });
      expect(await requestPasswordChangeAllAction({ confirmed: true }), user.email).toEqual({ success: false, error: e.noPermission });
      expect(await readLoginPolicyCountAction({ count: "password_change_reach" }), user.email).toEqual({ success: false, error: e.noPermission });
    }
    mockGetClaims.mockResolvedValue({ userId: editorA.authId, email: editorA.email, tenantId: null, appRole: null, aal: "aal2" });
    expect(await updateLoginPolicyAction(STRICTER)).toEqual({ success: false, error: e.noSession });
    // STRICTER turns «¿Olvidaste tu contraseña?» off (PR 6d-2): refused with the rest.
    expect(await policyOf(a.id)).toMatchObject({
      password_min_length: 8,
      mfa_required_for: "admins",
      self_service_reset_enabled: true,
      updated_by: null,
    });
    expect(await audits(a.id)).toEqual([]);
    expect(await pending(a.id)).toEqual([]);
  });

  it("refuses anything zod does not take, with the bound's own text when there is one", async () => {
    signIn(a, editorA);
    const cases: Array<[unknown, string]> = [
      [{ ...DEFAULTS, minLength: 7 }, e.invalidMinLength],
      [{ ...DEFAULTS, minLength: 65 }, e.invalidMinLength],
      [{ ...DEFAULTS, minLength: 12.5 }, e.invalidMinLength],
      [{ ...DEFAULTS, minLength: "12" }, e.invalidMinLength],
      [{ ...DEFAULTS, maxAgeDays: 29 }, e.invalidMaxAge],
      [{ ...DEFAULTS, maxAgeDays: 366 }, e.invalidMaxAge],
      [{ ...DEFAULTS, mfaRequiredFor: "all" }, e.invalidMfa],
      [{ ...DEFAULTS, lockoutThreshold: 2 }, e.invalidLockoutThreshold],
      [{ ...DEFAULTS, lockoutThreshold: 21 }, e.invalidLockoutThreshold],
      [{ ...DEFAULTS, lockoutStepsMinutes: [] }, e.invalidLockoutSteps],
      [{ ...DEFAULTS, lockoutStepsMinutes: [15, 5] }, e.invalidLockoutSteps],
      [{ ...DEFAULTS, lockoutStepsMinutes: [61] }, e.invalidLockoutSteps],
      [{ ...DEFAULTS, requireSymbol: "yes" }, e.invalidInput],
      // PR 6d-2: the switch is a boolean, always sent.
      [{ ...DEFAULTS, selfServiceResetEnabled: "false" }, e.invalidInput],
      [{ ...DEFAULTS, selfServiceResetEnabled: 0 }, e.invalidInput],
      [{ ...DEFAULTS, selfServiceResetEnabled: null }, e.invalidInput],
      [{ ...DEFAULTS, selfServiceResetEnabled: undefined }, e.invalidInput],
      [{ ...DEFAULTS, tenantId: b.id }, e.invalidInput],
      [{ ...DEFAULTS, policyStartedAt: "2020-01-01" }, e.invalidInput],
      [null, e.invalidInput],
    ];
    for (const [input, error] of cases) {
      expect(await updateLoginPolicyAction(input), JSON.stringify(input)).toEqual({ success: false, error });
    }
    for (const input of [{}, { confirmed: false }, { confirmed: "true" }, { confirmed: true, tenantId: b.id }, null]) {
      expect(await requestPasswordChangeAllAction(input), JSON.stringify(input)).toEqual({ success: false, error: e.invalidInput });
    }
    for (const input of [{}, { count: "everyone" }, { count: "accounts_without_mfa", tenantId: b.id }]) {
      expect(await readLoginPolicyCountAction(input), JSON.stringify(input)).toEqual({ success: false, error: e.invalidInput });
    }
    expect(await policyOf(a.id)).toMatchObject({ password_min_length: 8, updated_by: null });
    expect(await audits(a.id)).toEqual([]);
    expect(await pending(a.id)).toEqual([]);
  });

  it("refuses the write itself to a view-only or AAL1 session that got past the app's check: the policy hides the row", async () => {
    expect(await updateLoginPolicy(scopeOf(a, viewer), STRICTER)).toEqual(refused(e.noPermission));
    // No aal in the claims: requesting_aal2() is false.
    const aal1 = { userId: editorA.authId, tenantId: a.id } as unknown as Parameters<typeof updateLoginPolicy>[0];
    expect(await updateLoginPolicy(aal1, STRICTER)).toEqual(refused(e.noPermission));
    expect(await requestPasswordChangeAll(scopeOf(a, viewer))).toEqual(refused(e.noPermission));
    expect(await requestPasswordChangeAll(aal1)).toEqual(refused(e.noPermission));
    expect(await readLoginPolicyCount(scopeOf(a, viewer), "accounts_without_mfa")).toEqual(refused(e.noPermission));
    expect(await readLoginPolicyCount(aal1, "password_change_reach")).toEqual(refused(e.noPermission));
    expect(await policyOf(a.id)).toMatchObject({ password_min_length: 8, self_service_reset_enabled: true, updated_by: null });
    expect(await audits(a.id)).toEqual([]);
    expect(await pending(a.id)).toEqual([]);
  });

  it("refuses a bound zod would have refused at the database (the CHECKs), with nothing written or audited", async () => {
    const forged = (input: Record<string, unknown>) => input as unknown as Parameters<typeof updateLoginPolicy>[1];
    for (const input of [
      { ...DEFAULTS, minLength: 7 },
      { ...DEFAULTS, minLength: 65 },
      { ...DEFAULTS, maxAgeDays: 29 },
      { ...DEFAULTS, mfaRequiredFor: "nobody" },
      // PR 6d-1: tenant_login_policies_lockout_threshold and login_policy_lockout_steps_valid.
      { ...DEFAULTS, lockoutThreshold: 2 },
      { ...DEFAULTS, lockoutThreshold: 21 },
      { ...DEFAULTS, lockoutStepsMinutes: [] },
      { ...DEFAULTS, lockoutStepsMinutes: [5, 5] },
      { ...DEFAULTS, lockoutStepsMinutes: [1, 2, 3, 4, 5, 6] },
      { ...DEFAULTS, lockoutStepsMinutes: [0] },
      { ...DEFAULTS, lockoutStepsMinutes: [61] },
    ]) {
      expect(await updateLoginPolicy(scopeOf(a, editorA), forged(input)), JSON.stringify(input)).toEqual(refused(e.invalidInput));
    }
    expect(await policyOf(a.id)).toMatchObject({ password_min_length: 8, mfa_required_for: "admins", updated_by: null });
    expect(await audits(a.id)).toEqual([]);
  });

  it("never crosses tenants: a's editor naming b's tenant reads, changes and marks nothing there; b's editor changes only b", async () => {
    const intoB = { userId: editorA.authId, tenantId: b.id, aal: "aal2" as const };
    expect(await loadLoginPolicy(intoB)).toEqual({ settings: null, error: `${e.loadError} Código: req-login-policy` });
    expect(await updateLoginPolicy(intoB, STRICTER)).toEqual(refused(e.noPermission));
    expect(await requestPasswordChangeAll(intoB)).toEqual(refused(e.noPermission));
    expect(await readLoginPolicyCount(intoB, "accounts_without_mfa")).toEqual(refused(e.noPermission));
    expect(await policyOf(b.id)).toMatchObject({ password_min_length: 8, self_service_reset_enabled: true, updated_by: null });
    expect(await pending(b.id)).toEqual([]);
    signIn(b, editorB);
    expect(await updateLoginPolicyAction({ ...DEFAULTS, minLength: 14 })).toMatchObject({ success: true });
    expect(await policyOf(b.id)).toMatchObject({ password_min_length: 14, updated_by: editorB.userId });
    expect(await policyOf(a.id)).toMatchObject({ password_min_length: 8, updated_by: null });
    expect(await audits(a.id)).toEqual([]);
  });
});

describe("«Contraseña e inicio de sesión»: a refused write leaves neither the change nor its audit entry (D68, PR 6b-3)", () => {
  it("rolls the row back when the audit entry cannot be written, and the marks when their entry cannot", async () => {
    signIn(a, editorA);
    // A test trigger refuses the two entries; dropped in finally (the files run one at a time).
    await db.query(`CREATE FUNCTION public.test_refuse_login_policy_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action IN ('LOGIN_POLICY_UPDATED', 'PASSWORD_CHANGE_REQUESTED_ALL') THEN RAISE EXCEPTION 'test: audit refused'; END IF;
      RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER test_refuse_login_policy_audit BEFORE INSERT ON public.audit_logs
      FOR EACH ROW EXECUTE FUNCTION public.test_refuse_login_policy_audit()`);
    try {
      expect(await updateLoginPolicyAction(STRICTER)).toEqual(refused(e.saveError));
      expect(await requestPasswordChangeAllAction({ confirmed: true })).toEqual(refused(e.requestError));
    } finally {
      await db.query("DROP TRIGGER IF EXISTS test_refuse_login_policy_audit ON public.audit_logs");
      await db.query("DROP FUNCTION IF EXISTS public.test_refuse_login_policy_audit()");
    }
    expect(await policyOf(a.id)).toMatchObject({
      password_min_length: 8,
      mfa_required_for: "admins",
      self_service_reset_enabled: true,
      updated_by: null,
      started: false,
    });
    expect(await audits(a.id)).toEqual([]);
    expect(await pending(a.id)).toEqual([]);
  });
});

describe("«Pedir a todos cambiar de contraseña» and its count (D68, PR 6b-3, item 4)", () => {
  it("marks exactly what its confirmation counted: every active account of the tenant but the caller's, with its audit entry", async () => {
    signIn(a, editorA);
    // a: the world's admin, manager and employee, the viewer, and the caller.
    expect(await readLoginPolicyCountAction({ count: "password_change_reach" })).toEqual({ success: true, data: { count: 4 } });
    expect(await requestPasswordChangeAllAction({ confirmed: true })).toEqual({
      success: true,
      data: { marked: 4, message: t.requestAll.done(4) },
    });
    expect(await pending(a.id)).toEqual(
      [a.admin, a.manager, a.employee, viewer].map((u) => ({ user_id: u.userId, reason: "requested" })).sort((x, y) => x.user_id.localeCompare(y.user_id)),
    );
    expect(await audits(a.id, "PASSWORD_CHANGE_REQUESTED_ALL")).toEqual([
      {
        action: "PASSWORD_CHANGE_REQUESTED_ALL",
        entity: "login_policy",
        entity_id: a.id,
        actor_kind: "user",
        user_id: editorA.userId,
        diff: { marked: 4 },
        ip: "203.0.113.69",
        user_agent: "vitest-login-policy",
      },
    ]);
    expect(await pending(b.id)).toEqual([]);
    // Asked again: nobody is left to mark, and the count said so first.
    expect(await readLoginPolicyCountAction({ count: "password_change_reach" })).toEqual({ success: true, data: { count: 0 } });
    expect(await requestPasswordChangeAllAction({ confirmed: true })).toMatchObject({ success: true, data: { marked: 0 } });
  });

  it("counts and marks no inactive account and none already pending, and never overwrites a pending reason", async () => {
    await db.query("UPDATE public.users SET status = 'TERMINATED' WHERE id = $1", [a.employee.userId]);
    await db.query(
      "INSERT INTO public.account_security_states (user_id, tenant_id, must_change_password, must_change_reason) VALUES ($1, $2, true, 'reset')",
      [a.manager.userId, a.id],
    );
    try {
      signIn(a, editorA);
      expect(await readLoginPolicyCountAction({ count: "password_change_reach" })).toEqual({ success: true, data: { count: 2 } });
      expect(await requestPasswordChangeAllAction({ confirmed: true })).toMatchObject({ success: true, data: { marked: 2 } });
      expect(await pending(a.id)).toEqual(
        [
          { user_id: a.admin.userId, reason: "requested" },
          { user_id: a.manager.userId, reason: "reset" },
          { user_id: viewer.userId, reason: "requested" },
        ].sort((x, y) => x.user_id.localeCompare(y.user_id)),
      );
    } finally {
      await db.query("UPDATE public.users SET status = 'ACTIVE' WHERE id = $1", [a.employee.userId]);
    }
  });

  it("leaves out of both counts an account that is deleted, anonymized, inactive or terminated", async () => {
    /** Both counts as editorA's session calls them, after `setup`, in a transaction that is rolled back. */
    const counts = async (setup?: string): Promise<{ reach: number; without: number }> => {
      await db.query("BEGIN");
      try {
        if (setup) await db.query(setup, [a.employee.userId]);
        const claims = JSON.stringify({ sub: editorA.authId, tenant_id: a.id, role: "authenticated", aal: "aal2" });
        await db.query("SELECT set_config('request.jwt.claims', $1, true)", [claims]);
        const { rows } = await db.query<{ reach: number; without: number }>(
          "SELECT public.login_policy_password_change_reach() AS reach, public.login_policy_accounts_without_mfa() AS without",
        );
        return rows[0]!;
      } finally {
        await db.query("ROLLBACK");
      }
    };
    // a: the world's admin (a factor), the manager, the employee, the viewer and the caller (none of them).
    expect(await counts()).toEqual({ reach: 4, without: 4 });
    for (const setup of [
      "UPDATE public.users SET deleted_at = now() WHERE id = $1",
      "UPDATE public.users SET is_anonymized = true WHERE id = $1",
      "UPDATE public.users SET status = 'INACTIVE' WHERE id = $1",
      "UPDATE public.users SET status = 'TERMINATED' WHERE id = $1",
    ]) {
      expect(await counts(setup), setup).toEqual({ reach: 3, without: 3 });
    }
  });

  it("counts and marks nothing for a suspended tenant (read live)", async () => {
    await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
    try {
      expect(await readLoginPolicyCount(scopeOf(a, editorA), "password_change_reach")).toEqual({ success: true, data: { count: 0 } });
      expect(await readLoginPolicyCount(scopeOf(a, editorA), "accounts_without_mfa")).toEqual({ success: true, data: { count: 0 } });
      expect(await requestPasswordChangeAll(scopeOf(a, editorA))).toEqual({ success: true, data: { marked: 0 } });
    } finally {
      await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [a.id]);
    }
    expect(await pending(a.id)).toEqual([]);
  });
});

describe("MFA for everyone: the count of accounts without a factor (D68, PR 6b-3, item 5, decision 11)", () => {
  /** A verified (or not) TOTP factor of the account, written as Auth stores it; removed by the caller. */
  async function factor(user: TestUser, status: "verified" | "unverified"): Promise<string> {
    const id = randomUUID();
    await db.query(
      `INSERT INTO auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at)
       VALUES ($1, $2, $3, 'totp', $4::auth.factor_status, now(), now())`,
      [id, user.authId, `it-${id.slice(0, 8)}`, status],
    );
    return id;
  }

  it("counts the tenant's active accounts without a verified factor, the caller's included, and no other tenant's", async () => {
    signIn(a, editorA);
    // a: the world's admin verified a factor at sign-in (decision 17); the manager, the employee, the viewer and the caller have none.
    expect(await readLoginPolicyCountAction({ count: "accounts_without_mfa" })).toEqual({ success: true, data: { count: 4 } });
    const added: string[] = [];
    try {
      added.push(await factor(a.employee, "verified"));
      added.push(await factor(a.manager, "unverified"));
      added.push(await factor(b.employee, "verified"));
      added.push(await factor(b.manager, "verified"));
      // The employee's verified factor counts; the manager's unverified one does not; b's change nothing in a.
      expect(await readLoginPolicyCountAction({ count: "accounts_without_mfa" })).toEqual({ success: true, data: { count: 3 } });
      await db.query("UPDATE public.user_tenant_memberships SET is_active = false WHERE user_id = $1 AND tenant_id = $2", [viewer.authId, a.id]);
      expect(await readLoginPolicyCount(scopeOf(a, editorA), "accounts_without_mfa")).toEqual({ success: true, data: { count: 2 } });
      // b's own count: the world's admin and the two factors above; the editor has none.
      expect(await readLoginPolicyCount(scopeOf(b, editorB), "accounts_without_mfa")).toEqual({ success: true, data: { count: 1 } });
    } finally {
      await db.query("UPDATE public.user_tenant_memberships SET is_active = true WHERE user_id = $1 AND tenant_id = $2", [viewer.authId, a.id]);
      await db.query("DELETE FROM auth.mfa_factors WHERE id = ANY($1::uuid[])", [added]);
    }
  });

  it("turning it on writes the policy and its audit entry, and cuts no session: no Auth session of the tenant ends", async () => {
    const sessions = async () =>
      (
        await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM auth.sessions s JOIN public.user_tenant_memberships m ON m.user_id = s.user_id WHERE m.tenant_id = $1`,
          [a.id],
        )
      ).rows[0].n;
    const before = await sessions();
    expect(before).toBeGreaterThan(0);
    signIn(a, editorA);
    expect(await updateLoginPolicyAction({ ...DEFAULTS, mfaRequiredFor: "everyone" })).toMatchObject({ success: true, data: { changed: true } });
    expect(await policyOf(a.id)).toMatchObject({ mfa_required_for: "everyone" });
    expect((await audits(a.id)).map((row) => row.diff)).toEqual([{ mfa_required_for: { before: "admins", after: "everyone" } }]);
    expect(await sessions()).toBe(before);
  });
});

describe("«Contraseña e inicio de sesión»: the read, D58's transport and the limiter (D68, PR 6b-3)", () => {
  it("reads the policy with the key at view or edit, and says it cannot without it", async () => {
    for (const user of [editorA, viewer]) {
      expect(await loadLoginPolicy(scopeOf(a, user))).toEqual({ settings: DEFAULTS, error: null });
    }
    for (const user of [a.employee, a.admin]) {
      expect(await loadLoginPolicy(scopeOf(a, user))).toEqual({ settings: null, error: `${e.loadError} Código: req-login-policy` });
    }
  });

  it("carries a's policy to b with the same zod and through the same CHECKs, never policy_started_at", async () => {
    await updateLoginPolicy(scopeOf(a, editorA), STRICTER);
    const read = await loadLoginPolicy(scopeOf(a, editorA));
    if (read.error !== null) throw new Error(read.error);
    const portable = toPortableLoginPolicy(read.settings);
    expect(portable).toEqual({
      password_min_length: 12,
      password_require_symbol: true,
      password_max_age_days: 90,
      mfa_required_for: "everyone",
      login_identifier: "email",
      lockout_threshold: 3,
      lockout_steps_minutes: [5, 30, 60],
      // PR 6d-2: the switch travels, off as a left it.
      self_service_reset_enabled: false,
    });
    const parsed = PortableLoginPolicy.parse(JSON.parse(JSON.stringify(portable)));
    const written = await updateLoginPolicy(scopeOf(b, editorB), {
      minLength: parsed.password_min_length,
      requireSymbol: parsed.password_require_symbol,
      maxAgeDays: parsed.password_max_age_days,
      mfaRequiredFor: parsed.mfa_required_for,
      loginIdentifier: parsed.login_identifier,
      lockoutThreshold: parsed.lockout_threshold,
      lockoutStepsMinutes: parsed.lockout_steps_minutes,
      selfServiceResetEnabled: parsed.self_service_reset_enabled,
    });
    expect(written).toEqual({ success: true, data: { changed: true } });
    // b's own start of expiry: the receiving database's now(), not a's.
    const { rows } = await db.query<{ later: boolean }>(
      `SELECT b.policy_started_at >= a.policy_started_at AS later
         FROM public.tenant_login_policies a, public.tenant_login_policies b WHERE a.tenant_id = $1 AND b.tenant_id = $2`,
      [a.id, b.id],
    );
    expect(rows).toEqual([{ later: true }]);
    expect(await policyOf(b.id)).toMatchObject({
      password_min_length: 12,
      password_require_symbol: true,
      password_max_age_days: 90,
      mfa_required_for: "everyone",
      lockout_threshold: 3,
      lockout_steps_minutes: [5, 30, 60],
      self_service_reset_enabled: false,
    });
    // Written through the same path: b's own audit entry holds the switch.
    expect((await audits(b.id)).map((row) => row.diff.self_service_reset_enabled)).toEqual([{ before: true, after: false }]);
    for (const bad of [
      { ...portable, policy_started_at: "2020-01-01T00:00:00Z" },
      { ...portable, updated_by: editorA.userId },
      { ...portable, password_min_length: 7 },
      { ...portable, password_max_age_days: 400 },
      { ...portable, mfa_required_for: "all" },
      { ...portable, lockout_threshold: 2 },
      { ...portable, lockout_steps_minutes: [30, 5] },
      { ...portable, self_service_reset_enabled: "false" },
      { ...portable, self_service_reset_enabled: null },
      Object.fromEntries(Object.entries(portable).filter(([column]) => column !== "self_service_reset_enabled")),
      { password_min_length: 12 },
    ]) {
      expect(PortableLoginPolicy.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("spends a write token before anything else: a refused token reads no input, writes and audits nothing", async () => {
    signIn(a, editorA);
    const bucket = rateLimitKey("write", [a.id, editorA.authId]);
    await db.query("UPDATE public.tenant_rate_limits SET max_tokens = 1 WHERE tenant_id = $1 AND action = 'write'", [a.id]);
    await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [bucket]);
    try {
      expect(await updateLoginPolicyAction({ ...DEFAULTS, minLength: 10 })).toMatchObject({ success: true });
      const before = await policyOf(a.id);
      const entries = (await audits(a.id)).length;
      const tooMany = { success: false, error: expect.stringMatching(/^Demasiados intentos\. Intenta de nuevo en /) };
      expect(await updateLoginPolicyAction(STRICTER)).toEqual(tooMany);
      expect(await updateLoginPolicyAction(null)).toEqual(tooMany);
      expect(await requestPasswordChangeAllAction({ confirmed: true })).toEqual(tooMany);
      expect(await policyOf(a.id)).toEqual(before);
      expect(await audits(a.id)).toHaveLength(entries);
      expect(await pending(a.id)).toEqual([]);
    } finally {
      await db.query("UPDATE public.tenant_rate_limits SET max_tokens = 600 WHERE tenant_id = $1 AND action = 'write'", [a.id]);
      await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [bucket]);
    }
  });

  it("serializes two saves at once (FOR UPDATE): the later one reads what the first wrote", async () => {
    const scope = scopeOf(a, editorA);
    const results = await Promise.all([
      updateLoginPolicy(scope, { ...DEFAULTS, minLength: 10 }),
      updateLoginPolicy(scope, { ...DEFAULTS, minLength: 14 }),
    ]);
    expect(results).toEqual([
      { success: true, data: { changed: true } },
      { success: true, data: { changed: true } },
    ]);
    const diffs = (await audits(a.id)).map((row) => row.diff.password_min_length as { before: number; after: number });
    expect(diffs).toHaveLength(2);
    // The first save is the one that started from the policy as it was, whichever ran first. Never the entries' order:
    // created_at is when the transaction began (now()), so the save that takes the lock last may carry the earlier time.
    const first = diffs.filter((diff) => diff.before === DEFAULTS.minLength);
    expect(first).toHaveLength(1);
    const second = diffs.find((diff) => diff !== first[0])!;
    // The second one starts where the first ended.
    expect(second.before).toBe(first[0]!.after);
    expect((await policyOf(a.id)).password_min_length).toBe(second.after);
  });
});

describe("«Contraseña e inicio de sesión»: correo, número o ambos (D68, PR 6c, item 6)", () => {
  /** a's active accounts: the world's admin, manager and employee, the viewer and the caller. */
  const accounts = () => [a.admin, a.manager, a.employee, viewer, editorA];

  async function numbers(users: TestUser[], value: (i: number) => string | null): Promise<void> {
    for (const [i, user] of users.entries()) {
      await db.query("UPDATE public.users SET employee_id = $2 WHERE id = $1", [user.userId, value(i)]);
    }
  }

  it("counts the tenant's active accounts without a number, the caller's included, and no other tenant's", async () => {
    try {
      signIn(a, editorA);
      expect(await readLoginPolicyCountAction({ count: "accounts_without_number" })).toEqual({ success: true, data: { count: 5 } });
      await numbers([a.employee, b.employee, b.manager], (i) => `CNT-${i}`);
      expect(await readLoginPolicyCountAction({ count: "accounts_without_number" })).toEqual({ success: true, data: { count: 4 } });
      signIn(b, editorB);
      // b: the world's admin, manager and employee, and its editor; the manager and the employee have a number now.
      expect(await readLoginPolicyCountAction({ count: "accounts_without_number" })).toEqual({ success: true, data: { count: 2 } });
    } finally {
      await numbers([a.employee, b.employee, b.manager], () => null);
    }
  });

  it("leaves out of the count an account that is deleted, anonymized, inactive, terminated, SSO or without an active membership", async () => {
    const count = async (setup?: [string, unknown[]]): Promise<number> => {
      await db.query("BEGIN");
      try {
        if (setup) await db.query(...setup);
        const claims = JSON.stringify({ sub: editorA.authId, tenant_id: a.id, role: "authenticated", aal: "aal2" });
        await db.query("SELECT set_config('request.jwt.claims', $1, true)", [claims]);
        const { rows } = await db.query<{ n: number }>("SELECT public.login_policy_accounts_without_number() AS n");
        return rows[0]!.n;
      } finally {
        await db.query("ROLLBACK");
      }
    };
    const person = (set: string): [string, unknown[]] => [`UPDATE public.users SET ${set} WHERE id = $1`, [a.employee.userId]];
    expect(await count()).toBe(5);
    for (const setup of [
      person("deleted_at = now()"),
      person("is_anonymized = true"),
      person("status = 'INACTIVE'"),
      person("status = 'TERMINATED'"),
      [
        "UPDATE public.user_tenant_memberships SET is_active = false WHERE user_id = $1 AND tenant_id = $2",
        [a.employee.authId, a.id],
      ] as [string, unknown[]],
      // An SSO account never signs in with a password: «solo número» does not lock it out (login_email_for's rule).
      ["UPDATE auth.users SET is_sso_user = true WHERE id = $1", [a.employee.authId]] as [string, unknown[]],
    ]) {
      expect(await count(setup), setup[0]).toBe(4);
    }
    // On leave still signs in (decision 3): it counts.
    expect(await count(person("status = 'ON_LEAVE'"))).toBe(5);
  });

  it("refuses the count in SQL (42501) without a tenant in the claims, at AAL1, or to a caller without the key at edit", async () => {
    const sqlstate = async (claims: Record<string, unknown>): Promise<string | null> => {
      await db.query("BEGIN");
      try {
        await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role: "authenticated", ...claims })]);
        await db.query("SELECT public.login_policy_accounts_without_number()");
        return null;
      } catch (error) {
        return (error as { code?: string }).code ?? "unknown";
      } finally {
        await db.query("ROLLBACK");
      }
    };
    expect(await sqlstate({ sub: editorA.authId, tenant_id: a.id, aal: "aal2" })).toBeNull();
    expect(await sqlstate({ sub: editorA.authId, aal: "aal2" })).toBe("42501");
    expect(await sqlstate({ sub: editorA.authId, tenant_id: a.id, aal: "aal1" })).toBe("42501");
    expect(await sqlstate({ sub: viewer.authId, tenant_id: a.id, aal: "aal2" })).toBe("42501");
    expect(await sqlstate({ sub: editorA.authId, tenant_id: b.id, aal: "aal2" })).toBe("42501");
  });

  it("refuses «solo número» while an active account has no number, writing and auditing nothing", async () => {
    try {
      signIn(a, editorA);
      expect(await updateLoginPolicyAction({ ...DEFAULTS, loginIdentifier: "employee_id" })).toEqual(refused(e.accountsWithoutNumber(5)));
      await numbers(accounts().slice(0, 4), (i) => `ONLY-${i}`);
      expect(await updateLoginPolicyAction({ ...DEFAULTS, loginIdentifier: "employee_id" })).toEqual(refused(e.accountsWithoutNumber(1)));
      expect(await policyOf(a.id)).toMatchObject({ login_identifier: "email", updated_by: null });
      expect(await audits(a.id)).toEqual([]);
    } finally {
      await numbers(accounts(), () => null);
    }
  });

  it("saves «ambos» and, once every account has a number, «solo número», each with its audit entry; other settings still save after", async () => {
    try {
      signIn(a, editorA);
      expect(await updateLoginPolicyAction({ ...DEFAULTS, loginIdentifier: "both" })).toEqual({
        success: true,
        data: { changed: true, message: t.saved },
      });
      await numbers(accounts(), (i) => `ALL-${i}`);
      expect(await readLoginPolicyCountAction({ count: "accounts_without_number" })).toEqual({ success: true, data: { count: 0 } });
      expect(await updateLoginPolicyAction({ ...DEFAULTS, loginIdentifier: "employee_id" })).toMatchObject({ success: true, data: { changed: true } });
      expect(await policyOf(a.id)).toMatchObject({ login_identifier: "employee_id", updated_by: editorA.userId });
      expect((await audits(a.id)).map((row) => row.diff)).toEqual([
        { login_identifier: { before: "email", after: "both" } },
        { login_identifier: { before: "both", after: "employee_id" } },
      ]);
      expect(await loadLoginPolicy(scopeOf(a, editorA))).toEqual({ settings: { ...DEFAULTS, loginIdentifier: "employee_id" }, error: null });
      // Already «solo número»: a person added without a number since does not stop another setting from saving.
      await numbers([a.employee], () => null);
      expect(await updateLoginPolicyAction({ ...DEFAULTS, loginIdentifier: "employee_id", minLength: 10 })).toMatchObject({ success: true });
      expect(await policyOf(a.id)).toMatchObject({ login_identifier: "employee_id", password_min_length: 10 });
      expect(await policyOf(b.id)).toMatchObject({ login_identifier: "email", updated_by: null });
    } finally {
      await numbers(accounts(), () => null);
    }
  });

  it("refuses the count and the change to view, AAL1 and another tenant, and a value zod or the CHECK refuses", async () => {
    signIn(a, editorA, "aal1");
    expect(await readLoginPolicyCountAction({ count: "accounts_without_number" })).toEqual({ success: false, error: e.needsMfa });
    expect(await updateLoginPolicyAction({ ...DEFAULTS, loginIdentifier: "both" })).toEqual({ success: false, error: e.needsMfa });
    signIn(a, viewer);
    expect(await readLoginPolicyCountAction({ count: "accounts_without_number" })).toEqual({ success: false, error: e.noPermission });
    expect(await updateLoginPolicyAction({ ...DEFAULTS, loginIdentifier: "both" })).toEqual({ success: false, error: e.noPermission });
    expect(await readLoginPolicyCount(scopeOf(a, viewer), "accounts_without_number")).toEqual(refused(e.noPermission));
    expect(await updateLoginPolicy(scopeOf(a, viewer), { ...DEFAULTS, loginIdentifier: "both" })).toEqual(refused(e.noPermission));
    const intoB = { userId: editorA.authId, tenantId: b.id, aal: "aal2" as const };
    expect(await readLoginPolicyCount(intoB, "accounts_without_number")).toEqual(refused(e.noPermission));
    expect(await updateLoginPolicy(intoB, { ...DEFAULTS, loginIdentifier: "both" })).toEqual(refused(e.noPermission));
    signIn(a, editorA);
    for (const loginIdentifier of ["username", "EMAIL", "", null]) {
      expect(await updateLoginPolicyAction({ ...DEFAULTS, loginIdentifier }), String(loginIdentifier)).toEqual({
        success: false,
        error: e.invalidIdentifier,
      });
    }
    const forged = { ...DEFAULTS, loginIdentifier: "phone" } as unknown as Parameters<typeof updateLoginPolicy>[1];
    expect(await updateLoginPolicy(scopeOf(a, editorA), forged)).toEqual(refused(e.invalidInput));
    expect(await policyOf(a.id)).toMatchObject({ login_identifier: "email", updated_by: null });
    expect(await policyOf(b.id)).toMatchObject({ login_identifier: "email", updated_by: null });
    expect(await audits(a.id)).toEqual([]);
  });

  it("counts nothing for a suspended tenant", async () => {
    await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
    try {
      expect(await readLoginPolicyCount(scopeOf(a, editorA), "accounts_without_number")).toEqual({ success: true, data: { count: 0 } });
    } finally {
      await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [a.id]);
    }
  });
});
