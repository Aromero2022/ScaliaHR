import { describe, expect, it } from "vitest";
import { sourceFiles } from "./source-exports";

/**
 * D68 (Phase 11 PR 6b-2, item 4 and decisions 7 and 8): who in the app may
 * touch the state of an account's password, and how.
 *
 * - account_password_change_recorded() clears a required change: only the
 *   change of password calls it.
 * - account_require_password_change() marks one: only the check at sign-in.
 * - request_password_change_all() ships ready for PR 6b-3: nothing calls it yet.
 * - tenant_login_policy() is read in one module, and the policy leaves the
 *   server only as the pages' text: no Server Action file reads it.
 * - Every call that sets a password through Auth builds its rules with
 *   password-policy.ts.
 * - D68 (PR 6c): the two lookups of the sign-in by number are called from one
 *   module, which only the sign-in action imports, so no other path turns a
 *   number into an address.
 * - D68 (PR 6d-2): the lookup behind «Olvidé mi contraseña» lives in that same
 *   module, and only the change of password records a finished reset.
 * - D68 (PR 6e-1): HR's temporary password is prepared, recorded and abandoned
 *   only from its own module, and the change screen's notice only from the
 *   pages' helper.
 * - D68 (PR 6e-2): HR's reset link is requested and its status read only from
 *   its own module; the worker's steps and the database's checks are never
 *   called from the web.
 * - D68 (PR 6e-3): HR's reset of MFA runs only from its own module, the
 *   notice it leaves is taken only by the sign-in's, and the 24 h rule is
 *   never called from the web.
 */

const files = sourceFiles();
const callers = (pattern: RegExp) =>
  files
    .filter(({ source }) => pattern.test(source))
    .map(({ rel }) => rel)
    .sort();

describe("the paths that touch a password (D68, PR 6b-2)", () => {
  it("clears a required change only from the change of password", () => {
    expect(callers(/\baccount_password_change_recorded\b/)).toEqual(["lib/auth/password-change.ts"]);
  });

  it("marks a required change only from the check at sign-in", () => {
    expect(callers(/\baccount_require_password_change\b/)).toEqual(["lib/auth/sign-in-policy.ts"]);
  });

  it("asks everyone to change only from the administrator's screen (PR 6b-3)", () => {
    expect(callers(/\brequest_password_change_all\b/)).toEqual(["lib/auth/login-policy-admin.ts"]);
  });

  it("reads the tenant's policy in one module, imported by the change, the check at sign-in and the pages' helper", () => {
    expect(callers(/\btenant_login_policy\b/)).toEqual(["lib/auth/login-policy.ts"]);
    expect(callers(/from\s+["'](?:\.\/login-policy|@\/lib\/auth\/login-policy)["']/)).toEqual([
      "lib/auth/password-change-page.ts",
      "lib/auth/password-change.ts",
      "lib/auth/sign-in-policy.ts",
      // D68 (PR 6e-1): HR's temporary password meets the person's tenant's policy.
      "lib/auth/temporary-password-admin.ts",
    ]);
  });

  it("builds the rules of every password set through Auth with password-policy.ts", () => {
    const setters = callers(/\bauth\.(?:admin\.)?(?:updateUser|createUser|updateUserById)\(/);
    // D68 (PR 6e-1): auth-admin.ts sets HR's temporary password, the one call of the service_role key.
    expect(setters).toEqual(["lib/auth/auth-admin.ts", "lib/auth/password-change.ts"]);
    for (const rel of setters) {
      const source = files.find((file) => file.rel === rel)!.source;
      expect(source, rel).toMatch(/from\s+["'](?:\.\/password-policy|@\/lib\/auth\/password-policy)["']/);
      expect(source, rel).toMatch(/\bnewPasswordSchema\(/);
    }
  });
});

describe("the lookups of the sign-in by number (D68, PR 6c)", () => {
  it("are called from one module, and only the sign-in action imports it", () => {
    expect(callers(/\blogin_email_for\b/)).toEqual(["lib/auth/sign-in-identifier.ts"]);
    expect(callers(/\blogin_email_allowed\b/)).toEqual(["lib/auth/sign-in-identifier.ts"]);
    expect(callers(/from\s+["'](?:\.\/sign-in-identifier|@\/lib\/auth\/sign-in-identifier)["']/)).toEqual(["app/login/actions.ts"]);
  });
});

describe("the reset of a forgotten password (D68, PR 6d-2)", () => {
  it("looks up the account only from the sign-in's module", () => {
    expect(callers(/\bpassword_reset_target\b/)).toEqual(["lib/auth/sign-in-identifier.ts"]);
  });

  it("records a finished reset only from the change of password", () => {
    expect(callers(/\baccount_password_reset_completed\b/)).toEqual(["lib/auth/password-change.ts"]);
  });

  it("never reads the link or prepares a reset from the web", () => {
    expect(callers(/\bpassword_reset_(?:token|prepare|account)\s*\(/)).toEqual([]);
    expect(callers(/\bsend_email_hook\s*\(/)).toEqual([]);
  });
});

describe("HR's temporary password (D68, PR 6e-1)", () => {
  it("is prepared, recorded and abandoned only from its own module", () => {
    expect(callers(/\btemporary_password_(?:prepare|set|abandon)\b/)).toEqual(["lib/auth/temporary-password-admin.ts"]);
  });

  it("never calls the database's own checks or the Owners' addresses from the web", () => {
    expect(callers(/\btemporary_password_(?:check|owner_emails|exempt_keys)\b/)).toEqual([]);
  });

  it("tells the change screen about it only from the pages' helper", () => {
    expect(callers(/\baccount_temporary_password_notice\b/)).toEqual(["lib/auth/password-change-page.ts"]);
  });

  it("generates the password in one module, used only by the reset", () => {
    expect(callers(/from\s+["'](?:\.\/temporary-password|@\/lib\/auth\/temporary-password)["']/)).toEqual([
      "lib/auth/temporary-password-admin.ts",
    ]);
  });
});

describe("HR's reset link (D68, PR 6e-2)", () => {
  /** Like callers(), on the code alone: a comment may name a function to explain where it is called. */
  const codeCallers = (pattern: RegExp) =>
    files
      .filter(({ source }) => pattern.test(source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")))
      .map(({ rel }) => rel)
      .sort();

  it("is requested and its status read only from its own module", () => {
    expect(codeCallers(/\breset_link_request\b/)).toEqual(["lib/auth/reset-link-admin.ts"]);
    expect(codeCallers(/\breset_links_recent\b/)).toEqual(["lib/auth/reset-link-admin.ts"]);
  });

  it("never claims, prepares, reads the token of or closes a link from the web", () => {
    expect(callers(/\breset_link_(?:claim|prepare|token|finish|close|account)\b/)).toEqual([]);
    expect(callers(/\breset_access_check\b/)).toEqual([]);
  });
});

describe("HR's reset of MFA (D68, PR 6e-3)", () => {
  /** Like callers(), on the code alone: a comment may name a function to explain where it is called. */
  const codeCallers = (pattern: RegExp) =>
    files
      .filter(({ source }) => pattern.test(source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")))
      .map(({ rel }) => rel)
      .sort();

  it("removes the factors only from its own module", () => {
    expect(codeCallers(/\bmfa_factors_reset\b/)).toEqual(["lib/auth/mfa-reset-admin.ts"]);
  });

  it("takes the person's notice only at sign-in", () => {
    expect(codeCallers(/\baccount_mfa_reset_notice_take\b/)).toEqual(["lib/auth/sign-in-notice.ts"]);
  });

  it("never calls the 24 h rule from the web", () => {
    expect(callers(/\breset_window_conflict\b/)).toEqual([]);
  });
});
