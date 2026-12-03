// Measurement only (D36, option c): the same standalone server in N worker
// processes sharing port 3000 through node:cluster.
const cluster = require("node:cluster");
const n = Number(process.env.WEB_PROCESSES || 2);
if (cluster.isPrimary) {
  for (let i = 0; i < n; i++) cluster.fork();
  cluster.on("exit", (w, code, signal) => { console.error(`worker ${w.process.pid} exited ${code ?? signal}`); process.exit(1); });
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { for (const id in cluster.workers) cluster.workers[id].process.kill(s); setTimeout(() => process.exit(0), 5000).unref(); });
} else {
  require("/app/apps/web/server.js");
}
