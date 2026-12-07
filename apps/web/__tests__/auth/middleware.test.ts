import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const auth = {
  getUser: vi.fn(),
  getClaims: vi.fn(),
  mfa: { getAuthenticatorAssuranceLevel: vi.fn() },
};

// The tenant lookup of D21: own tenant, active, unless a test says otherwise.
const tenantLookup = { row: { id: "t1", suspended_at: null } as unknown, eq: vi.fn() };
const from = vi.fn(() => ({
  select: () => ({
    eq: (column: string, value: string) => {
      tenantLookup.eq(column, value);
      return { maybeSingle: async () => ({ data: tenantLookup.row, error: null }) };
    },
  }),
}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn(() => ({ auth, from })),
}));

import { updateSession } from "@/lib/supabase/middleware";

function session(claims: Record<string, unknown> | null, nextLevel: "aal1" | "aal2" = "aal1") {
  auth.getUser.mockResolvedValue({
    data: { user: claims ? { id: claims.sub } : null },
    error: claims ? null : { message: "not authenticated" },
  });
  auth.getClaims.mockResolvedValue({ data: claims && { claims }, error: null });
  auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({
    data: { currentLevel: claims?.aal ?? null, nextLevel },
    error: null,
  });
}

async function visit(path: string) {
  const res = await updateSession(new NextRequest(`http://localhost:3000${path}`));
  const location = res.headers.get("location");
  return location ? new URL(location) : null;
}

const base = { sub: "u1", tenant_id: "t1", app_role: "employee", aal: "aal1" };

beforeEach(() => {
  vi.clearAllMocks();
  tenantLookup.row = { id: "t1", suspended_at: null };
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://localhost:54321");
});

describe("middleware MFA policy", () => {
  it("redirects to /login without a session", async () => {
    session(null);
    expect((await visit("/dashboard"))?.pathname).toBe("/login");
  });

  it("lets public paths through without a session", async () => {
    session(null);
    expect(await visit("/login")).toBeNull();
  });

  it("sends an owner at aal1 without factor to enroll, keeping the destination", async () => {
    session({ ...base, app_role: "owner" }, "aal1");
    const to = await visit("/dashboard");
    expect(to?.pathname).toBe("/mfa/enroll");
    expect(to?.searchParams.get("next")).toBe("/dashboard");
  });

  it("sends an hr_admin at aal1 with a verified factor to verify", async () => {
    session({ ...base, app_role: "hr_admin" }, "aal2");
    expect((await visit("/employees"))?.pathname).toBe("/mfa/verify");
  });

  it("lets an owner at aal2 through", async () => {
    session({ ...base, app_role: "owner", aal: "aal2" }, "aal2");
    expect(await visit("/dashboard")).toBeNull();
  });

  it("reads app_role from the claim, not from app_metadata", async () => {
    session({ ...base, app_role: "employee", app_metadata: { app_role: "owner" } });
    expect(await visit("/dashboard")).toBeNull();

    session({ ...base, app_role: "owner", app_metadata: { app_role: "employee" } });
    expect((await visit("/dashboard"))?.pathname).toBe("/mfa/enroll");
  });

  it("asks aal2 everywhere of whoever holds an administrator permission, by rbp_admin (D63, G4)", async () => {
    session({ ...base, app_role: "employee", rbp_admin: true });
    expect((await visit("/dashboard"))?.pathname).toBe("/mfa/enroll");
  });

  it("lets an owner without an administrator permission reach /dashboard at aal1 (D63, G4)", async () => {
    session({ ...base, app_role: "owner", rbp_admin: false });
    expect(await visit("/dashboard")).toBeNull();
  });

  it("lets an hr_admin without an administrator permission reach /dashboard at aal1 (D63, G4)", async () => {
    session({ ...base, app_role: "hr_admin", rbp_admin: false });
    expect(await visit("/dashboard")).toBeNull();
  });

  it("requires aal2 on /admin-center for any role", async () => {
    session({ ...base, app_role: "employee" }, "aal2");
    const to = await visit("/admin-center/manage-roles");
    expect(to?.pathname).toBe("/mfa/verify");
    expect(to?.searchParams.get("next")).toBe("/admin-center/manage-roles");
  });

  it("does not loop on the MFA pages", async () => {
    session({ ...base, app_role: "owner" });
    expect(await visit("/mfa/enroll")).toBeNull();
    expect(await visit("/mfa/verify")).toBeNull();
  });

  it("validates and refreshes the session with getClaims(), with no call to Auth's getUser() (D34)", async () => {
    session({ ...base, app_role: "owner" });
    await visit("/dashboard");
    expect(auth.getClaims).toHaveBeenCalledTimes(1);
    expect(auth.getUser).not.toHaveBeenCalled();
  });

  it("redirects to login when getClaims finds no valid session", async () => {
    session(null);
    expect((await visit("/dashboard"))?.pathname).toBe("/login");
  });
});

describe("middleware tenant check (D21)", () => {
  async function visitHost(host: string, path: string, cookie?: string) {
    const headers = new Headers({ host });
    if (cookie) headers.set("cookie", cookie);
    return updateSession(new NextRequest(`http://${host}${path}`, { headers }));
  }

  it("looks the subdomain's tenant up by slug and lets its own members through", async () => {
    session(base);
    const res = await visitHost("acme-corp.localhost:3000", "/dashboard");
    expect(res.status).toBe(200);
    expect(tenantLookup.eq).toHaveBeenCalledWith("slug", "acme-corp");
  });

  it("answers 404 before any MFA redirect when the tenant is refused", async () => {
    session({ ...base, app_role: "owner" });
    tenantLookup.row = null;
    const res = await visitHost("other.localhost:3000", "/dashboard");
    expect(res.status).toBe(404);
    expect(res.headers.get("location")).toBeNull();
    expect(auth.mfa.getAuthenticatorAssuranceLevel).not.toHaveBeenCalled();
  });

  it("uses the company code cookie on the app host", async () => {
    session(base);
    await visitHost("localhost:3000", "/dashboard", "scalia_company=acme-corp");
    expect(tenantLookup.eq).toHaveBeenCalledWith("slug", "acme-corp");
  });

  it("checks the token's own tenant when nothing is requested, and refuses it while suspended", async () => {
    session(base);
    tenantLookup.row = { id: "t1", suspended_at: "2026-11-04T00:00:00Z" };
    const res = await visitHost("localhost:3000", "/dashboard");
    expect(tenantLookup.eq).toHaveBeenCalledWith("id", "t1");
    expect(res.status).toBe(404);
  });

  it("keeps public paths reachable on any host, without a lookup", async () => {
    session(base);
    tenantLookup.row = null;
    const res = await visitHost("unknown.localhost:3000", "/login");
    expect(res.status).toBe(200);
    expect(from).not.toHaveBeenCalled();
  });

  it("looks the tenant up in every request: a suspension refuses the very next one (D64, PR 3c)", async () => {
    session(base);
    expect((await visitHost("acme-corp.localhost:3000", "/dashboard")).status).toBe(200);
    expect((await visitHost("acme-corp.localhost:3000", "/employees")).status).toBe(200);
    expect(tenantLookup.eq).toHaveBeenCalledTimes(2);

    // Suspended between two requests: nothing remembered the earlier answer.
    tenantLookup.row = { id: "t1", suspended_at: "2026-12-07T00:00:00Z" };
    expect((await visitHost("acme-corp.localhost:3000", "/employees")).status).toBe(404);
    // And back, at once.
    tenantLookup.row = { id: "t1", suspended_at: null };
    expect((await visitHost("acme-corp.localhost:3000", "/employees")).status).toBe(200);
    expect(tenantLookup.eq).toHaveBeenCalledTimes(4);
  });
});
