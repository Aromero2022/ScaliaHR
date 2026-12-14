import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionClaims } from "@/lib/supabase/claims";

// Hoisted: password-change-page.ts imports next/navigation statically.
const { aal, redirect } = vi.hoisted(() => ({
  aal: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error(`REDIRECT ${to}`);
  }),
}));
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn(async () => ({ auth: { mfa: { getAuthenticatorAssuranceLevel: aal } } })),
}));
vi.mock("@/lib/auth/login-policy", () => ({ sessionPasswordPolicy: vi.fn() }));

vi.mock("next/navigation", () => ({ redirect }));

import { requireMfaStepForPasswordChange } from "@/lib/auth/password-change-page";

const base = { userId: "u1", email: "ana@example.test", appRole: "hr_admin", expiresAt: 0 };
const stepToken: SessionClaims = { ...base, mfaStep: true, passwordChange: true, aal: "aal1", tenantId: null };
const aal1WithFactor: SessionClaims = { ...base, mfaStep: false, passwordChange: false, aal: "aal1", tenantId: "t1" };

beforeEach(() => {
  vi.clearAllMocks();
  aal.mockResolvedValue({ data: { currentLevel: "aal1", nextLevel: "aal2" }, error: null });
});

describe("requireMfaStepForPasswordChange", () => {
  it("sends a step token to the MFA step and back to the page after it", async () => {
    await expect(requireMfaStepForPasswordChange(stepToken, "/password-change")).rejects.toThrow(
      /^REDIRECT \/mfa\/verify\?next=%2Fpassword-change$/,
    );
  });

  it("sends a session below AAL2 with a factor to verify it, back to the page", async () => {
    await expect(requireMfaStepForPasswordChange(aal1WithFactor, "/profile/password")).rejects.toThrow(
      /^REDIRECT \/mfa\/verify\?next=%2Fprofile%2Fpassword$/,
    );
  });

  it("builds the way back only to a path of this origin, the rest as /dashboard (D69)", async () => {
    await expect(requireMfaStepForPasswordChange(stepToken, "//evil.test")).rejects.toThrow(/^REDIRECT \/mfa\/verify\?next=%2Fdashboard$/);
    await expect(requireMfaStepForPasswordChange(aal1WithFactor, "/\t/evil.test")).rejects.toThrow(
      /^REDIRECT \/mfa\/verify\?next=%2Fdashboard$/,
    );
  });

  it("lets a session at AAL2 through", async () => {
    await expect(requireMfaStepForPasswordChange({ ...aal1WithFactor, aal: "aal2" }, "/profile/password")).resolves.toBeUndefined();
    expect(redirect).not.toHaveBeenCalled();
  });
});
