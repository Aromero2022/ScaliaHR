import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";

/**
 * D44, D72: the e2e suite's Playwright config. A CI shard (E2E_BLOB_REPORT=1)
 * writes a blob report, in a folder of its own inside the artifacts (the blob
 * reporter empties its folder first), for the e2e-report job to merge; any
 * other run writes the HTML report. Files run whole and one at a time, so
 * --shard keeps every file, and its serial suites, in one shard.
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
});
