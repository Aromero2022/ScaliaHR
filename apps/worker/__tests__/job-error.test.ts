import { afterEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import { createSmtpTransport } from "@scaliahr/email";
import { StorageError } from "@scaliahr/storage";
import { z } from "zod";
import { deliverEmail, type EmailDeps } from "../src/email.js";
import { failedJob, JobError, safeCause, toJobError } from "../src/job-error.js";
import { PasswordResetError } from "../src/password-reset.js";

// D20, D27: what a handler throws reaches pg-boss's rows, so it carries codes and never the original error's text.

const RAW = "550 5.1.1 <ximena@destinataria.test> Ximena Quetzal, Asunto Reconocible";
const SENSITIVE = ["ximena", "destinataria", "Ximena", "Quetzal", "Reconocible"];

/** An error as a library makes it: its text everywhere pg-boss would copy it from. */
function rawError(fields: Record<string, unknown> = {}, message = RAW): Error {
  return Object.assign(new Error(message, { cause: new Error(RAW) }), { detail: RAW, rejected: [RAW], envelope: { to: [RAW] }, ...fields });
}

/** Everything of `error` that a serializer could copy: message, stack, own properties and cause. */
function everything(error: Error): string {
  return JSON.stringify(Object.fromEntries(Object.getOwnPropertyNames(error).map((key) => [key, (error as unknown as Record<string, unknown>)[key]])));
}

function expectClean(text: string): void {
  for (const value of SENSITIVE) expect(text).not.toContain(value);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("safeCause", () => {
  it.each([
    "EENVELOPE", "ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS", "ETLS", "EREQUIRETLS", "EPROTOCOL", "EMESSAGE", "ESTREAM", "EAUTH",
    "ECONNREFUSED", "ENOSPC", "E2BIG", "ERR_INVALID_URL", "42501", "23505", "XX000", "request_failed",
  ])("keeps the code %s and none of the error's text", (code) => {
    const cause = safeCause(rawError({ code, response: RAW, responseCode: 550, command: "RCPT TO" }));
    expect(cause).toMatchObject({ name: "Error", code, responseCode: 550, enhancedStatus: "5.1.1", command: "RCPT TO" });
    expectClean(JSON.stringify(cause));
  });

  it.each([
    ["a sentence", RAW],
    ["an RFC", "EEEE800101AB1"],
    ["a name", "Ximena"],
    ["a number", 42],
    ["nothing", undefined],
  ])("leaves out a code that is %s", (_, code) => {
    expect(safeCause(rawError({ code }))).toEqual({ name: "Error", at: expect.any(Array) });
  });

  it("leaves out a command with its argument, a reply without an enhanced status and a name that is not a class", () => {
    const cause = safeCause(rawError({ name: "Ximena Quetzal", command: `RCPT TO:<${RAW}>`, response: "550 Ximena", originalCode: RAW }));
    expect(cause).toEqual({ name: "Error", at: expect.any(Array) });
  });

  it("keeps the system's code that nodemailer replaced", () => {
    expect(safeCause(rawError({ code: "ESOCKET", originalCode: "ECONNREFUSED" }))).toMatchObject({ code: "ESOCKET", originalCode: "ECONNREFUSED" });
  });

  it("says where the error was thrown, and takes no line of its message for a position", () => {
    const forged = "550-no\n    at /apps/ximena@destinataria.test/Quetzal:1:1\n    at x (/node_modules/Quetzal.js:1:1)\n    at /apps/Quetzal/Reconocible:1:1";
    const cause = safeCause(rawError({}, forged));
    expect(cause.at?.[0]).toMatch(/^apps\/worker\/__tests__\/job-error\.test\.ts:\d+$/);
    expectClean(JSON.stringify(cause));
  });

  it.each([
    ["longer", (message: string) => `${message}: more`],
    ["shorter", (message: string) => message.slice(0, 6)],
    ["empty", () => ""],
  ])("gives no position when the message is %s and not the one in the stack, where it cannot be told apart", (_, change) => {
    const error = rawError({}, "550-no\n    at /apps/Quetzal:1:1\n550 no");
    expect(error.stack).toContain("550-no"); // read before the change: the stack keeps the first message
    error.message = change(error.message);
    expect(safeCause(error)).toEqual({ name: "Error" });
  });

  it("keeps a reply code only in SMTP's range", () => {
    expect(safeCause(rawError({ responseCode: 5512345678 }))).not.toHaveProperty("responseCode");
  });

  it("names the database's object of a PostgreSQL error, and the system call, never the detail", () => {
    const object = { table: "stored_files", constraint: "stored_files_pkey", routine: "aclcheck_error" };
    const cause = safeCause(rawError({ code: "23505", ...object, where: RAW, hint: RAW }));
    expect(cause).toMatchObject(object);
    expectClean(JSON.stringify(cause));
    expect(safeCause(rawError({ code: "23505", table: RAW }))).not.toHaveProperty("table");
    expect(safeCause(rawError({ code: "ENOSPC", syscall: "write", table: "x" }))).toEqual({ name: "Error", code: "ENOSPC", syscall: "write", at: expect.any(Array) });
    expect(safeCause(rawError({ syscall: `open ${RAW}` }))).not.toHaveProperty("syscall");
  });

  it("names the fields a schema refused, without their values", () => {
    const { error } = z.object({ to: z.email(), data: z.object({ n: z.number() }) }).safeParse({ to: "Ximena", data: { n: "Quetzal" } });
    const cause = safeCause(error);
    expect(cause).toMatchObject({ name: "ZodError", fields: ["to", "data.n"] });
    expectClean(JSON.stringify(cause));
  });

  it("copies nothing of a thrown value that is not an error", () => {
    expect(safeCause(RAW)).toEqual({ name: "NonError" });
    expect(safeCause(undefined)).toEqual({ name: "NonError" });
  });
});

describe("toJobError", () => {
  it.each([
    ["an unknown error", rawError(), "job.error", "job.error (Error)"],
    ["a thrown string", RAW, "job.error", "job.error (NonError)"],
    ["a system error", rawError({ code: "EPIPE" }), "job.error", "job.error (Error EPIPE)"],
    ["a database error", rawError({ name: "error", code: "42501" }), "db.error", "db.error (error 42501)"],
    ["a refused job", z.object({ to: z.email() }).safeParse({ to: "Ximena" }).error, "data.invalid", "data.invalid (ZodError)"],
    ["a storage error", new StorageError("request_failed", 503), "storage.error", "storage: request_failed (503)"],
    ["a password reset", new PasswordResetError("recover", 503), "password_reset.error", "password reset failed at recover (503)"],
    ["an export's own error", new JobError("export.failed", { message: "tenant t-1 does not exist" }), "export.failed", "tenant t-1 does not exist"],
  ])("gives %s a stable code and nothing raw", (_, error, code, message) => {
    const safe = toJobError(error, "req-1");
    expect(safe).toBeInstanceOf(JobError);
    expect(safe).toMatchObject({ name: "JobError", code, message, requestId: "req-1" });
    expectClean(everything(safe));
  });
});

describe("failedJob", () => {
  it("logs the same code, request id and cause it returns, and nothing raw", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const safe = failedJob(rawError({ code: "EENVELOPE" }), { queue: "email.send", jobId: "j-1", tenantId: "t-1", requestId: "req-1" });
    expect(err).toHaveBeenCalledTimes(1);
    const line = String(err.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({
      time: expect.any(String), level: "error", event: "job.failed", queue: "email.send", jobId: "j-1", tenantId: "t-1",
      requestId: "req-1", code: safe.code, message: safe.message, error: safe.cause,
    });
    expectClean(line);
  });

  it("uses the job's id as the request id when the job has none", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(failedJob(rawError(), { queue: "storage.sweep", jobId: "j-2" }).requestId).toBe("j-2");
  });
});

describe("deliverEmail's transport (D20)", () => {
  const invitation = { template: "invitation", tenantId: "a0000000-0000-0000-0000-000000000001", to: "ximena@destinataria.test", data: { inviterName: "Ximena Quetzal", acceptUrl: "http://localhost:3000/x" } };
  const deps = (transport: EmailDeps["transport"]): EmailDeps => ({
    branding: async () => ({ tenantName: "Acme", primaryColor: null, locale: "es", logo: null }),
    transport,
    from: "no-reply@scaliahr.localhost",
    appBaseUrl: "http://localhost:3000",
  });

  it("fails as smtp.error with the transport's code", async () => {
    const error = await deliverEmail(invitation, deps({ send: () => Promise.reject(rawError({ code: "ETIMEDOUT", command: "CONN" })), close: async () => {} })).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ code: "smtp.error", message: "smtp.error (Error ETIMEDOUT)", cause: { code: "ETIMEDOUT", command: "CONN" } });
    expectClean(everything(error as Error));
  });

  it("tells a mail server that is down by the system's code", async () => {
    const server = await new Promise<net.Server>((resolve) => {
      const listening: net.Server = net.createServer().listen(0, "127.0.0.1", () => resolve(listening));
    });
    const { port } = server.address() as net.AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    const transport = createSmtpTransport({ host: "127.0.0.1", port });
    await expect(deliverEmail(invitation, deps(transport))).rejects.toMatchObject({ code: "smtp.error", cause: { originalCode: "ECONNREFUSED", command: "CONN" } });
    await transport.close();
  });
});
