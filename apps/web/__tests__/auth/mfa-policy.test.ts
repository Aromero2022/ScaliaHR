import { describe, expect, it } from "vitest";
import {
  aalFromClaims,
  appRoleFromClaims,
  PASSWORD_CHANGE_PATH,
  isMfaStepToken,
  isPasswordChangeStepPath,
  mfaAllFromClaims,
  mfaRequiredFromClaims,
  mfaStepFor,
  passwordChangeRequiredFromClaims,
  rbpAdminFromClaims,
  requiresAal2,
  safeNextPath,
} from "@/lib/auth/mfa-policy";

describe("appRoleFromClaims", () => {
  it("reads app_role from the claim root", () => {
    expect(appRoleFromClaims({ app_role: "owner" })).toBe("owner");
  });

  it("ignores app_role inside app_metadata", () => {
    expect(appRoleFromClaims({ app_metadata: { app_role: "owner" } })).toBeNull();
  });

  it("returns null for missing, empty or non-string values", () => {
    expect(appRoleFromClaims(null)).toBeNull();
    expect(appRoleFromClaims({ app_role: "" })).toBeNull();
    expect(appRoleFromClaims({ app_role: ["owner"] })).toBeNull();
  });
});

describe("aalFromClaims", () => {
  it("is aal2 only when the token says so", () => {
    expect(aalFromClaims({ aal: "aal2" })).toBe("aal2");
    expect(aalFromClaims({ aal: "aal1" })).toBe("aal1");
    expect(aalFromClaims({})).toBe("aal1");
    expect(aalFromClaims(null)).toBe("aal1");
  });
});

describe("rbpAdminFromClaims (D63, G4)", () => {
  it("reads rbp_admin from the claim root, whatever the app_role", () => {
    expect(rbpAdminFromClaims({ rbp_admin: true, app_role: "employee" })).toBe(true);
    expect(rbpAdminFromClaims({ rbp_admin: false, app_role: "owner" })).toBe(false);
  });

  it("falls back to app_role owner or hr_admin only when the token has no rbp_admin", () => {
    expect(rbpAdminFromClaims({ app_role: "owner" })).toBe(true);
    expect(rbpAdminFromClaims({ app_role: "hr_admin" })).toBe(true);
    expect(rbpAdminFromClaims({ app_role: "employee" })).toBe(false);
    expect(rbpAdminFromClaims(null)).toBe(false);
  });

  it("ignores a non-boolean rbp_admin and one inside app_metadata", () => {
    expect(rbpAdminFromClaims({ rbp_admin: "true", app_role: "employee" })).toBe(false);
    expect(rbpAdminFromClaims({ app_metadata: { rbp_admin: true }, app_role: "employee" })).toBe(false);
  });
});

describe("requiresAal2", () => {
  it("applies to holders of an administrator permission on every protected path", () => {
    expect(requiresAal2("/dashboard", true)).toBe(true);
    expect(requiresAal2("/employees/123", true)).toBe(true);
  });

  it("does not apply to anyone else outside AAL2 paths", () => {
    expect(requiresAal2("/dashboard", false)).toBe(false);
  });

  it("applies to everyone on /admin-center and its subpaths", () => {
    expect(requiresAal2("/admin-center", false)).toBe(true);
    expect(requiresAal2("/admin-center/manage-roles", false)).toBe(true);
    expect(requiresAal2("/admin-centerx", false)).toBe(false);
  });

  it("never applies on the MFA pages themselves", () => {
    expect(requiresAal2("/mfa/enroll", true)).toBe(false);
    expect(requiresAal2("/mfa/verify", true)).toBe(false);
  });
});

describe("mfaStepFor", () => {
  it("verifies when a factor is enrolled and enrolls otherwise", () => {
    expect(mfaStepFor("aal2")).toBe("/mfa/verify");
    expect(mfaStepFor("aal1")).toBe("/mfa/enroll");
    expect(mfaStepFor(undefined)).toBe("/mfa/enroll");
  });
});

describe("safeNextPath", () => {
  it("keeps same-origin paths", () => {
    expect(safeNextPath("/admin-center/manage-roles")).toBe("/admin-center/manage-roles");
  });

  it("rejects external, protocol-relative and MFA destinations", () => {
    for (const next of ["https://evil.test", "//evil.test", "/\\evil.test", "evil", "/mfa/verify", null]) {
      expect(safeNextPath(next)).toBe("/dashboard");
    }
  });
});

describe("mfa_all and the step token (D68, items 4 and 5, decision 17)", () => {
  it("reads mfa_all only as the boolean true at the claim root", () => {
    expect(mfaAllFromClaims({ mfa_all: true })).toBe(true);
    expect(mfaAllFromClaims({ mfa_all: false })).toBe(false);
    expect(mfaAllFromClaims({ mfa_all: "true" })).toBe(false);
    expect(mfaAllFromClaims({ app_metadata: { mfa_all: true } })).toBe(false);
    expect(mfaAllFromClaims(null)).toBe(false);
  });

  it("requires AAL2 everywhere of an administrator or under MFA for everyone", () => {
    expect(mfaRequiredFromClaims({ rbp_admin: true, mfa_all: false })).toBe(true);
    expect(mfaRequiredFromClaims({ rbp_admin: false, mfa_all: true })).toBe(true);
    expect(mfaRequiredFromClaims({ rbp_admin: false, mfa_all: false })).toBe(false);
  });

  it("calls a step token only one below AAL2 whose person AAL2 is required of everywhere", () => {
    expect(isMfaStepToken({ aal: "aal1", rbp_admin: true })).toBe(true);
    expect(isMfaStepToken({ aal: "aal1", rbp_admin: false, mfa_all: true })).toBe(true);
    expect(isMfaStepToken({ rbp_admin: false, mfa_all: true })).toBe(true);
    expect(isMfaStepToken({ aal: "aal2", rbp_admin: true, mfa_all: true })).toBe(false);
    expect(isMfaStepToken({ aal: "aal1", rbp_admin: false, mfa_all: false })).toBe(false);
    expect(isMfaStepToken(null)).toBe(false);
  });
});

describe("the required change of password (D68, PR 6b-2)", () => {
  it("counts only the boolean true of password_change_required", () => {
    expect(passwordChangeRequiredFromClaims({ password_change_required: true })).toBe(true);
    expect(passwordChangeRequiredFromClaims({ password_change_required: false })).toBe(false);
    expect(passwordChangeRequiredFromClaims({ password_change_required: "true" })).toBe(false);
    expect(passwordChangeRequiredFromClaims({ app_metadata: { password_change_required: true } })).toBe(false);
    expect(passwordChangeRequiredFromClaims({})).toBe(false);
    expect(passwordChangeRequiredFromClaims(null)).toBe(false);
  });

  it("lets such a token reach only the change itself and the MFA step", () => {
    expect(PASSWORD_CHANGE_PATH).toBe("/password-change");
    expect(isPasswordChangeStepPath("/password-change")).toBe(true);
    expect(isPasswordChangeStepPath("/mfa/verify")).toBe(true);
    expect(isPasswordChangeStepPath("/mfa/enroll")).toBe(true);
    expect(isPasswordChangeStepPath("/profile/password")).toBe(false);
    expect(isPasswordChangeStepPath("/password-changes")).toBe(false);
    expect(isPasswordChangeStepPath("/dashboard")).toBe(false);
  });

  it("comes back to the change after the MFA step", () => {
    expect(safeNextPath(PASSWORD_CHANGE_PATH)).toBe("/password-change");
  });
});
