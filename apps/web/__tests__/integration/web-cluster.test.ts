import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D36 (#107): runtime/cluster.cjs, the image's entry, runs the server in
 * WEB_PROCESSES processes that share one port. The real file runs here against
 * a stand-in for Next's server.js, laid out as in the image (apps/web/cluster.cjs
 * next to server.js, node_modules at the root): the processes it starts, what it
 * does when one dies or keeps dying, how it stops, and that the rate limiter of
 * D28 still counts once across processes, in the local database as prisma_app.
 * Also that a revoked permission (D63) stops at the next request in both
 * processes: what can() reads (rbp_context) and the EC write itself.
 */

const env = integrationEnv();
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const ROOT = mkdtempSync(path.join(tmpdir(), "web-cluster-"));
const APP = path.join(ROOT, "apps/web");
mkdirSync(APP, { recursive: true });
copyFileSync(path.join(REPO, "apps/web/runtime/cluster.cjs"), path.join(APP, "cluster.cjs"));
symlinkSync(path.join(REPO, "node_modules"), path.join(ROOT, "node_modules"), "dir");
// Like Next's server.js: listens on PORT and exits 0 on SIGTERM and SIGINT (or
// STUB_STOP_CODE, or not at all with STUB_IGNORE_SIGTERM). With STUB_NO_HANDLERS it
// has no handlers, like a process still booting: the signal itself ends it.
writeFileSync(
  path.join(APP, "server.js"),
  `"use strict";
const http = require("node:http");
const pg = require("pg");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://stub");
  const body = { pid: process.pid, webProcessId: process.env.WEB_PROCESS_ID };
  try {
    if (url.pathname === "/consume") {
      const { rows } = await pool.query(
        "SELECT public.rate_limit_consume($1, 'cluster_d36', $2::int, 60) AS retry_after",
        [url.searchParams.get("key"), Number(url.searchParams.get("max"))],
      );
      body.retryAfter = rows[0].retry_after;
    }
    if (url.pathname === "/can") {
      // What can() reads on every request (D47): rbp_context, as prisma_app, with no cache between requests.
      const { rows } = await pool.query("SELECT public.rbp_context($1::uuid, $2::uuid) AS ctx", [
        url.searchParams.get("tenant"),
        url.searchParams.get("user"),
      ]);
      if (!rows[0].ctx) throw new Error("rbp_context returned nothing");
      const permissions = rows[0].ctx.permissions ?? [];
      body.allowed = permissions.some((p) => p.permission_key === url.searchParams.get("key") && p.action === "edit");
    }
    if (url.pathname === "/write") {
      // An EC write as the signed-in user, through the Data API, as the app's server code does.
      const response = await fetch(process.env.SUPABASE_URL + "/rest/v1/rpc/insert_effective_record", {
        method: "POST",
        headers: {
          apikey: process.env.SUPABASE_ANON_KEY,
          authorization: "Bearer " + url.searchParams.get("token"),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          p_table: "ec_personal_information",
          p_user_id: url.searchParams.get("subject"),
          p_data: { first_name: "Ana", last_name: "Cluster", event_reason: "DATA_CHANGE" },
          p_start: url.searchParams.get("start"),
        }),
      });
      const answer = await response.json();
      body.writeStatus = response.status;
      body.writeCode = response.ok ? null : answer.code;
    }
    res.writeHead(200, { "content-type": "application/json", connection: "close" }).end(JSON.stringify(body));
  } catch (error) {
    res.writeHead(500, { connection: "close" }).end(String(error));
  }
});
server.listen(Number(process.env.PORT), "127.0.0.1", () => console.log(JSON.stringify({ event: "stub.listening", pid: process.pid })));
for (const signal of process.env.STUB_NO_HANDLERS ? [] : ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => { if (!process.env.STUB_IGNORE_SIGTERM) process.exit(Number(process.env.STUB_STOP_CODE ?? 0)); });
}
`,
);

interface Line {
  event?: string;
  level?: string;
  pid?: number;
  workerPid?: number;
  code?: number | null;
  signal?: string | null;
  message?: string;
}

interface Run {
  child: ChildProcess;
  port: number;
  lines: Line[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const runs: Run[] = [];

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function start(extra: Record<string, string> = {}): Promise<Run> {
  const port = await freePort();
  // As in the image (apps/web/Dockerfile): production, with only what the processes read.
  const childEnv: NodeJS.ProcessEnv = { NODE_ENV: "production", PATH: process.env.PATH, PORT: String(port), DATABASE_URL: env.prismaAppDbUrl, ...extra };
  const child = spawn(process.execPath, [path.join(APP, "cluster.cjs")], {
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: Line[] = [];
  for (const stream of [child.stdout!, child.stderr!]) {
    let rest = "";
    stream.on("data", (chunk: Buffer) => {
      const parts = (rest + chunk.toString()).split("\n");
      rest = parts.pop() ?? "";
      for (const part of parts) {
        try {
          lines.push(JSON.parse(part) as Line);
        } catch {
          lines.push({ message: part });
        }
      }
    });
  }
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const run = { child, port, lines, exited };
  runs.push(run);
  return run;
}

async function waitFor<T>(what: string, check: () => T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const events = (run: Run, event: string) => run.lines.filter((line) => line.event === event);
const listening = (run: Run, count: number) => waitFor(`${count} listening`, () => events(run, "stub.listening").length >= count);

/** One request on its own connection, so the primary hands it to the next process in turn. */
interface Answer {
  pid: number;
  webProcessId: string;
  retryAfter?: number;
  allowed?: boolean;
  writeStatus?: number;
  writeCode?: string | null;
}

function get(run: Run, pathAndQuery: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: run.port, path: pathAndQuery, agent: false }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => (res.statusCode === 200 ? resolve(JSON.parse(body)) : reject(new Error(`${res.statusCode}: ${body}`))));
      })
      .on("error", reject);
  });
}

async function servingPids(run: Run, requests = 12): Promise<Set<number>> {
  const pids = new Set<number>();
  for (let i = 0; i < requests; i++) {
    const answer = await get(run, "/");
    expect(answer.webProcessId).toBe(String(answer.pid));
    pids.add(answer.pid);
  }
  return pids;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const started = (run: Run) => events(run, "web.process_started").map((line) => line.workerPid!);

async function stopped(run: Run, signal: NodeJS.Signals = "SIGTERM") {
  const startedAt = Date.now();
  run.child.kill(signal);
  const result = await run.exited;
  return { ...result, seconds: (Date.now() - startedAt) / 1000 };
}

afterEach(async () => {
  for (const run of runs.splice(0)) {
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill("SIGKILL");
    for (const pid of started(run)) if (alive(pid)) process.kill(pid, "SIGKILL");
  }
});

afterAll(async () => {
  rmSync(ROOT, { recursive: true, force: true });
  const db = new pg.Client({ connectionString: env.dbUrl });
  await db.connect();
  try {
    await db.query("DELETE FROM public.rate_limits WHERE action = 'cluster_d36'");
  } finally {
    await db.end();
  }
});

describe("web processes (D36)", () => {
  it("starts 2 processes by default; each answers and logs with its own id", async () => {
    const run = await start();
    await listening(run, 2);
    expect(events(run, "web.starting")).toEqual([expect.objectContaining({ level: "info", processes: 2, pid: run.child.pid })]);
    expect(new Set(started(run)).size).toBe(2);
    expect(await servingPids(run)).toEqual(new Set(started(run)));
    expect(await stopped(run)).toMatchObject({ code: 0 });
  });

  it("stops on SIGINT as on SIGTERM: each process exits 0, then the primary", async () => {
    const run = await start();
    await listening(run, 2);
    expect(await stopped(run, "SIGINT")).toMatchObject({ code: 0, signal: null });
    expect(events(run, "web.stopping")).toEqual([expect.objectContaining({ level: "info", signal: "SIGINT", processes: 2 })]);
    expect(events(run, "web.process_stopped").map((line) => [line.level, line.code])).toEqual([
      ["info", 0],
      ["info", 0],
    ]);
  });

  it("counts a process that dies of the stop signal itself (still booting) as a clean stop", async () => {
    const run = await start({ STUB_NO_HANDLERS: "1" });
    await listening(run, 2);
    expect(await stopped(run)).toMatchObject({ code: 0, signal: null });
    expect(events(run, "web.process_stopped").map((line) => [line.level, line.code, line.signal])).toEqual([
      ["info", null, "SIGTERM"],
      ["info", null, "SIGTERM"],
    ]);
  });

  it("exits 1 when a process ends its stop with another code", async () => {
    const run = await start({ STUB_STOP_CODE: "3" });
    await listening(run, 2);
    expect(await stopped(run)).toMatchObject({ code: 1, signal: null });
    expect(events(run, "web.process_stopped")).toEqual([
      expect.objectContaining({ level: "error", code: 3 }),
      expect.objectContaining({ level: "error", code: 3 }),
    ]);
  });

  it.each([
    ["1", 1],
    ["3", 3],
  ])("starts WEB_PROCESSES=%s processes", async (raw, count) => {
    const run = await start({ WEB_PROCESSES: raw });
    await listening(run, count);
    expect(await servingPids(run, 4 * count)).toEqual(new Set(started(run)));
    expect(started(run)).toHaveLength(count);
    expect(await stopped(run)).toMatchObject({ code: 0 });
  });

  it.each(["0", "5", "abc", "2.5", " 2"])("refuses WEB_PROCESSES=%j: exits 1 naming the variable, starts nothing", async (raw) => {
    const run = await start({ WEB_PROCESSES: raw });
    expect(await run.exited).toEqual({ code: 1, signal: null });
    expect(events(run, "web.config_invalid")).toEqual([
      expect.objectContaining({ level: "error", message: "Invalid web environment: WEB_PROCESSES: must be a whole number from 1 to 4" }),
    ]);
    expect(started(run)).toEqual([]);
  });

  it("replaces a process that dies and logs it with both ids", async () => {
    const run = await start();
    await listening(run, 2);
    const [victim, survivor] = started(run);
    process.kill(victim, "SIGKILL");
    await waitFor("the replacement", () => started(run).length === 3);
    expect(events(run, "web.process_exited")).toEqual([
      expect.objectContaining({ level: "error", pid: run.child.pid, workerPid: victim, code: null, signal: "SIGKILL" }),
    ]);
    await listening(run, 3);
    const replacement = started(run)[2];
    expect(await servingPids(run)).toEqual(new Set([survivor, replacement]));
    expect(await stopped(run)).toMatchObject({ code: 0 });
  });

  it("gives up after 3 unexpected exits within 60 s: stops the rest and exits 1", async () => {
    const run = await start();
    await listening(run, 2);
    const [first, second] = started(run);
    process.kill(first, "SIGKILL");
    process.kill(second, "SIGKILL");
    await waitFor("both replacements", () => started(run).length === 4);
    await listening(run, 4);
    process.kill(started(run)[2], "SIGKILL");
    expect(await run.exited).toEqual({ code: 1, signal: null });
    expect(events(run, "web.process_exited")).toHaveLength(3);
    expect(events(run, "web.crash_loop")).toEqual([expect.objectContaining({ level: "error", exits: 3, windowSeconds: 60 })]);
    expect(started(run).filter(alive)).toEqual([]);
  });

  it("stops cleanly on SIGTERM while a replacement is pending, and starts nothing after", async () => {
    const run = await start();
    await listening(run, 2);
    const [victim, survivor] = started(run);
    process.kill(victim, "SIGKILL");
    await waitFor("the exit", () => events(run, "web.process_exited").length === 1);
    const result = await stopped(run);
    expect(result).toMatchObject({ code: 0, signal: null });
    expect(result.seconds).toBeLessThan(5);
    expect(started(run)).toEqual([victim, survivor]);
    expect(events(run, "web.process_stopped")).toEqual([expect.objectContaining({ level: "info", workerPid: survivor, code: 0 })]);
    expect(alive(survivor)).toBe(false);
  });

  it("kills processes still running 10 s after SIGTERM and exits 1", async () => {
    const run = await start({ STUB_IGNORE_SIGTERM: "1" });
    await listening(run, 2);
    const result = await stopped(run);
    expect(result).toMatchObject({ code: 1, signal: null });
    expect(result.seconds).toBeGreaterThanOrEqual(10);
    expect(result.seconds).toBeLessThan(13);
    expect(events(run, "web.stop_timeout")).toEqual([
      expect.objectContaining({ level: "error", timeoutSeconds: 10, killed: expect.arrayContaining(started(run)) }),
    ]);
    await waitFor("the processes to die", () => started(run).every((pid) => !alive(pid)), 2_000);
  }, 20_000);
});

describe("rate limiter across processes (D28, D36)", () => {
  it("counts in the database: of 2 × max concurrent attempts through both processes, exactly max pass", async () => {
    const run = await start();
    await listening(run, 2);
    const key = randomUUID();
    const max = 5;
    const answers = await Promise.all(Array.from({ length: 2 * max }, () => get(run, `/consume?key=${key}&max=${max}`)));
    expect(new Set(answers.map((answer) => answer.pid))).toEqual(new Set(started(run)));
    expect(answers.filter((answer) => answer.retryAfter === 0)).toHaveLength(max);
    expect(answers.filter((answer) => (answer.retryAfter ?? 0) > 0)).toHaveLength(max);
    expect(await stopped(run)).toMatchObject({ code: 0 });
  });
});

describe("a revoked permission across processes (D36, D63)", () => {
  const db = new pg.Client({ connectionString: env.dbUrl });
  const world = new TestWorld(env, db);
  let tenant: TestTenant;
  let writer: TestUser;
  let role: { roleId: string; groupId: string };
  let softWriter: TestUser;
  let softRole: { roleId: string; groupId: string };
  let day = 0;
  const nextStart = () => new Date(Date.UTC(2028, 0, 1) + ++day * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    await db.connect();
    tenant = await world.createTenant();
    writer = await world.addMember(tenant.id, "employee");
    role = await world.createCustomRole(tenant.id, [["ec.manage_employees", "edit"]], "all");
    await world.grantRoleTo(tenant.id, role, writer.userId);
    softWriter = await world.addMember(tenant.id, "employee");
    softRole = await world.createCustomRole(tenant.id, [["ec.manage_employees", "edit"]], "all");
    await world.grantRoleTo(tenant.id, softRole, softWriter.userId);
  }, 60_000);

  afterAll(async () => {
    try {
      await world.cleanup();
    } finally {
      await db.end();
    }
  });

  const can = (run: Run, who: TestUser = writer) =>
    get(run, `/can?tenant=${tenant.id}&user=${who.userId}&key=ec.manage_employees`);
  const write = (run: Run, who: TestUser = writer) =>
    get(run, `/write?token=${who.token}&subject=${tenant.employee.userId}&start=${nextStart()}`);

  it("stops at the next request in both processes, for can() and for the write itself", async () => {
    const run = await start({ SUPABASE_URL: env.supabaseUrl, SUPABASE_ANON_KEY: env.anonKey });
    await listening(run, 2);

    // One person's records are written in order: each closes the one before it.
    const inTurn = async (ask: (run: Run) => Promise<Answer>, times: number) => {
      const answers: Answer[] = [];
      for (let i = 0; i < times; i++) answers.push(await ask(run));
      return answers;
    };

    const checksBefore = await inTurn(can, 4);
    expect(new Set(checksBefore.map((a) => a.pid))).toEqual(new Set(started(run)));
    expect(checksBefore.map((a) => a.allowed)).toEqual(Array(4).fill(true));
    const writesBefore = await inTurn(write, 4);
    expect(new Set(writesBefore.map((a) => a.pid))).toEqual(new Set(started(run)));
    expect(writesBefore.map((a) => [a.writeStatus, a.writeCode])).toEqual(Array(4).fill([200, null]));

    await db.query("DELETE FROM public.role_permissions WHERE role_id = $1", [role.roleId]);

    const checks = await inTurn(can, 6);
    expect(new Set(checks.map((a) => a.pid))).toEqual(new Set(started(run)));
    expect(checks.map((a) => a.allowed)).toEqual(Array(6).fill(false));

    const writes = await inTurn(write, 6);
    expect(new Set(writes.map((a) => a.pid))).toEqual(new Set(started(run)));
    expect(writes.map((a) => a.writeCode)).toEqual(Array(6).fill("42501"));

    expect(await stopped(run)).toMatchObject({ code: 0 });
  }, 30_000);
  // D63, PR 2a: the app revokes by soft delete, through prisma_app with the administrator's claims.
  it("stops at the next request in both processes when the grant is soft-deleted through prisma_app", async () => {
    const run = await start({ SUPABASE_URL: env.supabaseUrl, SUPABASE_ANON_KEY: env.anonKey });
    await listening(run, 2);
    const inTurn = async (ask: (run: Run) => Promise<Answer>, times: number) => {
      const answers: Answer[] = [];
      for (let i = 0; i < times; i++) answers.push(await ask(run));
      return answers;
    };
    const checksBefore = await inTurn((r) => can(r, softWriter), 4);
    expect(checksBefore.map((a) => a.allowed)).toEqual(Array(4).fill(true));
    const writesBefore = await inTurn((r) => write(r, softWriter), 4);
    expect(writesBefore.map((a) => [a.writeStatus, a.writeCode])).toEqual(Array(4).fill([200, null]));

    const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
    await app.connect();
    try {
      await app.query("BEGIN");
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: tenant.admin.authId, tenant_id: tenant.id, role: "authenticated" }),
      ]);
      const { rowCount } = await app.query("UPDATE public.role_grants SET deleted_at = now() WHERE role_id = $1", [softRole.roleId]);
      expect(rowCount).toBe(1);
      await app.query("COMMIT");
    } finally {
      await app.end();
    }

    const checks = await inTurn((r) => can(r, softWriter), 6);
    expect(new Set(checks.map((a) => a.pid))).toEqual(new Set(started(run)));
    expect(checks.map((a) => a.allowed)).toEqual(Array(6).fill(false));
    const writes = await inTurn((r) => write(r, softWriter), 6);
    expect(new Set(writes.map((a) => a.pid))).toEqual(new Set(started(run)));
    expect(writes.map((a) => a.writeCode)).toEqual(Array(6).fill("42501"));

    expect(await stopped(run)).toMatchObject({ code: 0 });
  }, 30_000);
});
