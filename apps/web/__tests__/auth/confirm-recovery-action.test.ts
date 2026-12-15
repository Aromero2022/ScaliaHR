import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D68 (Phase 11 PR 6d-2, decision 16 as amended): confirmRecovery, the Server
 * Action behind /auth/confirm, with Auth and the tenant check mocked. Its
 * limiter comes first; zod takes a recovery token hash only (56 hexadecimal
 * characters, never a PKCE one, nothing else); a link Auth refuses and a link
 * of another tenant get the same text, and the session the second began ends.
 * A used, expired and another tenant's link run against the local Auth in
 * integration/password-reset.test.ts.
 */

const request = { host: "localhost:3000" as string | null, companyCode: undefined as string | undefined };
const consumeRateLimit = vi.fn();
const auth = { verifyOtp: vi.fn(), signOut: vi.fn() };
const recoveryTenantAllowed = vi.fn();
const log = vi.fn();
const reportError = vi.fn();
const safeError = vi.fn();

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => ({ get: (name: string) => (name === "host" ? request.host : null) })),
  cookies: vi.fn(async () => ({ get: () => (request.companyCode ? { value: request.companyCode } : undefined) })),
}));
vi.mock("@/lib/rate-limit", () => ({
  clientIp: vi.fn(async () => "203.0.113.7"),
  consumeRateLimit: (...args: unknown[]) => consumeRateLimit(...args),
  rateLimitMessage: vi.fn(() => "Demasiados intentos."),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => ({ auth })) }));
vi.mock("@/lib/auth/session-tenant", () => ({ recoveryTenantAllowed: (...args: unknown[]) => recoveryTenantAllowed(...args) }));
vi.mock("@/lib/log/logger", () => ({ log: (...args: unknown[]) => log(...args) }));
vi.mock("@/lib/log/report", () => ({ reportError: (...args: unknown[]) => reportError(...args) }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: vi.fn(async () => ({ requestId: "req-1" })) }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: (...args: unknown[]) => safeError(...args) }));

import { confirmRecovery } from "@/app/auth/confirm/actions";
import { messages } from "@/lib/i18n/es-MX";

const t = messages.passwordReset;
const TOKEN = randomBytes(28).toString("hex");
const AUTH_UID = "44444444-4444-4444-8444-444444444444";

beforeEach(() => {
  vi.clearAllMocks();
  request.host = "localhost:3000";
  request.companyCode = undefined;
  consumeRateLimit.mockImplementation(async () => ({ allowed: true }));
  auth.verifyOtp.mockImplementation(async () => ({ data: { user: { id: AUTH_UID }, session: {} }, error: null }));
  auth.signOut.mockImplementation(async () => ({ error: null }));
  recoveryTenantAllowed.mockImplementation(async () => true);
  safeError.mockImplementation(async (_event: string, _error: unknown, message: string) => `${message} Código: req-1`);
});

describe("confirmRecovery (D68, PR 6d-2)", () => {
  it("verifies a recovery token once with Auth and lets the session go on in its own tenant", async () => {
    expect(TOKEN).toMatch(/^[0-9a-f]{56}$/);
    await expect(confirmRecovery({ tokenHash: TOKEN })).resolves.toEqual({ ok: true });
    expect(consumeRateLimit).toHaveBeenCalledWith("password_reset_confirm", ["203.0.113.7"]);
    expect(auth.verifyOtp).toHaveBeenCalledTimes(1);
    expect(auth.verifyOtp).toHaveBeenCalledWith({ type: "recovery", token_hash: TOKEN });
    expect(recoveryTenantAllowed).toHaveBeenCalledWith(AUTH_UID, null);
    expect(auth.signOut).not.toHaveBeenCalled();
  });

  it("checks the account against the tenant the host or the company code names (D21)", async () => {
    request.host = "acme.localhost:3000";
    await confirmRecovery({ tokenHash: TOKEN });
    expect(recoveryTenantAllowed).toHaveBeenLastCalledWith(AUTH_UID, "acme");
    request.host = "localhost:3000";
    request.companyCode = "globex";
    await confirmRecovery({ tokenHash: TOKEN });
    expect(recoveryTenantAllowed).toHaveBeenLastCalledWith(AUTH_UID, "globex");
  });

  it.each([
    { tokenHash: "" },
    { tokenHash: TOKEN.toUpperCase() },
    { tokenHash: TOKEN.slice(1) },
    { tokenHash: `${TOKEN}0` },
    { tokenHash: `pkce_${TOKEN}` },
    { tokenHash: TOKEN, type: "signup" },
    { token_hash: TOKEN },
    null,
    TOKEN,
  ])("refuses %j with the link's fixed text, without asking Auth", async (input) => {
    await expect(confirmRecovery(input)).resolves.toEqual({ ok: false, error: t.linkInvalid, retry: false });
    expect(auth.verifyOtp).not.toHaveBeenCalled();
  });

  it("refuses at once when the limiter says no", async () => {
    consumeRateLimit.mockImplementation(async () => ({ allowed: false }));
    await expect(confirmRecovery({ tokenHash: TOKEN })).resolves.toEqual({ ok: false, error: "Demasiados intentos.", retry: true });
    expect(auth.verifyOtp).not.toHaveBeenCalled();
  });

  it("gives a used, expired or unknown link the same text, and logs Auth's code only", async () => {
    auth.verifyOtp.mockImplementation(async () => ({ data: { user: null, session: null }, error: { status: 403, code: "otp_expired" } }));
    await expect(confirmRecovery({ tokenHash: TOKEN })).resolves.toEqual({ ok: false, error: t.linkInvalid, retry: false });
    expect(log).toHaveBeenCalledWith("info", "auth.password_reset_link_refused", { status: 403, code: "otp_expired" }, { requestId: "req-1" });
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
    expect(recoveryTenantAllowed).not.toHaveBeenCalled();
  });

  it("says a failure of Auth through safeError, with the request id", async () => {
    auth.verifyOtp.mockImplementation(async () => {
      throw new Error("fetch failed");
    });
    await expect(confirmRecovery({ tokenHash: TOKEN })).resolves.toEqual({ ok: false, error: `${t.linkError} Código: req-1`, retry: true });
    expect(safeError.mock.calls[0]![0]).toBe("auth.password_reset_verify");
  });

  it.each([
    ["no status (Auth unreachable)", undefined],
    ["status 0", 0],
    ["429", 429],
    ["500", 500],
    ["503", 503],
  ])("keeps the button when Auth answers an error with %s: the link may still work", async (_label, status) => {
    auth.verifyOtp.mockImplementation(async () => ({ data: { user: null, session: null }, error: { status, code: "unexpected_failure" } }));
    await expect(confirmRecovery({ tokenHash: TOKEN })).resolves.toEqual({ ok: false, error: `${t.linkError} Código: req-1`, retry: true });
    expect(safeError.mock.calls[0]![0]).toBe("auth.password_reset_verify");
    expect(log).not.toHaveBeenCalledWith("info", "auth.password_reset_link_refused", expect.anything(), expect.anything());
    expect(recoveryTenantAllowed).not.toHaveBeenCalled();
  });

  it("ends the session when reading the request's host or cookies fails after Auth opened it", async () => {
    const { headers } = await import("next/headers");
    vi.mocked(headers).mockImplementationOnce(async () => {
      throw new Error("headers unavailable");
    });
    await expect(confirmRecovery({ tokenHash: TOKEN })).resolves.toEqual({ ok: false, error: t.linkInvalid, retry: false });
    expect(recoveryTenantAllowed).not.toHaveBeenCalled();
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(reportError.mock.calls.map(([event]) => event)).toEqual(["auth.password_reset_tenant_lookup"]);
  });

  it("ends the session another tenant's link began, with the same text as a refused link", async () => {
    recoveryTenantAllowed.mockImplementation(async () => false);
    await expect(confirmRecovery({ tokenHash: TOKEN })).resolves.toEqual({ ok: false, error: t.linkInvalid, retry: false });
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(log).toHaveBeenCalledWith("warn", "auth.password_reset_link_tenant_refused", {}, { requestId: "req-1" });
  });

  it("refuses and ends the session when the tenant lookup fails, reporting both failures", async () => {
    recoveryTenantAllowed.mockImplementation(async () => {
      throw new Error("db down");
    });
    auth.signOut.mockImplementation(async () => ({ error: new Error("network") }));
    await expect(confirmRecovery({ tokenHash: TOKEN })).resolves.toEqual({ ok: false, error: t.linkInvalid, retry: false });
    expect(auth.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(reportError.mock.calls.map(([event]) => event)).toEqual(["auth.password_reset_tenant_lookup", "auth.password_reset_sign_out"]);
  });
});
