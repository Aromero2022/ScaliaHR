import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * D22 — production only ever gets pending migrations applied. These checks run
 * without any database: psql and supabase are stubs that record every call, so
 * a refused sync is shown to stop before touching anything.
 */

const REPO = path.resolve(__dirname, "../../../..");
const GUARD = path.join(REPO, "scripts/lib/db-sync-guard.sh");

function allowed(mode: string, target: string): boolean {
  const run = spawnSync("bash", ["-c", `source "${GUARD}" && db_sync_mode_allowed "$1" "$2"`, "_", mode, target], {
    encoding: "utf-8",
  });
  return run.status === 0;
}

describe("sync mode policy (scripts/lib/db-sync-guard.sh)", () => {
  it.each(["local", "dev", "staging", "production"])("allows the production mode on %s", (target) => {
    expect(allowed("production", target)).toBe(true);
  });

  it.each(["reset", "repair-push"])("refuses %s on production", (mode) => {
    expect(allowed(mode, "production")).toBe(false);
  });

  it.each(["local", "dev", "staging"])("allows reset and repair-push on %s", (target) => {
    expect(allowed("reset", target)).toBe(true);
    expect(allowed("repair-push", target)).toBe(true);
  });

  it.each([
    ["reset", "prod"],
    ["reset", "Production"],
    ["reset", ""],
    ["drop", "dev"],
    ["", "dev"],
  ])("refuses unknown mode %j or target %j", (mode, target) => {
    expect(allowed(mode, target)).toBe(false);
  });
});

describe("destructive scripts stop before touching the database", () => {
  const stubs = mkdtempSync(path.join(tmpdir(), "db-sync-stubs-"));
  const calls = path.join(stubs, "calls.log");
  afterAll(() => rmSync(stubs, { recursive: true, force: true }));

  const stub = (name: string, body: string) => {
    const file = path.join(stubs, name);
    writeFileSync(file, `#!/usr/bin/env bash\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(file, 0o755);
  };
  // A database that says it is production when asked about the marker.
  stub("psql", `case "$*" in *production_marker*) echo t ;; esac; exit 0`);
  stub("supabase", "exit 0");

  function run(script: string, ...args: string[]) {
    rmSync(calls, { force: true });
    const result = spawnSync("bash", [path.join(REPO, script), ...args], {
      cwd: REPO,
      encoding: "utf-8",
      env: { ...process.env, PATH: `${stubs}:${process.env.PATH}` },
    });
    const log = existsSync(calls) ? readFileSync(calls, "utf-8") : "";
    return { ...result, log };
  }

  const URL = "postgresql://postgres:pw@db.example.invalid:5432/postgres";

  it("db-reset-sync.sh refuses target production without running a single command", () => {
    const result = run("scripts/db-reset-sync.sh", URL, "production");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("not allowed for target 'production'");
    expect(result.log).toBe("");
  });

  it("db-reset-sync.sh requires an explicit target", () => {
    const result = run("scripts/db-reset-sync.sh", URL);
    expect(result.status).not.toBe(0);
    expect(result.log).toBe("");
  });

  it("db-reset-sync.sh refuses a database that carries the production marker, whatever the target", () => {
    const result = run("scripts/db-reset-sync.sh", URL, "dev");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("marked as production");
    expect(result.log).not.toMatch(/TRUNCATE|DROP SCHEMA|db push/);
    expect(result.log.split("\n").filter(Boolean).every((line) => line.startsWith("psql") && line.includes("production_marker"))).toBe(true);
  });

  it("db-reset-sync.sh refuses when the marker cannot be checked (fails closed)", () => {
    stub("psql", "exit 2");
    try {
      const result = run("scripts/db-reset-sync.sh", URL, "dev");
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Could not check the production marker");
      expect(result.log).not.toMatch(/TRUNCATE|DROP SCHEMA|db push/);
    } finally {
      stub("psql", `case "$*" in *production_marker*) echo t ;; esac; exit 0`);
    }
  });

  it("db-migrate-sync.sh never truncates, drops or repairs, and never uses --include-all", () => {
    const script = readFileSync(path.join(REPO, "scripts/db-migrate-sync.sh"), "utf-8");
    const commands = script.split("\n").filter((line) => !line.trim().startsWith("#"));
    expect(commands.join("\n")).not.toMatch(/TRUNCATE|DROP |migration repair|--include-all|db reset/);
  });
});

describe("db-remote-sync.yml (D7, D22)", () => {
  const workflow = readFileSync(path.join(REPO, ".github/workflows/db-remote-sync.yml"), "utf-8");

  function stepIf(name: string): string {
    const match = workflow.match(new RegExp(`- name: "${name.replace(/[()]/g, "\\$&")}"\\n\\s+if: (.+)`));
    if (!match) throw new Error(`step "${name}" has no if:`);
    return match[1];
  }

  it("guards the mode against the target before any other step", () => {
    const guard = workflow.indexOf('- name: "Guard: mode allowed for target"');
    const backup = workflow.indexOf("- name: Backup current state");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(backup);
    expect(workflow.indexOf('- name: "Guard: destructive modes never touch a production database"')).toBeLessThan(backup);
  });

  it.each(["Remote: sync (reset)", "Remote: revoke migration history (repair-push)", "Remote: apply (repair-push)"])(
    "never runs %s against production",
    (name) => {
      expect(stepIf(name)).toContain("inputs.target != 'production'");
    },
  );

  it("applies production through the migrations-only script", () => {
    expect(workflow).toContain('run: bash scripts/db-migrate-sync.sh "$SUPABASE_DB_URL" "$SYNC_TARGET"');
    expect(stepIf("Remote: apply pending migrations (production)")).toBe("inputs.mode == 'production'");
  });
});

/**
 * Supabase CLI 3.6.0 does not apply `db push` or `migration repair` to a
 * hosted database from a non-TTY unless it gets --yes: it prints the plan,
 * changes nothing and exits 1. The fake below does the same, so a sync that
 * would stop in GitHub Actions stops here.
 */
describe("syncs run unattended against a CLI that asks for confirmation", () => {
  const stubs = mkdtempSync(path.join(tmpdir(), "db-sync-unattended-"));
  const calls = path.join(stubs, "calls.log");
  const pushed = path.join(stubs, "pushed");
  const migrations = readdirSync(path.join(REPO, "supabase/migrations")).filter((f) => f.endsWith(".sql")).length;
  afterAll(() => rmSync(stubs, { recursive: true, force: true }));

  const write = (name: string, body: string) => {
    const file = path.join(stubs, name);
    writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(file, 0o755);
  };

  // argv and stdin are logged: db-reset-sync.sh sends its DROP SCHEMA on stdin.
  write(
    "psql",
    `argv="$*"
printf 'psql argv: %s\\n' "\${argv//$'\\n'/ }" >> "${calls}"
if [ ! -t 0 ]; then
  input="$(cat)"
  if [ -n "$input" ]; then printf 'psql stdin: %s\\n' "\${input//$'\\n'/ }" >> "${calls}"; fi
fi
case "$argv" in
  *production_marker*) echo f ;;
  *"count(*)"*) if [ -f "${pushed}" ]; then echo ${migrations}; else echo 0; fi ;;
esac
exit 0`,
  );

  function supabaseStub(yesInHelp: boolean) {
    const help = yesInHelp ? "  --yes    answer yes to all prompts" : "  --debug  output debug logs";
    write(
      "supabase",
      `echo "supabase $*" >> "${calls}"
args=" $* "
case "$args" in
  *" db push --help "*) printf '%s\\n' "Push new migrations to the remote database" "FLAGS" "  --dry-run" "${help}"; exit 0 ;;
  *" db push "*|*" migration repair "*)
    case "$args" in *" --dry-run "*) exit 0 ;; esac
    if [[ "$args" != *" --yes "* && -z "\${SUPABASE_YES:-}" ]]; then
      echo "Confirmation required: Apply ${migrations} migrations (target: custom Postgres). This run can't ask because stdout is not a terminal. Nothing was changed." >&2
      echo "Re-run with --yes to confirm." >&2
      exit 1
    fi
    case "$args" in *" db push "*) touch "${pushed}" ;; esac
    exit 0 ;;
esac
exit 0`,
    );
  }

  function run(script: string, yesInHelp = true) {
    supabaseStub(yesInHelp);
    rmSync(calls, { force: true });
    rmSync(pushed, { force: true });
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${stubs}:${process.env.PATH}` };
    delete env.SUPABASE_YES;
    delete env.SUPABASE_WORKDIR;
    const result = spawnSync("bash", [path.join(REPO, script), "postgresql://postgres:pw@db.example.invalid:5432/postgres", "dev"], {
      cwd: REPO,
      encoding: "utf-8",
      env,
    });
    const lines = existsSync(calls) ? readFileSync(calls, "utf-8").split("\n").filter(Boolean) : [];
    return { status: result.status, output: `${result.stdout}\n${result.stderr}`, lines };
  }

  const pushes = (lines: string[]) =>
    lines.filter((line) => line.startsWith("supabase db push ") && !line.includes("--help"));

  it("db-migrate-sync.sh applies with --yes, and dry-runs without it", () => {
    const result = run("scripts/db-migrate-sync.sh");
    expect(result.status, result.output).toBe(0);
    const [dryRun, apply, ...rest] = pushes(result.lines);
    expect(rest).toEqual([]);
    expect(dryRun).toContain("--dry-run");
    expect(dryRun).not.toContain("--yes");
    expect(apply).not.toContain("--dry-run");
    expect(apply).toContain("--yes");
  });

  it("db-reset-sync.sh runs to the end, having checked the CLI before the truncate", () => {
    const result = run("scripts/db-reset-sync.sh");
    expect(result.status, result.output).toBe(0);
    const help = result.lines.findIndex((line) => line.startsWith("supabase db push --help"));
    const truncate = result.lines.findIndex((line) => line.includes("TRUNCATE"));
    expect(help).toBeGreaterThanOrEqual(0);
    expect(truncate).toBeGreaterThan(help);
    expect(result.lines.some((line) => line.startsWith("psql stdin:") && line.includes("DROP SCHEMA public"))).toBe(true);
    const applied = pushes(result.lines);
    expect(applied).toHaveLength(1);
    expect(applied[0]).toContain("--yes");
    expect(applied[0]).toContain("--include-all");
  });

  // Failing after Step 1 would leave the history truncated and public dropped.
  it("db-reset-sync.sh destroys nothing when the CLI cannot be told to skip the prompt", () => {
    const result = run("scripts/db-reset-sync.sh", false);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("cannot confirm without a prompt");
    expect(result.lines.join("\n")).not.toMatch(/TRUNCATE|DROP SCHEMA/);
    expect(pushes(result.lines)).toEqual([]);
  });
});

describe("every command that changes a database confirms itself", () => {
  const FILES = [".github/workflows/db-remote-sync.yml", "scripts/db-migrate-sync.sh", "scripts/db-reset-sync.sh"];
  // Comments dropped and backslash continuations joined, so a flag on the next line counts.
  const commands = FILES.flatMap((file) =>
    readFileSync(path.join(REPO, file), "utf-8")
      .replace(/\\\n\s*/g, " ")
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .map((line) => `${file}: ${line.trim()}`),
  );
  const pushes = commands.filter((line) => line.includes("supabase db push"));

  it("passes --yes to every db push that applies", () => {
    const applying = pushes.filter((line) => !line.includes("--dry-run"));
    // migrate, reset, and the rehearsal and remote apply of repair-push.
    expect(applying.length).toBeGreaterThanOrEqual(4);
    expect(applying.filter((line) => !/\s--yes(\s|$)/.test(line))).toEqual([]);
  });

  it("passes --yes to every migration repair", () => {
    const repairs = commands.filter((line) => line.includes("supabase migration repair"));
    expect(repairs.length).toBeGreaterThanOrEqual(2);
    expect(repairs.filter((line) => !/\s--yes(\s|$)/.test(line))).toEqual([]);
  });

  it("passes --yes to no dry run", () => {
    const dryRuns = pushes.filter((line) => line.includes("--dry-run"));
    expect(dryRuns.length).toBeGreaterThanOrEqual(1);
    expect(dryRuns.filter((line) => line.includes("--yes"))).toEqual([]);
  });
});

describe("db-remote-sync.yml: what the 2026-12-22 fix must not lose", () => {
  const workflow = readFileSync(path.join(REPO, ".github/workflows/db-remote-sync.yml"), "utf-8");
  /** The shell of the step with this name. */
  function runOf(name: string): string {
    const start = workflow.indexOf(`- name: "${name}"`);
    if (start < 0) throw new Error(`no step "${name}"`);
    const next = workflow.indexOf("\n      - ", start + 1);
    return workflow.slice(start, next < 0 ? undefined : next);
  }

  // repair-push erases the history one version at a time and only then
  // pushes: the check that the push can run comes before the first repair.
  it("checks the CLI before repair-push reads or reverts the remote history", () => {
    const step = runOf("Remote: revoke migration history (repair-push)");
    const check = step.search(/^\s*require_unattended_db_push\s*$/m);
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(step.indexOf("require_not_production_db"));
    expect(check).toBeLessThan(step.indexOf("REMOTE_VERSIONS="));
    expect(check).toBeLessThan(step.indexOf("migration repair"));
  });

  it("clears, before the rehearsal restore, every schema the reset drops", () => {
    const dropped = (text: string) => [...text.matchAll(/DROP SCHEMA (?:IF EXISTS )?(\w+) CASCADE/g)].map((m) => m[1]).sort();
    const reset = dropped(readFileSync(path.join(REPO, "scripts/db-reset-sync.sh"), "utf-8"));
    expect(reset.length).toBeGreaterThan(1);
    expect(dropped(runOf("Rehearsal: restore remote backup to local"))).toEqual(reset);
  });

  // D77 revokes PUBLIC's EXECUTE on the functions postgres creates, in every schema, and DROP SCHEMA
  // does not undo that. The functions the reset and the rehearsal create next would lack the
  // EXECUTE that the earlier migrations, or the dump, count on.
  it("puts PostgreSQL's built-in EXECUTE for PUBLIC back before the reset and the rehearsal create the functions again", () => {
    // At the start of its line: commented out, it does not count.
    const builtIn = /^[ \t]*ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;/m;
    const reset = readFileSync(path.join(REPO, "scripts/db-reset-sync.sh"), "utf-8");
    // Inside RESET_PUBLIC_SQL, the one transaction of Step 2.
    expect(reset.indexOf("DROP SCHEMA public CASCADE;")).toBeGreaterThan(-1);
    expect(reset.search(builtIn)).toBeGreaterThan(reset.indexOf("DROP SCHEMA public CASCADE;"));
    expect(reset.search(builtIn)).toBeLessThan(reset.indexOf("\nEOSQL\n"));
    const step = runOf("Rehearsal: restore remote backup to local");
    expect(step.indexOf("DROP SCHEMA IF EXISTS public CASCADE;")).toBeGreaterThan(-1);
    expect(step.search(builtIn)).toBeGreaterThan(step.indexOf("DROP SCHEMA IF EXISTS public CASCADE;"));
    expect(step.search(builtIn)).toBeLessThan(step.indexOf("< backup/pre-sync-schema.sql"));
  });

  it("verifies the schema through the database URL, not the linked project", () => {
    const step = runOf("Verify: schema diff");
    expect(step).toContain('bash scripts/check-schema-drift.sh --db-url "$SUPABASE_DB_URL"');
    expect(step.replace(/^\s*#.*$/gm, "")).not.toContain("--linked");
  });

  it("stops the rehearsal when the schema backup does not restore", () => {
    const step = runOf("Rehearsal: restore remote backup to local");
    const restore = step.split("\n").find((line) => line.includes("backup/pre-sync-schema.sql"));
    expect(restore).toContain("-v ON_ERROR_STOP=1");
    expect(restore).not.toContain("||");
  });
});
