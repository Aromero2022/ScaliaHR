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

  it("keeps as the destination only a path of this origin, the rest as /dashboard (D69)", async () => {
    session({ ...base, app_role: "owner" }, "aal1");
    for (const path of ["/%2F%2Fevil.test", "/%09/evil.test", "/%EF%BC%8Fevil.test", "/%5Cevil.test"]) {
      expect((await visit(path))?.searchParams.get("next"), path).toBe("/dashboard");
    }
    expect((await visit("/employees/123e4567-e89b-12d3-a456-426614174000"))?.searchParams.get("next")).toBe(
      "/employees/123e4567-e89b-12d3-a456-426614174000",
    );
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
    // D68 (item 4): a token that is not a step token keeps D21's order; an employee at AAL1 on an AAL2 path.
    session({ ...base, app_role: "employee", rbp_admin: false });
    tenantLookup.row = null;
    const res = await visitHost("other.localhost:3000", "/admin-center");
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

describe("middleware MFA step on any host (D68, item 4's amendment of D21, decision 17)", () => {
  async function visitHost(host: string, path: string, cookie?: string) {
    const headers = new Headers({ host });
    if (cookie) headers.set("cookie", cookie);
    return updateSession(new NextRequest(`http://${host}${path}`, { headers }));
  }

  // What the hook writes for an administrator at AAL1: no tenant_id, rbp_admin true.
  const adminStep = { sub: "u1", tenant_id: "", app_role: "employee", aal: "aal1", rbp_admin: true, mfa_all: false };

  it.each([
    ["a subdomain", "acme-corp.localhost:3000", undefined],
    ["a company code", "localhost:3000", "scalia_company=acme-corp"],
    ["the app host", "localhost:3000", undefined],
  ])("sends an administrator's step token on %s to the MFA step, without the tenant lookup", async (_where, host, cookie) => {
    session(adminStep, "aal2");
    tenantLookup.row = null;
    const res = await visitHost(host, "/dashboard", cookie);
    const to = new URL(res.headers.get("location") ?? "http://x/");
    expect(to.pathname).toBe("/mfa/verify");
    expect(to.searchParams.get("next")).toBe("/dashboard");
    expect(from).not.toHaveBeenCalled();
  });

  it.each(["/mfa/enroll", "/mfa/verify"])("lets the step token reach %s on a subdomain and with a company code", async (path) => {
    session(adminStep, "aal1");
    tenantLookup.row = null;
    expect((await visitHost("acme-corp.localhost:3000", path)).status).toBe(200);
    expect((await visitHost("localhost:3000", path, "scalia_company=acme-corp")).status).toBe(200);
    expect(from).not.toHaveBeenCalled();
  });

  it("gives an unknown slug the same answer as a known one, without asking whether either exists", async () => {
    session(adminStep, "aal1");
    tenantLookup.row = null;
    const unknown = await visitHost("no-such-company.localhost:3000", "/employees");
    tenantLookup.row = { id: "t1", suspended_at: null };
    const known = await visitHost("acme-corp.localhost:3000", "/employees");
    expect(unknown.status).toBe(known.status);
    expect(unknown.headers.get("location")).toBe(known.headers.get("location")?.replace("acme-corp", "no-such-company"));
    // Both are the step, and no tenant was looked up: the answer cannot tell a slug that exists.
    const to = new URL(unknown.headers.get("location") ?? "http://x/");
    expect(to.pathname).toMatch(/^\/mfa\/(enroll|verify)$/);
    expect(to.searchParams.get("next")).toBe("/employees");
    expect(from).not.toHaveBeenCalled();
  });

  it("sends an employee's AAL1 token to the step when the tenant requires MFA of everyone (mfa_all)", async () => {
    session({ ...base, tenant_id: "", mfa_all: true, rbp_admin: false }, "aal1");
    const to = new URL((await visitHost("acme-corp.localhost:3000", "/dashboard")).headers.get("location") ?? "http://x/");
    expect(to.pathname).toBe("/mfa/enroll");
    expect(from).not.toHaveBeenCalled();
  });

  it("keeps D21's lookup for the same person once at AAL2", async () => {
    session({ ...base, aal: "aal2", mfa_all: true, rbp_admin: true }, "aal2");
    const res = await visitHost("acme-corp.localhost:3000", "/dashboard");
    expect(res.status).toBe(200);
    expect(tenantLookup.eq).toHaveBeenCalledWith("slug", "acme-corp");

    tenantLookup.row = { id: "t1", suspended_at: "2026-12-12T00:00:00Z" };
    expect((await visitHost("acme-corp.localhost:3000", "/dashboard")).status).toBe(404);
  });

  it("asks nothing more of a token whose mfa_all is not the boolean true", async () => {
    session({ ...base, mfa_all: "true", rbp_admin: false }, "aal1");
    expect((await visitHost("acme-corp.localhost:3000", "/dashboard")).status).toBe(200);
  });
});

describe("middleware: the required change of password (D68, PR 6b-2, item 4)", () => {
  async function visitHost(host: string, path: string) {
    return updateSession(new NextRequest(`http://${host}${path}`, { headers: new Headers({ host }) }));
  }

  // What the hook writes while a change is pending: no tenant_id, password_change_required true.
  const pending = { ...base, tenant_id: "", password_change_required: true };

  it.each(["/dashboard", "/employees/e1?tab=job", "/profile/password", "/admin-center", "/api/colleagues"])(
    "sends %s to the change, without the tenant lookup and without the query",
    async (path) => {
      session(pending, "aal1");
      const to = new URL((await visitHost("acme-corp.localhost:3000", path)).headers.get("location") ?? "http://x/");
      expect(to.pathname).toBe("/password-change");
      expect(to.search).toBe("");
      expect(from).not.toHaveBeenCalled();
    },
  );

  it.each(["/password-change", "/mfa/verify", "/mfa/enroll", "/login"])("lets the token reach %s", async (path) => {
    session(pending, "aal1");
    expect((await visitHost("acme-corp.localhost:3000", path)).status).toBe(200);
    expect(from).not.toHaveBeenCalled();
  });

  it("sends a step token to the MFA step first, back to the change after it", async () => {
    session({ ...pending, rbp_admin: true }, "aal2");
    const to = new URL((await visitHost("acme-corp.localhost:3000", "/password-change")).headers.get("location") ?? "http://x/");
    expect(to.pathname).toBe("/mfa/verify");
    expect(to.searchParams.get("next")).toBe("/password-change");
  });

  it("keeps the redirect at AAL2 too", async () => {
    session({ ...pending, aal: "aal2" }, "aal2");
    expect(new URL((await visitHost("acme-corp.localhost:3000", "/dashboard")).headers.get("location") ?? "http://x/").pathname).toBe(
      "/password-change",
    );
  });

  it("asks nothing of a token whose password_change_required is not the boolean true: D21's lookup runs", async () => {
    session({ ...base, password_change_required: "true" }, "aal1");
    expect((await visitHost("acme-corp.localhost:3000", "/dashboard")).status).toBe(200);
    expect(tenantLookup.eq).toHaveBeenCalledWith("slug", "acme-corp");
  });
});
