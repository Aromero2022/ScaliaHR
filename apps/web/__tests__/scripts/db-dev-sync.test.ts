import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

/**
 * After a merge with new migrations, the dev sync prepares itself and waits for
 * the user's approval. GitHub creates a missing environment without any
 * protection, so a job without secrets first proves that environment remote-db
 * has a required reviewer.
 */

const REPO = path.resolve(__dirname, "../../../..");
const WORKFLOWS = path.join(REPO, ".github/workflows");

interface Step {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}
interface Job {
  needs?: string | string[];
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  environment?: unknown;
  permissions?: unknown;
  outputs?: Record<string, string>;
  steps?: Step[];
}
interface Input {
  type?: string;
  required?: boolean;
  options?: string[];
}
interface Workflow {
  name: string;
  on: Record<string, unknown>;
  permissions?: unknown;
  jobs: Record<string, Job>;
}

const load = (file: string) => parse(readFileSync(path.join(WORKFLOWS, file), "utf-8")) as Workflow;

describe("scripts/require-env-reviewer.sh", () => {
  const stubs = mkdtempSync(path.join(tmpdir(), "env-reviewer-"));
  const calls = path.join(stubs, "calls.log");
  afterAll(() => rmSync(stubs, { recursive: true, force: true }));
  writeFileSync(
    path.join(stubs, "gh"),
    `#!/usr/bin/env bash
echo "gh $*" >> "${calls}"
printf '%s\\n' "\${STUB_GH_OUTPUT:-}"
exit "\${STUB_GH_EXIT:-0}"
`,
  );
  chmodSync(path.join(stubs, "gh"), 0o755);

  function run(output: string, exit = 0) {
    rmSync(calls, { force: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${stubs}:${process.env.PATH}`,
      GH_TOKEN: "fake-token",
      GITHUB_REPOSITORY: "owner/repo",
      STUB_GH_OUTPUT: output,
      STUB_GH_EXIT: String(exit),
    };
    delete env.SUPABASE_YES;
    const result = spawnSync("bash", [path.join(REPO, "scripts/require-env-reviewer.sh"), "remote-db"], {
      cwd: REPO,
      encoding: "utf-8",
      env,
    });
    const log = existsSync(calls) ? readFileSync(calls, "utf-8") : "";
    return { status: result.status, output: `${result.stdout}\n${result.stderr}`, log };
  }

  const rules = (...protection_rules: object[]) => JSON.stringify({ name: "remote-db", protection_rules });
  const reviewers = { type: "required_reviewers", reviewers: [{ type: "User", reviewer: { login: "someone" } }] };
  const wait = { type: "wait_timer", wait_timer: 30 };
  const branches = { type: "branch_policy" };

  it.each([
    ["only that rule", rules(reviewers)],
    ["other rules around it", rules(wait, reviewers, branches)],
  ])("passes with a required reviewer, %s", (_name, output) => {
    const result = run(output);
    expect(result.status, result.output).toBe(0);
    expect(result.log).toBe("gh api repos/owner/repo/environments/remote-db\n");
  });

  it.each([
    ["gh fails (404 or 403)", '{"message":"Not Found"}', 1],
    ["gh fails after printing a protected environment", rules(reviewers), 1],
    ["the answer is not JSON", "<html>oops</html>", 0],
    ["the answer is empty", "", 0],
    ["there are no protection_rules", JSON.stringify({ name: "remote-db" }), 0],
    ["protection_rules is empty", rules(), 0],
    ["required_reviewers lists nobody", rules({ type: "required_reviewers", reviewers: [] }), 0],
    ["only a wait timer and a branch policy", rules(wait, branches), 0],
  ])("fails closed when %s", (_name, output, exit) => {
    const result = run(output, exit);
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toMatch(/::error::.*remote-db/);
  });
});

describe(".github/workflows/db-dev-sync.yml", () => {
  const workflow = () => load("db-dev-sync.yml");
  const job = (name: string): Job => {
    const found = workflow().jobs[name];
    if (!found) throw new Error(`db-dev-sync.yml has no job ${name}`);
    return found;
  };
  const needs = (name: string) => [job(name).needs ?? []].flat();
  const secrets = (value: unknown) => [...new Set(JSON.stringify(value).match(/secrets\b(\.\w+)?/g) ?? [])];
  const scripts = (name: string) => (job(name).steps ?? []).map((step) => step.run?.trim() ?? "").join("\n");

  it("starts only when CI completes on main", () => {
    expect(workflow().name).toBe("DB Dev Sync");
    expect(workflow().on).toEqual({ workflow_run: { workflows: ["CI"], types: ["completed"], branches: ["main"] } });
    expect(load("ci.yml").name).toBe("CI");
  });

  it("grants nothing by default", () => {
    expect(workflow().permissions).toEqual({});
  });

  describe("gate", () => {
    it("has no environment, secret or way to fail quietly", () => {
      expect(job("gate").environment).toBeUndefined();
      expect(secrets(job("gate"))).toEqual([]);
      expect(JSON.stringify(job("gate"))).not.toContain("continue-on-error");
      expect(job("gate").permissions).toEqual({ contents: "read", actions: "read" });
    });

    // A fork can name its branch main; a failed or manual CI run is not a merge.
    it.each([
      "github.event.workflow_run.conclusion == 'success'",
      "github.event.workflow_run.event == 'push'",
      "github.event.workflow_run.head_branch == 'main'",
      "github.event.workflow_run.head_repository.full_name == github.repository",
    ])("requires %s", (condition) => {
      expect(job("gate").if).toContain(condition);
      expect(job("gate").if).not.toContain("||");
    });

    it("checks that remote-db has a required reviewer", () => {
      expect(scripts("gate")).toContain("bash scripts/require-env-reviewer.sh remote-db");
    });
  });

  describe("pending", () => {
    it("runs after the gate with only the read-only URL", () => {
      expect(needs("pending")).toContain("gate");
      expect(job("pending").if ?? "").not.toMatch(/always\(\)|cancelled\(\)|failure\(\)/);
      expect(job("pending").environment).toBe("remote-db-check");
      expect(secrets(job("pending"))).toEqual(["secrets.SUPABASE_DB_READONLY_URL"]);
    });

    it("compares the commit CI passed with the remote and exposes the answer", () => {
      const checkout = job("pending").steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
      expect(checkout?.with?.ref).toBe("${{ github.event.workflow_run.head_sha }}");
      expect(checkout?.with?.["persist-credentials"]).toBe(false);
      expect(scripts("pending")).toContain("scripts/db-drift-check.sh");
      expect(job("pending").outputs?.behind).toBeDefined();
    });
  });

  describe("sync", () => {
    it("needs both jobs and runs only when the remote is behind", () => {
      expect(needs("sync")).toEqual(expect.arrayContaining(["gate", "pending"]));
      expect(job("sync").if?.replace(/^\$\{\{\s*|\s*\}\}$/g, "")).toBe("needs.pending.outputs.behind == 'true'");
    });

    it("calls the sync for dev in production mode, on that commit", () => {
      expect(job("sync").uses).toBe("./.github/workflows/db-remote-sync.yml");
      expect(job("sync").with).toEqual({
        target: "dev",
        mode: "production",
        confirm: "CONFIRM",
        ref: "${{ github.event.workflow_run.head_sha }}",
      });
    });

    // With `permissions: {}` above, the called workflow's `contents: read` is
    // refused unless the calling job grants it.
    it("grants the called workflow what it asks for and no more", () => {
      expect(job("sync").permissions).toEqual({ contents: "read" });
    });
  });

  it("is the only workflow that calls the sync", () => {
    const callers = readdirSync(WORKFLOWS)
      .filter((file) => file !== "db-dev-sync.yml")
      .filter((file) => Object.values(load(file).jobs).some((j) => j.uses?.includes("db-remote-sync.yml")));
    expect(callers).toEqual([]);
  });
});

describe("db-remote-sync.yml as a called workflow", () => {
  const workflow = () => load("db-remote-sync.yml");
  const inputs = (trigger: string) =>
    (workflow().on[trigger] as { inputs: Record<string, Input> } | undefined)?.inputs ?? {};

  it("takes target, mode, confirm and ref from a caller", () => {
    const call = inputs("workflow_call");
    expect(Object.keys(call).sort()).toEqual(["confirm", "mode", "ref", "target"]);
    for (const [name, input] of Object.entries(call)) {
      expect(input, name).toMatchObject({ type: "string", required: true });
    }
  });

  it("keeps the manual inputs as they were", () => {
    const manual = inputs("workflow_dispatch");
    expect(Object.keys(manual).sort()).toEqual(["confirm", "load_seed", "mode", "owner_email", "target"]);
    expect(manual.target.options).toEqual(["dev", "staging", "production"]);
    expect(manual.mode.options).toEqual(["production", "reset", "repair-push"]);
    expect(manual.confirm.required).toBe(true);
  });

  it("keeps the environment, and a caller can only get dev in production mode", () => {
    const sync = workflow().jobs.sync;
    expect(sync.environment).toBe("${{ inputs.target == 'dev' && 'remote-db' || format('remote-db-{0}', inputs.target) }}");
    expect(sync.if).toBe(
      "inputs.confirm == 'CONFIRM' && (github.event_name == 'workflow_dispatch' || (inputs.target == 'dev' && inputs.mode == 'production'))",
    );
  });

  it("checks out the commit it was asked for, without keeping the token", () => {
    const checkout = workflow().jobs.sync.steps?.find((step) => step.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.ref).toBe("${{ inputs.ref || github.sha }}");
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
  });
});
