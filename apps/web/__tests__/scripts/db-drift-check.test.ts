import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

/**
 * The drift detector compares supabase/migrations with the history of the
 * remote dev database through a read-only role. It runs unattended in a public
 * repository: it must never write, never call a database it cannot read "up to
 * date", and never print the connection string.
 */

const REPO = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(REPO, "scripts/db-drift-check.sh");
const URL = "postgresql://drift_user_zq:S3cretPw-zq@db-host-zq.example.invalid:5432/postgres";
const URL_PARTS = /drift_user_zq|S3cretPw-zq|db-host-zq|postgresql:\/\//;

const FILES = ["20260101000000_first.sql", "20260102000000_second_part.sql", "20260103000000_third.sql"];
const VERSIONS = FILES.map((file) => file.split("_")[0]);

const root = mkdtempSync(path.join(tmpdir(), "db-drift-check-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const calls = path.join(root, "calls.log");

mkdirSync(path.join(root, "supabase/migrations"), { recursive: true });
for (const file of [...FILES, "README.md"]) writeFileSync(path.join(root, "supabase/migrations", file), "SELECT 1;\n");

// Like psql, the stub reports BEGIN and COMMIT as their own lines unless -q.
writeFileSync(
  path.join(root, "psql"),
  `#!/usr/bin/env bash
argv="$*"
printf 'CALL %s\\n' "\${argv//$'\\n'/ }" >> "${calls}"
printf 'PGOPTIONS %s\\n' "\${PGOPTIONS:-}" >> "${calls}"
if [ ! -t 0 ]; then
  input="$(cat)"
  printf 'STDIN %s\\n' "\${input//$'\\n'/ }" >> "${calls}"
fi
quiet=0
for arg in "$@"; do
  case "$arg" in --quiet) quiet=1 ;; --*) ;; -c*) ;; -*q*) quiet=1 ;; esac
done
tags=0
if [ "$quiet" = 0 ] && [[ "$argv \${input:-}" == *BEGIN* ]]; then tags=1; fi
if [ "$tags" = 1 ]; then echo BEGIN; fi
if [ -n "\${STUB_OUTPUT:-}" ]; then printf '%s\\n' "$STUB_OUTPUT"; fi
if [ "$tags" = 1 ]; then echo COMMIT; fi
if [ -n "\${STUB_STDERR:-}" ]; then printf '%s\\n' "$STUB_STDERR" >&2; fi
exit "\${STUB_EXIT:-0}"
`,
);
chmodSync(path.join(root, "psql"), 0o755);

function run(env: Record<string, string | undefined> = {}) {
  rmSync(calls, { force: true });
  const merged: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    SUPABASE_WORKDIR: root,
    DB_READONLY_URL: URL,
    PGOPTIONS: undefined,
    ...env,
  };
  delete merged.SUPABASE_YES;
  const result = spawnSync("bash", [SCRIPT], { cwd: REPO, encoding: "utf-8", env: merged });
  const output = `${result.stdout}\n${result.stderr}`;
  const log = existsSync(calls) ? readFileSync(calls, "utf-8") : "";
  // Holds for every outcome.
  expect(output).not.toMatch(URL_PARTS);
  return { status: result.status, output, lines: output.split("\n").map((line) => line.trim()), log };
}

const remote = (...versions: string[]) => ({ STUB_OUTPUT: versions.join("\n") });

describe("scripts/db-drift-check.sh: reading the remote", () => {
  it("asks once, inside a read-only transaction, and writes nothing", () => {
    const result = run(remote(...VERSIONS));
    expect(result.status, result.output).toBe(0);
    expect(result.log.match(/^CALL /gm)).toHaveLength(1);
    expect(result.log).toContain("SELECT version FROM supabase_migrations.schema_migrations");
    // The whole statement: nothing may ride along with the SELECT.
    expect(result.log).toContain("-c BEGIN TRANSACTION READ ONLY; SELECT version FROM supabase_migrations.schema_migrations; COMMIT;\n");
    expect(result.log).toMatch(/BEGIN( TRANSACTION)? READ ONLY[\s\S]*COMMIT|default_transaction_read_only=on/);
    expect(result.log).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE|GRANT)\b/i);
  });
});

describe("scripts/db-drift-check.sh: verdicts", () => {
  it.each([
    ["in order", VERSIONS],
    ["in any order", [...VERSIONS].reverse()],
  ])("exits 0 when the remote has the same versions %s", (_name, versions) => {
    const result = run(remote(...versions));
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("Remote is up to date: 3 migrations.");
  });

  it("exits 1 and names each missing file when the remote is behind", () => {
    const result = run(remote(VERSIONS[0]));
    expect(result.status, result.output).toBe(1);
    expect(result.output).toMatch(/::error::.*is behind/);
    expect(result.lines).toContain(FILES[1]);
    expect(result.lines).toContain(FILES[2]);
    expect(result.output).not.toContain(FILES[0]);
  });

  it.each([
    ["has one more", [...VERSIONS, "20270101000000"]],
    // Same count, different set.
    ["has as many, one of them unknown", [VERSIONS[0], VERSIONS[1], "20270101000000"]],
    ["is also behind", [VERSIONS[0], "20270101000000"]],
  ])("exits 2 and says not to sync when the remote %s", (_name, versions) => {
    const result = run(remote(...versions));
    expect(result.status, result.output).toBe(2);
    expect(result.output).toMatch(/::error::.*not in main/);
    expect(result.output).toContain("20270101000000");
    expect(result.output).toMatch(/\b(do not|don't|must not|never)\b.*\bsync/i);
  });
});

describe("scripts/db-drift-check.sh: cannot tell (exit 3)", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
  ])("DB_READONLY_URL %s: says where to set it and connects to nothing", (_name, url) => {
    const result = run({ DB_READONLY_URL: url });
    expect(result.status, result.output).toBe(3);
    expect(result.output).toContain("::error::");
    for (const text of ["SUPABASE_DB_READONLY_URL", "remote-db-check", "docs/RUNBOOK.md"]) {
      expect(result.output).toContain(text);
    }
    expect(result.log).toBe("");
  });

  it("a failing psql gives the same message whatever psql said", () => {
    const fail = (stderr: string) => run({ STUB_EXIT: "2", STUB_STDERR: stderr });
    const first = fail('psql: error: connection to server at "db-host-zq" failed for user "drift_user_zq"');
    const second = fail("psql: error: something-else-entirely");
    expect(first.status, first.output).toBe(3);
    expect(second.status).toBe(3);
    expect(first.output).toContain("::error::");
    expect(second.output).toBe(first.output);
  });

  it("a failing psql is not trusted even if it printed every version", () => {
    const result = run({ ...remote(...VERSIONS), STUB_EXIT: "1" });
    expect(result.status, result.output).toBe(3);
    expect(result.output).not.toContain("up to date");
  });

  it("no rows is an unreadable history, not a remote that is behind", () => {
    const result = run(remote());
    expect(result.status, result.output).toBe(3);
    expect(result.output).toContain("history is empty or unreadable");
  });

  it.each(["WARNING: something", "2026010100000x", "20260101000000 | extra"])("a row that is not a version: %s", (row) => {
    const result = run(remote(...VERSIONS, row));
    expect(result.status, result.output).toBe(3);
    expect(result.output).not.toContain("up to date");
  });
});

interface Workflow {
  name: string;
  on: Record<string, unknown>;
  permissions: unknown;
  jobs: Record<
    string,
    { environment?: unknown; permissions?: unknown; steps: { uses?: string; run?: string; with?: Record<string, unknown> }[] }
  >;
}

describe(".github/workflows/db-drift-check.yml", () => {
  const read = () => readFileSync(path.join(REPO, ".github/workflows/db-drift-check.yml"), "utf-8");
  const workflow = () => parse(read()) as Workflow;
  const job = () => Object.values(workflow().jobs)[0];

  it("runs on push to main, daily and by hand, and on nothing else", () => {
    const { name, on } = workflow();
    expect(name).toBe("DB Drift Check");
    expect(Object.keys(on).sort()).toEqual(["push", "schedule", "workflow_dispatch"]);
    expect(on.push).toEqual({ branches: ["main"] });
    expect(on.schedule).toEqual([{ cron: expect.any(String) }]);
  });

  it("can only read the repository, in the environment without reviewers", () => {
    expect(workflow().permissions).toEqual({ contents: "read" });
    expect(Object.keys(workflow().jobs)).toEqual(["drift", "not-main"]);
    expect(job().environment).toBe("remote-db-check");
    expect(job().permissions).toBeUndefined();
  });

  it("fails, with no environment, when started from another branch", () => {
    const { drift, "not-main": notMain } = workflow().jobs as Record<string, { if?: string; environment?: unknown; steps: { run?: string }[] }>;
    expect(drift.if).toBe("github.ref == 'refs/heads/main'");
    expect(notMain.if).toBe("github.ref != 'refs/heads/main'");
    expect(notMain.environment).toBeUndefined();
    expect(JSON.stringify(notMain)).not.toContain("secrets.");
    expect(notMain.steps.map((step) => step.run).join("\n")).toMatch(/^\s*exit 1$/m);
  });

  it("holds no secret but the read-only URL", () => {
    expect([...new Set(read().match(/secrets\b(\.\w+)?/g))]).toEqual(["secrets.SUPABASE_DB_READONLY_URL"]);
  });

  it("has no command that could write, and leaves psql to the script", () => {
    const text = read();
    expect(text).not.toContain("supabase ");
    expect(text).not.toMatch(/db push|migration repair|db reset|\bpsql\b/);
    expect(text).not.toMatch(/remote-db\b(?!-check)/);
    expect(job().steps.map((step) => step.run?.trim())).toContain("bash scripts/db-drift-check.sh");
  });

  it("does not keep the token in the checkout", () => {
    const checkout = job().steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
  });
});
