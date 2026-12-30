import { afterEach, describe, expect, it, vi } from "vitest";
import type { PgBoss } from "pg-boss";
import { createObjectStore } from "@scaliahr/storage";
import type { WorkerConfig } from "../src/config.js";
import { registerHandlers } from "../src/handlers.js";
import { QUEUES } from "../src/queues.js";
import { sweepStorage } from "../src/storage-sweep.js";

vi.mock("../src/storage-sweep.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/storage-sweep.js")>()),
  sweepStorage: vi.fn(),
}));

vi.mock("@scaliahr/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@scaliahr/storage")>();
  return { ...actual, createObjectStore: vi.fn(actual.createObjectStore) };
});

// D68 (PR 6d-2): the email.send handler reads the job's metadata and hands
// pg-boss's retry count to the reset, so a retry inside the account's 60 s
// fails (and is tried again) where a first attempt is dropped as a repeat.

type Handler = (jobs: unknown[]) => Promise<unknown>;

const config: WorkerConfig = {
  databaseUrl: "postgresql://worker@127.0.0.1:54322/postgres",
  email: { smtp: { host: "127.0.0.1", port: 54325 }, from: "no-reply@scaliahr.localhost", appBaseUrl: "http://localhost:3000", linkSecret: "x".repeat(32) },
  backupDir: "/nonexistent",
  auth: { url: "http://127.0.0.1:54321", anonKey: "anon-key" },
  storage: { url: "http://127.0.0.1:1", region: "local", accessKeyId: "unused-access-key", secretAccessKey: "unused-secret-access-key-for-tests" },
};

async function handlers() {
  const work = new Map<string, { options: unknown; handler: Handler }>();
  const sql = vi.fn(async (text: string) => {
    if (text.includes("password_reset_prepare")) return { rows: [{ email: null, tenant_slug: null, ready: false }] };
    if (text.includes("reset_link_prepare")) return { rows: [{ email: null, tenant_slug: null, request_id: "req-8", ready: false }] };
    if (text.includes("reset_link_finish")) return { rows: [{ finished: true }] };
    return { rows: [] };
  });
  const boss = {
    work: vi.fn(async (name: string, ...rest: unknown[]) => {
      const handler = rest.at(-1) as Handler;
      work.set(name, { options: rest.length > 1 ? rest[0] : undefined, handler });
      return name;
    }),
    on: vi.fn(),
    getDb: () => ({ executeSql: sql }),
  } as unknown as PgBoss;
  await registerHandlers(boss, config);
  return { work, sql };
}

async function emailHandler() {
  const { work, sql } = await handlers();
  return { ...work.get(QUEUES.email)!, sql };
}

const job = (retryCount: number) => ({
  id: `job-${retryCount}`,
  retryCount,
  data: {
    template: "password_reset_request",
    tenantId: "a0000000-0000-0000-0000-000000000001",
    userId: "e0000000-0000-0000-0000-000000000001",
    requestId: "req-7",
    requestedAt: new Date().toISOString(),
  },
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the emails' logo store (D18, PR 7e-2b)", () => {
  it("is made with retries 0, so a storage that does not answer gets one attempt; the sweep's keeps the default", async () => {
    vi.mocked(createObjectStore).mockClear();
    await handlers();
    expect(vi.mocked(createObjectStore).mock.calls).toEqual([[config.storage, { retries: 0 }], [config.storage]]);
  });
});

describe("the email.send handler (D68, PR 6d-2)", () => {
  it("asks pg-boss for the job's metadata", async () => {
    const { options } = await emailHandler();
    expect(options).toEqual({ includeMetadata: true });
  });

  it("drops a first attempt that finds a recent link, and fails a retry that does, so pg-boss tries again", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { handler, sql } = await emailHandler();
    await expect(handler([job(0)])).resolves.toBeUndefined();
    await expect(handler([job(1)])).rejects.toThrow("password reset failed at wait");
    expect(sql).toHaveBeenCalledTimes(2);
  });
});

// D20, D27: every handler that fails throws the safe error and logs the same one, with the web's request id if it has it.
describe("what a failed handler throws and logs", () => {
  const refused = { to: "ximena@destinataria.test", tenantId: "Ximena Quetzal" };

  it.each([
    ["email.send", QUEUES.email],
    ["backup.tenant_export", QUEUES.tenantExport],
  ])("%s refuses a job that is not valid without quoting it", async (_, queue) => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { work } = await handlers();
    const error = await work.get(queue)!.handler([{ id: "bad-1", retryCount: 0, data: refused }]).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ name: "JobError", code: "data.invalid", requestId: "bad-1" });
    expect(err).toHaveBeenCalledTimes(1);
    const line = String(err.mock.calls[0][0]);
    expect(JSON.parse(line)).toMatchObject({ event: "job.failed", queue, jobId: "bad-1", requestId: "bad-1", code: "data.invalid" });
    expect(`${line} ${(error as Error).stack}`).not.toMatch(/ximena|quetzal/i);
  });

  it("a failed tenant export names its tenant in the log", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { work } = await handlers();
    const tenantId = "a0000000-0000-0000-0000-000000000001";
    await expect(work.get(QUEUES.tenantExport)!.handler([{ id: "exp-1", data: { tenantId } }])).rejects.toMatchObject({ name: "JobError", requestId: "exp-1" });
    expect(JSON.parse(String(err.mock.calls[0][0]))).toMatchObject({ event: "job.failed", jobId: "exp-1", tenantId });
  });

  it("a password reset carries the web's request id", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { handler } = await emailHandler();
    await expect(handler([job(1)])).rejects.toMatchObject({ code: "password_reset.error", requestId: "req-7" });
    const failed = err.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>).filter((line) => line.event === "job.failed");
    expect(failed).toEqual([expect.objectContaining({ jobId: "job-1", requestId: "req-7", code: "password_reset.error" })]);
  });
});

describe("the account.reset_link handler (D68, PR 6e-2)", () => {
  const linkJob = (retryCount: number, data: unknown = {
    linkId: "10000000-0000-4000-8000-000000000001",
    tenantId: "a0000000-0000-0000-0000-000000000001",
    userId: "e0000000-0000-0000-0000-000000000031",
  }) => ({ id: `link-${retryCount}`, retryCount, retryLimit: 4, data });

  it("asks pg-boss for the job's metadata", async () => {
    const { work } = await handlers();
    expect(work.get(QUEUES.resetLink)?.options).toEqual({ includeMetadata: true });
  });

  it("fails an attempt that must wait, and closes the request as failed on the last one", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { work, sql } = await handlers();
    const { handler } = work.get(QUEUES.resetLink)!;
    await expect(handler([linkJob(0)])).rejects.toThrow("reset link failed at wait");
    expect(sql.mock.calls.map(([text]) => String(text)).filter((text) => text.includes("reset_link_finish"))).toEqual([]);
    await expect(handler([linkJob(4)])).resolves.toBeUndefined();
    expect(sql).toHaveBeenLastCalledWith(expect.stringContaining("reset_link_finish"), [
      "10000000-0000-4000-8000-000000000001",
      "failed",
      "auth_unavailable",
    ]);
  });

  it("refuses a job that is not the relay's", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { work, sql } = await handlers();
    const { handler } = work.get(QUEUES.resetLink)!;
    await expect(handler([linkJob(0, { linkId: "nope", email: "a@b.test" })])).rejects.toThrow("invalid account.reset_link job");
    expect(sql).not.toHaveBeenCalled();
    expect(err.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain("a@b.test");
  });
});

describe("the storage.sweep handler (D75, PR 7a)", () => {
  const sweepJob = { id: "sweep-1", data: {} };
  const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);

  it("logs a pass that ran with its counts", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(sweepStorage).mockResolvedValueOnce({ skipped: false, purged: 1, orphans: 2, foreignKeys: 0 });
    const { work } = await handlers();
    const { handler, options } = work.get(QUEUES.storageSweep)!;
    expect(options).toBeUndefined();
    await expect(handler([sweepJob])).resolves.toEqual({ skipped: false, purged: 1, orphans: 2, foreignKeys: 0 });
    expect(lines(out)).toEqual([
      expect.objectContaining({ level: "info", event: "job.completed", queue: QUEUES.storageSweep, jobId: "sweep-1", purged: 1, orphans: 2, foreignKeys: 0 }),
    ]);
  });

  it("warns, and does not report a completed sweep, when another process holds the bucket's lock", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(sweepStorage).mockResolvedValueOnce({ skipped: true });
    const { work } = await handlers();
    await expect(work.get(QUEUES.storageSweep)!.handler([sweepJob])).resolves.toEqual({ skipped: true });
    expect(out).not.toHaveBeenCalled();
    expect(lines(err)).toEqual([
      expect.objectContaining({ level: "warn", event: "storage.sweep_skipped", queue: QUEUES.storageSweep, jobId: "sweep-1", reason: "lock_held" }),
    ]);
  });

  it("throws and logs a failed pass without the error's text (D20, D27)", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = Object.assign(new Error("Key (name)=(Ximena Quetzal) already exists"), { code: "23505", detail: "Ximena Quetzal" });
    vi.mocked(sweepStorage).mockRejectedValueOnce(raw);
    const { work } = await handlers();
    const error = await work.get(QUEUES.storageSweep)!.handler([sweepJob]).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ name: "JobError", code: "db.error", requestId: "sweep-1", cause: { code: "23505" } });
    expect(error).not.toHaveProperty("detail");
    expect(lines(err)).toEqual([expect.objectContaining({ event: "job.failed", jobId: "sweep-1", requestId: "sweep-1", code: "db.error" })]);
    expect(`${String(err.mock.calls[0][0])} ${(error as Error).stack} ${JSON.stringify(error)}`).not.toMatch(/ximena|quetzal/i);
  });

  it("logs and rethrows a failed pass, so pg-boss retries it", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(sweepStorage).mockRejectedValueOnce(Object.assign(new Error("storage: request_failed (503)"), { code: "request_failed" }));
    const { work } = await handlers();
    await expect(work.get(QUEUES.storageSweep)!.handler([sweepJob])).rejects.toThrow("request_failed");
    expect(lines(err)).toEqual([
      expect.objectContaining({ level: "error", event: "job.failed", queue: QUEUES.storageSweep, jobId: "sweep-1", error: expect.objectContaining({ code: "request_failed" }) }),
    ]);
  });
});
