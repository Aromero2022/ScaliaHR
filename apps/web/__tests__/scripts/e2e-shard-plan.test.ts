import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { E2E_DIR, TIMINGS_FILE, parseTimings, repositoryPlan, shardPlan, specFiles } from "../../../../scripts/e2e-shard-plan.mjs";

/**
 * D72, PR 7i-2 (the user's decision 2 of 2026-12-28): CI runs the e2e suite in 9 shards filled by the seconds each
 * file took, not by Playwright's own split by test count. The plan gives every spec file to exactly one shard, is the
 * same for the same input, and does not exist when a spec file has no seconds or the timings name a file that is gone.
 */
const ROOT = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(ROOT, "scripts/e2e-shard-plan.mjs");
const SHARDS = 9;

const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
/** A repository with these spec files and this timings file. */
function repository(files: string[], timings: unknown): string {
  const root = mkdtempSync(path.join(tmpdir(), "pr7i2-plan-"));
  dirs.push(root);
  mkdirSync(path.join(root, E2E_DIR), { recursive: true });
  for (const file of files) writeFileSync(path.join(root, E2E_DIR, file), "");
  writeFileSync(path.join(root, TIMINGS_FILE), typeof timings === "string" ? timings : JSON.stringify(timings));
  return root;
}

describe("shardPlan (D72, PR 7i-2)", () => {
  it("puts the longest file first, each into the shard with the fewest seconds so far", () => {
    const plan = shardPlan({ "a.spec.ts": 50, "b.spec.ts": 40, "c.spec.ts": 30, "d.spec.ts": 20, "e.spec.ts": 10 }, 2);
    // a → 1 (50, 0); b → 2 (50, 40); c → 2 (50, 70); d → 1 (70, 70); e → 1, the first of the tie (80, 70).
    expect(plan).toEqual([
      { files: ["a.spec.ts", "d.spec.ts", "e.spec.ts"], seconds: 80 },
      { files: ["b.spec.ts", "c.spec.ts"], seconds: 70 },
    ]);
  });

  it("gives the same plan whatever order the timings are written in, files of one length by name", () => {
    const timings = { "b.spec.ts": 10, "a.spec.ts": 10, "c.spec.ts": 10, "d.spec.ts": 7 };
    const reversed = Object.fromEntries(Object.entries(timings).reverse());
    expect(shardPlan(timings, 3)).toEqual(shardPlan(reversed, 3));
    expect(shardPlan(timings, 3).map((shard) => shard.files)).toEqual([["a.spec.ts", "d.spec.ts"], ["b.spec.ts"], ["c.spec.ts"]]);
  });

  it.each([
    ["no shard", 0, "the shard count must be a whole number above 0, not 0"],
    ["half a shard", 1.5, "the shard count must be a whole number above 0, not 1.5"],
    ["more shards than files", 3, "2 spec files cannot fill 3 shards"],
  ])("refuses %s", (_case, count, message) => {
    expect(() => shardPlan({ "a.spec.ts": 1, "b.spec.ts": 1 }, count)).toThrow(message);
  });
});

describe("parseTimings (PR 7i-2)", () => {
  it.each([
    ["text that is not JSON", "{", `${TIMINGS_FILE} is not JSON`],
    ["a list", "[]", `${TIMINGS_FILE} must be an object of file → seconds`],
    ["a path", '{"../a.spec.ts": 1}', `${TIMINGS_FILE}: "../a.spec.ts" is not a spec file's name`],
    ["a file that is no spec", '{"login.setup.ts": 1}', `${TIMINGS_FILE}: "login.setup.ts" is not a spec file's name`],
    ["no seconds", '{"a.spec.ts": 0}', `${TIMINGS_FILE}: a.spec.ts needs its seconds, a number above 0`],
    ["seconds as text", '{"a.spec.ts": "12"}', `${TIMINGS_FILE}: a.spec.ts needs its seconds, a number above 0`],
    ["seconds below 0", '{"a.spec.ts": -3}', `${TIMINGS_FILE}: a.spec.ts needs its seconds, a number above 0`],
  ])("refuses %s", (_case, text, message) => {
    expect(() => parseTimings(text)).toThrow(message);
  });
});

describe("repositoryPlan (PR 7i-2)", () => {
  it("fails when a spec file has no seconds and when the timings name a file that is no spec any more", () => {
    expect(() => repositoryPlan(1, repository(["a.spec.ts", "new.spec.ts"], { "a.spec.ts": 5 }))).toThrow(`${TIMINGS_FILE} has no seconds for new.spec.ts`);
    expect(() => repositoryPlan(1, repository(["a.spec.ts"], { "a.spec.ts": 5, "gone.spec.ts": 5 }))).toThrow(`${TIMINGS_FILE} names files that are no spec any more: gone.spec.ts`);
    expect(repositoryPlan(1, repository(["a.spec.ts", "login.setup.ts"], { "a.spec.ts": 5 }))).toEqual([{ files: ["a.spec.ts"], seconds: 5 }]);
  });

  describe("this repository's plan for CI's 9 shards", () => {
    const plan = repositoryPlan(SHARDS);
    const seconds = plan.map((shard) => shard.seconds);

    it("gives every spec file on disk to exactly one shard, and no shard is empty", () => {
      expect(plan).toHaveLength(SHARDS);
      expect(plan.flatMap((shard) => shard.files).sort()).toEqual(specFiles());
      for (const shard of plan) expect(shard.files.length).toBeGreaterThan(0);
    });

    it("spreads the walk with axe: no shard holds two of the files of the 6 presets", () => {
      for (const shard of plan) expect(shard.files.filter((file) => /^axe-walk-\d\.spec\.ts$/.test(file)).length).toBeLessThanOrEqual(1);
    });

    // The limit is 35 minutes for the whole CI (the user's decision 2): the images take about 3, a shard about 6 to
    // start, and the report about 2. That leaves 24 for a shard's e2e; the plan keeps 20 as its ceiling.
    it("keeps every shard's e2e within 20 minutes, and the shards within 3 minutes of each other", () => {
      expect(Math.max(...seconds)).toBeLessThanOrEqual(20 * 60);
      expect(Math.max(...seconds) - Math.min(...seconds)).toBeLessThanOrEqual(3 * 60);
    });
  });
});

describe("scripts/e2e-shard-plan.mjs, as the e2e job runs it (PR 7i-2)", () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf-8" });

  it("prints a shard's files as the arguments of playwright test, each a whole path from apps/web", () => {
    const plan = repositoryPlan(SHARDS);
    for (const [i, shard] of plan.entries()) {
      const result = run("files", String(i + 1), String(SHARDS));
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(`${shard.files.map((file) => `__tests__/e2e/${file}`).join(" ")}\n`);
    }
    // No file's argument matches another file: Playwright reads each as a pattern.
    const all = specFiles().map((file) => `__tests__/e2e/${file}`);
    for (const file of all) expect(all.filter((other) => new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).test(other))).toEqual([file]);
  });

  it("shows every shard", () => {
    const result = run("show", String(SHARDS));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(SHARDS);
    expect(result.stdout).toMatch(/^shard 1: \d+ s, \d+ files: /);
  });

  it.each([
    ["a shard beyond the count", ["files", "10", "9"], "the shard must be a whole number from 1 to 9, not 10"],
    ["shard 0", ["files", "0", "9"], "the shard must be a whole number from 1 to 9, not 0"],
    ["a shard that is no number", ["files", "x", "9"], "the shard must be a whole number from 1 to 9, not x"],
    ["no count", ["files", "1"], "usage: e2e-shard-plan.mjs files <shard> <shard-count> | show <shard-count>"],
    ["an unknown command", ["plan"], "usage: e2e-shard-plan.mjs files"],
  ])("fails with an annotation and no output on %s", (_case, args, message) => {
    const result = run(...args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain(`::error::${message}`);
  });

  it("is the plan the report's check reads", () => {
    expect(readFileSync(path.join(ROOT, "scripts/e2e-shards.mjs"), "utf-8")).toContain("checkBlobShards(blobs, repositoryPlan(shardCount, root))");
  });
});
