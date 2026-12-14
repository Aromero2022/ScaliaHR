import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { generateSync } from "otplib";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6b-1, decision 17): an administrator's AAL1 token carries no
 * tenant_id, so the server paths that took the tenant from the token take the
 * account's, through users.auth_uid: AUTH_LOGIN, the MFA step's audits and the
 * write bucket. Before 6b-1 the audits were skipped without a word and the
 * limiter cast '' to uuid (fail open). The step also refuses a suspended
 * tenant. The real Server Actions run against the local stack; next/headers
 * stands in for one request at a time, as in rate-limiting.test.ts.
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
const { verifyMfa, logMfaEnroll } = await import("@/app/(protected)/mfa/actions");
const { limitWrite, rateLimitKey } = await import("@/lib/rate-limit");
const { getClaims } = await import("@/lib/supabase/claims");
const { stepTenantRefused } = await import("@/lib/auth/session-tenant");
const { setErrorReporter, jsonLogReporter } = await import("@/lib/log/report");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
const password = (world as unknown as { password: string }).password;
const factors = (world as unknown as { factors: Map<string, { factorId: string; secret: string }> }).factors;
let tenant: TestTenant;
const reported: string[] = [];

async function audits(action: string, userId: string): Promise<{ n: number; ip: string | null; agent: string | null }> {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n, max(host(ip)) AS ip, max(user_agent) AS agent
       FROM public.audit_logs WHERE tenant_id = $1 AND user_id = $2 AND action = $3`,
    [tenant.id, userId, action],
  );
  return rows[0];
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

beforeEach(() => {
  request.headers = new Map([
    ["host", "localhost:3000"],
    ["x-forwarded-for", `198.51.100.${Math.floor(Math.random() * 250) + 1}`],
    ["user-agent", "vitest-session-tenant"],
  ]);
  request.cookies = new Map();
  reported.length = 0;
});

describe("an administrator's step token (decision 17)", () => {
  it("signs in at AAL1 without a tenant in the token, and AUTH_LOGIN lands in the account's tenant", async () => {
    const before = await audits("AUTH_LOGIN", tenant.admin.userId);
    await expect(signIn({ identifier: tenant.admin.email, password })).resolves.toEqual({});
    const claims = await getClaims();
    expect(claims).toMatchObject({ userId: tenant.admin.authId, tenantId: null, aal: "aal1", mfaStep: true });
    const after = await audits("AUTH_LOGIN", tenant.admin.userId);
    expect(after.n).toBe(before.n + 1);
    expect(after.agent).toBe("vitest-session-tenant");
    expect(reported).toEqual([]);
  });

  it("spends the write bucket of the account's tenant, with no failed check", async () => {
    await expect(signIn({ identifier: tenant.admin.email, password })).resolves.toEqual({});
    const key = rateLimitKey("write", [tenant.id, tenant.admin.authId]);
    await db.query("DELETE FROM public.rate_limits WHERE action = 'write' AND key = $1", [key]);
    expect(await limitWrite()).toBeNull();
    const { rows } = await db.query("SELECT tokens FROM public.rate_limits WHERE action = 'write' AND key = $1", [key]);
    expect(rows).toEqual([{ tokens: 1 }]);
    expect(reported).not.toContain("rate_limit.check_failed");
  });

  it("audits the MFA step in the account's tenant: a failed code and a valid one", async () => {
    await expect(signIn({ identifier: tenant.admin.email, password })).resolves.toEqual({});
    const factor = factors.get(tenant.admin.email);
    if (!factor) throw new Error("world.signIn() enrolled no factor for the administrator");
    const failedBefore = await audits("MFA_VERIFY_FAILED", tenant.admin.userId);
    const verifiedBefore = await audits("MFA_VERIFY", tenant.admin.userId);

    await expect(verifyMfa({ factorId: factor.factorId, code: "000000" })).resolves.toEqual({ error: "El código no es válido o ya venció." });
    expect((await audits("MFA_VERIFY_FAILED", tenant.admin.userId)).n).toBe(failedBefore.n + 1);

    await expect(verifyMfa({ factorId: factor.factorId, code: generateSync({ secret: factor.secret }) })).resolves.toEqual({});
    expect((await audits("MFA_VERIFY", tenant.admin.userId)).n).toBe(verifiedBefore.n + 1);
    expect(reported).toEqual([]);
  });

  it("audits an enrollment reported by the page in the account's tenant", async () => {
    await expect(signIn({ identifier: tenant.admin.email, password })).resolves.toEqual({});
    const before = await audits("MFA_ENROLL", tenant.admin.userId);
    await logMfaEnroll();
    expect((await audits("MFA_ENROLL", tenant.admin.userId)).n).toBe(before.n + 1);
  });
});

describe("the step refuses a suspended tenant (D68, item 4's amendment of D21)", () => {
  it("refuses the step token of a tenant suspended after it was issued, and audits nothing", async () => {
    const other = await world.createTenant();
    request.cookies = new Map();
    await expect(signIn({ identifier: other.admin.email, password })).resolves.toEqual({});
    const claims = await getClaims();
    if (!claims) throw new Error("no session after signIn");
    expect(await stepTenantRefused(claims)).toBe(false);

    await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [other.id]);
    try {
      expect(await stepTenantRefused(claims)).toBe(true);
      const factor = factors.get(other.admin.email)!;
      const result = await verifyMfa({ factorId: factor.factorId, code: generateSync({ secret: factor.secret }) });
      expect(result).toEqual({ error: "No se pudo completar la verificación. Intenta de nuevo." });
      const { rows } = await db.query(
        "SELECT count(*)::int AS n FROM public.audit_logs WHERE tenant_id = $1 AND action IN ('MFA_VERIFY', 'MFA_VERIFY_FAILED')",
        [other.id],
      );
      expect(rows[0].n).toBe(0);
    } finally {
      await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [other.id]);
    }
  });

  it("refuses the step token of an account whose membership ended after it was issued, and audits nothing", async () => {
    const other = await world.createTenant();
    request.cookies = new Map();
    await expect(signIn({ identifier: other.admin.email, password })).resolves.toEqual({});
    const claims = await getClaims();
    if (!claims) throw new Error("no session after signIn");
    // A step token has no tenant on the server (decision 17).
    expect(claims).toMatchObject({ mfaStep: true, tenantId: null });

    await db.query("UPDATE public.user_tenant_memberships SET is_active = false WHERE user_id = $1 AND tenant_id = $2", [
      other.admin.authId,
      other.id,
    ]);
    try {
      expect(await stepTenantRefused(claims)).toBe(true);
      const factor = factors.get(other.admin.email)!;
      const result = await verifyMfa({ factorId: factor.factorId, code: generateSync({ secret: factor.secret }) });
      expect(result).toEqual({ error: "No se pudo completar la verificación. Intenta de nuevo." });
      const { rows } = await db.query(
        "SELECT count(*)::int AS n FROM public.audit_logs WHERE tenant_id = $1 AND action IN ('MFA_VERIFY', 'MFA_VERIFY_FAILED')",
        [other.id],
      );
      expect(rows[0].n).toBe(0);
    } finally {
      await db.query("UPDATE public.user_tenant_memberships SET is_active = true WHERE user_id = $1 AND tenant_id = $2", [
        other.admin.authId,
        other.id,
      ]);
    }
  });

  it("does not look a token up that is not a step token: D21's lookup in the middleware already ran", async () => {
    await expect(signIn({ identifier: tenant.employee.email, password })).resolves.toEqual({});
    const claims = await getClaims();
    expect(claims).toMatchObject({ tenantId: tenant.id, mfaStep: false });
    expect(await stepTenantRefused(claims!)).toBe(false);
  });
});
