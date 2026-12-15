import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = {
  getClaims: vi.fn(),
  mfa: { getAuthenticatorAssuranceLevel: vi.fn() },
};

vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ auth })),
}));

const redirect = vi.fn((to: string) => {
  throw new Error(`REDIRECT ${to}`);
});
vi.mock("next/navigation", () => ({ redirect }));

import { getClaims, requireAal2 } from "@/lib/supabase/claims";

function token(claims: Record<string, unknown> | null, nextLevel = "aal1") {
  auth.getClaims.mockResolvedValue({ data: claims && { claims }, error: null });
  auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ data: { nextLevel }, error: null });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("getClaims", () => {
  it("maps root claims written by the access token hook", async () => {
    token({ sub: "u1", email: "a@b.test", tenant_id: "t1", app_role: "hr_admin", aal: "aal2" });
    expect(await getClaims()).toEqual({
      userId: "u1",
      email: "a@b.test",
      tenantId: "t1",
      appRole: "hr_admin",
      aal: "aal2",
      mfaStep: false,
      passwordChange: false,
    });
  });

  it("withholds the tenant while a change of password is required (D68, PR 6b-2)", async () => {
    // Only the boolean true counts, and the server takes no tenant from such a token at either level.
    token({ sub: "u1", tenant_id: "t1", app_role: "employee", aal: "aal1", password_change_required: true });
    expect(await getClaims()).toMatchObject({ tenantId: null, aal: "aal1", mfaStep: false, passwordChange: true });
    token({ sub: "u1", tenant_id: "t1", app_role: "employee", aal: "aal2", password_change_required: true });
    expect(await getClaims()).toMatchObject({ tenantId: null, aal: "aal2", mfaStep: false, passwordChange: true });
    token({ sub: "u1", tenant_id: "t1", app_role: "employee", aal: "aal1", password_change_required: "true" });
    expect(await getClaims()).toMatchObject({ tenantId: "t1", passwordChange: false });
    // A step token keeps being one: the MFA step comes first, and it says the change is pending.
    token({ sub: "u1", tenant_id: "", app_role: "owner", aal: "aal1", rbp_admin: true, password_change_required: true });
    expect(await getClaims()).toMatchObject({ tenantId: null, mfaStep: true, passwordChange: true });
  });

  it("says when the required change comes from a reset link, and carries the session id (D68, PR 6d-2)", async () => {
    token({ sub: "u1", tenant_id: "t1", app_role: "employee", aal: "aal1", password_change_required: true, password_reset: true, session_id: "s1" });
    expect(await getClaims()).toMatchObject({ tenantId: null, mfaStep: false, passwordChange: true, passwordReset: true, sessionId: "s1" });
    // Only the boolean true counts.
    token({ sub: "u1", tenant_id: "t1", app_role: "employee", aal: "aal1", password_change_required: true, password_reset: "true" });
    expect(await getClaims()).toMatchObject({ passwordChange: true, passwordReset: false });
    // Without the required change the claim is ignored: the tenant is kept and nothing says reset.
    token({ sub: "u1", tenant_id: "t1", app_role: "employee", aal: "aal1", password_reset: true, session_id: "s1" });
    const plain = await getClaims();
    expect(plain).toMatchObject({ tenantId: "t1", passwordChange: false, sessionId: "s1" });
    expect(plain).not.toHaveProperty("passwordReset");
    // A step token stays one, and says nothing of a reset.
    token({ sub: "u1", tenant_id: "", app_role: "owner", aal: "aal1", rbp_admin: true, password_change_required: true, password_reset: true });
    const step = await getClaims();
    expect(step).toMatchObject({ mfaStep: true, passwordChange: true });
    expect(step).not.toHaveProperty("passwordReset");
    // No session id unless the token carries a non-empty string.
    for (const session_id of [undefined, "", 7]) {
      token({ sub: "u1", tenant_id: "t1", app_role: "employee", aal: "aal1", session_id });
      expect(await getClaims()).not.toHaveProperty("sessionId");
    }
  });

  it("marks a step token: below AAL2, of an administrator or under MFA for everyone (D68, decision 17)", async () => {
    token({ sub: "u1", tenant_id: "", app_role: "employee", aal: "aal1", rbp_admin: true, mfa_all: false });
    expect(await getClaims()).toMatchObject({ tenantId: null, aal: "aal1", mfaStep: true });
    token({ sub: "u1", tenant_id: "", app_role: "employee", aal: "aal1", rbp_admin: false, mfa_all: true });
    expect(await getClaims()).toMatchObject({ tenantId: null, mfaStep: true });
    // A step token issued before the hook withheld the tenant: the server takes no tenant from it either.
    token({ sub: "u1", tenant_id: "t1", app_role: "owner", aal: "aal1", rbp_admin: true });
    expect(await getClaims()).toMatchObject({ tenantId: null, mfaStep: true });
    token({ sub: "u1", tenant_id: "t1", app_role: "employee", aal: "aal2", rbp_admin: true, mfa_all: true });
    expect(await getClaims()).toMatchObject({ tenantId: "t1", mfaStep: false });
  });

  it("does not read tenant or role from app_metadata", async () => {
    token({ sub: "u1", aal: "aal1", app_metadata: { tenant_id: "t1", app_role: "owner" } });
    expect(await getClaims()).toMatchObject({ tenantId: null, appRole: null, aal: "aal1" });
  });

  it("returns null without a verified token", async () => {
    token(null);
    expect(await getClaims()).toBeNull();
  });
});

describe("requireAal2", () => {
  it("returns the claims at aal2", async () => {
    token({ sub: "u1", app_role: "owner", aal: "aal2" });
    await expect(requireAal2("/admin-center")).resolves.toMatchObject({ userId: "u1" });
    expect(redirect).not.toHaveBeenCalled();
  });

  it("redirects an aal1 session with a factor to verify", async () => {
    token({ sub: "u1", app_role: "employee", aal: "aal1" }, "aal2");
    await expect(requireAal2("/admin-center")).rejects.toThrow("REDIRECT /mfa/verify?next=%2Fadmin-center");
  });

  it("redirects an aal1 session without a factor to enroll", async () => {
    token({ sub: "u1", app_role: "employee", aal: "aal1" }, "aal1");
    await expect(requireAal2("/admin-center/manage-roles")).rejects.toThrow(
      "REDIRECT /mfa/enroll?next=%2Fadmin-center%2Fmanage-roles",
    );
  });

  it("redirects to /login without a session", async () => {
    token(null);
    await expect(requireAal2("/admin-center")).rejects.toThrow("REDIRECT /login");
  });

  it("sends a destination that is not a path of this origin as /dashboard (D69)", async () => {
    token({ sub: "u1", app_role: "employee", aal: "aal1" }, "aal2");
    await expect(requireAal2("//evil.test")).rejects.toThrow(/^REDIRECT \/mfa\/verify\?next=%2Fdashboard$/);
  });
});
