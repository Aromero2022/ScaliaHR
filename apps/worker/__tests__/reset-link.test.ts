import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailTransport, OutgoingEmail } from "@scaliahr/email";
import type { SqlRunner } from "../src/password-reset.js";
import { ResetLinkError, ResetLinkJobSchema, deliverResetLink, type ResetLinkDeps, type ResetLinkJob } from "../src/reset-link.js";

// D68 (PR 6e-2): the worker's side of HR's one-time link, with every dependency
// faked. The real Auth, hook and functions are covered by the integration
// suites (apps/worker/__tests__/integration/reset-link.test.ts and the web's
// integration/reset-link-actions.test.ts).

const TOKEN = randomBytes(28).toString("hex");
const ADDRESS = "bruno.salcedo@acme.test";

const job: ResetLinkJob = {
  linkId: "10000000-0000-4000-8000-000000000001",
  tenantId: "a0000000-0000-0000-0000-000000000001",
  userId: "e0000000-0000-0000-0000-000000000031",
};
const FIRST = { retryCount: 0, retryLimit: 4 };
const LAST = { retryCount: 4, retryLimit: 4 };

interface Fakes {
  deps: ResetLinkDeps;
  sent: OutgoingEmail[];
  calls: string[];
  finishes: unknown[][];
  sleep: ReturnType<typeof vi.fn>;
}

function fakes(options: {
  prepared?: unknown[];
  status?: number;
  fetchError?: Error;
  token?: unknown[];
  branding?: Awaited<ReturnType<ResetLinkDeps["branding"]>>;
  sendFailures?: number;
  /** How each failed send ends: the server refused it (a reply code), or no answer came. Default: refused. */
  sendErrors?: ("refused" | "none")[];
  prepareError?: Error;
  finishFailures?: number;
  finished?: boolean;
} = {}): Fakes {
  const calls: string[] = [];
  const sent: OutgoingEmail[] = [];
  const finishes: unknown[][] = [];
  let finishFailures = options.finishFailures ?? 0;
  const sql: SqlRunner = async (text, params) => {
    if (text.includes("reset_link_prepare")) {
      calls.push("prepare");
      expect(params).toEqual([job.linkId, job.tenantId, job.userId]);
      if (options.prepareError) throw options.prepareError;
      return { rows: options.prepared ?? [{ email: ADDRESS, tenant_slug: "acme-corp", request_id: "req-77", ready: true }] };
    }
    if (text.includes("reset_link_token")) {
      calls.push("token");
      expect(params).toEqual([job.linkId]);
      return { rows: options.token ?? [{ token: TOKEN }] };
    }
    if (text.includes("reset_link_finish")) {
      calls.push("finish");
      finishes.push(params);
      if (finishFailures > 0) {
        finishFailures -= 1;
        throw new Error("connection reset");
      }
      return { rows: [{ finished: options.finished ?? true }] };
    }
    throw new Error(`unexpected SQL: ${text}`);
  };
  const fetchMock = vi.fn(async (url: URL | string, init?: RequestInit) => {
    calls.push(`recover(${String(url)})`);
    if (options.fetchError) throw options.fetchError;
    expect(init?.redirect).toBe("error");
    expect(JSON.parse(String(init?.body))).toEqual({ email: ADDRESS });
    return new Response("{}", { status: options.status ?? 200 });
  });
  const errors = [...(options.sendErrors ?? Array<"refused">(options.sendFailures ?? 0).fill("refused"))];
  const transport: EmailTransport = {
    send: vi.fn(async (email: OutgoingEmail) => {
      calls.push("send");
      const error = errors.shift();
      if (error === "refused") {
        throw Object.assign(new Error(`550 mailbox ${email.to} refused the message ${email.text}`), { responseCode: 550 });
      }
      if (error === "none") {
        throw Object.assign(new Error(`connection to ${email.to} closed while sending ${email.text}`), { code: "ESOCKET" });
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
    finishes,
    sleep,
    deps: {
      sql,
      auth: { url: "http://kong:8000/", anonKey: "anon-key" },
      branding: async () => (options.branding === undefined ? { tenantName: "Acme Corp", locale: "es" } : options.branding),
      transport,
      from: "no-reply@scaliahr.localhost",
      appBaseUrl: "http://localhost:3000",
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

function events(): Record<string, unknown>[] {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("account.reset_link job (D68, PR 6e-2)", () => {
  it("names the request and its account only", () => {
    expect(ResetLinkJobSchema.parse(job)).toEqual(job);
    for (const extra of [{ email: ADDRESS }, { token: TOKEN }, { resetUrl: "http://localhost:3000/r" }, { requestId: "req-1" }]) {
      expect(ResetLinkJobSchema.safeParse({ ...job, ...extra }).success).toBe(false);
    }
    expect(ResetLinkJobSchema.safeParse({ ...job, linkId: "nope" }).success).toBe(false);
  });
});

describe("deliverResetLink (D68, PR 6e-2)", () => {
  it("prepares HR's marker, asks Auth, reads the token once, sends HR's email and records it as sent", async () => {
    const f = fakes();
    await expect(deliverResetLink(job, f.deps, FIRST)).resolves.toBe("sent");
    expect(f.calls).toEqual(["prepare", "recover(http://kong:8000/auth/v1/recover)", "token", "send", "finish"]);
    expect(f.finishes).toEqual([[job.linkId, "sent", null]]);

    expect(f.sent).toHaveLength(1);
    const [email] = f.sent;
    expect(email?.to).toBe(ADDRESS);
    expect(email?.text).toContain("El área de Recursos Humanos de Acme Corp pidió que elijas una contraseña nueva");
    expect(email?.text).toContain("Tu contraseña anterior ya no funciona.");
    // The link: the tenant's /auth/confirm, the token in the fragment only.
    const href = /href="([^"]+)"/.exec(email?.html ?? "")?.[1]?.replaceAll("&amp;", "&") ?? "";
    const link = new URL(href);
    expect(link.origin).toBe("http://acme-corp.localhost:3000");
    expect(link.pathname).toBe("/auth/confirm");
    expect(link.search).toBe("");
    expect(link.hash).toContain(TOKEN);

    expect(events()).toEqual(expect.arrayContaining([expect.objectContaining({ event: "reset_link.sent", requestId: "req-77", linkId: job.linkId })]));
    expectNoSecret();
  });

  it("drops a request the database already closed, without asking Auth", async () => {
    const f = fakes({ prepared: [] });
    await expect(deliverResetLink(job, f.deps, FIRST)).resolves.toBe("dropped");
    expect(f.calls).toEqual(["prepare"]);
    expect(f.finishes).toEqual([]);
  });

  it("waits for the account's 60 s through pg-boss, and the last attempt closes the request as failed", async () => {
    const notReady = [{ email: null, tenant_slug: null, request_id: "req-77", ready: false }];
    const first = fakes({ prepared: notReady });
    const error = await failure(deliverResetLink(job, first.deps, FIRST));
    expect(error).toBeInstanceOf(ResetLinkError);
    expect((error as ResetLinkError).stage).toBe("wait");
    expect(first.calls).toEqual(["prepare"]);
    expect(first.finishes).toEqual([]);

    const last = fakes({ prepared: notReady });
    await expect(deliverResetLink(job, last.deps, LAST)).resolves.toBe("failed");
    expect(last.finishes).toEqual([[job.linkId, "failed", "auth_unavailable"]]);
    expectNoSecret(error.message);
  });

  it.each([400, 403, 422])("closes the request as auth_refused when Auth refuses it (%i), without reading a token", async (status) => {
    const f = fakes({ status });
    await expect(deliverResetLink(job, f.deps, FIRST)).resolves.toBe("failed");
    expect(f.calls).not.toContain("token");
    expect(f.finishes).toEqual([[job.linkId, "failed", "auth_refused"]]);
    expect(events()).toEqual(expect.arrayContaining([expect.objectContaining({ event: "reset_link.failed", code: "auth_refused", status })]));
  });

  it.each([
    ["a 429", { status: 429 }],
    ["a 500", { status: 500 }],
    ["a network failure", { fetchError: new Error(`connect ECONNREFUSED for ${ADDRESS}`) }],
  ])("retries %s through pg-boss, and fails the request on the last attempt", async (_name, option) => {
    const f = fakes(option);
    const error = await failure(deliverResetLink(job, f.deps, FIRST));
    expect(error).toBeInstanceOf(ResetLinkError);
    expect((error as ResetLinkError).stage).toBe("recover");
    expect(f.finishes).toEqual([]);

    const last = fakes(option);
    await expect(deliverResetLink(job, last.deps, LAST)).resolves.toBe("failed");
    expect(last.finishes).toEqual([[job.linkId, "failed", "auth_unavailable"]]);
    expectNoSecret(error.message);
  });

  it("a database failure leaves with a fixed message", async () => {
    const f = fakes({ prepareError: new Error(`relation for ${ADDRESS} is gone`) });
    const error = await failure(deliverResetLink(job, f.deps, FIRST));
    expect(error.message).toBe("reset link failed at prepare");
    expectNoSecret(error.message);
  });

  it("closes the request as no_token when Auth's acceptance is gone", async () => {
    const f = fakes({ token: [{ token: null }] });
    await expect(deliverResetLink(job, f.deps, FIRST)).resolves.toBe("failed");
    expect(f.calls).not.toContain("send");
    expect(f.finishes).toEqual([[job.linkId, "failed", "no_token"]]);
  });

  it("after the token, a missing tenant closes the request as no_tenant, never back to pg-boss", async () => {
    const f = fakes({ branding: null });
    await expect(deliverResetLink(job, f.deps, FIRST)).resolves.toBe("failed");
    expect(f.calls).not.toContain("send");
    expect(f.finishes).toEqual([[job.linkId, "failed", "no_tenant"]]);
  });

  it("tries the send three times in memory, then closes the request as send_failed; nothing logged holds the link", async () => {
    const f = fakes({ sendFailures: 3 });
    await expect(deliverResetLink(job, f.deps, FIRST)).resolves.toBe("failed");
    expect(f.calls.filter((call) => call === "send")).toHaveLength(3);
    expect(f.sleep.mock.calls).toEqual([[500], [2_000]]);
    expect(f.finishes).toEqual([[job.linkId, "failed", "send_failed"]]);
    expectNoSecret();
  });

  it("a send that never got an answer closes the request as unknown (it cuts), even when a later try is refused", async () => {
    for (const sendErrors of [["none", "none", "none"], ["none", "refused", "refused"], ["refused", "refused", "none"]] as const) {
      lines = [];
      const f = fakes({ sendErrors: [...sendErrors] });
      await expect(deliverResetLink(job, f.deps, FIRST)).resolves.toBe("unknown");
      expect(f.calls.filter((call) => call === "send")).toHaveLength(3);
      expect(f.finishes).toEqual([[job.linkId, "unknown", null]]);
      expect(events()).toEqual(expect.arrayContaining([expect.objectContaining({ event: "reset_link.unknown", level: "warn" })]));
      expect(events().filter((line) => line.event === "reset_link.send_failed").map((line) => line.undelivered)).toEqual(
        sendErrors.map((error) => error === "refused"),
      );
      expectNoSecret();
    }
  });

  it("a send that passes on its second try records the request as sent", async () => {
    const f = fakes({ sendFailures: 1 });
    await expect(deliverResetLink(job, f.deps, FIRST)).resolves.toBe("sent");
    expect(f.finishes).toEqual([[job.linkId, "sent", null]]);
  });

  it("retries recording the outcome in memory; if it never lands, the email stands and the error is logged", async () => {
    const twice = fakes({ finishFailures: 2 });
    await expect(deliverResetLink(job, twice.deps, FIRST)).resolves.toBe("sent");
    expect(twice.finishes).toHaveLength(3);

    lines = [];
    const never = fakes({ finishFailures: 3 });
    // Not thrown: a retry of the job could not send the link again. The database closes the request as unknown, and
    // the job says so rather than «sent».
    await expect(deliverResetLink(job, never.deps, FIRST)).resolves.toBe("unknown");
    expect(never.sent).toHaveLength(1);
    expect(events()).toEqual(
      expect.arrayContaining([expect.objectContaining({ event: "reset_link.finish_failed", level: "error", outcome: "sent" })]),
    );
    expect(events().some((line) => line.event === "reset_link.sent")).toBe(false);
    expectNoSecret();
  });

  it("warns when the request was already closed otherwise, and never reports it as sent", async () => {
    const f = fakes({ finished: false });
    await expect(deliverResetLink(job, f.deps, FIRST)).resolves.toBe("unknown");
    expect(events()).toEqual(expect.arrayContaining([expect.objectContaining({ event: "reset_link.already_closed", level: "warn" })]));
    expect(events().some((line) => line.event === "reset_link.sent")).toBe(false);
  });

  it("a send that may have delivered says so even when the database never takes 'unknown' (recorded false)", async () => {
    const f = fakes({ sendErrors: ["none", "none", "none"], finishFailures: 3 });
    await expect(deliverResetLink(job, f.deps, FIRST)).resolves.toBe("unknown");
    expect(events()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "reset_link.finish_failed", outcome: "unknown" }),
        expect.objectContaining({ event: "reset_link.unknown", level: "warn", recorded: false }),
      ]),
    );
    expectNoSecret();
  });
});
