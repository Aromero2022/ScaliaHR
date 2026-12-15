import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * D68 (Phase 11 PR 6d-2, decision 16 as amended): «Olvidé mi contraseña»,
 * with the lookup and the queue mocked. Past its limiters the action always
 * answers `sent`, no sooner than FAILED_SIGN_IN_FLOOR_MS, whether the account
 * exists, may not get a link, or the lookup or the queue failed; the job names
 * the account and the request only. The lookup itself, the hook, the worker and
 * the link run against the local database and Auth in
 * integration/password-reset.test.ts.
 */

const request = { host: "localhost:3000" as string | null, companyCode: undefined as string | undefined };
const consumeRateLimit = vi.fn();
const passwordResetTarget = vi.fn();
const enqueueEmail = vi.fn();
const log = vi.fn();
const reportError = vi.fn();
const requestContext = vi.fn();

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => ({ get: (name: string) => (name === "host" ? request.host : null) })),
  cookies: vi.fn(async () => ({ get: () => (request.companyCode ? { value: request.companyCode } : undefined) })),
}));
vi.mock("@/lib/rate-limit", () => ({
  limitWrite: vi.fn(async () => null),
  clientIp: vi.fn(async () => "203.0.113.7"),
  consumeRateLimit: (...args: unknown[]) => consumeRateLimit(...args),
  rateLimitMessage: vi.fn(() => "Demasiados intentos."),
}));
vi.mock("@/lib/db/tenant-client", () => ({ prisma: {} }));
vi.mock("@/lib/auth/sign-in-identifier", async (original) => ({
  ...(await original<typeof import("@/lib/auth/sign-in-identifier")>()),
  passwordResetTarget: (...args: unknown[]) => passwordResetTarget(...args),
}));
vi.mock("@/lib/email", () => ({ enqueueEmail: (...args: unknown[]) => enqueueEmail(...args) }));
vi.mock("@/lib/log/logger", () => ({ log: (...args: unknown[]) => log(...args) }));
vi.mock("@/lib/log/report", () => ({ reportError: (...args: unknown[]) => reportError(...args) }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: () => requestContext() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: vi.fn() }));
vi.mock("@/lib/auth/session-tenant", () => ({ auditSessionEvent: vi.fn() }));
vi.mock("@/lib/auth/sign-in-lockout", () => ({}));
vi.mock("@/lib/auth/sign-in-policy", () => ({ checkSignInPassword: vi.fn() }));
vi.mock("@/lib/errors/safe-error", () => ({ safeError: vi.fn() }));

import { requestPasswordReset } from "@/app/login/actions";
import { FAILED_SIGN_IN_FLOOR_MS } from "@/lib/auth/sign-in-identifier";
import { messages } from "@/lib/i18n/es-MX";

const T = "11111111-1111-4111-8111-111111111111";
const U = "22222222-2222-4222-8222-222222222222";
const REQUEST_ID = "33333333-3333-4333-8333-333333333333";

/** The answer and how long it took. */
async function timed(input: unknown) {
  const started = performance.now();
  const answer = await requestPasswordReset(input);
  return { answer, ms: performance.now() - started };
}

beforeEach(() => {
  vi.clearAllMocks();
  request.host = "localhost:3000";
  request.companyCode = undefined;
  consumeRateLimit.mockImplementation(async () => ({ allowed: true }));
  passwordResetTarget.mockImplementation(async () => ({ tenantId: T, userId: U }));
  enqueueEmail.mockImplementation(async () => "job-1");
  requestContext.mockImplementation(async () => ({ requestId: REQUEST_ID }));
});

describe("requestPasswordReset (D68, PR 6d-2)", () => {
  it("queues a request that names the account and the request, never the address typed nor a link", async () => {
    const { answer, ms } = await timed({ identifier: "Ana@Empresa.MX" });
    expect(answer).toEqual({ sent: true });
    expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    expect(passwordResetTarget).toHaveBeenCalledWith({ kind: "email", email: "ana@empresa.mx" }, null);
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    const job = enqueueEmail.mock.calls[0]![0] as Record<string, unknown>;
    expect(Object.keys(job).sort()).toEqual(["requestId", "requestedAt", "template", "tenantId", "userId"]);
    expect(job).toMatchObject({ template: "password_reset_request", tenantId: T, userId: U, requestId: REQUEST_ID });
    expect(JSON.stringify(job)).not.toContain("empresa.mx");
    expect(log).toHaveBeenCalledWith("info", "auth.password_reset_requested", { identifier: "email", queued: true }, { requestId: REQUEST_ID });
    expect(JSON.stringify(log.mock.calls)).not.toContain("empresa.mx");
  });

  it("answers the same, and no sooner, when no account may get a link", async () => {
    passwordResetTarget.mockImplementation(async () => null);
    const { answer, ms } = await timed({ identifier: "nadie@empresa.mx" });
    expect(answer).toEqual({ sent: true });
    expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    expect(enqueueEmail).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("info", "auth.password_reset_requested", { identifier: "email", queued: false }, expect.anything());
  });

  it("answers the same when the lookup or the queue fails, and only the server's log says so, with the request id", async () => {
    passwordResetTarget.mockImplementation(async () => {
      throw new Error("permission denied for function password_reset_target");
    });
    await expect(requestPasswordReset({ identifier: "ana@empresa.mx" })).resolves.toEqual({ sent: true });
    passwordResetTarget.mockImplementation(async () => ({ tenantId: T, userId: U }));
    enqueueEmail.mockImplementation(async () => {
      throw new Error("pg-boss is down");
    });
    const { answer, ms } = await timed({ identifier: "ana@empresa.mx" });
    expect(answer).toEqual({ sent: true });
    expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    expect(reportError.mock.calls.map(([event, , context, extra]) => [event, context, extra])).toEqual([
      ["auth.password_reset_request_failed", { requestId: REQUEST_ID }, { identifier: "email" }],
      ["auth.password_reset_request_failed", { requestId: REQUEST_ID }, { identifier: "email" }],
    ]);
  });

  it("answers at the floor, never later, when the lookup or the queue is slow, and the request still goes out", async () => {
    // The user's condition 3: a cold queue (PgBoss.start) or a slow pool delays only an existing account. The
    // answer waits for it within the floor, never past it.
    let release: () => void = () => undefined;
    enqueueEmail.mockImplementation(() => new Promise<string>((resolve) => (release = () => resolve("job-1"))));
    const slow = await timed({ identifier: "ana@empresa.mx" });
    expect(slow.answer).toEqual({ sent: true });
    expect(slow.ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS - 5);
    expect(slow.ms, "the answer does not wait for the queue").toBeLessThan(FAILED_SIGN_IN_FLOOR_MS + 250);
    expect(enqueueEmail).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith("info", "auth.password_reset_requested", { identifier: "email", queued: true }, { requestId: REQUEST_ID }),
    );

    passwordResetTarget.mockImplementation(() => new Promise(() => undefined));
    const stuck = await timed({ identifier: "ana@empresa.mx" });
    expect(stuck.answer).toEqual({ sent: true });
    expect(stuck.ms, "a lookup that never ends does not hold the answer").toBeLessThan(FAILED_SIGN_IN_FLOOR_MS + 250);
  });

  it("answers no sooner than the floor even when a timer fires early", async () => {
    // A timer can fire before performance.now() reaches it (Node starts a timer from libuv's loop clock,
    // which counts whole milliseconds). Here every timer fires 20 ms early. The assertion cannot fail
    // because of the work before the action starts its clock, which only adds time; it catches a floor that
    // waits once (about 480 ms after that clock starts) while that work, mocked here, takes under 20 ms.
    const realSetTimeout = globalThis.setTimeout;
    const early = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((handler: () => void, ms?: number) => realSetTimeout(handler, Math.max(0, (ms ?? 0) - 20))) as typeof setTimeout);
    try {
      const { answer, ms } = await timed({ identifier: "ana@empresa.mx" });
      expect(answer).toEqual({ sent: true });
      expect(early).toHaveBeenCalled();
      expect(ms).toBeGreaterThanOrEqual(FAILED_SIGN_IN_FLOOR_MS);
    } finally {
      early.mockRestore();
    }
  });

  it("answers the same when even the error's report throws", async () => {
    enqueueEmail.mockImplementation(async () => {
      throw new Error("pg-boss is down");
    });
    reportError.mockImplementationOnce(() => {
      throw new Error("the logger is gone");
    });
    await expect(requestPasswordReset({ identifier: "ana@empresa.mx" })).resolves.toEqual({ sent: true });
  });

  it("gives the job a request id of its own when the request has none", async () => {
    requestContext.mockImplementation(async () => ({}));
    await requestPasswordReset({ identifier: "ana@empresa.mx" });
    const job = enqueueEmail.mock.calls[0]![0] as { requestId: string };
    expect(job.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(log.mock.calls[0]![3]).toEqual({ requestId: job.requestId });
  });

  it("looks a number up in the tenant the host or the company code names", async () => {
    request.host = "acme.localhost:3000";
    await requestPasswordReset({ identifier: "EMP-001" });
    expect(passwordResetTarget).toHaveBeenLastCalledWith({ kind: "employee_id", number: "EMP-001" }, "acme");
    request.host = "localhost:3000";
    request.companyCode = "globex";
    await requestPasswordReset({ identifier: "EMP-001" });
    expect(passwordResetTarget).toHaveBeenLastCalledWith({ kind: "employee_id", number: "EMP-001" }, "globex");
  });

  it("spends a bucket per IP and one per account as the sign-in names it, both before the lookup", async () => {
    request.companyCode = "acme";
    await requestPasswordReset({ identifier: "Emp-001" });
    expect(consumeRateLimit.mock.calls).toEqual([
      ["password_reset_ip", ["203.0.113.7"]],
      ["password_reset", ["acme", "emp-001"]],
    ]);
    consumeRateLimit.mockClear();
    await requestPasswordReset({ identifier: "ana@empresa.mx" });
    expect(consumeRateLimit.mock.calls[1]).toEqual(["password_reset", ["ana@empresa.mx"]]);
  });

  it.each(["password_reset_ip", "password_reset"])("refuses at once when %s says no, and looks nothing up", async (refused) => {
    consumeRateLimit.mockImplementation(async (action: string) => ({ allowed: action !== refused }));
    const { answer } = await timed({ identifier: "ana@empresa.mx" });
    expect(answer).toEqual({ error: "Demasiados intentos." });
    expect(passwordResetTarget).not.toHaveBeenCalled();
    expect(enqueueEmail).not.toHaveBeenCalled();
  });

  it.each([{}, { identifier: "" }, { identifier: "ana@empresa.mx", email: "otra@empresa.mx" }, null, "ana@empresa.mx"])(
    "refuses %j with a fixed message, spending nothing",
    async (input) => {
      await expect(requestPasswordReset(input)).resolves.toEqual({ error: messages.passwordReset.invalidInput });
      expect(consumeRateLimit).not.toHaveBeenCalled();
      expect(passwordResetTarget).not.toHaveBeenCalled();
    },
  );
});
