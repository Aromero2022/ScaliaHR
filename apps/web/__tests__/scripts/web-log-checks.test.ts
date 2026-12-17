import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * D36, D72: scripts/web-log-checks.sh. Every app log line of the web names a
 * web process that started (pids), in the docker job's log of its k6 passes,
 * which has none (k6 makes the web write none), and in each e2e shard's log,
 * which writes its count for the e2e-report job; there the shards' counts must
 * add up to more than 0 (app-lines), or the check had nothing to check.
 * no-22p02 is in web-log-22p02.test.ts.
 */

const REPO = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(REPO, "scripts/web-log-checks.sh");
const CI = readFileSync(path.join(REPO, ".github/workflows/ci.yml"), "utf8");
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "web-log-checks-"));
  dirs.push(dir);
  return dir;
};
const run = (...args: string[]) => spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8" });

const line = (value: object) => JSON.stringify(value);
const STARTED = (pid: number) => line({ level: "info", event: "web.process_started", workerPid: pid });
const APP = (pid: number, event = "auth.sign_in_failed") => line({ level: "warn", event, pid });

function log(...lines: string[]) {
  const file = path.join(temp(), "web.log");
  writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

describe("pids: every app log line names a web process that started (D36)", () => {
  it("passes and writes the count of app lines, skipping lines that are not JSON events", () => {
    const count = path.join(temp(), "app-lines.txt");
    const result = run("pids", log(STARTED(41), STARTED(14), "Next.js ready", APP(41), APP(14, "request.error"), line({ msg: "sin evento" })), count);
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toBe("2 app log lines, from processes 41, 14; processes started: 41, 14\n");
    expect(readFileSync(count, "utf8")).toBe("2\n");
  });

  it("passes on a log with no app line, as the docker job's after k6, and writes 0", () => {
    const count = path.join(temp(), "app-lines.txt");
    const result = run("pids", log(STARTED(41), STARTED(14), line({ event: "web.process_stopped", pid: 14 })), count);
    expect(result.status, result.stdout).toBe(0);
    expect(readFileSync(count, "utf8")).toBe("0\n");
    expect(run("pids", log(STARTED(41))).status).toBe(0);
  });

  it("fails on an app line from a process that never said it started, and writes no count", () => {
    const count = path.join(temp(), "app-lines.txt");
    const result = run("pids", log(STARTED(41), APP(41), APP(99, "request.error")), count);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("::error::1 app log line(s) without the pid of a web process, the first: request.error");
    expect(() => readFileSync(count, "utf8")).toThrow();
  });

  it("fails on a start without a whole pid, which would let an app line without one through", () => {
    for (const workerPid of [undefined, "41", 0, 4.5]) {
      const count = path.join(temp(), "app-lines.txt");
      const result = run("pids", log(STARTED(41), line({ level: "info", event: "web.process_started", workerPid }), line({ level: "warn", event: "request.error" })), count);
      expect(result.status, String(workerPid)).toBe(1);
      expect(result.stdout).toBe("::error::1 web.process_started line(s) without a whole workerPid\n");
      expect(() => readFileSync(count, "utf8")).toThrow();
    }
  });

  it("fails on a missing or empty log", () => {
    const missing = path.join(temp(), "none.log");
    expect(run("pids", missing).stdout).toBe(`::error::the web's log is missing or empty: ${missing}\n`);
    const empty = path.join(temp(), "empty.log");
    writeFileSync(empty, "");
    expect(run("pids", empty).status).toBe(1);
  });
});

describe("app-lines: the shards' web logs had app lines to check (D36, D72)", () => {
  function counts(values: Record<number, string>) {
    const dir = temp();
    for (const [n, value] of Object.entries(values)) {
      mkdirSync(path.join(dir, `web-log-shard-${n}`));
      writeFileSync(path.join(dir, `web-log-shard-${n}`, "app-lines.txt"), value);
    }
    return dir;
  }

  it("adds up every shard's count", () => {
    const result = run("app-lines", counts({ 1: "0\n", 2: "3\n", 3: "0\n", 4: "12\n" }), "4");
    expect(result.status, result.stdout).toBe(0);
    expect(result.stdout).toBe("15 app log lines across the 4 shards' web logs, each with the pid of a web process\n");
  });

  it.each([
    ["a total of 0", { 1: "0\n", 2: "0\n" }, "::error::no shard's web log has an app log line: the D36 pid check had nothing to check"],
    ["a shard without its count", { 1: "3\n" }, "::error::shard 2's count of app log lines is missing or not a number"],
    ["a count that is not a number", { 1: "3\n", 2: "tres\n" }, "::error::shard 2's count of app log lines is missing or not a number"],
    ["an empty count", { 1: "3\n", 2: "" }, "::error::shard 2's count of app log lines is missing or not a number"],
  ])("fails on %s", (_case, values, message) => {
    const result = run("app-lines", counts(values), "2");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(message);
  });

  it.each(["0", "", "dos"])("refuses a shard count of %j", (count) => {
    const result = run("app-lines", counts({ 1: "3\n" }), count);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain("::error::the shard count must be a whole number above 0");
  });

  it("refuses an unknown check or missing arguments", () => {
    for (const args of [["pids"], ["sum", "x"], ["app-lines", "x"], ["pids", "a", "b", "c"]]) {
      const result = run(...args);
      expect(result.status, args.join(" ")).toBe(2);
      expect(result.stderr).toContain("usage: bash scripts/web-log-checks.sh");
    }
  });
});

describe("where CI runs the checks (D36, D72)", () => {
  const job = (name: string) => {
    const start = CI.indexOf(`\n  ${name}:\n`);
    if (start === -1) throw new Error(`no ${name} job in ci.yml`);
    const rest = CI.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };
  const matrix = () => {
    const shards = /\n {8}shard: \[([\d, ]+)\]\n/.exec(job("e2e"))?.[1];
    if (!shards) throw new Error("no shard matrix in the e2e job");
    return shards.split(",").map((n) => Number(n.trim()));
  };

  it("checks the docker job's log after k6 without a count, and each shard's with one, uploaded as web-log-shard-<n>", () => {
    expect(job("docker")).toContain('bash scripts/web-log-checks.sh pids "$RUNNER_TEMP/web-d36.log"\n');
    expect(job("e2e")).toContain('bash scripts/web-log-checks.sh pids "$RUNNER_TEMP/web-e2e.log" "$RUNNER_TEMP/web-log/app-lines.txt"\n');
    expect(job("e2e")).toContain("name: web-log-shard-${{ matrix.shard }}\n          path: ${{ runner.temp }}/web-log/app-lines.txt\n          if-no-files-found: error\n");
  });

  it("adds up the counts in the e2e-report job, of as many shards as the e2e job's matrix has", () => {
    expect(matrix()).toEqual(Array.from({ length: matrix().length }, (_, i) => i + 1));
    expect(job("e2e-report")).toContain(`run: bash scripts/web-log-checks.sh app-lines "$RUNNER_TEMP/web-log" ${matrix().length}\n`);
    expect(job("e2e-report")).toContain("pattern: web-log-shard-*\n          path: ${{ runner.temp }}/web-log\n");
  });
});
