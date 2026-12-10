import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The docker job's step that fails when the PR's web logged 22P02 (invalid
// input syntax for a uuid) during the e2e or the k6 passes: /skills-hub passed
// "check-any" to can() as a user id, and only that log showed it. The step
// runs here, as ci.yml writes it, on a log with and without the error.

const CI = readFileSync(path.resolve(__dirname, "../../../../.github/workflows/ci.yml"), "utf8");
const STEP = "The web logged no invalid uuid (22P02)";
const D36_STEP = "The web's processes logged, shared the load and stop cleanly (D36)";
const ROLLBACK_STEP = "Rollback drill (D24)";

/** The docker job, split into its steps (each starts with "      - "). */
function dockerSteps(): string[] {
  const start = CI.indexOf("\n  docker:\n");
  if (start === -1) throw new Error("no docker job in ci.yml");
  const rest = CI.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
  const job = next === -1 ? rest : rest.slice(0, next + 1);
  return job.split("\n      - ").slice(1);
}
const stepName = (step: string) => /name: (.+)/.exec(step)?.[1] ?? "";

function runBlock(step: string): string {
  const lines = step.split("\n");
  const start = lines.findIndex((line) => line.trim() === "run: |");
  if (start === -1) throw new Error("the step has no `run: |` block");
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

function run(log: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "web-22p02-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, "web-d36.log"), log);
  const step = dockerSteps().find((s) => stepName(s) === STEP);
  if (!step) throw new Error(`no step "${STEP}" in the docker job`);
  return spawnSync("bash", ["-c", runBlock(step)], { encoding: "utf8", env: { ...process.env, RUNNER_TEMP: dir } });
}

const ERROR_LINE = JSON.stringify({
  level: "error",
  event: "authz.can_failed",
  pid: 41,
  message: 'Raw query failed. Code: `22P02`. Message: `invalid input syntax for type uuid: "check-any"`',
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
    const result = run(`${OK_LINE}\n${ERROR_LINE}\n${OK_LINE}\n`);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('invalid input syntax for type uuid: \\"check-any\\"');
    expect(result.stdout).toContain("::error::the web logged 22P02 (invalid input syntax for a uuid) 1 time(s)");
  });

  it("passes on a log without it", () => {
    const result = run(`${OK_LINE}\n${OK_LINE}\n`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("no 22P02 in the web's 2 log lines\n");
  });

  it("fails when the log is missing", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "web-22p02-"));
    dirs.push(dir);
    const step = dockerSteps().find((s) => stepName(s) === STEP) as string;
    const result = spawnSync("bash", ["-c", runBlock(step)], { encoding: "utf8", env: { ...process.env, RUNNER_TEMP: dir } });
    expect(result.status).not.toBe(0);
  });
});
