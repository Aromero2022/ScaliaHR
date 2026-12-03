// Retainer paths for the N largest nodes of given constructor labels in one snapshot.
//   node heap-paths.mjs <file.heapsnapshot> <label> [<label> ...]   e.g. object:ServerResponse object:Immediate
import { readFileSync } from "node:fs";
function load(file) {
  const snap = JSON.parse(readFileSync(file, "utf8")); const { meta } = snap.snapshot;
  const nf = meta.node_fields, ef = meta.edge_fields, N = nf.length, E = ef.length;
  const h = { nodes: snap.nodes, edges: snap.edges, strings: snap.strings, N, E, nodeTypes: meta.node_types[0], edgeTypes: meta.edge_types[0],
    iType: nf.indexOf("type"), iName: nf.indexOf("name"), iSelf: nf.indexOf("self_size"), iEdges: nf.indexOf("edge_count"),
    eType: ef.indexOf("type"), eName: ef.indexOf("name_or_index"), eTo: ef.indexOf("to_node") };
  h.count = h.nodes.length / N; h.firstEdge = new Uint32Array(h.count + 1);
  for (let i = 0, e = 0; i < h.count; i++) { h.firstEdge[i] = e; e += h.nodes[i * N + h.iEdges] * E; } h.firstEdge[h.count] = h.edges.length;
  return h;
}
const label = (h, i) => { const t = h.nodeTypes[h.nodes[i * h.N + h.iType]], n = h.strings[h.nodes[i * h.N + h.iName]];
  return (t === "object" || t === "closure" || t === "native" || t === "synthetic") ? `${t}:${n}` : t === "array" ? `array:${n}` : t; };
const edgeLabel = (h, e) => { const t = h.edgeTypes[h.edges[e + h.eType]], n = h.edges[e + h.eName]; return (t === "element" || t === "hidden") ? `[${n}]` : `${h.strings[n]}(${t})`; };
function retainers(h) {
  const inCount = new Uint32Array(h.count + 1);
  for (let i = 0; i < h.count; i++) for (let e = h.firstEdge[i]; e < h.firstEdge[i + 1]; e += h.E) inCount[h.edges[e + h.eTo] / h.N]++;
  const inStart = new Uint32Array(h.count + 1); for (let i = 0; i < h.count; i++) inStart[i + 1] = inStart[i] + inCount[i];
  const fill = new Uint32Array(h.count), inFrom = new Uint32Array(inStart[h.count]), inEdge = new Uint32Array(inStart[h.count]);
  for (let i = 0; i < h.count; i++) for (let e = h.firstEdge[i]; e < h.firstEdge[i + 1]; e += h.E) { const to = h.edges[e + h.eTo] / h.N, p = inStart[to] + fill[to]++; inFrom[p] = i; inEdge[p] = e; }
  return { inStart, inFrom, inEdge };
}
// Walk up strong edges only, prefer edges that are not "context"/internal, up to depth 14, one path (greedy, widest retainer first by self size).
function pathUp(h, R, node, depth = 14) {
  const out = []; const seen = new Set([node]); let n = node;
  for (let d = 0; d < depth; d++) {
    let best = null;
    for (let p = R.inStart[n]; p < R.inStart[n + 1]; p++) {
      const from = R.inFrom[p], e = R.inEdge[p], et = h.edgeTypes[h.edges[e + h.eType]];
      if (et === "weak" || et === "shortcut" || seen.has(from)) continue;
      const t = h.nodeTypes[h.nodes[from * h.N + h.iType]];
      const score = (t === "synthetic" ? 1e9 : 0) + (et === "property" ? 1e6 : et === "internal" ? 1e3 : 0) + h.nodes[from * h.N + h.iSelf];
      if (!best || score > best.score) best = { from, e, score };
    }
    if (!best) break;
    seen.add(best.from); out.push(`${edgeLabel(h, best.e)} ← ${label(h, best.from)}`); n = best.from;
    if (h.nodeTypes[h.nodes[n * h.N + h.iType]] === "synthetic") break;
  }
  return out;
}
const [file, ...labels] = process.argv.slice(2);
const h = load(file); const R = retainers(h);
for (const want of labels) {
  const idx = []; for (let i = 0; i < h.count; i++) if (label(h, i) === want) idx.push(i);
  idx.sort((a, b) => h.nodes[b * h.N + h.iSelf] - h.nodes[a * h.N + h.iSelf]);
  console.log(`\n== ${want}: ${idx.length} nodes`);
  // 3 samples: the largest, a median one, and a random one (so a typical instance is shown, not only an outlier)
  const picks = [idx[0], idx[Math.floor(idx.length / 2)], idx[Math.floor(Math.random() * idx.length)]].filter((x) => x !== undefined);
  for (const n of picks) { console.log(`  [self ${h.nodes[n * h.N + h.iSelf]} B]`); for (const s of pathUp(h, R, n)) console.log(`    ${s}`); }
}
