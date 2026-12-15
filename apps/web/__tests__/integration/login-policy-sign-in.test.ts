import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { createClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import type { UpdateLoginPolicyInput } from "@/lib/auth/login-policy-settings";

/**
 * D68 (Phase 11 PR 6b-3, items 4 and 5, decisions 8 and 11): what a change the
 * administrator saves in «Contraseña e inicio de sesión» does to the people of
 * the tenant, end to end against the local stack: the administrator's real
 * write (prisma_app with the claims, its CHECKs and its audit entry), the app's
 * real sign-in with Supabase Auth (GoTrue) and the hook. next/headers stands in
 * for one request at a time, as in password-change-action.test.ts.
 *
 * - Raised rules: the next sign-in through the app asks whoever no longer meets
 *   them for a change (6b-2's decision 8), and nobody else; turning expiry on
 *   asks nobody on the day it starts.
 * - MFA for everyone: the next token of a person without AAL2 carries no tenant
 *   (the MFA step); a token already issued keeps working, with its tenant,
 *   until it expires, and no session is cut (its refresh token still renews).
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
vi.mock("server-only", () => ({}));

const env = integrationEnv();
const prismaAppUrl = process.env.PRISMA_APP_TEST_DB_URL;
if (!prismaAppUrl) throw new Error("PRISMA_APP_TEST_DB_URL is not set: source scripts/supabase-test-env.sh");
process.env.DATABASE_URL = prismaAppUrl;
process.env.NEXT_PUBLIC_SUPABASE_URL = env.supabaseUrl;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = env.anonKey;
const { signIn } = await import("@/app/login/actions");
const { getClaims } = await import("@/lib/supabase/claims");
const { updateLoginPolicy } = await import("@/lib/auth/login-policy-admin");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
/** The password world gives every account it creates (`It-` and a uuid: 39 characters, a symbol among them). */
const password = (world as unknown as { password: string }).password;
let tenant: TestTenant;
/** admin.manage_login_policy (edit): the administrator who saves the policy. */
let editor: TestUser;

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

function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
}

function anonClient() {
  return createClient(env.supabaseUrl, env.anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
}

/** The administrator's save, as the screen's action runs it once the key and AAL2 are checked. */
async function save(settings: Partial<UpdateLoginPolicyInput>): Promise<void> {
  const result = await updateLoginPolicy({ userId: editor.authId, tenantId: tenant.id, aal: "aal2" }, { ...DEFAULTS, ...settings });
  expect(result).toEqual({ success: true, data: { changed: true } });
}

async function stateOf(user: TestUser): Promise<{ must_change_password: boolean; must_change_reason: string | null } | null> {
  const { rows } = await db.query(
    "SELECT must_change_password, must_change_reason FROM public.account_security_states WHERE user_id = $1",
    [user.userId],
  );
  return rows[0] ?? null;
}

/** A fresh request: no cookies, its own address (the sign-in limiter's bucket). */
function newRequest(): void {
  request.headers = new Map([
    ["host", "localhost:3000"],
    ["x-forwarded-for", `198.51.100.${Math.floor(Math.random() * 250) + 1}`],
    ["user-agent", "vitest-login-policy-sign-in"],
  ]);
  request.cookies = new Map();
}

beforeAll(async () => {
  tenant = await world.createTenant();
  editor = await world.addMember(tenant.id, "employee");
  await world.grantRoleTo(
    tenant.id,
    await world.createCustomRole(tenant.id, [["admin_center.access", "view"], ["admin.manage_login_policy", "edit"]], "self"),
    editor.userId,
  );
  await db.query(
    `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 600, 60)
     ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600`,
    [tenant.id],
  );
}, 120_000);

beforeEach(async () => {
  newRequest();
  await db.query(
    `UPDATE public.tenant_login_policies SET password_min_length = 8, password_require_symbol = false,
       password_max_age_days = NULL, mfa_required_for = 'admins' WHERE tenant_id = $1`,
    [tenant.id],
  );
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await db.end();
  }
});

describe("raised rules: the next sign-in asks for a change (D68, PR 6b-3 with 6b-2's decision 8)", () => {
  it("asks whoever no longer meets the saved rules, at the next sign-in through the app, and nobody before it", async () => {
    const below = await world.addMember(tenant.id, "employee");
    await expect(signIn({ identifier: below.email, password })).resolves.toEqual({});
    expect(await stateOf(below)).toBeNull();

    // The world's password has 39 characters: 40 is above it.
    await save({ minLength: 40 });
    // Saving asks nobody by itself: the check runs at the sign-in.
    expect(await stateOf(below)).toBeNull();
    newRequest();
    await expect(signIn({ identifier: below.email, password })).resolves.toEqual({ passwordChange: true });
    expect(await stateOf(below)).toEqual({ must_change_password: true, must_change_reason: "policy" });
    expect(await getClaims()).toMatchObject({ userId: below.authId, tenantId: null, passwordChange: true });
  });

  it("asks nothing of a password that meets the saved rules (39 characters with a symbol)", async () => {
    const meets = await world.addMember(tenant.id, "employee");
    await save({ minLength: 39, requireSymbol: true });
    await expect(signIn({ identifier: meets.email, password })).resolves.toEqual({});
    expect(await stateOf(meets)).toBeNull();
    expect(await getClaims()).toMatchObject({ tenantId: tenant.id, passwordChange: false });
  });

  it("turning expiry on asks nobody for a change on the day it starts", async () => {
    const member = await world.addMember(tenant.id, "employee");
    await save({ maxAgeDays: 30 });
    await expect(signIn({ identifier: member.email, password })).resolves.toEqual({});
    expect(await stateOf(member)).toBeNull();
    expect(await getClaims()).toMatchObject({ tenantId: tenant.id, passwordChange: false });
  });
});

describe("MFA for everyone (D68, PR 6b-3, item 5, decision 11)", () => {
  it("the next token asks for the MFA step; the token already issued keeps its tenant and works until it expires", async () => {
    const member = await world.addMember(tenant.id, "employee");
    const earlier = await world.session(member.email);
    expect(claimsOf(earlier.access_token)).toMatchObject({ tenant_id: tenant.id, mfa_all: false, aal: "aal1" });

    await save({ mfaRequiredFor: "everyone" });

    // Issued before the save: unchanged, and the Data API still takes it (RLS reads its tenant).
    expect(claimsOf(earlier.access_token)).toMatchObject({ tenant_id: tenant.id, mfa_all: false });
    const own = await world.clientFor(earlier.access_token).from("users").select("id").eq("id", member.userId);
    expect(own).toMatchObject({ error: null, data: [{ id: member.userId }] });

    // The next sign-in through the app: a token without the tenant, the MFA step first.
    await expect(signIn({ identifier: member.email, password })).resolves.toEqual({});
    expect(await getClaims()).toMatchObject({ userId: member.authId, mfaStep: true, tenantId: null, aal: "aal1" });

    // No session is cut: the earlier one still renews, and its next token asks for the step too.
    const renewed = await anonClient().auth.refreshSession({ refresh_token: earlier.refresh_token });
    expect(renewed.error).toBeNull();
    expect(claimsOf(renewed.data.session!.access_token)).toMatchObject({ tenant_id: "", mfa_all: true, aal: "aal1" });
    const refused = await world.clientFor(renewed.data.session!.access_token).from("users").select("id").eq("id", member.userId);
    // Read, not refused: the token is valid, and without its tenant RLS lets it read nothing.
    expect(refused).toMatchObject({ error: null, data: [] });

    // Turned off again, the next token carries the tenant at AAL1 as before.
    await save({ mfaRequiredFor: "admins", minLength: 9 });
    const back = await anonClient().auth.refreshSession({ refresh_token: renewed.data.session!.refresh_token });
    expect(back.error).toBeNull();
    expect(claimsOf(back.data.session!.access_token)).toMatchObject({ tenant_id: tenant.id, mfa_all: false });
  });

  it("the MFA step taken, the token carries the tenant at AAL2", async () => {
    const member = await world.addMember(tenant.id, "employee");
    await save({ mfaRequiredFor: "everyone" });
    // world.signIn takes the step when the AAL1 token says mfa_all (it enrolls a TOTP factor the first time).
    const token = await world.signIn(member.email);
    expect(claimsOf(token)).toMatchObject({ tenant_id: tenant.id, mfa_all: true, aal: "aal2" });
  });
});
