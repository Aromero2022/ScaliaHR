import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

/**
 * The backup taken before a sync is the way back, so a missing or empty dump
 * stops the run. The repository is public and so are its artifacts to any
 * signed-in user: the data dump is uploaded only encrypted.
 */

const REPO = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(REPO, "scripts/db-backup.sh");
const URL = "postgresql://backup_user_zq:S3cretPw-zq@db-host-zq.example.invalid:5432/postgres";
const URL_PARTS = /backup_user_zq|S3cretPw-zq|db-host-zq/;
const RECIPIENT = `age1${"q".repeat(58)}`;
const MARKER = "stub-age-ciphertext";

const root = mkdtempSync(path.join(tmpdir(), "db-backup-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const calls = path.join(root, "calls.log");

function stub(dir: string, name: string, body: string) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  writeFileSync(file, `#!/usr/bin/env bash\necho "${name} $*" >> "${calls}"\n${body}\n`);
  chmodSync(file, 0o755);
}

// STUB_SCHEMA_DUMP and STUB_DATA_DUMP choose how each dump behaves. A failing
// dump still writes SQL, so only its exit status gives it away. "wrapper" is
// what CLI 3.6.0 prints around a dump that produced nothing: its own SET and
// RESET lines, which are SQL but back nothing up.
const SUPABASE = `case "$*" in
  *--data-only*) kind=data; mode="\${STUB_DATA_DUMP:-ok}" ;;
  *) kind=schema; mode="\${STUB_SCHEMA_DUMP:-ok}" ;;
esac
case "$mode" in
  ok) printf '%s\\n' "-- header" "" "CREATE TABLE \\"public\\".\\"t\\" ();" "SELECT 'plaintext-$kind';" "-- PostgreSQL database dump complete" ;;
  wrapper) printf '%s\\n' "SET session_replication_role = replica;" "" "RESET ALL;" ;;
  fail) echo "SELECT 'partial';"; echo "dump failed" >&2; exit 1 ;;
  empty) ;;
  comments) printf '%s\\n' "-- header" "" "-- footer" "" ;;
esac`;

const AGE = `out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift; fi
  shift
done
case "\${STUB_AGE:-ok}" in
  ok) echo "${MARKER}" > "$out" ;;
  fail) echo "age: error" >&2; exit 1 ;;
  empty) : > "$out" ;;
esac`;

const dumpOnly = path.join(root, "bin-supabase");
stub(dumpOnly, "supabase", SUPABASE);
const both = path.join(root, "bin-all");
stub(both, "supabase", SUPABASE);
stub(both, "age", AGE);

function run(options: { env?: Record<string, string | undefined>; bin?: string; out?: string } = {}) {
  const out = options.out ?? mkdtempSync(path.join(root, "out-"));
  rmSync(calls, { force: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${options.bin ?? both}:${process.env.PATH}`,
    BACKUP_AGE_RECIPIENT: RECIPIENT,
    ...options.env,
  };
  delete env.SUPABASE_YES;
  const result = spawnSync("bash", [SCRIPT, URL, out], { cwd: REPO, encoding: "utf-8", env });
  const log = existsSync(calls) ? readFileSync(calls, "utf-8") : "";
  return { status: result.status, output: `${result.stdout}\n${result.stderr}`, log, out };
}

/** What the workflow would upload. */
const uploaded = (out: string) => (existsSync(path.join(out, "upload")) ? readdirSync(path.join(out, "upload")).sort() : []);

describe("scripts/db-backup.sh: success", () => {
  it("leaves only the two encrypted dumps to upload, and no plain data on disk", () => {
    const result = run();
    expect(result.status, result.output).toBe(0);
    expect(result.log).toContain(`supabase db dump --db-url ${URL}\n`);
    expect(result.log).toContain(`supabase db dump --db-url ${URL} --data-only\n`);
    expect(result.log).toContain(
      `age -r ${RECIPIENT} -o ${result.out}/upload/pre-sync-data.sql.age ${result.out}/pre-sync-data.sql\n`,
    );
    expect(result.log).toContain(
      `age -r ${RECIPIENT} -o ${result.out}/upload/pre-sync-schema.sql.age ${result.out}/pre-sync-schema.sql\n`,
    );
    expect(uploaded(result.out)).toEqual(["pre-sync-data.sql.age", "pre-sync-schema.sql.age"]);
    expect(readFileSync(path.join(result.out, "upload/pre-sync-schema.sql.age"), "utf-8")).toBe(`${MARKER}\n`);
    expect(readFileSync(path.join(result.out, "upload/pre-sync-data.sql.age"), "utf-8")).toBe(`${MARKER}\n`);
    // The rehearsal restores the schema from here; the data (auth rows
    // included) is gone once it is encrypted.
    expect(readFileSync(path.join(result.out, "pre-sync-schema.sql"), "utf-8")).toContain("plaintext-schema");
    expect(existsSync(path.join(result.out, "pre-sync-data.sql"))).toBe(false);
    expect(result.output).not.toMatch(URL_PARTS);
  });

  it("removes what an earlier run left, plaintext in upload/ included", () => {
    const out = mkdtempSync(path.join(root, "out-"));
    mkdirSync(path.join(out, "upload"));
    writeFileSync(path.join(out, "upload/pre-sync-data.sql"), "old plaintext");
    writeFileSync(path.join(out, "upload/stale.txt"), "stale");
    writeFileSync(path.join(out, "stale.txt"), "stale");
    const result = run({ out });
    expect(result.status, result.output).toBe(0);
    expect(uploaded(out)).toEqual(["pre-sync-data.sql.age", "pre-sync-schema.sql.age"]);
    expect(existsSync(path.join(out, "stale.txt"))).toBe(false);
  });
});

describe("scripts/db-backup.sh: refuses without a usable recipient", () => {
  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["a secret key", `AGE-SECRET-KEY-1${"Q".repeat(58)}`],
    ["too short", `age1${"q".repeat(57)}`],
    ["too long", `age1${"q".repeat(59)}`],
    ["upper case", `age1${"Q".repeat(58)}`],
    ["followed by a second line", `${RECIPIENT}\nx`],
  ])("recipient %s: no dump is taken", (_name, recipient) => {
    const result = run({ env: { BACKUP_AGE_RECIPIENT: recipient } });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("BACKUP_AGE_RECIPIENT");
    expect(result.log).not.toContain("supabase");
    expect(result.output).not.toMatch(URL_PARTS);
  });
});

describe("scripts/db-backup.sh: a backup that cannot be trusted stops the run", () => {
  it.each([
    ["the schema dump fails", { STUB_SCHEMA_DUMP: "fail" }],
    ["the data dump fails", { STUB_DATA_DUMP: "fail" }],
    ["the schema dump is empty", { STUB_SCHEMA_DUMP: "empty" }],
    ["the schema dump has only comments", { STUB_SCHEMA_DUMP: "comments" }],
    ["the data dump is empty", { STUB_DATA_DUMP: "empty" }],
    ["the data dump has only comments", { STUB_DATA_DUMP: "comments" }],
    ["the schema dump is only the CLI's wrapper", { STUB_SCHEMA_DUMP: "wrapper" }],
    ["the data dump is only the CLI's wrapper", { STUB_DATA_DUMP: "wrapper" }],
    ["age fails", { STUB_AGE: "fail" }],
    ["age writes an empty file", { STUB_AGE: "empty" }],
  ])("%s", (_name, env) => {
    const out = mkdtempSync(path.join(root, "out-"));
    mkdirSync(path.join(out, "upload"));
    for (const file of ["pre-sync-schema.sql", "pre-sync-data.sql", "upload/pre-sync-data.sql.age"]) {
      writeFileSync(path.join(out, file), "SELECT 'from an earlier run';\n");
    }
    const result = run({ out, env });
    expect(result.status, result.output).not.toBe(0);
    expect(result.log).toContain("supabase db dump");
    expect(result.output).not.toMatch(URL_PARTS);
    expect(uploaded(out)).not.toContain("pre-sync-data.sql");
    expect(uploaded(out)).not.toContain("pre-sync-schema.sql");
    const age = path.join(out, "upload/pre-sync-data.sql.age");
    if (existsSync(age)) expect(readFileSync(age, "utf-8")).not.toContain("earlier run");
  });
});

const hasAge = ["age", "age-keygen"].every((tool) => spawnSync("bash", ["-c", `command -v ${tool}`]).status === 0);

describe("scripts/db-backup.sh with the real age", () => {
  // CI installs age for this test (ci.yml): there it must run, not skip.
  it("is installed where CI runs", () => {
    if (process.env.CI) expect(hasAge).toBe(true);
  });

  it.skipIf(!hasAge)("writes files the matching key decrypts back to the dumps", () => {
    const key = path.join(mkdtempSync(path.join(root, "key-")), "key.txt");
    expect(spawnSync("age-keygen", ["-o", key]).status).toBe(0);
    const recipient = spawnSync("age-keygen", ["-y", key], { encoding: "utf-8" }).stdout.trim();
    const result = run({ bin: dumpOnly, env: { BACKUP_AGE_RECIPIENT: recipient } });
    expect(result.status, result.output).toBe(0);
    const encrypted = path.join(result.out, "upload/pre-sync-data.sql.age");
    expect(readFileSync(encrypted, "utf-8")).not.toContain("plaintext-data");
    const decrypted = spawnSync("age", ["-d", "-i", key, encrypted], { encoding: "utf-8" });
    expect(decrypted.status, decrypted.stderr).toBe(0);
    expect(decrypted.stdout).toContain("plaintext-data");
    const schema = spawnSync("age", ["-d", "-i", key, path.join(result.out, "upload/pre-sync-schema.sql.age")], { encoding: "utf-8" });
    expect(schema.status, schema.stderr).toBe(0);
    expect(schema.stdout).toBe(readFileSync(path.join(result.out, "pre-sync-schema.sql"), "utf-8"));
  });
});

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

describe("db-remote-sync.yml: the backup is mandatory", () => {
  const text = readFileSync(path.join(REPO, ".github/workflows/db-remote-sync.yml"), "utf-8");
  const steps = (parse(text) as { jobs: { sync: { steps: Step[] } } }).jobs.sync.steps;
  const backup = steps.findIndex((step) => step.name === "Backup current state");

  it("runs scripts/db-backup.sh with the public key from the environment secrets", () => {
    expect(backup).toBeGreaterThanOrEqual(0);
    // Last, so that its exit status is the step's: installing age may come before it.
    expect(steps[backup].run?.trim().split("\n").at(-1)).toBe('bash scripts/db-backup.sh "$SUPABASE_DB_URL" backup');
    expect(steps[backup].env?.BACKUP_AGE_RECIPIENT).toBe("${{ secrets.BACKUP_AGE_RECIPIENT }}");
    expect(text).not.toMatch(/\bvars\./);
    expect(steps[backup].if).toBeUndefined();
  });

  it("lets no step fail quietly", () => {
    expect(text).not.toContain("continue-on-error");
  });

  it("uploads only backup/upload/ and fails when there is nothing there", () => {
    const uploads = steps.filter((step) => step.uses?.startsWith("actions/upload-artifact@"));
    expect(uploads).toHaveLength(1);
    expect(uploads[0].with?.path).toBe("backup/upload/");
    expect(uploads[0].with?.["if-no-files-found"]).toBe("error");
  });

  it("comes before every step that touches the remote", () => {
    const remote = steps.flatMap((step, index) => (step.name?.startsWith("Remote:") ? [index] : []));
    expect(remote.length).toBeGreaterThan(0);
    expect(backup).toBeGreaterThanOrEqual(0);
    expect(Math.min(...remote)).toBeGreaterThan(backup);
  });
});
