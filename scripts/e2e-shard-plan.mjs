#!/usr/bin/env node
// D72, PR 7i-2: which e2e files each CI shard runs. Playwright's own --shard
// splits the suite by how many tests a file has; a file of the axe walk over
// the 6 presets has few tests and each takes most of a minute, so the shards
// are filled by time instead: the seconds each file took in CI, or in a local
// run until it has run there (apps/web/__tests__/e2e/shard-timings.json),
// longest first, each into the shard with the least so far. A file is never
// split: its tests may be serial and share what they set up.
//   node scripts/e2e-shard-plan.mjs files <shard> <shard-count>
//     the files of that shard, as the arguments of `playwright test`.
//   node scripts/e2e-shard-plan.mjs show <shard-count>
//     every shard's files and seconds.
// It fails when the timings file and the spec files on disk are not the same
// set: a new spec gets its seconds before it runs in CI, and a removed one
// leaves the file.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const E2E_DIR = "apps/web/__tests__/e2e";
export const TIMINGS_FILE = `${E2E_DIR}/shard-timings.json`;
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The seconds of each spec file, checked.
 * @param {string} text the timings file
 * @returns {Record<string, number>}
 */
export function parseTimings(text) {
  let timings;
  try {
    timings = JSON.parse(text);
  } catch {
    throw new Error(`${TIMINGS_FILE} is not JSON`);
  }
  if (!isObject(timings)) throw new Error(`${TIMINGS_FILE} must be an object of file → seconds`);
  for (const [file, seconds] of Object.entries(timings)) {
    if (!/^[\w.-]+\.spec\.ts$/.test(file)) throw new Error(`${TIMINGS_FILE}: "${file}" is not a spec file's name`);
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) throw new Error(`${TIMINGS_FILE}: ${file} needs its seconds, a number above 0`);
  }
  return timings;
}

/**
 * The files of each shard: the longest file first, into the shard with the
 * fewest seconds so far (the first of them on a tie); files of the same
 * length go by name. The same input always gives the same plan.
 * @param {Record<string, number>} timings seconds per spec file
 * @param {number} count how many shards
 * @returns {{ files: string[], seconds: number }[]} one entry per shard, its files by name
 */
export function shardPlan(timings, count) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`the shard count must be a whole number above 0, not ${count}`);
  const files = Object.keys(timings).sort((a, b) => timings[b] - timings[a] || (a < b ? -1 : 1));
  if (files.length < count) throw new Error(`${files.length} spec files cannot fill ${count} shards`);
  const shards = Array.from({ length: count }, () => ({ files: [], seconds: 0 }));
  for (const file of files) {
    const least = shards.reduce((best, shard) => (shard.seconds < best.seconds ? shard : best));
    least.files.push(file);
    least.seconds += timings[file];
  }
  for (const shard of shards) shard.files.sort();
  return shards;
}

/** The spec files on disk, by name. */
export function specFiles(root = REPO_ROOT) {
  return readdirSync(path.join(root, E2E_DIR))
    .filter((name) => name.endsWith(".spec.ts"))
    .sort();
}

/**
 * The plan for the repository as it is: the timings file must name exactly the spec files on disk.
 * @param {number} count how many shards
 * @param {string} [root] the repository
 */
export function repositoryPlan(count, root = REPO_ROOT) {
  const timings = parseTimings(readFileSync(path.join(root, TIMINGS_FILE), "utf-8"));
  const onDisk = specFiles(root);
  const untimed = onDisk.filter((file) => !Object.hasOwn(timings, file));
  const gone = Object.keys(timings).filter((file) => !onDisk.includes(file));
  if (untimed.length > 0) throw new Error(`${TIMINGS_FILE} has no seconds for ${untimed.join(", ")}`);
  if (gone.length > 0) throw new Error(`${TIMINGS_FILE} names files that are no spec any more: ${gone.join(", ")}`);
  return shardPlan(timings, count);
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "files" && args.length === 2) {
    const [shard, count] = args.map(Number);
    const plan = repositoryPlan(count);
    if (!Number.isInteger(shard) || shard < 1 || shard > count) throw new Error(`the shard must be a whole number from 1 to ${count}, not ${args[0]}`);
    // From apps/web, where Playwright runs. An argument is a pattern: the folder and the whole name keep it to one file.
    console.log(plan[shard - 1].files.map((file) => `__tests__/e2e/${file}`).join(" "));
    return;
  }
  if (command === "show" && args.length === 1) {
    for (const [i, shard] of repositoryPlan(Number(args[0])).entries()) {
      console.log(`shard ${i + 1}: ${Math.round(shard.seconds)} s, ${shard.files.length} files: ${shard.files.join(" ")}`);
    }
    return;
  }
  throw new Error("usage: e2e-shard-plan.mjs files <shard> <shard-count> | show <shard-count>");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
