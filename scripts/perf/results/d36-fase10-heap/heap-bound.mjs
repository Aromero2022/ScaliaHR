// Immediate._onImmediate → (hidden/bound function) → bound_function / bound_this / bound arguments: what is actually scheduled.
//   node heap-bound.mjs <file.heapsnapshot> [sample]
import { readFileSync } from "node:fs";
const [file, sampleArg] = process.argv.slice(2);
const snap = JSON.parse(readFileSync(file, "utf8")); const { meta } = snap.snapshot;
const nf = meta.node_fields, ef = meta.edge_fields, N = nf.length, E = ef.length;
const nodes = snap.nodes, edges = snap.edges, strings = snap.strings, nodeTypes = meta.node_types[0], edgeTypes = meta.edge_types[0];
const iType = nf.indexOf("type"), iName = nf.indexOf("name"), iEdges = nf.indexOf("edge_count");
const eType = ef.indexOf("type"), eName = ef.indexOf("name_or_index"), eTo = ef.indexOf("to_node");
const count = nodes.length / N; const firstEdge = new Uint32Array(count + 1);
for (let i = 0, e = 0; i < count; i++) { firstEdge[i] = e; e += nodes[i * N + iEdges] * E; } firstEdge[count] = edges.length;
const label = (i) => `${nodeTypes[nodes[i * N + iType]]}:${strings[nodes[i * N + iName]]}`;
const edgeLabel = (e) => { const t = edgeTypes[edges[e + eType]], n = edges[e + eName]; return (t === "element" || t === "hidden") ? `[${n}]` : `${strings[n]}(${t})`; };
const outEdges = (i) => { const r = []; for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) r.push([edgeLabel(e), edges[e + eTo] / N]); return r; };
const hist = new Map(); let n = 0; const sample = Number(sampleArg || 3); let shown = 0;
for (let i = 0; i < count; i++) {
  if (label(i) !== "object:Immediate") continue; n++;
  const on = outEdges(i).find(([l]) => l.startsWith("_onImmediate("));
  if (!on) continue;
  const target = on[1]; const tl = label(target);
  // describe the target: its own edges (bound_function, bound_this, bound_argument_N, context, shared...)
  const parts = outEdges(target).filter(([l]) => !l.startsWith("map(") && !l.startsWith("__proto__(")).map(([l, to]) => `${l}→${label(to)}`).slice(0, 6);
  const key = `${tl} { ${parts.join("; ")} }`;
  hist.set(key, (hist.get(key) ?? 0) + 1);
  if (shown < sample) { shown++; console.log(`sample Immediate #${i}: ${key}`);
    // one more hop for bound_function / closures: their context's variables
    for (const [l, to] of outEdges(target)) if (/bound_function|context|shared/.test(l)) {
      console.log(`   ${l} → ${label(to)}: ${outEdges(to).slice(0, 8).map(([ll, tt]) => `${ll}→${label(tt)}`).join("; ")}`);
    }
  }
}
console.log(`\n${n} Immediates; _onImmediate targets (top 10):`);
for (const [k, v] of [...hist.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  ${v}\t${k}`);
