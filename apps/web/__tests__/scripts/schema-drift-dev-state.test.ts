import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

/**
 * D8, D22: the schema diff is green from scratch and from the state dev was in,
 * and CI proves both. It stays green by migrations, never by tolerating
 * differences: no new allowlist entry and no filter in the check.
 */

const REPO = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(REPO, "scripts/test-drift-from-dev-state.sh");
const FIXTURE = path.join(REPO, "scripts/fixtures/dev-state-before-2026-12-13.sql");
const LOCAL_URL = "postgresql://postgres:postgres@127.0.0.1:54322/postgres";

const read = (file: string) => readFileSync(path.join(REPO, file), "utf-8");
/** A file's lines without blank and comment lines, trimmed. */
const statements = (text: string, comment: string) =>
  text.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith(comment));

type Step = Record<string, unknown> & { name?: string; run?: string };
const ci = parse(read(".github/workflows/ci.yml")) as { jobs: Record<string, { steps: Step[] }> };
const steps = (job: string) => ci.jobs[job].steps;
const names = (job: string) => steps(job).map((step) => step.name ?? "");

describe("ci.yml proves there is no schema drift (D8, D22)", () => {
  it.each([
    ["db", "Schema drift from scratch", `bash scripts/check-schema-drift.sh --db-url ${LOCAL_URL}`],
    ["db-reset-test", "Schema drift from dev's state", `bash scripts/test-drift-from-dev-state.sh ${LOCAL_URL}`],
  ])("job %s runs '%s' unconditionally and lets it fail the job", (job, name, command) => {
    // Exactly a name and a command: no if, no continue-on-error, no other shell or env.
    expect(steps(job).filter((step) => step.name === name)).toEqual([{ name, run: command }]);
  });

  it("checks the database from scratch right after the reset, before the tests add their roles", () => {
    const order = names("db");
    const at = order.indexOf("Schema drift from scratch");
    expect(at).toBeGreaterThan(-1);
    expect(order[at - 1]).toBe("Validate migrations (db reset)");
    expect(order.indexOf("Run integration tests")).toBeGreaterThan(at);
  });

  it("checks dev's state right after Start Supabase, before the reset sync", () => {
    const order = names("db-reset-test");
    const at = order.indexOf("Schema drift from dev's state");
    expect(at).toBeGreaterThan(-1);
    expect(order[at - 1]).toBe("Start Supabase");
    expect(order[at + 1]).toBe("Insert fake divergent history");
    expect(order.indexOf("Run reset sync script")).toBeGreaterThan(at);
  });
});

describe("scripts/test-drift-from-dev-state.sh destroys only a local database", () => {
  const root = mkdtempSync(path.join(tmpdir(), "drift-dev-state-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const calls = path.join(root, "calls.log");
  // Both stubs log and fail, so a run that gets past the guard stops there.
  for (const name of ["psql", "supabase"]) {
    writeFileSync(path.join(root, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${calls}"\nexit 1\n`);
    chmodSync(path.join(root, name), 0o755);
  }

  function run(args: string[]) {
    rmSync(calls, { force: true });
    const result = spawnSync("bash", [SCRIPT, ...args], {
      cwd: REPO,
      encoding: "utf-8",
      env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
    });
    const log = existsSync(calls) ? readFileSync(calls, "utf-8") : "";
    return { status: result.status, output: `${result.stdout}\n${result.stderr}`, log };
  }

  it.each([
    ["a hosted project", ["postgresql://postgres:x@db.abcdefghijklmnop.supabase.co:5432/postgres"]],
    ["a pooler host", ["postgresql://postgres.abcdefghijklmnop:x@aws-0-us-east-1.pooler.supabase.com:6543/postgres"]],
    ["an empty argument", [""]],
    ["no argument", []],
    ["a name that starts like localhost", ["postgresql://postgres:x@localhost.example.invalid:5432/postgres"]],
    ["a local address before the real host", ["postgresql://postgres:x@127.0.0.1@db.example.invalid:5432/postgres"]],
    ["a host overridden in the query", [`${LOCAL_URL}?host=db.example.invalid`]],
    ["a second host in a list", ["postgresql://postgres:x@127.0.0.1:54322,db.example.invalid/postgres"]],
  ])("refuses %s before calling psql or supabase", (_name, args) => {
    const result = run(args);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("takes only a local URL");
    expect(result.log).toBe("");
  });

  it.each(["127.0.0.1", "localhost"])("accepts %s", (host) => {
    const result = run([`postgresql://postgres:postgres@${host}:54322/postgres`]);
    expect(result.output).not.toContain("takes only a local URL");
    expect(result.log).toContain(`psql postgresql://postgres:postgres@${host}:54322/postgres`);
  });

  it("never ignores a failed command", () => {
    const script = read("scripts/test-drift-from-dev-state.sh");
    expect(script).toContain("set -euo pipefail");
    expect(script).not.toMatch(/\|\|\s*true/);
    expect(script).not.toMatch(/set\s+\+[a-z]*e/);
  });
});

describe("the fixture is the reset dev ran (Step 2 before 8e099f6)", () => {
  it("recreates public as that reset did: owned by postgres, no USAGE for PUBLIC", () => {
    const sql = statements(readFileSync(FIXTURE, "utf-8"), "--");
    expect(sql).toContain("DROP SCHEMA public CASCADE;");
    expect(sql).toContain("CREATE SCHEMA public;");
    expect(sql).toContain("GRANT CREATE ON SCHEMA public TO postgres, service_role;");
    expect(sql.join("\n")).not.toContain("pg_database_owner");
    expect(sql.join("\n")).not.toMatch(/\bTO PUBLIC\b/);
    expect(sql.join("\n")).not.toContain("COMMENT ON SCHEMA");
    // btree_gist still lived in public then, so dropping the schema dropped it.
    const moved = sql.indexOf("ALTER EXTENSION btree_gist SET SCHEMA public;");
    expect(moved).toBeGreaterThan(-1);
    expect(sql.indexOf("DROP SCHEMA public CASCADE;")).toBeGreaterThan(moved);
  });
});

describe("drift is fixed, never tolerated (D8)", () => {
  it("allowlists only pg_net and the hand-set LOGIN of db_drift_reader", () => {
    expect(statements(read("supabase/drift-allowlist.txt"), "#")).toEqual([
      'drop extension if exists "pg_net";',
      'ALTER ROLE "db_drift_reader" WITH LOGIN;',
    ]);
  });

  it("diffs every schema and filters the output by nothing but the allowlist", () => {
    const sql = statements(read("scripts/check-schema-drift.sh"), "#");
    expect(sql.filter((line) => line.includes("supabase db diff --"))).toEqual([
      'if ! supabase db diff --agent no --output-format text "$@" >"$WORK/diff.sql" 2>"$WORK/diff.log"; then',
    ]);
    // Only blank and SQL comment lines are left out of what the diff printed.
    expect(sql).toContain(`trim <"$WORK/diff.sql" | sed -e '/^$/d' -e '/^--/d' | sort -u >"$WORK/found"`);
    expect(sql).toContain('UNEXPECTED="$(comm -23 "$WORK/found" "$WORK/allowed")"');
  });
});
