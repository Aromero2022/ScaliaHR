#!/usr/bin/env node
// D72: CI runs the e2e suite (D44) in shards, one job and one local stack each;
// the e2e-report job joins what they wrote into the one e2e-artifacts.
//   node scripts/e2e-shards.mjs merge <out-dir> <blobs-dir> <shard-dir>...
//     each shard's files into out-dir (a path two shards wrote fails the merge),
//     their axe-results.jsonl joined in shard order and their blob reports into
//     blobs-dir, for `playwright merge-reports` (which unpacks what it reads,
//     so scripts/e2e-report.sh gives it a copy) and the check. Every shard must have passed
//     its own secret scan: scripts/e2e.sh writes its marker file only then.
//   node scripts/e2e-shards.mjs check <list.json> <merged.json> <blobs-dir> <shard-count> [repository]
//     every test of `playwright test --list --reporter=json` ran and passed:
//     each test of every project but login in exactly one shard, and
//     login.setup.ts (the project every shard runs first) in each; and, from
//     what each blob report says it ran, the blobs are shards 1 to count and
//     each ran the files scripts/e2e-shard-plan.mjs gives its shard and no
//     other (PR 7i-2), so each ran tests of its own and no serial suite was split.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blobEvents, unzipEntries } from "./e2e-accounts.mjs";
import { repositoryPlan } from "./e2e-shard-plan.mjs";

export const MARKER = "escaneo-de-secretos.txt";
// apps/web/playwright.config.ts: the project the chromium project depends on;
// Playwright runs it whole in every shard.
export const SETUP_PROJECT = "login";
// Rebuilt by the merge from every shard's scans, or Playwright's note of one
// shard's run: not copied.
const REBUILT = new Set(["axe/axe-report.json", "axe/axe-summary.md", "results/.last-run.json"]);
const AXE_SCANS = "axe/axe-results.jsonl";

/** Every file under dir, as a "/" path from base; anything but files and folders throws. */
function files(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full, base);
    const rel = path.relative(base, full).split(path.sep).join("/");
    if (!entry.isFile()) throw new Error(`${rel} in ${base} is neither a file nor a folder`);
    return [rel];
  });
}

/**
 * Joins the shards' artifact folders.
 * @param {string} outDir the merged artifacts; missing or empty
 * @param {string} blobsDir where the blob reports go, for `playwright merge-reports` (a copy) and the check
 * @param {string[]} shardDirs each shard's artifact folder, in shard order
 * @returns {{ shards: number, files: number, blobs: number, axeScans: number }} what it wrote
 */
export function mergeShards(outDir, blobsDir, shardDirs) {
  if (shardDirs.length === 0) throw new Error("no shard folder to merge");
  if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new Error(`${outDir} is not empty`);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(blobsDir, { recursive: true });
  const unscanned = shardDirs.filter((shard) => !existsSync(path.join(shard, MARKER)));
  if (unscanned.length === 1) throw new Error(`${unscanned[0]} has no ${MARKER}: that shard's secret scan did not pass, or the shard never ran`);
  if (unscanned.length > 1) throw new Error(`${unscanned.join(", ")} have no ${MARKER}: their secret scans did not pass, or the shards never ran`);
  const scans = [];
  let copied = 0;
  for (const shard of shardDirs) {
    const blobs = [];
    for (const rel of files(shard)) {
      if (rel === MARKER || REBUILT.has(rel)) continue;
      const from = path.join(shard, rel);
      if (rel.startsWith("report/")) throw new Error(`${shard} wrote an HTML report: a shard writes a blob report (E2E_BLOB_REPORT=1)`);
      if (rel.startsWith("blob/")) {
        if (!/^blob\/report-\d+\.zip$/.test(rel)) throw new Error(`${shard}: unexpected file in its blob report: ${rel}`);
        const to = path.join(blobsDir, path.basename(rel));
        if (existsSync(to)) throw new Error(`two shards wrote ${rel}`);
        copyFileSync(from, to);
        blobs.push(rel);
        continue;
      }
      if (rel === AXE_SCANS) {
        scans.push(readFileSync(from, "utf-8"));
        continue;
      }
      const to = path.join(outDir, rel);
      if (existsSync(to)) throw new Error(`two shards wrote ${rel}`);
      mkdirSync(path.dirname(to), { recursive: true });
      copyFileSync(from, to);
      copied++;
    }
    if (blobs.length !== 1) throw new Error(`${shard} has ${blobs.length} blob reports, not 1`);
  }
  // Joined with a newline: a shard's last scan may lack its own.
  const lines = scans.join("\n").split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) throw new Error("no shard wrote an axe scan");
  mkdirSync(path.join(outDir, "axe"), { recursive: true });
  writeFileSync(path.join(outDir, AXE_SCANS), `${lines.join("\n")}\n`);
  return { shards: shardDirs.length, files: copied, blobs: shardDirs.length, axeScans: lines.length };
}

/** Each test of a Playwright JSON report, keyed by project, file and titles. */
function tests(report) {
  const out = [];
  const visit = (suite, titles) => {
    const here = suite.title && suite.title !== suite.file ? [...titles, suite.title] : titles;
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        out.push({ key: [test.projectName, spec.file, ...here, spec.title].join(" › "), project: test.projectName, results: test.results ?? [] });
      }
    }
    for (const child of suite.suites ?? []) visit(child, here);
  };
  for (const suite of report.suites ?? []) visit(suite, []);
  return out;
}

/**
 * What one shard's blob report says it ran.
 * @param {Buffer} zip the blob report
 * @param {string} label names it in an error
 * @returns {{ ended: number, files: Record<string, Set<string>> }}
 *   how many tests ended, and per project the files of those tests
 */
export function blobShard(zip, label) {
  const entries = unzipEntries(zip).filter((entry) => entry.name.endsWith(".jsonl"));
  if (entries.length !== 1) throw new Error(`${label}: ${entries.length} event files, not 1`);
  const events = blobEvents(entries[0].data.toString("utf-8"), label);
  // PR 7i-2: a shard runs the files of its plan, not Playwright's own split, which would cut that list again.
  if (events[0].params.shard) throw new Error(`${label}: it ran with Playwright's --shard, which splits the files of its plan again`);
  const testFile = new Map();
  // PR 7i-2: a test's file is the one of the suite it runs in, a project's top suite. Its own location is where
  // test() was called, which for the walk with axe is a module its spec files share (support/axe-walk.ts).
  const visit = (project, file, entry) => {
    if (typeof entry.testId === "string") testFile.set(entry.testId, { project, file });
    for (const child of entry.entries ?? []) visit(project, file, child);
  };
  for (const event of events) {
    if (event.method !== "onProject") continue;
    for (const suite of event.params.project.suites ?? []) visit(event.params.project.name, suite.location?.file, suite);
  }
  const files = {};
  let ended = 0;
  for (const event of events) {
    if (event.method !== "onTestEnd") continue;
    const test = testFile.get(event.params?.test?.testId);
    if (!test?.file) throw new Error(`${label}: a test ended that none of its projects lists`);
    (files[test.project] ??= new Set()).add(test.file);
    ended++;
  }
  return { ended, files };
}

/**
 * The blob reports are shards 1 to the plan's count, each named for its shard
 * (report-<n>.zip, apps/web/playwright.config.ts) and each with exactly the
 * files of its shard in the plan outside the setup project: a shard that ran
 * nothing of its own, a file in two shards (a serial suite split) and a file
 * no shard ran all fail here.
 * @param {{ name: string, zip: Buffer }[]} blobs the blob reports, by file name
 * @param {{ files: string[] }[]} plan the files of each shard (scripts/e2e-shard-plan.mjs)
 * @returns {{ files: number, ended: number }} the test files outside the setup project, and the tests that ended
 */
export function checkBlobShards(blobs, plan) {
  const names = blobs.map((blob) => blob.name).sort();
  const want = plan.map((_, i) => `report-${i + 1}.zip`).sort();
  if (names.join(",") !== want.join(",")) throw new Error(`the blob reports are ${names.join(", ") || "none"}, not report-1.zip to report-${plan.length}.zip`);
  let ended = 0;
  const problems = [];
  for (const [i, shard] of plan.entries()) {
    const name = `report-${i + 1}.zip`;
    const ran = blobShard(blobs.find((blob) => blob.name === name).zip, name);
    ended += ran.ended;
    const files = new Set(Object.entries(ran.files).flatMap(([project, set]) => (project === SETUP_PROJECT ? [] : [...set])));
    if (files.size === 0) problems.push(`${name} ran no test outside the ${SETUP_PROJECT} project`);
    const missing = shard.files.filter((file) => !files.has(file));
    const extra = [...files].filter((file) => !shard.files.includes(file)).sort();
    if (missing.length > 0) problems.push(`${name} did not run ${missing.join(", ")}, which the plan gives shard ${i + 1}`);
    if (extra.length > 0) problems.push(`${name} ran ${extra.join(", ")}, which the plan does not give shard ${i + 1}`);
  }
  if (problems.length > 0) throw new Error(`the shards did not run the files of their plan:\n${problems.join("\n")}`);
  return { files: plan.reduce((sum, shard) => sum + shard.files.length, 0), ended };
}

/**
 * Compares the suite's list with what the shards ran: each test of the setup
 * project once per shard, every other test once, and each run passed.
 * @param {object} list the JSON report of `playwright test --list`
 * @param {object} merged the JSON report of `playwright merge-reports`
 * @param {number} shardCount the matrix's shard count
 * @returns {{ listed: number, setup: number, other: number, ran: number, statuses: Record<string, number> }}
 */
export function checkShards(list, merged, shardCount) {
  const listed = tests(list);
  const ran = tests(merged);
  if (listed.every((test) => test.project === SETUP_PROJECT)) throw new Error(`the suite's list has no test outside the ${SETUP_PROJECT} project`);
  const runs = new Map();
  for (const test of ran) runs.set(test.key, (runs.get(test.key) ?? 0) + 1);
  const listedKeys = new Set(listed.map((test) => test.key));
  if (listedKeys.size !== listed.length) throw new Error("the list names a test twice");
  const problems = [];
  for (const test of listed) {
    const count = runs.get(test.key) ?? 0;
    const want = test.project === SETUP_PROJECT ? shardCount : 1;
    if (count !== want) problems.push(`${test.key}: ran ${count} time(s), not ${want}`);
  }
  for (const key of runs.keys()) if (!listedKeys.has(key)) problems.push(`${key}: ran, but the suite's list does not have it`);
  if (problems.length > 0) throw new Error(`the shards did not run the suite's list once:\n${problems.join("\n")}`);
  const statuses = {};
  for (const test of ran) for (const result of test.results) statuses[result.status] = (statuses[result.status] ?? 0) + 1;
  // D44: retries are 0, and no test may be skipped: each run has one result, and it passed.
  const failed = ran.flatMap((test) =>
    test.results.length !== 1 ? [`${test.key}: ${test.results.length} results`] : test.results[0].status === "passed" ? [] : [`${test.key}: ${test.results[0].status}`],
  );
  if (failed.length > 0) throw new Error(`not every test passed (${Object.entries(statuses).map(([status, n]) => `${n} ${status}`).join(", ")}):\n${failed.join("\n")}`);
  const setup = listed.filter((test) => test.project === SETUP_PROJECT).length;
  return { listed: listed.length, setup, other: listed.length - setup, ran: ran.length, statuses };
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "merge") {
    const [outDir, blobsDir, ...shards] = args;
    if (!blobsDir || shards.length === 0) throw new Error("usage: e2e-shards.mjs merge <out-dir> <blobs-dir> <shard-dir>...");
    const done = mergeShards(outDir, blobsDir, shards);
    console.log(`e2e shards: merged ${done.shards} shards: ${done.files} files, ${done.blobs} blob reports, ${done.axeScans} axe scans`);
    return;
  }
  if (command === "check") {
    const [listFile, mergedFile, blobsDir, count, root] = args;
    const shardCount = Number(count);
    if (!blobsDir || !Number.isInteger(shardCount) || shardCount < 1) throw new Error("usage: e2e-shards.mjs check <list.json> <merged.json> <blobs-dir> <shard-count> [repository]");
    const blobs = readdirSync(blobsDir).map((name) => ({ name, zip: readFileSync(path.join(blobsDir, name)) }));
    const where = checkBlobShards(blobs, repositoryPlan(shardCount, root));
    console.log(`e2e shards: the ${shardCount} blob reports are shards 1 to ${shardCount}, and each of the ${where.files} test files ran in the shard its plan gives it`);
    const read = (file) => JSON.parse(readFileSync(file, "utf-8"));
    const done = checkShards(read(listFile), read(mergedFile), shardCount);
    const statuses = Object.entries(done.statuses).map(([status, n]) => `${n} ${status}`).join(", ");
    console.log(
      `e2e shards: the suite lists ${done.listed} tests; each of its ${done.other} other tests ran in exactly one of the ${shardCount} shards and the ${done.setup} of ${SETUP_PROJECT} in each; ${done.ran} runs: ${statuses}`,
    );
    return;
  }
  throw new Error("usage: e2e-shards.mjs merge|check …");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
