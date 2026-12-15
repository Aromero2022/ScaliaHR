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
const completed = vi.fn();
const reportError = vi.fn();
const notifyOwners = vi.fn();

vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => ({ auth })) }));
vi.mock("@/lib/auth/login-policy", () => ({ sessionPasswordPolicy: vi.fn(async () => null) }));
vi.mock("@/lib/auth/session-tenant", () => ({
  sessionAccount: vi.fn(async () => ({ tenantId: "t1", userId: "u1", suspended: false })),
  inAccountScope: vi.fn(async (_claims: unknown, _account: unknown, run: (tx: unknown) => Promise<unknown>) =>
    run({
      $queryRaw: (sql: TemplateStringsArray, ...values: unknown[]) => {
        const text = sql.join("");
        if (text.includes("account_password_reset_completed")) return completed(...values);
        return text.includes("account_password_change_recorded") ? recorded() : [{ id: "a1" }];
      },
    }),
  ),
}));
vi.mock("@/lib/auth/temporary-password-admin", () => ({ notifyOwnersOfReset: (...args: unknown[]) => notifyOwners(...args) }));
vi.mock("@/lib/rbp/session-write", () => ({ auditContext: vi.fn(async () => ({ ip: null, userAgent: null })) }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: vi.fn(async () => ({ requestId: "req-1" })) }));
vi.mock("@/lib/log/report", () => ({ reportError: (...args: unknown[]) => reportError(...args) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: vi.fn(async (_event: string, _error: unknown, message: string) => `${message} (req-1)`) }));

import { changeOwnPassword, resetOwnPassword } from "@/lib/auth/password-change";
import { messages } from "@/lib/i18n/es-MX";
import type { SessionClaims } from "@/lib/supabase/claims";

const t = messages.passwordChange;
const claims = { userId: "auth-1", tenantId: "t1", aal: "aal2", mfaStep: false, passwordChange: false } as SessionClaims;
const input = { currentPassword: "Actual-12", newPassword: "Nueva-123", confirmPassword: "Nueva-123" };
const events = () => reportError.mock.calls.map(([event]) => event);
/** account_password_change_recorded()'s row: the reset's fields are null unless HR's temporary password came first. */
const row = (recordedValue: boolean, reset: Partial<{ reset_entry: string; person_name: string; employee_id: string; owner_emails: string[] }> = {}) => [
  { recorded: recordedValue, reset_entry: null, person_name: null, employee_id: null, owner_emails: null, ...reset },
];

beforeEach(() => {
  vi.clearAllMocks();
  auth.updateUser.mockResolvedValue({ error: null });
  auth.signOut.mockResolvedValue({ error: null });
  auth.refreshSession.mockResolvedValue({ error: null });
  recorded.mockResolvedValue(row(true));
  notifyOwners.mockResolvedValue(true);
  completed.mockResolvedValue([{ completed: true }]);
});

describe("changeOwnPassword, after Auth took the new password", () => {
  it("answers success and keeps the session when the change is recorded and the session renewed", async () => {
    await expect(changeOwnPassword(claims, input)).resolves.toEqual({ ok: true, signInAgain: false });
    expect(auth.signOut).toHaveBeenCalledTimes(1);
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "others" });
  });

  it("says the change was not recorded when the contract answers false, and keeps the session", async () => {
    recorded.mockResolvedValue(row(false));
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

  it("tells no Owner about an ordinary change (D68, PR 6e-1)", async () => {
    await expect(changeOwnPassword(claims, input)).resolves.toEqual({ ok: true, signInAgain: false });
    expect(notifyOwners).not.toHaveBeenCalled();
  });

  it("tells the Owners after the change that follows HR's temporary password, with no actor (D68, PR 6e-1)", async () => {
    const entry = crypto.randomUUID();
    recorded.mockResolvedValue(row(true, { reset_entry: entry, person_name: "Héctor Rangel", employee_id: "0030", owner_emails: ["owner@example.test"] }));
    await expect(changeOwnPassword(claims, input)).resolves.toEqual({ ok: true, signInAgain: false });
    expect(notifyOwners).toHaveBeenCalledTimes(1);
    expect(notifyOwners).toHaveBeenCalledWith("t1", ["owner@example.test"], {
      event: "changed_after_reset",
      personName: "Héctor Rangel",
      employeeId: "0030",
      actorName: null,
    });
  });

  it("keeps the change when the Owners' notice is not sent: the answer is still success (D68, PR 6e-1)", async () => {
    recorded.mockResolvedValue(row(true, { reset_entry: crypto.randomUUID(), person_name: "Héctor Rangel", owner_emails: [] }));
    notifyOwners.mockResolvedValue(false);
    await expect(changeOwnPassword(claims, input)).resolves.toEqual({ ok: true, signInAgain: false });
    expect(notifyOwners).toHaveBeenCalledWith("t1", [], expect.objectContaining({ event: "changed_after_reset" }));
  });

  it("says the change was not recorded when the database answers a row of another shape", async () => {
    recorded.mockResolvedValue([{ recorded: true }]);
    await expect(changeOwnPassword(claims, input)).resolves.toEqual({ ok: false, error: `${t.notRecorded} (req-1)` });
    expect(notifyOwners).not.toHaveBeenCalled();
  });
});

describe("resetOwnPassword, after a reset link (D68, PR 6d-2)", () => {
  const resetClaims = {
    userId: "auth-1",
    tenantId: null,
    aal: "aal1",
    mfaStep: false,
    passwordChange: true,
    passwordReset: true,
    sessionId: "11111111-1111-4111-8111-111111111111",
  } as SessionClaims;
  const resetInput = { newPassword: "Nueva-123", confirmPassword: "Nueva-123" };

  beforeEach(() => {
    auth.mfa.getAuthenticatorAssuranceLevel.mockResolvedValue({ data: { currentLevel: "aal1", nextLevel: "aal1" }, error: null });
  });

  it("sets the password with no current one, ends the other sessions and records the reset for this session", async () => {
    await expect(resetOwnPassword(resetClaims, resetInput)).resolves.toEqual({ ok: true, signInAgain: false });
    expect(auth.updateUser).toHaveBeenCalledWith({ password: "Nueva-123" });
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "others" });
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed.mock.calls[0]![0]).toBe(resetClaims.sessionId);
    // The reset is not a change: the change's record and its audit row are not written.
    expect(recorded).not.toHaveBeenCalled();
  });

  it("refuses a session that did not begin with a link, and sets nothing", async () => {
    const without = [
      { ...resetClaims, passwordReset: false },
      { ...resetClaims, sessionId: undefined },
      { ...resetClaims, passwordChange: false, passwordReset: undefined, tenantId: "t1" },
    ] as SessionClaims[];
    for (const claims of without) {
      await expect(resetOwnPassword(claims, resetInput)).resolves.toEqual({ ok: false, error: t.noSession, signInAgain: true });
    }
    expect(auth.updateUser).not.toHaveBeenCalled();
    expect(completed).not.toHaveBeenCalled();
  });

  it("says the reset was not recorded when the database answers false or refuses, never undoing the password", async () => {
    completed.mockResolvedValue([{ completed: false }]);
    await expect(resetOwnPassword(resetClaims, resetInput)).resolves.toEqual({ ok: false, error: `${t.notRecorded} (req-1)` });
    completed.mockRejectedValue(Object.assign(new Error("not the session of a reset link"), { code: "42501" }));
    await expect(resetOwnPassword(resetClaims, resetInput)).resolves.toEqual({ ok: false, error: `${t.notRecorded} (req-1)` });
    expect(auth.updateUser).toHaveBeenCalledTimes(2);
  });

  it("never points at a current password the form does not have when Auth asks for one", async () => {
    auth.updateUser.mockResolvedValue({ error: { status: 400, code: "current_password_required" } });
    const result = await resetOwnPassword(resetClaims, resetInput);
    expect(result).toEqual({ ok: false, error: `${t.error} (req-1)` });
    expect(completed).not.toHaveBeenCalled();
  });

  it("checks the confirmation before anything else", async () => {
    await expect(resetOwnPassword(resetClaims, { newPassword: "Nueva-123", confirmPassword: "Otra-1234" })).resolves.toMatchObject({
      ok: false,
      field: "confirmPassword",
    });
    expect(auth.updateUser).not.toHaveBeenCalled();
  });
});
