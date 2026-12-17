#!/usr/bin/env node
// D72: CI runs the e2e suite (D44) in shards, one job and one local stack each;
// the e2e-report job joins what they wrote into the one e2e-artifacts.
//   node scripts/e2e-shards.mjs merge <out-dir> <blobs-dir> <shard-dir>...
//     each shard's files into out-dir (a path two shards wrote fails the merge),
//     their axe-results.jsonl joined in shard order and their blob reports into
//     blobs-dir, for `playwright merge-reports`. Every shard must have passed
//     its own secret scan: scripts/e2e.sh writes its marker file only then.
//   node scripts/e2e-shards.mjs check <list.json> <merged.json> <blobs-dir> <shard-count>
//     every test of `playwright test --list --reporter=json` ran and passed:
//     each test of the chromium project in exactly one shard, and login.setup.ts
//     (the project every shard runs first) in each; and, from what each blob
//     report says it ran, the blobs are shards 1 to count, and each file ran in
//     one shard only, so no serial suite was split.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BLOB_REPORT_VERSION, unzipEntries } from "./e2e-accounts.mjs";

export const MARKER = "escaneo-de-secretos.txt";
// apps/web/playwright.config.ts: the project the chromium project depends on;
// Playwright runs it whole in every shard.
export const SETUP_PROJECT = "login";
// Rebuilt by the merge from every shard's scans, or Playwright's note of one
// shard's run: not copied.
const REBUILT = new Set(["axe/axe-report.json", "axe/axe-summary.md", "results/.last-run.json"]);
const AXE_SCANS = "axe/axe-results.jsonl";

function files(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return files(full, base);
    return entry.isFile() ? [path.relative(base, full).split(path.sep).join("/")] : [];
  });
}

/** Joins the shards' artifact folders; returns what it wrote. */
export function mergeShards(outDir, blobsDir, shardDirs) {
  if (shardDirs.length === 0) throw new Error("no shard folder to merge");
  if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new Error(`${outDir} is not empty`);
  mkdirSync(outDir, { recursive: true });
  mkdirSync(blobsDir, { recursive: true });
  const scans = [];
  let copied = 0;
  for (const shard of shardDirs) {
    if (!existsSync(path.join(shard, MARKER))) {
      throw new Error(`${shard} has no ${MARKER}: that shard's secret scan did not pass, or the shard never ran`);
    }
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
  const lines = scans.join("").split("\n").filter((line) => line.trim() !== "");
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
 * What one shard's blob report says it ran: which shard it was and, per
 * project, the files of the tests that ended.
 */
export function blobShard(zip, label) {
  const entries = unzipEntries(zip).filter((entry) => entry.name.endsWith(".jsonl"));
  if (entries.length !== 1) throw new Error(`${label}: ${entries.length} event files, not 1`);
  const events = entries[0].data
    .toString("utf-8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`${label}: line ${index + 1} is not JSON`);
      }
    });
  const meta = events[0];
  if (meta?.method !== "onBlobReportMetadata" || meta.params?.version !== BLOB_REPORT_VERSION) {
    throw new Error(`${label}: not a blob report of version ${BLOB_REPORT_VERSION}`);
  }
  const { current, total } = meta.params.shard ?? {};
  if (!Number.isInteger(current) || !Number.isInteger(total)) throw new Error(`${label}: its metadata names no shard: did it run with --shard?`);
  const testFile = new Map();
  const visit = (project, entry) => {
    if (typeof entry.testId === "string") testFile.set(entry.testId, { project, file: entry.location?.file });
    for (const child of entry.entries ?? []) visit(project, child);
  };
  for (const event of events) {
    if (event.method !== "onProject") continue;
    for (const suite of event.params.project.suites ?? []) visit(event.params.project.name, suite);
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
  return { current, total, ended, files };
}

/** The blob reports are shards 1 to count, each named for its shard, and no file ran in two. */
export function checkBlobShards(blobs, shardCount) {
  const shards = blobs.map(({ name, zip }) => ({ name, ...blobShard(zip, name) }));
  const named = shards.filter((shard) => shard.name !== `report-${shard.current}.zip`);
  if (named.length > 0) throw new Error(`${named[0].name} holds shard ${named[0].current}`);
  const seen = shards.map((shard) => `${shard.current}/${shard.total}`).sort();
  const want = Array.from({ length: shardCount }, (_, i) => `${i + 1}/${shardCount}`).sort();
  if (seen.join(",") !== want.join(",")) throw new Error(`the blob reports are shards ${seen.join(", ") || "none"}, not 1/${shardCount} to ${shardCount}/${shardCount}`);
  const where = new Map();
  for (const shard of shards) {
    for (const [project, files] of Object.entries(shard.files)) {
      if (project === SETUP_PROJECT) continue;
      for (const file of files) where.set(`${project} › ${file}`, [...(where.get(`${project} › ${file}`) ?? []), shard.current]);
    }
  }
  const split = [...where].filter(([, at]) => at.length > 1);
  if (split.length > 0) {
    throw new Error(`a file ran in more than one shard, so a serial suite may have been split:\n${split.map(([file, at]) => `${file}: shards ${at.sort().join(", ")}`).join("\n")}`);
  }
  return { files: where.size, ended: shards.reduce((sum, shard) => sum + shard.ended, 0) };
}

/** Compares the suite's list with what the shards ran, each run passed; returns the counts. */
export function checkShards(list, merged, shardCount) {
  const listed = tests(list);
  const ran = tests(merged);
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
    const [listFile, mergedFile, blobsDir, count] = args;
    const shardCount = Number(count);
    if (!blobsDir || !Number.isInteger(shardCount) || shardCount < 1) throw new Error("usage: e2e-shards.mjs check <list.json> <merged.json> <blobs-dir> <shard-count>");
    const blobs = readdirSync(blobsDir).map((name) => ({ name, zip: readFileSync(path.join(blobsDir, name)) }));
    const where = checkBlobShards(blobs, shardCount);
    console.log(`e2e shards: the ${shardCount} blob reports are shards 1 to ${shardCount}, and each of the ${where.files} test files ran in one of them`);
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
