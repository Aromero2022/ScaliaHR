import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D68 (Phase 11 PR 6b-2, item 4): what changeOwnPassword answers once Auth has
 * taken the new password. From there nothing is undone or thrown: a change
 * not recorded (account_password_change_recorded() answered false, or the
 * transaction failed) says so, and a session that could not be renewed ends
 * here and the answer asks for a new sign-in, with or without the record. The
 * paths that work end to end are tested against the local stack in
 * integration/password-change-action.test.ts.
 */

const auth = {
  updateUser: vi.fn(),
  signOut: vi.fn(),
  refreshSession: vi.fn(),
  mfa: { getAuthenticatorAssuranceLevel: vi.fn() },
};
const recorded = vi.fn();
const reportError = vi.fn();

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => ({ auth })) }));
vi.mock("@/lib/auth/login-policy", () => ({ sessionPasswordPolicy: vi.fn(async () => null) }));
vi.mock("@/lib/auth/session-tenant", () => ({
  sessionAccount: vi.fn(async () => ({ tenantId: "t1", userId: "u1", suspended: false })),
  inAccountScope: vi.fn(async (_claims: unknown, _account: unknown, run: (tx: unknown) => Promise<unknown>) =>
    run({ $queryRaw: (sql: TemplateStringsArray) => (sql.join("").includes("account_password_change_recorded") ? recorded() : [{ id: "a1" }]) }),
  ),
}));
vi.mock("@/lib/rbp/session-write", () => ({ auditContext: vi.fn(async () => ({ ip: null, userAgent: null })) }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: vi.fn(async () => ({ requestId: "req-1" })) }));
vi.mock("@/lib/log/report", () => ({ reportError: (...args: unknown[]) => reportError(...args) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: vi.fn(async (_event: string, _error: unknown, message: string) => `${message} (req-1)`) }));

import { changeOwnPassword } from "@/lib/auth/password-change";
import { messages } from "@/lib/i18n/es-MX";
import type { SessionClaims } from "@/lib/supabase/claims";

const t = messages.passwordChange;
const claims = { userId: "auth-1", tenantId: "t1", aal: "aal2", mfaStep: false, passwordChange: false } as SessionClaims;
const input = { currentPassword: "Actual-12", newPassword: "Nueva-123", confirmPassword: "Nueva-123" };
const events = () => reportError.mock.calls.map(([event]) => event);

beforeEach(() => {
  vi.clearAllMocks();
  auth.updateUser.mockResolvedValue({ error: null });
  auth.signOut.mockResolvedValue({ error: null });
  auth.refreshSession.mockResolvedValue({ error: null });
  recorded.mockResolvedValue([{ recorded: true }]);
});

describe("changeOwnPassword, after Auth took the new password", () => {
  it("answers success and keeps the session when the change is recorded and the session renewed", async () => {
    await expect(changeOwnPassword(claims, input)).resolves.toEqual({ ok: true, signInAgain: false });
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "others" });
  });

  it("says the change was not recorded when the contract answers false, and keeps the session", async () => {
    recorded.mockResolvedValue([{ recorded: false }]);
    await expect(changeOwnPassword(claims, input)).resolves.toEqual({ ok: false, error: `${t.notRecorded} (req-1)` });
    expect(auth.signOut).not.toHaveBeenCalledWith({ scope: "local" });
  });

  it("ends the session and asks for a new sign-in when it cannot be renewed, reporting both", async () => {
    auth.refreshSession.mockResolvedValue({ error: new Error("refresh failed") });
    auth.signOut.mockImplementation(async ({ scope }: { scope: string }) => ({ error: scope === "local" ? new Error("local failed") : null }));
    await expect(changeOwnPassword(claims, input)).resolves.toEqual({ ok: true, signInAgain: true });
    expect(auth.signOut).toHaveBeenLastCalledWith({ scope: "local" });
    expect(events()).toEqual(["auth.password_change_refresh", "auth.password_change_sign_out_local"]);
  });

  it("asks for a new sign-in with the not-recorded message when neither the record nor the renewal worked", async () => {
    recorded.mockRejectedValue(new Error("db down"));
    auth.refreshSession.mockRejectedValue(new Error("network"));
    await expect(changeOwnPassword(claims, input)).resolves.toEqual({ ok: false, error: `${t.notRecorded} (req-1)`, signInAgain: true });
  });

  it("never throws when ending the other sessions fails: it reports it and records the change", async () => {
    auth.signOut.mockRejectedValue(new Error("network"));
    await expect(changeOwnPassword(claims, input)).resolves.toEqual({ ok: true, signInAgain: false });
    expect(events()).toEqual(["auth.password_change_sign_out_others"]);
    expect(recorded).toHaveBeenCalledTimes(1);
  });
});
