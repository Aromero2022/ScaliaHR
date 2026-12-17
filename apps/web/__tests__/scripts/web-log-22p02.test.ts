import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The steps that fail when the PR's web logged 22P02 (invalid input syntax for
// a uuid): /skills-hub passed "check-any" to can() as the target user id, and
// the page still rendered. D72: the docker job checks its web's log after the
// k6 passes, and each e2e shard its own web's log after the e2e, both with
// scripts/web-log-checks.sh. The steps run here, as ci.yml writes them, on a
// log with and without the error.

const REPO = path.resolve(__dirname, "../../../..");
const CI = readFileSync(path.join(REPO, ".github/workflows/ci.yml"), "utf8");
const STEP = "The web logged no invalid uuid (22P02)";
const D36_STEP = "The web's processes logged, shared the load and stop cleanly (D36)";
const ROLLBACK_STEP = "Rollback drill (D24)";
const SHARD_STEP = "The web's log of this shard names its processes and holds no 22P02 (D36)";
const E2E_STEP = "e2e with axe, zoom and screenshots (D44)";

/** A job of ci.yml, split into its steps (each starts with "      - "). */
function jobSteps(job: string): string[] {
  const start = CI.indexOf(`\n  ${job}:\n`);
  if (start === -1) throw new Error(`no ${job} job in ci.yml`);
  const rest = CI.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
  const body = next === -1 ? rest : rest.slice(0, next + 1);
  return body.split("\n      - ").slice(1);
}
const dockerSteps = () => jobSteps("docker");
const stepName = (step: string) => /name: (.+)/.exec(step)?.[1] ?? "";
function stepIn(job: string, name: string): string {
  const step = jobSteps(job).find((s) => stepName(s) === name);
  if (!step) throw new Error(`no step "${name}" in the ${job} job`);
  return step;
}

/** The step's `run:` command, one line or a `run: |` block, without its indentation. */
function runBlock(step: string): string {
  const lines = step.split("\n");
  const one = lines.find((line) => /^ {8}run: \S/.test(line) && line.trim() !== "run: |");
  if (one) return one.trim().slice("run: ".length);
  const start = lines.findIndex((line) => line.trim() === "run: |");
  if (start === -1) throw new Error("the step has no `run:`");
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "web-22p02-"));
  dirs.push(dir);
  return dir;
}

/** The docker job's step, on its log of the k6 passes. */
function run(log: string) {
  const dir = tempDir();
  writeFileSync(path.join(dir, "web-d36.log"), log);
  return spawnSync("bash", ["-c", runBlock(stepIn("docker", STEP))], { cwd: REPO, encoding: "utf8", env: { ...process.env, RUNNER_TEMP: dir } });
}

/**
 * An e2e shard's step, with a docker on the PATH whose `docker logs scaliahr-web-1`
 * prints the given log, as the shard's web would have written it.
 */
function runShard(log: string) {
  const dir = tempDir();
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(dir, "web.log"), log);
  writeFileSync(
    path.join(bin, "docker"),
    `#!/usr/bin/env bash\n[ "$*" = "logs scaliahr-web-1" ] || { echo "unexpected docker $*" >&2; exit 9; }\ncat "${path.join(dir, "web.log")}"\n`,
  );
  chmodSync(path.join(bin, "docker"), 0o755);
  const result = spawnSync("bash", ["-e", "-c", runBlock(stepIn("e2e", SHARD_STEP))], {
    cwd: REPO,
    encoding: "utf8",
    env: { ...process.env, RUNNER_TEMP: dir, PATH: `${bin}:${process.env.PATH}` },
  });
  let count: string | null = null;
  try {
    count = readFileSync(path.join(dir, "web-log", "app-lines.txt"), "utf8");
  } catch {
    count = null;
  }
  return { ...result, count };
}

// The two lines the web wrote in CI (job 6300394 of the #126) for one request
// to /skills-hub: Prisma's own line on stderr and the request.error event. The
// stack and the ids are shortened.
const PRISMA_LINE = 'Raw query failed. Code: `22P02`. Message: `ERROR: invalid input syntax for type uuid: "check-any"`';
const ERROR_LINE = JSON.stringify({
  time: "2026-12-10T01:38:31.150Z",
  level: "error",
  event: "request.error",
  pid: 14,
  requestId: "420346a6-0000-4000-8000-000000000000",
  method: "GET",
  path: "/skills-hub",
  routeType: "render",
  routePath: "/skills-hub",
  error: {
    name: "PrismaClientKnownRequestError",
    message:
      '\nInvalid `prisma.$queryRaw()` invocation:\n\n\nRaw query failed. Code: `22P02`. Message: `ERROR: invalid input syntax for type uuid: "check-any"`',
    code: "P2010",
    digest: "2856166269",
  },
});
const OK_LINE = JSON.stringify({ level: "info", event: "request.done", pid: 41, path: "/skills-hub", status: 200 });

describe("the docker job checks the web's log for 22P02", () => {
  it("runs after the D36 step saves the log, and before the rollback drill replaces the web", () => {
    const names = dockerSteps().map(stepName);
    const at = names.indexOf(STEP);
    expect(at).toBeGreaterThan(names.indexOf(D36_STEP));
    expect(names.indexOf(D36_STEP)).toBeGreaterThan(-1);
    expect(at).toBeLessThan(names.indexOf(ROLLBACK_STEP));
  });

  it("fails, with an annotation and the lines, when the web logged 22P02", () => {
    const result = run(`${OK_LINE}\n${PRISMA_LINE}\n${ERROR_LINE}\n${OK_LINE}\n`);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(PRISMA_LINE);
    expect(result.stdout).toContain('"event":"request.error"');
    expect(result.stdout).toContain("::error::the web logged 22P02 (invalid input syntax for a uuid) 2 time(s)");
  });

  it("also fails on the uuid error logged without its code", () => {
    const result = run(`${OK_LINE}\nERROR: invalid input syntax for type uuid: "check-any"\n`);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("1 time(s)");
  });

  it("passes on a log without it", () => {
    const result = run(`${OK_LINE}\n${OK_LINE}\n`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("no 22P02 in the web's 2 log lines\n");
  });

  it("fails when the log is missing", () => {
    const dir = tempDir();
    const result = spawnSync("bash", ["-c", runBlock(stepIn("docker", STEP))], { cwd: REPO, encoding: "utf8", env: { ...process.env, RUNNER_TEMP: dir } });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(`::error::the web's log is missing or empty: ${dir}/web-d36.log`);
  });

  it("fails when the log is empty", () => {
    const result = run("");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("::error::the web's log is missing or empty:");
  });
});

// The 4 tests above run the docker job's step; these run each e2e shard's.
describe("each e2e shard checks its web's log for 22P02 (D72)", () => {
  const STARTED = JSON.stringify({ level: "info", event: "web.process_started", workerPid: 41 });
  const STARTED_14 = JSON.stringify({ level: "info", event: "web.process_started", workerPid: 14 });

  it("runs after the shard's e2e, also when the e2e failed, on the stack the shard started", () => {
    const names = jobSteps("e2e").map(stepName);
    expect(names.indexOf(SHARD_STEP)).toBe(names.indexOf(E2E_STEP) + 1);
    const step = stepIn("e2e", SHARD_STEP);
    expect(step).toContain("if: ${{ !cancelled() && steps.stack.outcome == 'success' }}");
    expect(stepIn("e2e", "Start the local stack on the PR's images (npm run local:up -- --prebuilt)")).toMatch(/^ {8}id: stack$/m);
    expect(runBlock(step)).toContain('bash scripts/web-log-checks.sh no-22p02 "$RUNNER_TEMP/web-e2e.log"');
  });

  it("fails, with an annotation and the lines, when the web logged 22P02", () => {
    const result = runShard(`${STARTED}\n${STARTED_14}\n${OK_LINE}\n${PRISMA_LINE}\n${ERROR_LINE}\n`);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(PRISMA_LINE);
    expect(result.stdout).toContain("::error::the web logged 22P02 (invalid input syntax for a uuid) 2 time(s)");
  });

  it("passes on a log without it", () => {
    const result = runShard(`${STARTED}\n${OK_LINE}\n`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("no 22P02 in the web's 2 log lines");
  });

  it("fails when the web's log is empty", () => {
    const result = runShard("");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("::error::the web's log is missing or empty:");
  });
});
