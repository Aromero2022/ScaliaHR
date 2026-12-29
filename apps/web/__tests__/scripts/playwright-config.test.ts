import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * D44, D72: the e2e suite's Playwright config. A CI shard (E2E_BLOB_REPORT=1)
 * writes a blob report, in a folder of its own inside the artifacts (the blob
 * reporter empties its folder first), for the e2e-report job to merge; any
 * other run writes the HTML report. Files run whole and one at a time. PR
 * 7i-2: a shard is given its files by scripts/e2e-shard-plan.mjs, not by
 * --shard, so every file, and its serial suites, is still in one shard.
 */

const ARTIFACTS = path.join("/tmp", "d72-artefactos");

async function config(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return (await import("../../playwright.config")).default;
}
afterEach(() => vi.unstubAllEnvs());

describe("the e2e suite's Playwright config (D44, D72)", () => {
  it("writes a blob report in artifacts/blob, and no HTML report, in a CI shard", async () => {
    const { reporter } = await config({ E2E_ARTIFACTS_DIR: ARTIFACTS, E2E_BLOB_REPORT: "1" });
    expect(reporter).toEqual([["list"], ["blob", { outputDir: path.join(ARTIFACTS, "blob") }]]);
  });

  // PR 7i-2: the e2e-report job reads which shard wrote a blob report from its name.
  it("names the blob report for the shard's number, and refuses anything that is not one", async () => {
    const { reporter } = await config({ E2E_ARTIFACTS_DIR: ARTIFACTS, E2E_BLOB_REPORT: "1", E2E_SHARD: "7" });
    expect(reporter).toEqual([["list"], ["blob", { outputDir: path.join(ARTIFACTS, "blob"), fileName: "report-7.zip" }]]);
    for (const bad of ["", "0", "07", "1/9", "x", "../1"]) {
      await expect(config({ E2E_ARTIFACTS_DIR: ARTIFACTS, E2E_BLOB_REPORT: "1", E2E_SHARD: bad })).rejects.toThrow("E2E_SHARD must be the shard's number");
    }
  });

  it.each([undefined, "", "0", "true"])("writes the HTML report, never opened, with E2E_BLOB_REPORT=%j", async (value) => {
    const { reporter } = await config({ E2E_ARTIFACTS_DIR: ARTIFACTS, E2E_BLOB_REPORT: value });
    expect(reporter).toEqual([["list"], ["html", { open: "never", outputFolder: path.join(ARTIFACTS, "report") }]]);
  });

  it("runs each file whole, one test at a time, with no retries, and the login project first", async () => {
    const loaded = await config({ E2E_ARTIFACTS_DIR: ARTIFACTS });
    expect(loaded.fullyParallel).toBe(false);
    expect(loaded.workers).toBe(1);
    expect(loaded.retries).toBe(0);
    expect(loaded.projects?.map((project) => [project.name, project.dependencies ?? []])).toEqual([
      ["login", []],
      ["chromium", ["login"]],
    ]);
    expect(loaded.outputDir).toBe(path.join(ARTIFACTS, "results"));
  });

  // PR 7i-2: what a shard is given is what runs. No filter may leave a file, a test or a page of the walk out.
  it("filters no file and no test out, in the config or in scripts/e2e.sh", async () => {
    const loaded = await config({ E2E_ARTIFACTS_DIR: ARTIFACTS });
    for (const scope of [loaded, ...(loaded.projects ?? [])]) {
      expect(scope.grep, "grep").toBeUndefined();
      expect(scope.grepInvert, "grepInvert").toBeUndefined();
      expect(scope.testIgnore, "testIgnore").toBeUndefined();
    }
    expect(loaded.testMatch, "testMatch").toBeUndefined();
    expect(loaded.projects?.map((project) => String(project.testMatch))).toEqual([String(/login\.setup\.ts/), "undefined"]);
    const script = readFileSync(path.resolve(__dirname, "../../../../scripts/e2e.sh"), "utf8").split("\n").filter((line) => !line.trim().startsWith("#"));
    const runs = script.filter((line) => line.includes("playwright test"));
    expect(runs).toHaveLength(1);
    expect(runs[0].trim().endsWith('npx playwright test "$@")')).toBe(true);
  });
});
