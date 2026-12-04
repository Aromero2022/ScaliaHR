// For the nodes of a constructor label: a histogram of what one of their properties points to
// (the target's label), e.g. Immediate._onImmediate → which closure is scheduled.
//   node heap-who.mjs <file.heapsnapshot> <label> <property> [topN]
import { readFileSync } from "node:fs";
const [file, want, prop, topArg] = process.argv.slice(2);
const snap = JSON.parse(readFileSync(file, "utf8")); const { meta } = snap.snapshot;
const nf = meta.node_fields, ef = meta.edge_fields, N = nf.length, E = ef.length;
const nodes = snap.nodes, edges = snap.edges, strings = snap.strings, nodeTypes = meta.node_types[0], edgeTypes = meta.edge_types[0];
const iType = nf.indexOf("type"), iName = nf.indexOf("name"), iEdges = nf.indexOf("edge_count"), iSelf = nf.indexOf("self_size");
const eType = ef.indexOf("type"), eName = ef.indexOf("name_or_index"), eTo = ef.indexOf("to_node");
const count = nodes.length / N; const firstEdge = new Uint32Array(count + 1);
for (let i = 0, e = 0; i < count; i++) { firstEdge[i] = e; e += nodes[i * N + iEdges] * E; } firstEdge[count] = edges.length;
const label = (i) => { const t = nodeTypes[nodes[i * N + iType]], n = strings[nodes[i * N + iName]];
  return (t === "object" || t === "closure" || t === "native") ? `${t}:${n}` : t === "array" ? `array:${n}` : t; };
const hist = new Map(); let total = 0; const propNames = new Map();
for (let i = 0; i < count; i++) {
  if (label(i) !== want) continue; total++;
  for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) {
    const et = edgeTypes[edges[e + eType]]; if (et !== "property" && et !== "internal") continue;
    const name = strings[edges[e + eName]];
    propNames.set(name, (propNames.get(name) ?? 0) + 1);
    if (name !== prop) continue;
    const to = edges[e + eTo] / N; let l = label(to);
    // for a closure, add its shared function info name/script if present (the "name" is the function name)
    hist.set(l, (hist.get(l) ?? 0) + 1);
  }
}
console.log(`${want}: ${total} nodes; property names seen: ${[...propNames.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${k}×${v}`).join(", ")}`);
console.log(`\n${want}.${prop} → target label histogram (top ${topArg || 15}):`);
for (const [k, v] of [...hist.entries()].sort((a, b) => b[1] - a[1]).slice(0, Number(topArg || 15))) console.log(`  ${v}\t${k}`);
