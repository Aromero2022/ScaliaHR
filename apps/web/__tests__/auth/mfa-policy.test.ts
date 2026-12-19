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
  passwordResetFromClaims,
  signInLanding,
  rbpAdminFromClaims,
  requiresAal2,
} from "@/lib/auth/mfa-policy";
import { DEFAULT_NEXT_PATH, safeNextPath } from "@/lib/auth/next-path";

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
    // D18 (PR 7c): «Tema» opens with admin.manage_theme alone, without admin_center.access; AAL2 all the same.
    expect(requiresAal2("/admin-center/theme", false)).toBe(true);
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

  // D69: what the page gets from searchParams.get("next"), already decoded once, and the raw forms.
  const hostile: Array<[string, string]> = [
    ["tab after the slash (the reported case, decoded by searchParams)", "/\t/evil.com"],
    ["tab after the slash, encoded", "/%09/evil.com"],
    ["tab before a backslash, decoded (the browser reads \\ as /)", "/\t\\evil.com"],
    ["newline, decoded", "/\n/evil.com"],
    ["newline, lower case", "/%0a/evil.com"],
    ["newline, upper case", "/%0A/evil.com"],
    ["carriage return, decoded", "/\r/evil.com"],
    ["carriage return, lower case", "/%0d/evil.com"],
    ["carriage return, upper case", "/%0D/evil.com"],
    ["space after the slash", "/ /evil.com"],
    ["space after the slash, encoded", "/%20/evil.com"],
    ["space first, encoded", "%20/evil.com"],
    ["tab first, encoded", "%09/evil.com"],
    ["NUL", "/\u0000/evil.com"],
    ["DEL", "/\u007f/evil.com"],
    ["three slashes", "///evil.com"],
    ["slash and an encoded slash, lower case", "/%2f/evil.com"],
    ["slash and an encoded slash, upper case", "/%2F/evil.com"],
    ["two encoded slashes", "%2F%2Fevil.com"],
    ["two encoded slashes, lower case", "%2f%2fevil.com"],
    ["a backslash", "\\evil.com"],
    ["two backslashes", "\\\\evil.com"],
    ["slash and an encoded backslash, lower case", "/%5cevil.com"],
    ["slash and an encoded backslash, upper case", "/%5Cevil.com"],
    ["double slash inside the path", "/dashboard//evil.com"],
    ["dot segments to a double slash", "/..//evil.com"],
    ["a dot segment", "/./dashboard"],
    ["an encoded dot segment", "/%2e%2e/dashboard"],
    ["javascript:", "javascript:alert(1)"],
    ["JavaScript: in mixed case", "JaVaScRiPt:alert(1)"],
    ["javascript: partly encoded", "%6Aavascript:alert(1)"],
    ["data:", "data:text/html,<script>alert(1)</script>"],
    ["http:", "http://evil.com"],
    ["HTTPS: in upper case", "HTTPS://evil.com"],
    ["a scheme without slashes", "https:evil.com"],
    ["double encoding of two slashes", "/%252F%252Fevil.com"],
    ["double encoding of the tab", "/%2509/evil.com"],
    ["double encoding of a backslash", "/%255Cevil.com"],
    ["a percent sign left after decoding once", "/dashboard%25"],
    ["malformed percent encoding", "/%E0%A4%A"],
    ["a lone percent sign", "/%"],
    ["fullwidth solidus (U+FF0F)", "/／evil.com"],
    ["fullwidth solidus, encoded", "/%EF%BC%8Fevil.com"],
    ["division slash (U+2215)", "/∕evil.com"],
    ["fraction slash (U+2044)", "/⁄evil.com"],
    ["fullwidth reverse solidus (U+FF3C)", "/＼evil.com"],
    ["small reverse solidus (U+FE68)", "/﹨evil.com"],
    ["two fullwidth solidi", "／／evil.com"],
    ["a non-ASCII letter", "/empleadós"],
    ["the MFA step with a hostile next of its own", "/mfa/verify?next=//evil.com"],
    ["the MFA step with a query", "/mfa/verify?x=1"],
    ["the MFA step with a trailing slash", "/mfa/verify/"],
    ["the MFA step, partly encoded", "/%6Dfa/verify"],
    ["the MFA enrollment below its path", "/mfa/enroll/x"],
    ["a backslash after the slash", "/\\/evil.com"],
    ["a caret, outside RFC 3986", "/dashboard^"],
    ["an empty query", "/dashboard?"],
    ["an empty string", ""],
    ["longer than 2048 characters", `/${"a".repeat(2048)}`],
  ];

  it.each(hostile)("falls back to /dashboard, without throwing: %s", (_, next) => {
    expect(safeNextPath(next)).toBe("/dashboard");
  });

  it("falls back to one default, /dashboard, for a missing value too", () => {
    expect(DEFAULT_NEXT_PATH).toBe("/dashboard");
    expect(safeNextPath(undefined)).toBe("/dashboard");
  });

  // D69, what it does not cover: the decode is the second one at the pages, so a destination that needs
  // encoding falls back, and an encoded "/" inside a segment comes back decoded, on the same origin.
  it("refuses a literal percent sign in the query, and decodes an encoded slash in a segment", () => {
    expect(safeNextPath("/employees?q=100%25")).toBe("/dashboard");
    expect(safeNextPath("/admin-center%2Fmanage-roles")).toBe("/admin-center/manage-roles");
  });

  it("keeps a same-origin path, with its query and hash, and decodes it once", () => {
    for (const next of [
      "/",
      "/dashboard",
      "/dashboard#x",
      "/password-change",
      "/profile/password",
      "/admin-center/picklists/COUNTRY",
      "/employees/123e4567-e89b-12d3-a456-426614174000",
      "/employees?person=123e4567-e89b-12d3-a456-426614174000",
      "/inbox?type=ec_change#pendientes",
      "/employees?q=ana&page=2",
      `/${"a".repeat(2047)}`,
    ]) {
      expect(safeNextPath(next)).toBe(next);
    }
    expect(safeNextPath("%2Fadmin-center%2Fmanage-roles")).toBe("/admin-center/manage-roles");
    // The decoded path is what comes back, the one that was checked.
    expect(safeNextPath("/%64ashboard")).toBe("/dashboard");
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

describe("the change that comes from a reset link (D68, PR 6d-2)", () => {
  it("counts only the boolean true of password_reset, and only with a required change", () => {
    expect(passwordResetFromClaims({ password_change_required: true, password_reset: true })).toBe(true);
    expect(passwordResetFromClaims({ password_change_required: true, password_reset: false })).toBe(false);
    expect(passwordResetFromClaims({ password_change_required: true, password_reset: "true" })).toBe(false);
    expect(passwordResetFromClaims({ password_change_required: true })).toBe(false);
    // Without the required change the claim alone asks for nothing.
    expect(passwordResetFromClaims({ password_reset: true })).toBe(false);
    expect(passwordResetFromClaims({ password_change_required: "true", password_reset: true })).toBe(false);
    expect(passwordResetFromClaims({ app_metadata: { password_change_required: true, password_reset: true } })).toBe(false);
    expect(passwordResetFromClaims(null)).toBe(false);
  });
});

describe("the first page of a sign-in (D68, PR 6e-3)", () => {
  const none = { currentLevel: "aal1", nextLevel: "aal1" };
  const factor = { currentLevel: "aal1", nextLevel: "aal2" };

  it("is the MFA step for a step token: enrolling without a verified factor, verifying with one", () => {
    expect(signInLanding(true, false, none)).toBe("/mfa/enroll");
    expect(signInLanding(true, true, none)).toBe("/mfa/enroll");
    expect(signInLanding(true, false, factor)).toBe("/mfa/verify");
    expect(signInLanding(true, true, factor)).toBe("/mfa/verify");
  });

  it("is the required change, after verifying a factor the account has, as the change's page asks", () => {
    expect(signInLanding(false, true, none)).toBe(PASSWORD_CHANGE_PATH);
    expect(signInLanding(false, true, factor)).toBe("/mfa/verify");
    expect(signInLanding(false, true, { currentLevel: "aal2", nextLevel: "aal2" })).toBe(PASSWORD_CHANGE_PATH);
  });

  it("is /dashboard otherwise, whatever the factors", () => {
    expect(signInLanding(false, false, none)).toBe("/dashboard");
    expect(signInLanding(false, false, factor)).toBe("/dashboard");
    expect(signInLanding(false, false, null)).toBe("/dashboard");
  });

  it("reads a level Auth did not give as no verified factor", () => {
    expect(signInLanding(true, false, null)).toBe("/mfa/enroll");
    expect(signInLanding(false, true, null)).toBe(PASSWORD_CHANGE_PATH);
  });
});
