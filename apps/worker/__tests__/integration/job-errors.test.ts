import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import net from "node:net";
import pg from "pg";
import type { PgBoss } from "pg-boss";
import { storageConfigFromEnv } from "@scaliahr/storage";
import { QUEUES } from "../../src/queues.js";
import { startWorker } from "../../src/worker.js";

// D20, D27: what a failed email.send leaves in pg-boss's rows (the job's and its dead letter copy's output) and in
// the JSON log. The worker is the real one, with nodemailer, against the local database; the mail server is a socket
// that refuses each message with a reply that quotes the address, the names, the subject and the body.

function localUrl(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing: source scripts/supabase-test-env.sh first.`);
  if (!["127.0.0.1", "localhost"].includes(new URL(value).hostname)) {
    throw new Error(`${name} must point to the local Supabase stack`);
  }
  return value;
}

localUrl("STORAGE_S3_URL");
const admin = new pg.Client({ connectionString: localUrl("SUPABASE_TEST_DB_URL") });
const tenantId = randomUUID();
const ADDRESS = "ximena.quetzal@destinataria.test";
const PERSON = "Ximena Quetzalcóatl";
const ACTOR = "Baltazar Tlacuache";
/** Subject and body words a server may quote back. */
const QUOTED = "Asunto Reconocible y Cuerpo Reconocible";
const REPLY = `<${ADDRESS}> ${PERSON} ${ACTOR} ${QUOTED}`;
const SENSITIVE = [ADDRESS, "ximena.quetzal", "destinataria", "Ximena", "Quetzalc", "Baltazar", "Tlacuache", "Reconocible"];

/** A reply of several lines, one of them posing as a position in the code: nodemailer copies it into the stack as it is. */
const refuse = (code: number, status: string) =>
  `${code}-${status} ${REPLY}\r\n    at /apps/${ADDRESS}/Ximena.Quetzalc:1:1\r\n${code} ${status} ${REPLY}\r\n`;

type Refusal = "greeting" | "sender" | "recipient" | "message" | "cut";
let refusal: Refusal = "recipient";
let sessions = 0;
const logged: string[] = [];
const jobIds: string[] = [];
let smtp: net.Server;
let worker: PgBoss;

function refusingSmtp(): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      sessions += 1;
      socket.on("error", () => undefined);
      socket.write(refusal === "greeting" ? refuse(554, "5.7.1") : "220 test ESMTP\r\n");
      let buffer = "";
      let inData = false;
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const command = line.toUpperCase();
          if (inData) {
            if (line !== ".") continue;
            inData = false;
            if (refusal === "cut") socket.destroy();
            else socket.write(refuse(554, "5.6.0"));
          } else if (command.startsWith("MAIL FROM") && refusal === "sender") {
            socket.write(refuse(553, "5.1.8"));
          } else if (command.startsWith("RCPT TO") && refusal === "recipient") {
            socket.write(refuse(550, "5.1.1"));
          } else if (command.startsWith("DATA")) {
            inData = true;
            socket.write("354 go ahead\r\n");
          } else socket.write("250 ok\r\n");
        }
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

interface JobRow {
  state: string;
  retry_count: number;
  waits: boolean;
  output: Record<string, unknown> | null;
}

async function send(retryLimit?: number): Promise<string> {
  const data = {
    template: "account_password_reset_notice",
    tenantId,
    to: ADDRESS,
    data: { event: "temporary_password_set", personName: PERSON, employeeId: "E-77", actorName: ACTOR },
  };
  const id = await worker.send(QUEUES.email, data, retryLimit === undefined ? {} : { retryLimit });
  if (!id) throw new Error("send() returned no job id");
  jobIds.push(id);
  return id;
}

/** The job's row once an attempt failed, read from the database and not through pg-boss. */
async function failedRow(id: string): Promise<JobRow> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { rows } = await admin.query<JobRow>(
      "SELECT state::text, retry_count, start_after > now() AS waits, output FROM pgboss.job WHERE name = $1 AND id = $2",
      [QUEUES.email, id],
    );
    if (rows[0] && ["retry", "failed", "completed"].includes(rows[0].state)) return rows[0];
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`email job ${id} did not fail`);
}

function failedLines(id: string): Record<string, unknown>[] {
  return logged
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "job.failed" && line.jobId === id);
}

function expectNothingSensitive(text: string): void {
  for (const value of SENSITIVE) expect(text).not.toContain(value);
}

beforeAll(async () => {
  await admin.connect();
  await admin.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Errores de correo', $2)", [tenantId, `it-${tenantId.slice(0, 8)}`]);
  for (const method of ["log", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
  }
  smtp = await refusingSmtp();
  worker = await startWorker({
    databaseUrl: localUrl("WORKER_TEST_DB_URL"),
    email: {
      smtp: { host: "127.0.0.1", port: (smtp.address() as net.AddressInfo).port },
      from: "no-reply@scaliahr.localhost",
      appBaseUrl: "http://localhost:3000",
      linkSecret: "test-link-secret-0000000000000000000000000000000",
    },
    backupDir: "/nonexistent",
    auth: { url: "http://127.0.0.1:1", anonKey: "unused-anon-key-for-tests-0000" },
    storage: storageConfigFromEnv(process.env),
  });
});

beforeEach(() => {
  logged.length = 0;
  sessions = 0;
});

afterAll(async () => {
  await worker?.stop({ graceful: true, timeout: 5_000 });
  vi.restoreAllMocks();
  await new Promise((resolve) => (smtp ? smtp.close(resolve) : resolve(undefined)));
  await admin.query("DELETE FROM pgboss.job WHERE id = ANY($1::uuid[]) OR source_id = ANY($1::uuid[])", [jobIds]);
  await admin.query("DELETE FROM public.tenants WHERE id = $1", [tenantId]);
  await admin.end();
});

describe("a failed email.send in the database and in the log (D20, D27)", () => {
  const cases: { on: Refusal; cause: Record<string, unknown> }[] = [
    { on: "greeting", cause: { code: "EPROTOCOL", responseCode: 554, enhancedStatus: "5.7.1", command: "CONN" } },
    { on: "sender", cause: { code: "EENVELOPE", responseCode: 553, enhancedStatus: "5.1.8", command: "MAIL FROM" } },
    { on: "recipient", cause: { code: "EENVELOPE", responseCode: 550, enhancedStatus: "5.1.1", command: "RCPT TO" } },
    { on: "message", cause: { code: "EMESSAGE", responseCode: 554, enhancedStatus: "5.6.0", command: "DATA" } },
    { on: "cut", cause: { code: "ECONNECTION", command: "CONN" } },
  ];

  it.each(cases)("a failure at the $on keeps its cause and none of the message", async ({ on, cause }) => {
    refusal = on;
    const id = await send(0);
    const row = await failedRow(id);
    expect(sessions).toBe(1);
    expect(row.state).toBe("failed");

    // The whole row holds the payload (the address, the names) until pg-boss deletes it: only the output is the error's.
    expectNothingSensitive(JSON.stringify(row.output));
    expect(row.output).toMatchObject({ name: "JobError", code: "smtp.error", requestId: id, cause: { name: "Error", ...cause } });

    const { rows: dead } = await admin.query<{ source_output: unknown }>(
      "SELECT source_output FROM pgboss.job WHERE name = 'system.dead_letter' AND source_id = $1",
      [id],
    );
    expect(dead).toHaveLength(1);
    expect(dead[0].source_output).toEqual(row.output);

    expect(failedLines(id)).toEqual([
      expect.objectContaining({ level: "error", queue: QUEUES.email, tenantId, requestId: id, code: "smtp.error", error: expect.objectContaining(cause) }),
    ]);
    expectNothingSensitive(logged.join("\n"));
  });

  it("is still tried again as the queue says, with the same output while it waits", async () => {
    refusal = "recipient";
    const id = await send();
    const row = await failedRow(id);
    expect(row).toMatchObject({ state: "retry", retry_count: 0, waits: true });
    expectNothingSensitive(JSON.stringify(row.output));
    expect(row.output).toMatchObject({ code: "smtp.error", requestId: id });
  });
});
