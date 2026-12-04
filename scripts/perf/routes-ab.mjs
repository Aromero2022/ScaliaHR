// AB/BA per route of route-cpu.sh, two rounds; run from the repo root. Defaults: ae25e87 (A) against
// the head (B) from d36-fase10-routes-r{1,2}.tsv:
//   node scripts/perf/routes-ab.mjs > scripts/perf/results/d36-fase10-routes-ab.tsv
// Files with bytes_per_response (route-cpu.sh since the option a loop) get a second table: the bytes per
// response of each route and tree, and B/A as the mean of the two rounds.
// D60's cost, without the patch (A) against with it (B):
//   node scripts/perf/routes-ab.mjs 451a1f6 72cb20f d36-fase10-d60 > scripts/perf/results/d36-fase10-d60-ab.tsv
import { readFileSync } from "node:fs";
import { WEIGHTS, valid } from "./summarize-routes.mjs";
const read = (f) => { const [h, ...rows] = readFileSync(f, "utf8").trim().split("\n"); const H = h.split("\t"); return rows.map((r) => Object.fromEntries(r.split("\t").map((v, i) => [H[i], v]))); };
const [A, B, prefix] = [process.argv[2] ?? "ae25e87", process.argv[3] ?? "72cb20f", process.argv[4] ?? "d36-fase10-routes"];
const rounds = ["r1", "r2"].map((r) => read(`scripts/perf/results/${prefix}-${r}.tsv`));
const get = (rows, tag, route) => {
  const found = rows.filter((x) => x.tag === tag && x.route === route);
  if (found.length !== 1) throw new Error(`${found.length} rows for ${tag} ${route}, expected 1`);
  if (!valid(found[0])) throw new Error(`not a valid row (non-200, dropped or no value): ${tag} ${route}`);
  return Number(found[0].us_per_request_idle_corrected);
};
const tot = Object.values(WEIGHTS).reduce((a, b) => a + b, 0);
console.log("route\tweight\tA r1\tB r1\tA r2\tB r2\tln(B/A) r1\tln(B/A) r2\tmean %");
const mix = { A: [0, 0], B: [0, 0] };
for (const [route, w] of Object.entries(WEIGHTS)) {
  const v = rounds.map((rows) => [get(rows, A, route), get(rows, B, route)]);
  const l = v.map(([a, b]) => Math.log(b / a)); const m = (l[0] + l[1]) / 2;
  v.forEach(([a, b], i) => { mix.A[i] += w * a; mix.B[i] += w * b; });
  console.log([route, w, v[0][0], v[0][1], v[1][0], v[1][1], l[0].toFixed(3), l[1].toFixed(3), ((Math.exp(m) - 1) * 100).toFixed(1)].join("\t"));
}
const ml = [0, 1].map((i) => Math.log(mix.B[i] / mix.A[i]));
console.log(["mix", tot, (mix.A[0] / tot).toFixed(0), (mix.B[0] / tot).toFixed(0), (mix.A[1] / tot).toFixed(0), (mix.B[1] / tot).toFixed(0), ml[0].toFixed(3), ml[1].toFixed(3), ((Math.exp((ml[0] + ml[1]) / 2) - 1) * 100).toFixed(1)].join("\t"));
// Bytes: all rows of both rounds have the column, or none (files from before route-cpu.sh recorded it).
const withBytes = rounds.flat().filter((r) => r.bytes_per_response !== undefined).length;
if (withBytes > 0 && withBytes < rounds.flat().length) throw new Error(`${withBytes} of ${rounds.flat().length} rows have bytes_per_response: mixed files`);
if (withBytes === 0) console.error("# no bytes_per_response in these files: no bytes table");
else {
  const bytes = (rows, tag, route) => {
    const found = rows.filter((x) => x.tag === tag && x.route === route);
    if (found.length !== 1) throw new Error(`${found.length} rows for ${tag} ${route}, expected 1`);
    const v = Number(found[0].bytes_per_response);
    if (!Number.isFinite(v) || v <= 0) throw new Error(`no bytes per response for ${tag} ${route}`);
    return v;
  };
  console.log("\nroute\tbytes A r1\tbytes B r1\tbytes A r2\tbytes B r2\tB/A");
  for (const route of Object.keys(WEIGHTS)) {
    const v = rounds.map((rows) => [bytes(rows, A, route), bytes(rows, B, route)]);
    console.log([route, v[0][0], v[0][1], v[1][0], v[1][1], ((v[0][1] + v[1][1]) / (v[0][0] + v[1][0])).toFixed(3)].join("\t"));
  }
}
