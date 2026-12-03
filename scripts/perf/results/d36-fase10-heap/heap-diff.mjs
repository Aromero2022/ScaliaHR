// Compares V8 .heapsnapshot files (Node's --heapsnapshot-signal output): per-constructor
// count and self size, the deltas between snapshots, and for the top growers the
// retainer paths (edge names) back to GC roots, so a growth can be traced to the code
// that holds it. No dependencies.
//   node heap-diff.mjs <start.heapsnapshot> <middle.heapsnapshot> <end.heapsnapshot> [topN]
import { readFileSync } from "node:fs";

function load(file) {
  const snap = JSON.parse(readFileSync(file, "utf8"));
  const { meta } = snap.snapshot;
  const nf = meta.node_fields, ef = meta.edge_fields;
  const nodeTypes = meta.node_types[0], edgeTypes = meta.edge_types[0];
  const N = nf.length, E = ef.length;
  const nodes = snap.nodes, edges = snap.edges, strings = snap.strings;
  const iType = nf.indexOf("type"), iName = nf.indexOf("name"), iId = nf.indexOf("id"), iSelf = nf.indexOf("self_size"), iEdges = nf.indexOf("edge_count");
  const eType = ef.indexOf("type"), eName = ef.indexOf("name_or_index"), eTo = ef.indexOf("to_node");
  const count = nodes.length / N;
  // first edge index of each node
  const firstEdge = new Uint32Array(count + 1);
  for (let i = 0, e = 0; i < count; i++) { firstEdge[i] = e; e += nodes[i * N + iEdges] * E; }
  firstEdge[count] = edges.length;
  return { nodes, edges, strings, N, E, nodeTypes, edgeTypes, iType, iName, iId, iSelf, eType, eName, eTo, count, firstEdge };
}

function label(h, i) {
  const t = h.nodeTypes[h.nodes[i * h.N + h.iType]];
  const name = h.strings[h.nodes[i * h.N + h.iName]];
  if (t === "object" || t === "closure" || t === "regexp" || t === "native" || t === "synthetic") return `${t}:${name}`;
  if (t === "string" || t === "concatenated string" || t === "sliced string") return "(string)";
  if (t === "array") return `array:${name}`;
  if (t === "code") return "(code)";
  return `${t}`;
}

function byConstructor(h) {
  const m = new Map();
  for (let i = 0; i < h.count; i++) {
    const k = label(h, i);
    const s = h.nodes[i * h.N + h.iSelf];
    const v = m.get(k) ?? { count: 0, size: 0 };
    v.count++; v.size += s; m.set(k, v);
  }
  return m;
}

function retainers(h) {
  // reverse edges: for each node, the list of (fromNode, edgeIndex)
  const inCount = new Uint32Array(h.count + 1);
  for (let i = 0; i < h.count; i++) for (let e = h.firstEdge[i]; e < h.firstEdge[i + 1]; e += h.E) inCount[h.edges[e + h.eTo] / h.N]++;
  const inStart = new Uint32Array(h.count + 1);
  for (let i = 0; i < h.count; i++) inStart[i + 1] = inStart[i] + inCount[i];
  const fill = new Uint32Array(h.count);
  const inFrom = new Uint32Array(inStart[h.count]), inEdge = new Uint32Array(inStart[h.count]);
  for (let i = 0; i < h.count; i++) for (let e = h.firstEdge[i]; e < h.firstEdge[i + 1]; e += h.E) {
    const to = h.edges[e + h.eTo] / h.N; const p = inStart[to] + fill[to]++; inFrom[p] = i; inEdge[p] = e;
  }
  return { inStart, inFrom, inEdge };
}

function edgeLabel(h, e) {
  const t = h.edgeTypes[h.edges[e + h.eType]];
  const n = h.edges[e + h.eName];
  if (t === "element" || t === "hidden") return `[${n}]`;
  return h.strings[n];
}

/** Retainer paths from a node up to a GC root or a module-level holder, breadth first, up to depth 8. */
function pathsFor(h, R, node, maxPaths = 3, maxDepth = 8) {
  const out = []; const seen = new Set([node]);
  const queue = [[node, []]];
  while (queue.length && out.length < maxPaths) {
    const [n, path] = queue.shift();
    if (path.length >= maxDepth) { out.push(path); continue; }
    const t = h.nodeTypes[h.nodes[n * h.N + h.iType]];
    if (t === "synthetic" && path.length) { out.push(path); continue; }
    let pushed = 0;
    for (let p = R.inStart[n]; p < R.inStart[n + 1] && pushed < 4; p++) {
      const from = R.inFrom[p], e = R.inEdge[p];
      const et = h.edgeTypes[h.edges[e + h.eType]];
      if (et === "weak" || et === "shortcut") continue;
      if (seen.has(from)) continue;
      seen.add(from); pushed++;
      queue.push([from, [...path, `${edgeLabel(h, e)} ← ${label(h, from)}`]]);
    }
    if (!pushed) out.push(path);
  }
  return out;
}

const args = process.argv.slice(2);
const files = args.filter((x) => x.endsWith(".heapsnapshot"));
const top = Number(args.find((x) => /^\d+$/.test(x)) || 25);
const heaps = files.map((f) => { const h = load(f); return { file: f, h, agg: byConstructor(h) }; });
const mib = (x) => (x / 1048576).toFixed(1);
console.log("file\tnodes\ttotal_self_MiB");
for (const x of heaps) {
  let total = 0; for (const v of x.agg.values()) total += v.size;
  console.log(`${x.file.split("/").pop()}\t${x.h.count}\t${mib(total)}`);
}
const first = heaps[0], last = heaps[heaps.length - 1];
const keys = new Set([...first.agg.keys(), ...last.agg.keys()]);
const rows = [...keys].map((k) => {
  const f = first.agg.get(k) ?? { count: 0, size: 0 }, l = last.agg.get(k) ?? { count: 0, size: 0 };
  const m = heaps.length === 3 ? (heaps[1].agg.get(k) ?? { count: 0, size: 0 }) : null;
  return { k, dSize: l.size - f.size, dCount: l.count - f.count, f, m, l };
}).sort((x, y) => y.dSize - x.dSize);
console.log(`\nTop ${top} growers by self size, start → ${heaps.length === 3 ? "middle → " : ""}end (MiB / count):`);
for (const r of rows.slice(0, top)) {
  const mid = r.m ? ` → ${mib(r.m.size)} / ${r.m.count}` : "";
  console.log(`${r.k}\t${mib(r.f.size)} / ${r.f.count}${mid} → ${mib(r.l.size)} / ${r.l.count}\tΔ ${mib(r.dSize)} MiB, ${r.dCount >= 0 ? "+" : ""}${r.dCount}`);
}
// Retainer paths for the top 6 growers, sampled from the END snapshot: pick the 3 largest nodes of that label.
console.log("\nRetainer paths (end snapshot) for the top growers:");
const R = retainers(last.h);
for (const r of rows.slice(0, 6)) {
  if (r.k === "(string)" || r.k === "(code)") continue;
  const idx = [];
  for (let i = 0; i < last.h.count && idx.length < 2000; i++) if (label(last.h, i) === r.k) idx.push(i);
  idx.sort((x, y) => last.h.nodes[y * last.h.N + last.h.iSelf] - last.h.nodes[x * last.h.N + last.h.iSelf]);
  console.log(`\n== ${r.k} (Δ ${mib(r.dSize)} MiB, ${r.dCount >= 0 ? "+" : ""}${r.dCount})`);
  for (const n of idx.slice(0, 3)) {
    console.log(`  node self=${last.h.nodes[n * last.h.N + last.h.iSelf]} B`);
    for (const p of pathsFor(last.h, R, n)) console.log(`    ${p.join("  ")}`);
  }
}
