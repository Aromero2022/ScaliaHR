import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MARKER } from "../../../../scripts/e2e-shards.mjs";

/**
 * D72: scripts/e2e-report.sh, the e2e-report job. It merges the shards'
 * artifacts, scans the merged ones, writes the marker CI uploads them by, and
 * only then checks that every test ran once and passed. Until the scan passes,
 * any failure deletes the artifacts; after it, they stay for the upload. Run
 * here on a copy of the script, with node, npx and scripts/check-secrets.sh
 * that record their calls and fail on demand.
 */

const REPO = path.resolve(__dirname, "../../../..");
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

type Fake = {
  merge?: number;
  mergeReports?: number;
  noJson?: boolean;
  noAxeSummary?: boolean;
  scanShape?: number;
  gitleaks?: number;
  check?: number;
  staleMarker?: boolean;
};

function report(args: string[], fake: Fake = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "d72-e2e-report-"));
  dirs.push(root);
  const repo = path.join(root, "repo");
  const bin = path.join(root, "bin");
  const temp = path.join(root, "tmp");
  const calls = path.join(root, "calls.log");
  for (const dir of [path.join(repo, "scripts"), path.join(repo, "apps/web"), bin, temp]) mkdirSync(dir, { recursive: true });
  copyFileSync(path.join(REPO, "scripts/e2e-report.sh"), path.join(repo, "scripts/e2e-report.sh"));
  const artifacts = path.join(repo, "apps/web/e2e-artifacts");
  if (fake.staleMarker) {
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(path.join(artifacts, MARKER), "de una corrida anterior");
  }

  const script = (file: string, body: string) => {
    writeFileSync(file, `#!/usr/bin/env bash\necho "${path.basename(file)} $*" >> "${calls}"\n${body}\n`);
    chmodSync(file, 0o755);
  };
  script(
    path.join(bin, "node"),
    `case "$1 $2" in
  "scripts/e2e-shards.mjs merge")
    [ -e "$3/${MARKER}" ] && echo "merge saw a marker" >> "${calls}"
    mkdir -p "$3/captures" "$4" && echo png > "$3/captures/a.png" && echo zip > "$4/report-1.zip"; exit ${fake.merge ?? 0} ;;
  "scripts/e2e-accounts.mjs scan-shape") exit ${fake.scanShape ?? 0} ;;
  "scripts/e2e-shards.mjs check")
    # As the real check does, it reads every file of the blob reports' folder.
    [ -z "$(find "$5" -mindepth 1 ! -name 'report-*.zip')" ] || { echo "check found more than blob reports in $5" >&2; exit 7; }
    exit ${fake.check ?? 0} ;;
  *) echo "unexpected node $*" >&2; exit 9 ;;
esac`,
  );
  script(
    path.join(bin, "npx"),
    `case "$1 $2" in
  "playwright merge-reports")
    # Like Playwright, it unpacks the blob reports in the folder it reads.
    input="\${@: -1}"; mkdir -p "$input/resources" && echo '{}' > "$input/report-1.jsonl"
    mkdir -p "$PLAYWRIGHT_HTML_OUTPUT_DIR" "$E2E_ARTIFACTS_DIR/axe"
    echo '<html>' > "$PLAYWRIGHT_HTML_OUTPUT_DIR/index.html"
    echo '{}' > "$E2E_ARTIFACTS_DIR/axe/axe-report.json"
    ${fake.noAxeSummary ? "" : 'echo "Ninguna." > "$E2E_ARTIFACTS_DIR/axe/axe-summary.md"'}
    ${fake.noJson ? "" : `echo '{}' > "$PLAYWRIGHT_JSON_OUTPUT_FILE"`}
    exit ${fake.mergeReports ?? 0} ;;
  "playwright test") echo '{}' ;;
  *) echo "unexpected npx $*" >&2; exit 9 ;;
esac`,
  );
  script(path.join(repo, "scripts/check-secrets.sh"), `exit ${fake.gitleaks ?? 0}`);

  const result = spawnSync("bash", [path.join(repo, "scripts/e2e-report.sh"), ...args], {
    cwd: repo,
    encoding: "utf-8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: temp },
  });
  const log = existsSync(calls) ? readFileSync(calls, "utf-8") : "";
  return { ...result, log, artifacts, marker: path.join(artifacts, MARKER), temp, leftovers: readdirSync(temp) };
}

const SHARDS = ["/shards", "2"];
const steps = (log: string) =>
  log
    .split("\n")
    .filter(Boolean)
    // The program and what it does; for the gitleaks script, the folder it scans first.
    .map((line) => line.split(" ").slice(0, line.startsWith("check-secrets.sh ") ? 2 : 3).join(" "));

describe("e2e-report.sh (D72)", () => {
  it("merges, scans, marks and checks, in that order, and keeps the artifacts", () => {
    const run = report(SHARDS);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(steps(run.log)).toEqual([
      "node scripts/e2e-shards.mjs merge",
      "npx playwright merge-reports",
      "node scripts/e2e-accounts.mjs scan-shape",
      "check-secrets.sh " + run.artifacts,
      "npx playwright test",
      "node scripts/e2e-shards.mjs check",
    ]);
    expect(run.log).toContain(`node scripts/e2e-shards.mjs merge ${run.artifacts} `);
    expect(run.log).toMatch(/ \/shards\/e2e-shard-1 \/shards\/e2e-shard-2\n/);
    // gitleaks writes what it extracts in the report's own work folder, which goes at the end.
    expect(run.log).toContain(`check-secrets.sh ${run.artifacts} ${run.temp}/scaliahr-e2e-report.`);
    expect(run.log).toMatch(/check-secrets\.sh \S+ \S+\/scaliahr-e2e-report\.\w+\/scan\n/);
    expect(readFileSync(run.marker, "utf-8")).toContain("en cada uno de los 2 shards");
    expect(existsSync(path.join(run.artifacts, "report/index.html"))).toBe(true);
    // Its work folder goes, whatever happened.
    expect(run.leftovers).toEqual([]);
  });

  it.each<[string, Fake, string]>([
    ["the merge of the shards fails", { merge: 1 }, ""],
    ["merge-reports writes no JSON report", { mergeReports: 1, noJson: true }, "::error::the merge wrote no JSON report (merge-reports exited 1)"],
    ["merge-reports writes no axe summary", { noAxeSummary: true }, "::error::the merge wrote no axe/axe-summary.md"],
    ["the recovery-token shape is found", { scanShape: 1 }, ""],
    ["gitleaks finds something", { gitleaks: 1 }, ""],
  ])("deletes the artifacts and writes no marker when %s", (_case, fake, message) => {
    const run = report(SHARDS, fake);
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain(message);
    expect(run.stdout).toContain("::error::the merged e2e artifacts were deleted: the merge, its checks or its secret scan did not pass");
    expect(existsSync(run.artifacts)).toBe(false);
    expect(run.log).not.toContain("e2e-shards.mjs check");
    expect(run.leftovers).toEqual([]);
  });

  it("never scans for secrets what a failed merge left", () => {
    for (const fake of [{ merge: 1 }, { noAxeSummary: true }, { scanShape: 1 }]) {
      expect(report(SHARDS, fake).log).not.toContain("check-secrets.sh");
    }
  });

  it("keeps the scanned artifacts and the marker when the check fails after the scan", () => {
    const run = report(SHARDS, { check: 1 });
    expect(run.status).toBe(1);
    expect(existsSync(run.marker)).toBe(true);
    expect(existsSync(path.join(run.artifacts, "report/index.html"))).toBe(true);
    expect(run.stdout).not.toContain("were deleted");
  });

  // merge-reports exits 1 when a merged test failed: that report is the one to read, so it is scanned and kept.
  it("scans and keeps the report of a failed test, then fails with merge-reports' status", () => {
    const run = report(SHARDS, { mergeReports: 1 });
    expect(run.status).toBe(1);
    expect(steps(run.log)).toContain("node scripts/e2e-accounts.mjs scan-shape");
    expect(steps(run.log)).toContain("node scripts/e2e-shards.mjs check");
    expect(existsSync(run.marker)).toBe(true);
    expect(run.stdout).toContain("::error::playwright merge-reports exited 1: a merged test failed");
    expect(run.stdout).not.toContain("were deleted");
  });

  it("removes a marker left by an earlier run before anything else", () => {
    const run = report(SHARDS, { staleMarker: true, merge: 1 });
    expect(run.status).not.toBe(0);
    expect(existsSync(run.marker)).toBe(false);
    // Gone before the merge ran, not only by the cleanup after it failed; and a passing run writes its own.
    const passing = report(SHARDS, { staleMarker: true });
    expect(passing.status, passing.stdout + passing.stderr).toBe(0);
    expect(passing.log).not.toContain("merge saw a marker");
    expect(readFileSync(passing.marker, "utf-8")).not.toContain("de una corrida anterior");
  });

  it.each([[[]], [["/shards"]], [["/shards", "2", "extra"]], [["/shards", "0"]], [["/shards", "dos"]], [["/shards", ""]]])("refuses the arguments %j with 2, running nothing", (args) => {
    const run = report(args);
    expect(run.status).toBe(2);
    expect(run.log).toBe("");
  });
});
