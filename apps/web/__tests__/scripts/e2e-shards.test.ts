import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MARKER, SETUP_PROJECT, blobShard, checkBlobShards, checkShards, mergeShards } from "../../../../scripts/e2e-shards.mjs";
import { blobMeta, zip } from "./support/zip-fixture";

/**
 * D72: CI runs the e2e suite (D44) in shards; the e2e-report job joins their
 * artifacts into one, and checks that every test of the suite's list ran and
 * passed: each test once, and the login project, which every shard runs first,
 * once per shard; and, from the shards' blob reports, that no file ran in two.
 */

const REPO = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(REPO, "scripts/e2e-shards.mjs");
const dirs: string[] = [];
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

/** A shard's e2e-artifacts folder, as scripts/e2e.sh leaves it after its scan passed. */
function shard(n: number, files: Record<string, string> = {}, { marker = true } = {}) {
  const dir = path.join(temp(`d72-shard-${n}-`), `e2e-shard-${n}`);
  const all: Record<string, string> = {
    [`blob/report-${n}.zip`]: `zip ${n}`,
    "axe/axe-results.jsonl": `{"scan":"${n}a"}\n{"scan":"${n}b"}\n`,
    "axe/axe-report.json": "{}",
    "axe/axe-summary.md": `shard ${n}`,
    "results/.last-run.json": '{"status":"passed"}',
    [`captures/pantalla-${n}.png`]: `png ${n}`,
    ...files,
  };
  if (marker) all[MARKER] = "aprobado";
  for (const [name, content] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
  return dir;
}
const outDirs = () => {
  const base = temp("d72-merge-");
  return { out: path.join(base, "e2e-artifacts"), blobs: path.join(base, "blobs") };
};

describe("mergeShards (D72)", () => {
  it("copies each shard's files, joins the axe scans in shard order and puts the blob reports aside", () => {
    const { out, blobs } = outDirs();
    const done = mergeShards(out, blobs, [shard(1), shard(2, { "results/x/error-context.md": "fallo" })]);
    expect(done).toEqual({ shards: 2, files: 3, blobs: 2, axeScans: 4 });
    expect(readFileSync(path.join(out, "axe/axe-results.jsonl"), "utf-8")).toBe('{"scan":"1a"}\n{"scan":"1b"}\n{"scan":"2a"}\n{"scan":"2b"}\n');
    expect(readdirSync(blobs).sort()).toEqual(["report-1.zip", "report-2.zip"]);
    expect(readFileSync(path.join(out, "captures/pantalla-2.png"), "utf-8")).toBe("png 2");
    expect(readFileSync(path.join(out, "results/x/error-context.md"), "utf-8")).toBe("fallo");
    // Rebuilt by merge-reports from every scan, or one shard's own note; and never the shards' markers.
    for (const rebuilt of ["axe/axe-report.json", "axe/axe-summary.md", "results/.last-run.json", MARKER, "blob"]) {
      expect(existsSync(path.join(out, rebuilt))).toBe(false);
    }
  });

  it("keeps a shard's last axe scan apart from the next shard's first when it lacks its own newline", () => {
    const { out, blobs } = outDirs();
    mergeShards(out, blobs, [shard(1, { "axe/axe-results.jsonl": '{"scan":"1a"}\n{"scan":"1b"}' }), shard(2)]);
    expect(readFileSync(path.join(out, "axe/axe-results.jsonl"), "utf-8")).toBe('{"scan":"1a"}\n{"scan":"1b"}\n{"scan":"2a"}\n{"scan":"2b"}\n');
  });

  it.each<[string, () => string[], string | RegExp]>([
    ["a shard whose secret scan did not pass", () => [shard(1), shard(2, {}, { marker: false })], "has no escaneo-de-secretos.txt"],
    ["two shards whose scans did not pass, both named", () => [shard(1), shard(2, {}, { marker: false }), shard(3, {}, { marker: false })], /e2e-shard-2, .*e2e-shard-3 have no escaneo-de-secretos\.txt/],
    ["a shard that wrote an HTML report", () => [shard(1, { "report/index.html": "<html>" })], "wrote an HTML report: a shard writes a blob report"],
    ["a shard with two blob reports", () => [shard(1, { "blob/report-9.zip": "zip" })], "has 2 blob reports, not 1"],
    ["a shard with no blob report", () => [shard(1, { "blob/report-1.zip": "" }), shard(2)].map((dir, i) => (i === 0 ? stripBlob(dir) : dir)), "has 0 blob reports, not 1"],
    ["an unexpected file in a blob report", () => [shard(1, { "blob/resources/x.png": "png" })], "unexpected file in its blob report: blob/resources/x.png"],
    ["two shards with the same blob report", () => [shard(1), shard(1)], "two shards wrote blob/report-1.zip"],
    ["two shards with the same file", () => [shard(1, { "captures/igual.png": "a" }), shard(2, { "captures/igual.png": "b" })], "two shards wrote captures/igual.png"],
    ["no axe scan in any shard", () => [shard(1, { "axe/axe-results.jsonl": "" }), shard(2, { "axe/axe-results.jsonl": "\n" })], "no shard wrote an axe scan"],
    ["no shard at all", () => [], "no shard folder to merge"],
    ["a link in a shard, which the merge would follow", () => [withLink(shard(1))], "captures/enlace.png in "],
  ])("fails on %s", (_case, shards, message: string | RegExp) => {
    const { out, blobs } = outDirs();
    expect(() => mergeShards(out, blobs, shards())).toThrow(message);
  });

  it("refuses an output folder that already holds something", () => {
    const { out, blobs } = outDirs();
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, "viejo.txt"), "x");
    expect(() => mergeShards(out, blobs, [shard(1)])).toThrow("is not empty");
  });
});

function stripBlob(dir: string) {
  rmSync(path.join(dir, "blob"), { recursive: true, force: true });
  return dir;
}
function withLink(dir: string) {
  symlinkSync("/etc/hostname", path.join(dir, "captures/enlace.png"));
  return dir;
}

type Spec = { file: string; titles: string[]; title: string; project: string; status?: string };
/** A Playwright JSON report (the shape of --list and of merge-reports' json) with these tests. */
function report(specs: Spec[]) {
  const files = new Map<string, Spec[]>();
  for (const spec of specs) files.set(spec.file, [...(files.get(spec.file) ?? []), spec]);
  return {
    suites: [...files].map(([file, inFile]) => {
      const root = { title: file, file, specs: [] as unknown[], suites: [] as unknown[] };
      for (const spec of inFile) {
        let suite = root;
        for (const title of spec.titles) {
          let child = (suite.suites as (typeof root)[]).find((s) => s.title === title);
          if (!child) {
            child = { title, file, specs: [], suites: [] };
            suite.suites.push(child);
          }
          suite = child;
        }
        suite.specs.push({
          title: spec.title,
          file,
          tests: [{ projectName: spec.project, results: spec.status ? [{ status: spec.status }] : [] }],
        });
      }
      return root;
    }),
  };
}

const LOGIN: Spec = { file: "login.setup.ts", titles: [], title: "login de admin", project: SETUP_PROJECT };
const A: Spec = { file: "a.spec.ts", titles: ["Gestionar datos"], title: "guarda", project: "chromium" };
const B: Spec = { file: "a.spec.ts", titles: ["Gestionar datos", "serial"], title: "guarda", project: "chromium" };
const C: Spec = { file: "zoom.spec.ts", titles: [], title: "400 %", project: "chromium" };
const LIST = report([LOGIN, A, B, C]);
const passed = (spec: Spec) => ({ ...spec, status: "passed" });

describe("checkShards (D72)", () => {
  it("passes when each test ran once and passed, and the login project once per shard", () => {
    const merged = report([LOGIN, LOGIN, A, B, C].map(passed));
    expect(checkShards(LIST, merged, 2)).toEqual({ listed: 4, setup: 1, other: 3, ran: 5, statuses: { passed: 5 } });
  });

  // D44: retries are 0 and no test is skipped, so a run that did not pass fails the check.
  it.each([
    ["a failed test", { ...B, status: "failed" }, "a.spec.ts › Gestionar datos › serial › guarda: failed"],
    ["a skipped test", { ...B, status: "skipped" }, "a.spec.ts › Gestionar datos › serial › guarda: skipped"],
    ["a test with no result", B, "a.spec.ts › Gestionar datos › serial › guarda: 0 results"],
  ])("fails on %s, with the count of each status", (_case, run, message) => {
    expect(() => checkShards(LIST, report([passed(LOGIN), passed(LOGIN), passed(A), run, passed(C)]), 2)).toThrow(message);
    expect(() => checkShards(LIST, report([passed(LOGIN), passed(LOGIN), passed(A), run, passed(C)]), 2)).toThrow("not every test passed (4 passed");
  });

  it.each([
    ["a test that ran in no shard", [LOGIN, LOGIN, A, C], "a.spec.ts › Gestionar datos › serial › guarda: ran 0 time(s), not 1"],
    ["a test that ran in two shards", [LOGIN, LOGIN, A, B, B, C], "a.spec.ts › Gestionar datos › serial › guarda: ran 2 time(s), not 1"],
    ["a shard that did not run the login project", [LOGIN, A, B, C], "login › login.setup.ts › login de admin: ran 1 time(s), not 2"],
    ["a test the list does not have", [LOGIN, LOGIN, A, B, C, { ...C, title: "500 %" }], "chromium › zoom.spec.ts › 500 %: ran, but the suite's list does not have it"],
    ["a test of another project", [LOGIN, LOGIN, A, B, { ...C, project: "firefox" }], "firefox › zoom.spec.ts › 400 %: ran, but the suite's list does not have it"],
  ])("fails on %s", (_case, ran, message) => {
    expect(() => checkShards(LIST, report(ran.map(passed)), 2)).toThrow(message);
  });

  it("refuses a list that names a test twice", () => {
    expect(() => checkShards(report([A, A]), report([passed(A)]), 1)).toThrow("the list names a test twice");
  });

  // An empty list, or one of the login project alone, would pass with no test of the suite run.
  it.each([
    ["an empty list", [], []],
    ["a list of the login project alone", [LOGIN], [LOGIN, LOGIN]],
  ])("refuses %s", (_case, listed, ran) => {
    expect(() => checkShards(report(listed), report(ran.map(passed)), 2)).toThrow("the suite's list has no test outside the login project");
  });
});

/** A shard's blob report: its metadata, its projects' tests, and an end event for each that ran. */
function blob(current: number, total: number, ran: Spec[], listedOnly: Spec[] = []) {
  const id = (spec: Spec) => [spec.project, spec.file, ...spec.titles, spec.title].join("|");
  const projects = [...new Set([...ran, ...listedOnly].map((spec) => spec.project))];
  const events = [
    blobMeta(current, total),
    ...projects.map((name) =>
      JSON.stringify({
        method: "onProject",
        params: {
          project: {
            name,
            suites: [...ran, ...listedOnly]
              .filter((spec) => spec.project === name)
              .map((spec) => ({
                title: spec.file,
                location: { file: spec.file },
                entries: [spec.titles.reduceRight<object>((entry, title) => ({ title, entries: [entry] }), { testId: id(spec), title: spec.title, location: { file: spec.file } })],
              })),
          },
        },
      }),
    ),
    ...ran.map((spec) => JSON.stringify({ method: "onTestEnd", params: { test: { testId: id(spec) }, result: { status: "passed" } } })),
  ];
  return zip({ "report.jsonl": events.join("\n") }, { descriptor: true });
}
const D: Spec = { file: "b.spec.ts", titles: [], title: "otra", project: "chromium" };

describe("checkBlobShards (D72)", () => {
  it("reads which shard a blob report is and the files of the tests that ran in it", () => {
    const shardOne = blobShard(blob(1, 2, [LOGIN, A, B], [C]), "report-1.zip");
    expect(shardOne).toEqual({ current: 1, total: 2, ended: 3, files: { [SETUP_PROJECT]: new Set(["login.setup.ts"]), chromium: new Set(["a.spec.ts"]) } });
  });

  it("passes when the blobs are shards 1 to count and each file ran in one of them", () => {
    const blobs = [
      { name: "report-2.zip", zip: blob(2, 2, [LOGIN, C, D]) },
      { name: "report-1.zip", zip: blob(1, 2, [LOGIN, A, B]) },
    ];
    expect(checkBlobShards(blobs, 2)).toEqual({ files: 3, ended: 6 });
  });

  it.each([
    ["a file split across two shards", () => [{ name: "report-1.zip", zip: blob(1, 2, [LOGIN, A]) }, { name: "report-2.zip", zip: blob(2, 2, [LOGIN, B, C]) }], "a file ran in more than one shard, so a serial suite may have been split:\nchromium › a.spec.ts: shards 1, 2"],
    ["a missing shard", () => [{ name: "report-1.zip", zip: blob(1, 2, [LOGIN, A, B, C]) }], "the blob reports are shards 1/2, not 1/2 to 2/2"],
    ["a shard of another total", () => [{ name: "report-1.zip", zip: blob(1, 3, [LOGIN, A, B]) }, { name: "report-2.zip", zip: blob(2, 2, [LOGIN, C]) }], "the blob reports are shards 1/3, 2/2, not 1/2 to 2/2"],
    ["the same shard twice", () => [{ name: "report-1.zip", zip: blob(1, 2, [LOGIN, A, B]) }, { name: "report-2.zip", zip: blob(1, 2, [LOGIN, C]) }], "report-2.zip holds shard 1"],
    ["a blob of another version", () => [{ name: "report-1.zip", zip: zip({ "report.jsonl": blobMeta(1, 1, 3) }) }], "report-1.zip: not a blob report of version 2"],
    ["a blob run without --shard", () => [{ name: "report-1.zip", zip: zip({ "report.jsonl": JSON.stringify({ method: "onBlobReportMetadata", params: { version: 2 } }) }) }], "report-1.zip: its metadata names no shard: did it run with --shard?"],
    ["a test that ended outside its projects", () => [{ name: "report-1.zip", zip: zip({ "report.jsonl": `${blobMeta(1, 1)}\n${JSON.stringify({ method: "onTestEnd", params: { test: { testId: "x" } } })}` }) }], "report-1.zip: a test ended that none of its projects lists"],
    ["a shard that ran the login project alone", () => [{ name: "report-1.zip", zip: blob(1, 2, [LOGIN, A, B, C]) }, { name: "report-2.zip", zip: blob(2, 2, [LOGIN]) }], "report-2.zip ran no test outside the login project"],
    ["a shard that ended no test", () => [{ name: "report-1.zip", zip: blob(1, 2, [LOGIN, A, B]) }, { name: "report-2.zip", zip: blob(2, 2, [], [C]) }], "report-2.zip ran no test outside the login project"],
  ])("fails on %s", (_case, blobs, message) => {
    expect(() => checkBlobShards(blobs(), 2)).toThrow(message);
  });
});

describe("scripts/e2e-shards.mjs, run as the e2e-report job runs it (D72)", () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf-8" });

  it("merges and says what it merged", () => {
    const { out, blobs } = outDirs();
    const result = run("merge", out, blobs, shard(1), shard(2));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("e2e shards: merged 2 shards: 2 files, 2 blob reports, 4 axe scans\n");
  });

  it("checks and says how many tests ran where", () => {
    const dir = temp("d72-check-");
    mkdirSync(path.join(dir, "blobs"));
    writeFileSync(path.join(dir, "blobs/report-1.zip"), blob(1, 2, [LOGIN, A, B]));
    writeFileSync(path.join(dir, "blobs/report-2.zip"), blob(2, 2, [LOGIN, C]));
    writeFileSync(path.join(dir, "list.json"), JSON.stringify(LIST));
    writeFileSync(path.join(dir, "merged.json"), JSON.stringify(report([LOGIN, LOGIN, A, B, C].map(passed))));
    const check = (merged: string, count: string) => run("check", path.join(dir, "list.json"), path.join(dir, merged), path.join(dir, "blobs"), count);
    const result = check("merged.json", "2");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      "e2e shards: the 2 blob reports are shards 1 to 2, and each of the 2 test files ran in one of them\n" +
        "e2e shards: the suite lists 4 tests; each of its 3 other tests ran in exactly one of the 2 shards and the 1 of login in each; 5 runs: 5 passed\n",
    );
    expect(check("merged.json", "3").stderr).toContain("::error::the blob reports are shards 1/2, 2/2, not 1/3 to 3/3");
    writeFileSync(path.join(dir, "failed.json"), JSON.stringify(report([passed(LOGIN), passed(LOGIN), passed(A), { ...B, status: "failed" }, passed(C)])));
    const failed = check("failed.json", "2");
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("::error::not every test passed (4 passed, 1 failed):");
  });

  it.each([
    ["merge without shards", ["merge", "out", "blobs"], "usage: e2e-shards.mjs merge <out-dir> <blobs-dir> <shard-dir>..."],
    ["check without a count", ["check", "list.json", "merged.json", "blobs"], "usage: e2e-shards.mjs check <list.json> <merged.json> <blobs-dir> <shard-count>"],
    ["check with a count of 0", ["check", "list.json", "merged.json", "blobs", "0"], "usage: e2e-shards.mjs check"],
    ["an unknown command", ["join"], "usage: e2e-shards.mjs merge|check"],
  ])("fails with an annotation on %s", (_case, args, message) => {
    const result = run(...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`::error::${message}`);
  });
});
