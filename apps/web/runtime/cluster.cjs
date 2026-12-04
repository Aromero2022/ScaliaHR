// @ts-check
"use strict";

// D36 (2026-12-04, #107): the web runs WEB_PROCESSES copies of Next's standalone
// server (2 by default) that share port 3000 through node:cluster. A Node process
// uses one core: under the closing load the one process of ae25e87 used 82–102 % of it in
// d36-fase10-ref (a run that does not count) and 67–75 % in d36-fase10-ab (#106).
// Plain CommonJS outside src/, so it never enters the Next bundle. The image copies
// it next to server.js and copies zod beside it (Next bundles zod into its chunks).

// require() returns the cluster itself; the types of node:cluster describe it as the default export.
const cluster = /** @type {import("node:cluster").Cluster} */ (/** @type {unknown} */ (require("node:cluster")));
const path = require("node:path");
const { z } = require("zod");

const DEFAULT_WEB_PROCESSES = 2;
/** D37: each process opens up to 10 prisma_app connections (docker-compose.yml): 4 × 10 is the web's share of Postgres's 100, beside the worker, the admin client and Supabase's roles. */
const MAX_WEB_PROCESSES = 4;
/** A process that exits on its own is replaced after this delay. */
const RESTART_DELAY_MS = 1000;
/** This many unexpected exits within the window is a crash loop: the container exits 1 and its restart policy takes over. */
const CRASH_LIMIT = 3;
const CRASH_WINDOW_MS = 60_000;
/** Processes still running this long after SIGTERM are killed; docker-compose.yml gives web a 15 s grace period. */
const STOP_TIMEOUT_MS = 10_000;

const RANGE = `must be a whole number from 1 to ${MAX_WEB_PROCESSES}`;
const WebProcesses = z
  .string()
  .regex(/^[1-9]\d*$/, RANGE)
  .transform(Number)
  .pipe(z.number().int(RANGE).min(1, RANGE).max(MAX_WEB_PROCESSES, RANGE));

/**
 * The number of web processes: WEB_PROCESSES, or 2 when it is unset or empty.
 * @param {Record<string, string | undefined>} env
 * @returns {number}
 */
function loadWebProcesses(env) {
  const raw = env.WEB_PROCESSES;
  if (raw === undefined || raw === "") return DEFAULT_WEB_PROCESSES;
  const parsed = WebProcesses.safeParse(raw);
  if (!parsed.success) {
    // Name the variable, never echo its value (as apps/worker/src/config.ts does).
    // One message per problem: a number past the safe integers fails int() and max() alike.
    const problems = [...new Set(parsed.error.issues.map((issue) => issue.message))].join("; ");
    throw new Error(`Invalid web environment: WEB_PROCESSES: ${problems}`);
  }
  return parsed.data;
}

/**
 * Counts unexpected exits over a sliding window, on a monotonic clock (a wall-clock jump never moves the window).
 * @param {{ limit: number, windowMs: number, now?: () => number }} options
 * @returns {{ allowRestart: () => boolean }}
 */
function createRestartGuard({ limit, windowMs, now = () => performance.now() }) {
  /** @type {number[]} */
  const exits = [];
  return {
    /** Records one unexpected exit; false once `limit` of them fall within `windowMs`. */
    allowRestart() {
      const at = now();
      exits.push(at);
      while (exits.length > 0 && exits[0] <= at - windowMs) exits.shift();
      return exits.length < limit;
    },
  };
}

/**
 * One JSON line in the shape of src/lib/log/logger.ts (D27); `pid` is the process that writes it.
 * @param {"info" | "error"} level
 * @param {string} event
 * @param {Record<string, unknown>} [fields]
 */
function log(level, event, fields = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), level, event, pid: process.pid, ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
}

function runPrimary() {
  /** @type {number} */
  let count;
  try {
    count = loadWebProcesses(process.env);
  } catch (error) {
    log("error", "web.config_invalid", { message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  }
  const guard = createRestartGuard({ limit: CRASH_LIMIT, windowMs: CRASH_WINDOW_MS });
  /** @type {Set<NodeJS.Timeout>} */
  const pendingRestarts = new Set();
  /** @type {number | null} set once a stop begins: the code the primary exits with */
  let stopCode = null;
  /** @type {NodeJS.Signals | null} */
  let stopSignal = null;

  // Node keeps a worker in cluster.workers until it has both exited and disconnected, in either
  // order, so a process that is gone is told by isDead(), never by the list alone.
  const live = () => Object.values(cluster.workers ?? {}).filter((worker) => worker !== undefined && !worker.isDead());

  const start = () => {
    const worker = cluster.fork();
    log("info", "web.process_started", { workerPid: worker.process.pid });
  };

  /**
   * Stops every process with `signal` and exits with `code` once all of them are gone.
   * @param {NodeJS.Signals} signal
   * @param {number} code
   */
  const stop = (signal, code) => {
    if (stopCode !== null) return;
    stopCode = code;
    stopSignal = signal;
    for (const timer of pendingRestarts) clearTimeout(timer);
    pendingRestarts.clear();
    const workers = live();
    log("info", "web.stopping", { signal, processes: workers.length });
    if (workers.length === 0) process.exit(code);
    for (const worker of workers) worker?.process.kill(signal);
    setTimeout(() => {
      const left = live();
      log("error", "web.stop_timeout", { timeoutSeconds: STOP_TIMEOUT_MS / 1000, killed: left.map((worker) => worker?.process.pid) });
      for (const worker of left) worker?.process.kill("SIGKILL");
      process.exit(1);
    }, STOP_TIMEOUT_MS).unref();
  };

  cluster.on("exit", (worker, code, signal) => {
    const fields = { workerPid: worker.process.pid, code, signal };
    if (stopCode !== null) {
      // Next's server.js exits 0 on SIGTERM and SIGINT (next/dist/server/lib/start-server.js);
      // a process still booting dies of the signal itself. Any other ending makes the stop fail.
      const clean = code === 0 || signal === stopSignal;
      if (!clean) stopCode = 1;
      log(clean ? "info" : "error", "web.process_stopped", fields);
      // By now this worker is dead (Node marks it before the 'exit' event).
      if (live().length === 0) process.exit(stopCode);
      return;
    }
    log("error", "web.process_exited", fields);
    if (!guard.allowRestart()) {
      log("error", "web.crash_loop", { exits: CRASH_LIMIT, windowSeconds: CRASH_WINDOW_MS / 1000 });
      stop("SIGTERM", 1);
      return;
    }
    const timer = setTimeout(() => {
      pendingRestarts.delete(timer);
      start();
    }, RESTART_DELAY_MS);
    pendingRestarts.add(timer);
  });

  for (const signal of /** @type {const} */ (["SIGTERM", "SIGINT"])) process.on(signal, () => stop(signal, 0));
  log("info", "web.starting", { processes: count });
  for (let i = 0; i < count; i++) start();
}

function runWorker() {
  // logger.ts adds it to every line; the middleware's Edge sandbox copies process.env but has no process.pid.
  process.env.WEB_PROCESS_ID = String(process.pid);
  require(path.join(__dirname, "server.js"));
}

if (require.main === module) {
  if (cluster.isPrimary) runPrimary();
  else runWorker();
}

module.exports = { loadWebProcesses, createRestartGuard, DEFAULT_WEB_PROCESSES, MAX_WEB_PROCESSES, CRASH_LIMIT, CRASH_WINDOW_MS, STOP_TIMEOUT_MS };
