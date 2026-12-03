// Measurement only (D36, option c): the same standalone server in N worker
// processes sharing port 3000 through node:cluster.
// The run of d36-fase10-cluster.tsv used the version of 64847fd: it served the same
// way and differed only in exiting 1 on a clean stop.
const cluster = require("node:cluster");
const n = Number(process.env.WEB_PROCESSES || 2);
if (!Number.isInteger(n) || n < 1) throw new Error(`WEB_PROCESSES must be a whole number of at least 1: ${process.env.WEB_PROCESSES}`);
let stopping = false;
if (cluster.isPrimary) {
  for (let i = 0; i < n; i++) cluster.fork();
  // A worker that ends on its own is a crash: the container exits 1. On SIGTERM or
  // SIGINT the workers stop and the primary exits 0 once all of them did.
  cluster.on("exit", (w, code, signal) => {
    if (!stopping || code !== 0) { console.error(`worker ${w.process.pid} exited ${code ?? signal}`); process.exit(1); }
    if (Object.keys(cluster.workers).length === 0) process.exit(0);
  });
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { stopping = true; for (const id in cluster.workers) cluster.workers[id].process.kill(s); setTimeout(() => process.exit(0), 5000).unref(); });
} else {
  require("/app/apps/web/server.js");
}
