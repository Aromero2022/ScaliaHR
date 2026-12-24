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
const ci = parse(read(".github/workflows/ci.yml")) as {
  jobs: Record<string, Record<string, unknown> & { steps: Step[] }>;
};
const steps = (job: string) => ci.jobs[job].steps;
const names = (job: string) => steps(job).map((step) => step.name ?? "");

describe("ci.yml proves there is no schema drift (D8, D22)", () => {
  it.each([
    ["db", "Schema drift from scratch", `bash scripts/check-schema-drift.sh --db-url ${LOCAL_URL}`],
    ["db-reset-test", "Schema drift from dev's state", `bash scripts/test-drift-from-dev-state.sh ${LOCAL_URL}`],
  ])("job %s runs '%s' unconditionally and lets it fail the job", (job, name, command) => {
    // Exactly a name and a command: no if, no continue-on-error, no other shell or env.
    expect(steps(job).filter((step) => step.name === name)).toEqual([{ name, run: command }]);
    // Nor on the job.
    expect(ci.jobs[job]).not.toHaveProperty("if");
    expect(ci.jobs[job]).not.toHaveProperty("continue-on-error");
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
  // psql also logs what would send libpq to another host than the URL's, and
  // answers PSQL_ANSWER when the test sets it.
  const stub = (name: string, body: string) => {
    writeFileSync(path.join(root, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path.join(root, name), 0o755);
  };
  stub("supabase", `echo "supabase $*" >> "${calls}"\nexit 1`);
  stub(
    "psql",
    `echo "psql [\${PGHOSTADDR:-}|\${PGSERVICE:-}|\${PGSERVICEFILE:-}] $*" >> "${calls}"\n` +
      `if [ -n "\${PSQL_ANSWER:-}" ]; then echo "$PSQL_ANSWER"; exit 0; fi\nexit 1`,
  );

  function run(args: string[], extraEnv: Record<string, string> = {}) {
    rmSync(calls, { force: true });
    const result = spawnSync("bash", [SCRIPT, ...args], {
      cwd: REPO,
      encoding: "utf-8",
      env: { ...process.env, PATH: `${root}:${process.env.PATH}`, ...extraEnv },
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
    expect(result.log).toContain(`] postgresql://postgres:postgres@${host}:54322/postgres`);
  });

  it("drops the variables that would send psql to another host than the URL's", () => {
    const result = run([LOCAL_URL], {
      PGHOSTADDR: "203.0.113.7",
      PGSERVICE: "elsewhere",
      PGSERVICEFILE: "/tmp/elsewhere.conf",
    });
    const psqlCalls = result.log.split("\n").filter((line) => line.startsWith("psql "));
    expect(psqlCalls.length).toBeGreaterThan(0);
    for (const call of psqlCalls) expect(call).toMatch(/^psql \[\|\|\] /);
  });

  // A tunnel on 127.0.0.1 passes the URL check; the production marker does not.
  it("refuses a database marked as production before it changes anything", () => {
    const result = run([LOCAL_URL], { PSQL_ANSWER: "t" });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("marked as production");
    const lines = result.log.trim().split("\n");
    // Two reads of the marker and nothing else: no fixture, no push.
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(line).toContain("ops.production_marker");
  });

  it("stops when the marker cannot be read", () => {
    const result = run([LOCAL_URL]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("Could not check the production marker");
    expect(result.log.trim().split("\n")).toHaveLength(1);
  });

  // The only proof that a failed migration leaves the database as it was: no
  // transaction of a test surrounds this sync.
  it("makes the sync fail once and compares the database before and after", () => {
    const script = statements(read("scripts/test-drift-from-dev-state.sh"), "#");
    const at = (line: string) => {
      const index = script.indexOf(line);
      expect(index, line).toBeGreaterThan(-1);
      return index;
    };
    const order = [
      at('query "ALTER TABLE public.ec_compensation DROP CONSTRAINT ec_compensation_user_id_daterange_excl"'),
      at('query "$UNTOUCHED" >"$WORK/untouched.before"'),
      at('if bash "$REPO_ROOT/scripts/db-migrate-sync.sh" "$DB_URL" local >"$WORK/failed-sync.log" 2>&1; then'),
      at('if ! grep -q "2 of the three expected exclusion constraints exist" "$WORK/failed-sync.log"; then'),
      at('query "$UNTOUCHED" >"$WORK/untouched.after"'),
      at('if ! diff "$WORK/untouched.before" "$WORK/untouched.after"; then'),
      at('bash "$REPO_ROOT/scripts/db-migrate-sync.sh" "$DB_URL" local'),
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  // D77: the fixture's DROP SCHEMA leaves the default that revokes PUBLIC's EXECUTE on new
  // functions, and dev was built without it.
  it("puts PostgreSQL's built-in EXECUTE for PUBLIC back before it rebuilds dev's state", () => {
    const script = statements(read("scripts/test-drift-from-dev-state.sh"), "#");
    const builtIn = script.indexOf('query "ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC"');
    expect(builtIn).toBeGreaterThan(-1);
    expect(builtIn).toBeLessThan(script.indexOf('psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 -1 -f "$FIXTURE"'));
  });

  it("never ignores a failed command", () => {
    const script = read("scripts/test-drift-from-dev-state.sh");
    expect(script).toContain("set -euo pipefail");
    // No fallback after a failure; the only || left are SQL concatenations.
    expect(script).not.toMatch(/\|\|\s*(true|:|echo|exit 0|return 0)/);
    expect(script).not.toMatch(/set\s+\+[a-z]*e/);
    expect(script).not.toContain("2>/dev/null");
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

  it("passes no schema or pattern to the diff, and drops only blank lines, SQL comments and the allowlist from its output", () => {
    const sql = statements(read("scripts/check-schema-drift.sh"), "#");
    expect(sql.filter((line) => line.includes("supabase db diff --"))).toEqual([
      'if ! supabase db diff --agent no --output-format text "$@" >"$WORK/diff.sql" 2>"$WORK/diff.log"; then',
    ]);
    // Every line that reads or writes what the diff printed: a new one is a new filter.
    expect(sql.filter((line) => /\$WORK\/(diff\.sql|found)/.test(line))).toEqual([
      'if ! supabase db diff --agent no --output-format text "$@" >"$WORK/diff.sql" 2>"$WORK/diff.log"; then',
      'cat "$WORK/diff.sql"',
      `trim <"$WORK/diff.sql" | sed -e '/^$/d' -e '/^--/d' | sort -u >"$WORK/found"`,
      'UNEXPECTED="$(comm -23 "$WORK/found" "$WORK/allowed")"',
      'ALLOWED_SEEN="$(comm -12 "$WORK/found" "$WORK/allowed")"',
    ]);
  });
});

describe("migration 20270109000100 recreates btree_gist in one statement (D22)", () => {
  const sql = read("supabase/migrations/20270109000100_d8_public_and_btree_gist_as_fresh.sql");
  const withoutComments = (text: string) =>
    text.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");
  const blocks = sql.split(/^DO \$\$$/m).slice(1).map((block) => withoutComments(block.split(/^END \$\$;$/m)[0]));
  const outside = withoutComments(sql.replace(/^DO \$\$$[\s\S]*?^END \$\$;$/gm, ""));

  // One DO block is one statement: PostgreSQL undoes all of it on an error,
  // whoever runs the file. Split in two, a failure could leave a table without
  // its constraint.
  it("locks, drops the constraints, drops and creates the extension and adds the constraints back inside one DO block", () => {
    expect(blocks).toHaveLength(2);
    const [publicCheck, recreate] = blocks;
    const parts = [
      "LOCK TABLE",
      "DROP CONSTRAINT",
      "DROP EXTENSION btree_gist;",
      "CREATE EXTENSION btree_gist WITH SCHEMA extensions;",
      "ADD CONSTRAINT",
    ];
    for (const part of parts) {
      expect(recreate, part).toContain(part);
      expect(publicCheck, part).not.toContain(part);
      expect(outside, part).not.toContain(part);
    }
    // In this order.
    expect(parts.map((part) => recreate.indexOf(part))).toEqual(
      parts.map((part) => recreate.indexOf(part)).sort((a, b) => a - b),
    );
  });

  it("never drops with CASCADE and never ends a transaction", () => {
    const code = withoutComments(sql);
    expect(code).not.toMatch(/\bCASCADE\b/);
    expect(code).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK|START TRANSACTION)\s*;/im);
  });
});
