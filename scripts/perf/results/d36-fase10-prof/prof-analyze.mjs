// Self CPU time of a node --cpu-prof profile, per category and per function, in
// µs per page request (the k6 run's requests, warm-up included in the profile:
// requests = run + warm-up). No dependencies.
//   node prof-analyze.mjs <profile.cpuprofile> <requests> [top]
import { readFileSync } from "node:fs";
const [file, requests, top = "30"] = process.argv.slice(2);
if (!(Number(requests) > 0) || !(Number(top) > 0)) throw new Error("usage: prof-analyze.mjs <profile> <requests > 0> [top > 0]");
const p = JSON.parse(readFileSync(file, "utf8"));
const byId = new Map(p.nodes.map((n) => [n.id, n]));
const strip = (u) => u.replace(/^file:\/\//, "").replace(/^\/app\//, "");
export function category(url, fn) {
  const u = strip(url);
  if (!u) return fn === "(idle)" ? "idle" : fn === "(garbage collector)" ? "gc" : fn === "(program)" ? "program" : "native";
  if (u.includes("compiled/next-server/app-page")) return "next app-page runtime (React Flight + Fizz: render, Suspense, RSC payload, streaming)";
  if (u.includes("next/dist/compiled")) return "next compiled (other)";
  if (u.includes("next/dist/")) return "next server (routing, request handling)";
  if (u.includes(".next/server/middleware") || u.includes(".next/server/src/middleware") || u.includes("edge-runtime") || u.includes("edge-chunks")) return "middleware";
  if (u.includes(".next/server/app/")) return "app route bundles (.next/server/app)";
  if (u.includes(".next/server/chunks/")) return "app shared chunks (.next/server/chunks)";
  if (u.includes(".next/server/")) return "next server bundle (other)";
  if (u.includes("@prisma/")) return "prisma client";
  if (u.includes("undici") || u.startsWith("node:internal/deps")) return "fetch (undici)";
  if (u.startsWith("node:")) return "node internals";
  if (u.includes("node_modules/")) return "node_modules (other): " + u.split("node_modules/").pop().split("/").slice(0, 2).join("/");
  return "other: " + u;
}
const cat = new Map(), fns = new Map();
let total = 0;
// timeDeltas[i] is the gap before sample i, so sample i lasts timeDeltas[i + 1].
p.samples.forEach((id, i) => {
  const n = byId.get(id), d = p.timeDeltas[i + 1] || 0, cf = n.callFrame;
  const c = category(cf.url, cf.functionName);
  if (c === "idle") return;
  total += d;
  cat.set(c, (cat.get(c) || 0) + d);
  const k = `${cf.functionName || "(anonymous)"}\t${strip(cf.url)}:${cf.lineNumber + 1}:${cf.columnNumber + 1}`;
  fns.set(k, (fns.get(k) || 0) + d);
});
const per = (v) => (v / Number(requests)).toFixed(0);
console.log(`# ${file.split("/").pop()} requests=${requests} busy_us=${total} busy_us_per_request=${per(total)}`);
console.log("category\tus_per_request\tshare");
for (const [k, v] of [...cat].sort((a, b) => b[1] - a[1])) console.log(`${k}\t${per(v)}\t${((100 * v) / total).toFixed(1)}%`);
console.log("\nfunction\tlocation\tus_per_request");
for (const [k, v] of [...fns].sort((a, b) => b[1] - a[1]).slice(0, Number(top))) console.log(`${k}\t${per(v)}`);
