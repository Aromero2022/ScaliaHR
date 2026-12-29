import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { MARKER, SETUP_PROJECT } from "../../../../scripts/e2e-shards.mjs";

/**
 * D72: the e2e suite (D44) runs in shards. The images job builds the PR's
 * images once; the e2e job runs one shard per matrix entry on its own stack;
 * the e2e-report job joins and checks them; the docker job keeps every other
 * check (D36, D54, D56, D23, D24, D29, D41) on the same images, without the e2e.
 */

const REPO = path.resolve(__dirname, "../../../..");
const CI = readFileSync(path.join(REPO, ".github/workflows/ci.yml"), "utf8");
const REPORT_SH = readFileSync(path.join(REPO, "scripts/e2e-report.sh"), "utf8");
const PR_IMAGES = readFileSync(path.join(REPO, ".github/actions/pr-images/action.yml"), "utf8");
const SUPABASE_IMAGES = readFileSync(path.join(REPO, ".github/actions/supabase-images/action.yml"), "utf8");
const CONFIG = readFileSync(path.join(REPO, "apps/web/playwright.config.ts"), "utf8");

/** Each job of ci.yml, by its id, with its text up to the next job. */
function jobs(): Map<string, string> {
  const body = CI.slice(CI.indexOf("\njobs:\n") + "\njobs:\n".length);
  const starts = [...body.matchAll(/^ {2}([a-z][\w-]*):\n/gm)];
  return new Map(starts.map((match, i) => [match[1], body.slice(match.index, starts[i + 1]?.index ?? body.length)]));
}
function job(id: string): string {
  const text = jobs().get(id);
  if (!text) throw new Error(`no ${id} job in ci.yml`);
  return text;
}
/** The job's text before its steps: name, needs, if, timeout, strategy. */
const header = (id: string) => job(id).slice(0, job(id).indexOf("\n    steps:\n") + 1);
/** The job's text without its comment lines. */
const code = (id: string) => job(id).split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
const steps = (id: string) => job(id).split("\n      - ").slice(1);
const stepName = (step: string) => /name: (.+)/.exec(step)?.[1] ?? "";
function step(id: string, name: string): string {
  const found = steps(id).find((s) => stepName(s) === name);
  if (!found) throw new Error(`no step "${name}" in the ${id} job`);
  return found;
}
const names = (id: string) => steps(id).map(stepName);
/** A step's text without its comment lines. */
const stepCode = (id: string, name: string) => step(id, name).split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
const SHARDS = () => {
  const matrix = /\n {8}shard: \[([\d, ]+)\]\n/.exec(header("e2e"))?.[1];
  if (!matrix) throw new Error("no shard matrix in the e2e job");
  return matrix.split(",").map((n) => Number(n.trim()));
};

describe("the e2e runs in shards, a job each (D72)", () => {
  it("has a matrix of shards 1 to N that all run to their end", () => {
    const shards = SHARDS();
    expect(shards.length).toBeGreaterThan(1);
    expect(shards).toEqual(shards.map((_, i) => i + 1));
    expect(header("e2e")).toMatch(/\n {6}fail-fast: false\n/);
    expect(header("e2e")).toMatch(/\n {4}needs: images\n/);
  });

  // PR 7i-2 (the user's decision 2 of 2026-12-28): 9 shards.
  it("has the 9 shards of the user's decision", () => {
    expect(SHARDS()).toHaveLength(9);
  });

  it("runs the files of its shard's plan, with axe, zoom and screenshots, writing a blob report named for its shard", () => {
    const e2e = step("e2e", "e2e with axe, zoom and screenshots (D44)");
    // PR 7i-2: the plan's files for this shard, by the seconds each took; no plan or an empty one stops the step.
    expect(e2e).toContain(
      [
        "        run: |",
        '          files="$(node scripts/e2e-shard-plan.mjs files "$E2E_SHARD" ${{ strategy.job-total }})"',
        '          [ -n "$files" ] || { echo "::error::the plan gave this shard no file"; exit 1; }',
        "          # Unquoted on purpose: one argument per file.",
        "          npm run e2e -- $files",
        "        env:",
        '          E2E_BLOB_REPORT: "1"',
        "          E2E_SHARD: ${{ matrix.shard }}",
        "",
      ].join("\n"),
    );
    // No --shard (Playwright's own split, by test count), --grep, --project, --last-failed or a file named here: the plan alone says what a shard runs.
    expect(e2e).not.toMatch(/--(shard|grep|project|last-failed|only-changed)|\.spec\.ts/);
    expect(e2e).not.toMatch(/\|\| true|continue-on-error/);
    expect(CONFIG).toContain('process.env.E2E_BLOB_REPORT === "1"');
    expect(CONFIG).toContain("fileName: `report-${shard}.zip`");
  });

  it("starts its stack on the PR's images, loaded, and only then the browser and the e2e", () => {
    const order = [
      "Supabase images from the docker job's cache",
      "The PR's images, built once by the images job (D72)",
      "Start the local stack on the PR's images (npm run local:up -- --prebuilt)",
      "Playwright browser for the e2e (D44)",
      "e2e with axe, zoom and screenshots (D44)",
    ].map((name) => names("e2e").indexOf(name));
    expect(order).not.toContain(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(step("e2e", "The PR's images, built once by the images job (D72)")).toMatch(/uses: \.\/\.github\/actions\/pr-images\n {8}with:\n {10}mode: load\n/);
  });

  it("reads the docker job's Supabase images cache and never writes one", () => {
    const cache = step("e2e", "Supabase images from the docker job's cache");
    expect(cache).toMatch(/\n {10}mode: restore\n/);
    expect(cache).toMatch(/\n {10}cache-of-job: docker\n/);
    expect(job("e2e")).not.toMatch(/mode: save/);
    expect(SUPABASE_IMAGES).toContain("${{ inputs.cache-of-job || github.job }}");
  });

  it("uploads its artifacts only after its own secret scan passed, replacing a rerun's", () => {
    const upload = step("e2e", "This shard's e2e artifacts (blob report, axe scans, screenshots)");
    expect(upload).toContain(`if: always() && hashFiles('apps/web/e2e-artifacts/${MARKER}') != ''`);
    expect(upload).toContain("name: e2e-shard-${{ matrix.shard }}\n");
    expect(upload).toMatch(/\n {10}overwrite: true\n/);
    expect(step("e2e", "This shard's count of app log lines (D36)")).toMatch(/\n {10}overwrite: true\n/);
  });

  it("stops its stack, whatever happened", () => {
    expect(step("e2e", "Stop the local stack")).toContain("if: always()\n        run: npm run local:down -- --all");
  });
});

describe("the e2e-report job joins the shards (D72)", () => {
  it("runs after every shard, also after a failed one, never after a cancel", () => {
    expect(header("e2e-report")).toMatch(/\n {4}needs: e2e\n/);
    expect(header("e2e-report")).toContain("if: ${{ !cancelled() }}");
  });

  it("merges, checks and scans as many shards as the matrix has", () => {
    expect(step("e2e-report", "Every shard's e2e artifacts")).toMatch(/\n {10}pattern: e2e-shard-\*\n {10}path: \$\{\{ runner\.temp \}\}\/shards\n/);
    expect(step("e2e-report", "One report from every shard, checked and scanned again (D72)")).toContain(
      `run: bash scripts/e2e-report.sh "$RUNNER_TEMP/shards" ${SHARDS().length}\n`,
    );
    expect(step("e2e-report", "The shards' web logs had app lines to check (D36)")).toContain(
      `run: bash scripts/web-log-checks.sh app-lines "$RUNNER_TEMP/web-log" ${SHARDS().length}\n`,
    );
    for (const piece of ["node scripts/e2e-shards.mjs merge", "npx playwright merge-reports --reporter html,json,./__tests__/e2e/support/axe-summary-reporter.ts", "node scripts/e2e-accounts.mjs scan-shape", "bash scripts/check-secrets.sh", "node scripts/e2e-shards.mjs check"]) {
      expect(REPORT_SH).toContain(piece);
    }
    // The scan comes before the marker; the check after, so a failed run's report still uploads.
    const at = (text: string) => REPORT_SH.indexOf(text);
    const marker = at('> "$ARTIFACTS/escaneo-de-secretos.txt"');
    expect(marker).toBeGreaterThan(-1);
    expect(at("node scripts/e2e-accounts.mjs scan-shape")).toBeLessThan(marker);
    expect(at("bash scripts/check-secrets.sh")).toBeLessThan(marker);
    expect(marker).toBeLessThan(at("SCANNED=1"));
    expect(at("SCANNED=1")).toBeLessThan(at("node scripts/e2e-shards.mjs check"));
  });

  it("uploads the one e2e-artifacts only after the merged scan passed", () => {
    const upload = step("e2e-report", "e2e artifacts (HTML report, axe report, screenshots)");
    expect(upload).toContain(`if: always() && hashFiles('apps/web/e2e-artifacts/${MARKER}') != ''`);
    expect(upload).toContain("name: e2e-artifacts\n");
    expect(upload).toMatch(/\n {10}overwrite: true\n/);
    expect(names("e2e-report").indexOf("e2e artifacts (HTML report, axe report, screenshots)")).toBe(
      names("e2e-report").indexOf("One report from every shard, checked and scanned again (D72)") + 1,
    );
  });

  it("fails unless every shard passed, as its last step, whatever came before", () => {
    const gate = step("e2e-report", "Every e2e shard passed (D72)");
    expect(names("e2e-report").at(-1)).toBe("Every e2e shard passed (D72)");
    expect(gate).toContain("if: always()\n");
    expect(gate).toContain("SHARDS: ${{ needs.e2e.result }}\n");
    expect(gate).toContain('if [ "$SHARDS" != success ]; then');
  });

  it("knows login as the project every shard runs first", () => {
    expect(CONFIG).toMatch(new RegExp(`name: "chromium",\\n\\s+dependencies: \\["${SETUP_PROJECT}"\\]`));
  });
});

describe("the images are built once, checked, and shared (D72)", () => {
  it("builds them in the images job, with no Supabase, and checks them before they leave it", () => {
    expect(step("images", "Build the web and worker images (npm run local:up -- --build-only)")).toContain("run: npm run local:up -- --build-only\n");
    expect(code("images")).not.toMatch(/supabase\/setup-cli|npm run local:up\n|--prebuilt|supabase-images/);
    const order = [
      "Build the web and worker images (npm run local:up -- --build-only)",
      "Images run as non-root and carry no secrets",
      "No e2e tooling in the web image (D44)",
      "No Prisma CLI in the web or worker image",
      "The images, for the e2e shards and the docker job (D72)",
    ].map((name) => names("images").indexOf(name));
    expect(order).toEqual([0, 1, 2, 3, 4].map((i) => i + names("images").indexOf("Build the web and worker images (npm run local:up -- --build-only)")));
    expect(step("images", "The images, for the e2e shards and the docker job (D72)")).toMatch(/\n {10}mode: save\n/);
  });

  it("hands them over as a run artifact, never to a registry", () => {
    expect(PR_IMAGES).toContain("docker save scaliahr-web:local scaliahr-worker:local");
    expect(PR_IMAGES).toContain("docker load -i");
    expect(PR_IMAGES).toContain("retention-days: 1");
    expect(PR_IMAGES).toMatch(/\n {8}overwrite: true\n/);
    expect(CI + PR_IMAGES).not.toMatch(/docker (login|push)|registry-url|ghcr\.io\/aromero|packages: write/);
  });

  it("is loaded by every job that starts them, each of which needs the images job", () => {
    for (const id of jobs().keys()) {
      if (!code(id).includes("--prebuilt")) continue;
      expect(code(id), id).toMatch(/uses: \.\/\.github\/actions\/pr-images\n {8}with:\n {10}mode: load\n/);
      expect(/\n {4}needs: (.+)\n/.exec(header(id))?.[1], id).toMatch(/\bimages\b/);
    }
    expect([...jobs().keys()].filter((id) => code(id).includes("--prebuilt")).sort()).toEqual(["docker", "e2e"]);
  });
});

describe("only the e2e jobs run the e2e (D72)", () => {
  it("installs the browser and runs npm run e2e in the e2e job alone", () => {
    for (const [id, text] of jobs()) {
      const runs = /npx playwright install|npm run e2e/.test(text);
      expect(runs, id).toBe(id === "e2e");
      expect(/npx playwright install|npm run e2e/.test(code(id)), id).toBe(id === "e2e");
    }
  });

  // Each check the docker job kept, by what it runs: none skipped by an if:, let through by
  // continue-on-error, or turned into a pass by "|| true" on what it checks.
  const KEPT: [string, string[]][] = [
    ["The web runs 2 processes and replaces one that dies (D36)", ['docker exec scaliahr-web-1 kill -9 "$victim"', 'echo "::error::the web did not replace process $victim within 30 s"']],
    ["Pages carry a nonce-based CSP on every script (D29)", ["run: node scripts/check-csp.mjs http://localhost:3000/login"]],
    ["Login shows no demo credentials (D41)", ["grep -qE 'data-demo-login-hint|Demo1234|elena\\.martinez@acme\\.dev'"]],
    ["Warm the PR's stack before the D36 pass (D56 warm-pr-1)", ["run: bash scripts/d56-ab.sh k6 warm-pr-1"]],
    ["k6 load test, short run (D36)", ['run: npm run load:test -- --out "csv=fileName=/out/requests-first.csv.gz,timeFormat=unix_milli"']],
    ["The PR's k6 passes for D56 (pr-1, pr-2)", ['node scripts/d56-ab.mjs record pr-1 "$first"', 'node scripts/d56-ab.mjs record pr-2 "$(cat load/.out/k6-exit-second.txt)"']],
    ["Per-tenant export through the running worker (D23)", ["docker exec scaliahr-worker-1 node dist/export-tenant.js a0000000-0000-0000-0000-000000000001"]],
    ["The web's processes logged, shared the load and stop cleanly (D36)", ['bash scripts/web-log-checks.sh pids "$RUNNER_TEMP/web-d36.log"', "docker stop scaliahr-web-1"]],
    ["The web logged no invalid uuid (22P02)", ['run: bash scripts/web-log-checks.sh no-22p02 "$RUNNER_TEMP/web-d36.log"']],
    ["Rollback drill (D24)", ["npm run local:up\n", "npm run local:rollback\n"]],
    ["D56 A/B ratio of the four k6 passes", ["run: node scripts/d56-ab.mjs ratio"]],
  ];

  it.each(KEPT)("keeps the docker job's check «%s», unconditional and failing the job", (name, lines) => {
    const text = stepCode("docker", name);
    for (const line of lines) expect(text, name).toContain(line);
    expect(text, name).not.toMatch(/\n {8}(if|continue-on-error):/);
    for (const line of text.split("\n").filter((l) => lines.some((key) => l.includes(key.trim())))) expect(line, name).not.toMatch(/\|\|\s*(true|:)\s*$/);
  });

  // D56's main passes depend on whether the diff changes the images (its scope step); D54's second
  // pass and its diagnostics are informational by design, its tenant check runs after it.
  it("keeps D56's main passes on their scope, and D54's steps as D54 set them", () => {
    for (const [name, line] of [
      ["Main's first k6 pass (D56 main-1)", "bash scripts/d56-ab.sh k6 main-1\n"],
      ["Main's second k6 pass (D56 main-2)", "bash scripts/d56-ab.sh k6 main-2\n"],
    ]) {
      expect(stepCode("docker", name)).toContain("if: steps.scope.outputs.applies != 'false'\n");
      expect(stepCode("docker", name)).toContain(line);
      expect(stepCode("docker", name)).not.toContain("continue-on-error");
    }
    expect(stepCode("docker", "Second k6 pass, informational, not part of D36 (D54)")).toContain("continue-on-error: true\n");
    expect(stepCode("docker", "Tenant isolation held in the second k6 pass (D54)")).not.toContain("continue-on-error");
    expect(stepCode("docker", "Tenant isolation held in the second k6 pass (D54)")).toContain("exit 1");
  });
});

describe("time limits (D72)", () => {
  it("gives every job of the shard design a timeout, with its reason in a comment", () => {
    for (const id of ["images", "docker", "e2e", "e2e-report"]) {
      const match = /((?:\n {4}#.*)+)\n {4}timeout-minutes: (\d+)\n/.exec(header(id));
      expect(match, id).not.toBeNull();
      expect(match?.[1], id).toContain("D72");
    }
    const minutes = (id: string) => /\n {4}timeout-minutes: (\d+)\n/.exec(header(id))?.[1];
    expect(["images", "docker", "e2e", "e2e-report"].map(minutes)).toEqual(["20", "45", "45", "15"]);
    // D71's 60 is no longer needed anywhere.
    expect(CI).not.toMatch(/timeout-minutes: 60\n/);
  });

  it("declares no job permissions beyond the workflow's", () => {
    for (const id of jobs().keys()) expect(header(id), id).not.toMatch(/\n {4}permissions:/);
  });
});
