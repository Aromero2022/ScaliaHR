import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailTransport, OutgoingEmail, PasswordResetRequestJob } from "@scaliahr/email";
import {
  RESET_REQUEST_MAX_AGE_MS,
  deliverPasswordReset,
  type PasswordResetDeps,
  type SqlRunner,
} from "../src/password-reset.js";

// D68 (PR 6d-2): the worker's side of «Olvidé mi contraseña», with every
// dependency faked. The real Auth, hook and functions are covered by the
// integration suites (apps/worker/__tests__/integration/password-reset.test.ts
// and the web's).

const NOW = Date.parse("2026-12-15T00:00:00.000Z");
const TOKEN = randomBytes(28).toString("hex");
const ADDRESS = "ana.lopez@acme.test";

const job: PasswordResetRequestJob = {
  template: "password_reset_request",
  tenantId: "a0000000-0000-0000-0000-000000000001",
  userId: "e0000000-0000-0000-0000-000000000001",
  requestId: "req-42",
  requestedAt: new Date(NOW - 1_000).toISOString(),
};

interface Fakes {
  deps: PasswordResetDeps;
  sent: OutgoingEmail[];
  calls: string[];
  fetchMock: ReturnType<typeof vi.fn>;
  sleep: ReturnType<typeof vi.fn>;
}

function fakes(options: {
  prepared?: unknown[];
  status?: number;
  fetchError?: Error;
  token?: unknown[];
  branding?: Awaited<ReturnType<PasswordResetDeps["branding"]>>;
  sendFailures?: number;
  sqlError?: Error;
} = {}): Fakes {
  const calls: string[] = [];
  const sent: OutgoingEmail[] = [];
  const sql: SqlRunner = async (text, params) => {
    calls.push(`${text.includes("password_reset_prepare") ? "prepare" : "token"}(${params.join(",")})`);
    if (options.sqlError) throw options.sqlError;
    if (text.includes("password_reset_prepare")) return { rows: options.prepared ?? [{ email: ADDRESS, tenant_slug: "acme-corp", ready: true }] };
    return { rows: options.token ?? [{ token: TOKEN }] };
  };
  const fetchMock = vi.fn(async (url: URL | string, init?: RequestInit) => {
    calls.push(`recover(${String(url)})`);
    if (options.fetchError) throw options.fetchError;
    expect(init?.redirect).toBe("error");
    return new Response("{}", { status: options.status ?? 200 });
  });
  let failures = options.sendFailures ?? 0;
  const transport: EmailTransport = {
    send: vi.fn(async (email: OutgoingEmail) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error(`550 mailbox ${email.to} refused the message ${email.text}`);
      }
      sent.push(email);
      return { messageId: "m1" };
    }),
    close: vi.fn(async () => {}),
  };
  const sleep = vi.fn(async () => {});
  return {
    sent,
    calls,
    fetchMock,
    sleep,
    deps: {
      sql,
      auth: { url: "http://kong:8000/", anonKey: "anon-key" },
      branding: async () => (options.branding === undefined ? { tenantName: "Acme Corp", locale: "es" } : options.branding),
      transport,
      from: "no-reply@scaliahr.localhost",
      appBaseUrl: "http://localhost:3000",
      now: () => NOW,
      fetch: fetchMock as unknown as typeof fetch,
      sleep,
    },
  };
}

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  const capture = (line: unknown) => {
    lines.push(String(line));
  };
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function failure(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the delivery to fail");
}

/** Nothing the worker logs or throws may hold the token, the link or the address. */
function expectNoSecret(...texts: string[]) {
  for (const text of [...texts, ...lines]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("/auth/confirm");
    expect(text).not.toContain(ADDRESS);
  }
}

describe("deliverPasswordReset (D68, PR 6d-2)", () => {
  it("prepares, asks Auth, reads the token once and sends the tenant's link to the account's address", async () => {
    const f = fakes();
    await expect(deliverPasswordReset(job, f.deps)).resolves.toBe("sent");
    expect(f.calls).toEqual([
      `prepare(${job.tenantId},${job.userId})`,
      "recover(http://kong:8000/auth/v1/recover)",
      `token(${job.tenantId},${job.userId})`,
    ]);
    const [, init] = f.fetchMock.mock.calls[0] as [URL, RequestInit];
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ apikey: "anon-key", "content-type": "application/json" });
    expect(JSON.parse(String(init.body))).toEqual({ email: ADDRESS });
    expect(f.sent).toHaveLength(1);
    expect(f.sent[0].to).toBe(ADDRESS);
    expect(f.sent[0].subject).toBe("Restablece tu contraseña de Acme Corp");
    expect(f.sent[0].html).toContain(`href="http://acme-corp.localhost:3000/auth/confirm#${TOKEN}"`);
    expect(f.sent[0].text).toContain("El enlace vence en 15 minutos.");
    expect(lines.map((line) => JSON.parse(line).event)).toEqual(["password_reset.sent"]);
    expect(JSON.parse(lines[0])).toMatchObject({ tenantId: job.tenantId, requestId: "req-42", attempts: 1 });
    expectNoSecret();
  });

  it("drops a request that waited longer than RESET_REQUEST_MAX_AGE_MS, before touching the database", async () => {
    const f = fakes();
    const stale = { ...job, requestedAt: new Date(NOW - RESET_REQUEST_MAX_AGE_MS - 1).toISOString() };
    await expect(deliverPasswordReset(stale, f.deps)).resolves.toBe("dropped");
    expect(f.calls).toEqual([]);
    expect(JSON.parse(lines[0])).toMatchObject({ level: "info", event: "password_reset.dropped", reason: "stale", retry: 0 });
  });

  it("drops the request when the account may not get a link, without asking Auth", async () => {
    const f = fakes({ prepared: [] });
    await expect(deliverPasswordReset(job, f.deps)).resolves.toBe("dropped");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.sent).toEqual([]);
    expect(JSON.parse(lines[0])).toMatchObject({ level: "info", event: "password_reset.dropped", reason: "not_prepared" });
  });

  const notReady = [{ email: null, tenant_slug: null, ready: false }];

  it("drops a first attempt that finds a link made in the last 60 s: the link already sent stands", async () => {
    const f = fakes({ prepared: notReady });
    await expect(deliverPasswordReset(job, f.deps)).resolves.toBe("dropped");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(lines[0])).toMatchObject({ level: "info", event: "password_reset.dropped", reason: "recent", retry: 0 });
  });

  it("fails a retry that finds the account's 60 s still open, so pg-boss tries it again after the window", async () => {
    // An earlier attempt of this job failed after Auth may have made a link it never delivered: dropping it here
    // would leave the person with «te enviamos un enlace» and no link.
    const f = fakes({ prepared: notReady });
    const error = await failure(deliverPasswordReset(job, f.deps, 1));
    expect(error.message).toBe("password reset failed at wait");
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ level: "warn", event: "password_reset.failed", requestId: "req-42", stage: "wait", retry: 1 }),
    ]);
  });

  it("sends on a retry once the account's window has passed", async () => {
    const f = fakes();
    await expect(deliverPasswordReset(job, f.deps, 2)).resolves.toBe("sent");
    expect(f.sent).toHaveLength(1);
  });

  it.each(["stale", "not_prepared"] as const)("warns when a retry drops the request (%s): an attempt failed before", async (reason) => {
    const f = fakes({ prepared: [] });
    const request = reason === "stale" ? { ...job, requestedAt: new Date(NOW - RESET_REQUEST_MAX_AGE_MS - 1).toISOString() } : job;
    await expect(deliverPasswordReset(request, f.deps, 1)).resolves.toBe("dropped");
    expect(JSON.parse(lines[0])).toMatchObject({ level: "warn", event: "password_reset.dropped", reason, retry: 1 });
  });

  it.each([400, 401, 403, 422])("drops the request when Auth answers %i, with the status and a warning, without reading a token", async (status) => {
    const f = fakes({ status });
    await expect(deliverPasswordReset(job, f.deps)).resolves.toBe("dropped");
    expect(f.calls.some((call) => call.startsWith("token"))).toBe(false);
    expect(JSON.parse(lines[0])).toMatchObject({ level: "warn", event: "password_reset.dropped", reason: "auth_refused", status });
  });

  it.each([429, 500, 503])("fails with a fixed message when Auth answers %i, so pg-boss retries", async (status) => {
    const f = fakes({ status });
    await expect(deliverPasswordReset(job, f.deps)).rejects.toThrow(`password reset failed at recover (${status})`);
    expect(f.sent).toEqual([]);
    // Condition 4: the failure reaches the log with the web's request id, the stage and Auth's status.
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        level: "error",
        event: "password_reset.failed",
        tenantId: job.tenantId,
        requestId: "req-42",
        stage: "recover",
        status,
        retry: 0,
      }),
    ]);
  });

  it("fails with a fixed message when Auth cannot be reached", async () => {
    const f = fakes({ fetchError: new Error(`connect ECONNREFUSED for ${ADDRESS}`) });
    const error = await failure(deliverPasswordReset(job, f.deps));
    expect(error.message).toBe("password reset failed at recover");
    expectNoSecret(error.message);
  });

  it("fails with a fixed message when the database errs, never quoting it", async () => {
    const f = fakes({ sqlError: new Error(`duplicate key ${ADDRESS}`) });
    const error = await failure(deliverPasswordReset(job, f.deps));
    expect(error.message).toBe("password reset failed at prepare");
    expectNoSecret(error.message);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ event: "password_reset.failed", requestId: "req-42", stage: "prepare" }),
    ]);
  });

  it.each([
    ["no token", [{ token: null }]],
    ["no row", []],
  ])("drops the request when Auth left %s to read", async (_label, token) => {
    const f = fakes({ token });
    await expect(deliverPasswordReset(job, f.deps)).resolves.toBe("dropped");
    expect(f.sent).toEqual([]);
    expect(JSON.parse(lines[0])).toMatchObject({ level: "warn", event: "password_reset.dropped", reason: "no_token" });
  });

  it("fails at token when the stored value is not a recovery hash (a PKCE token, say)", async () => {
    const f = fakes({ token: [{ token: `pkce_${TOKEN.slice(5)}` }] });
    await expect(deliverPasswordReset(job, f.deps)).rejects.toThrow("password reset failed at token");
    expect(f.sent).toEqual([]);
  });

  it("drops the request when the tenant is gone or suspended", async () => {
    const f = fakes({ branding: null });
    await expect(deliverPasswordReset(job, f.deps)).resolves.toBe("dropped");
    expect(f.sent).toEqual([]);
    expect(JSON.parse(lines[0])).toMatchObject({ level: "warn", event: "password_reset.dropped", reason: "no_tenant" });
  });

  it("fails at render, with a fixed message, when the tenant's slug cannot make a link", async () => {
    const f = fakes({ prepared: [{ email: ADDRESS, tenant_slug: "bad slug/../", ready: true }] });
    const error = await failure(deliverPasswordReset(job, f.deps));
    expect(error.message).toBe("password reset failed at render");
    expect(f.sent).toEqual([]);
    expectNoSecret(error.message);
  });

  it("tries a failed send again in memory, then sends", async () => {
    const f = fakes({ sendFailures: 2 });
    await expect(deliverPasswordReset(job, f.deps)).resolves.toBe("sent");
    expect(f.sleep.mock.calls).toEqual([[500], [2_000]]);
    expect(f.sent).toHaveLength(1);
    expect(lines.map((line) => JSON.parse(line).event)).toEqual([
      "password_reset.send_failed",
      "password_reset.send_failed",
      "password_reset.sent",
    ]);
    expect(f.calls.filter((call) => call.startsWith("token"))).toHaveLength(1);
    expectNoSecret();
  });

  it("gives up after three attempts with a fixed message: the rejection quoting the link is never logged or thrown", async () => {
    const f = fakes({ sendFailures: 3 });
    const error = await failure(deliverPasswordReset(job, f.deps));
    expect(error.message).toBe("password reset failed at send");
    expect(f.sleep).toHaveBeenCalledTimes(2);
    expect(lines.map((line) => JSON.parse(line).event)).toEqual([
      "password_reset.send_failed",
      "password_reset.send_failed",
      "password_reset.send_failed",
      "password_reset.failed",
    ]);
    expectNoSecret(error.message, String(error.stack));
  });
});
