// Walks the Immediate linked list(s) in a snapshot: how many lists, their lengths, how many ran
// (_onImmediate null, _destroyed true) vs pending, and which non-Immediate objects retain the ends.
//   node heap-chain.mjs <file.heapsnapshot>
import { readFileSync } from "node:fs";
const [file] = process.argv.slice(2);
const snap = JSON.parse(readFileSync(file, "utf8")); const { meta } = snap.snapshot;
const nf = meta.node_fields, ef = meta.edge_fields, N = nf.length, E = ef.length;
const nodes = snap.nodes, edges = snap.edges, strings = snap.strings, nodeTypes = meta.node_types[0], edgeTypes = meta.edge_types[0];
const iType = nf.indexOf("type"), iName = nf.indexOf("name"), iEdges = nf.indexOf("edge_count"), iSelf = nf.indexOf("self_size");
const eType = ef.indexOf("type"), eName = ef.indexOf("name_or_index"), eTo = ef.indexOf("to_node");
const count = nodes.length / N; const firstEdge = new Uint32Array(count + 1);
for (let i = 0, e = 0; i < count; i++) { firstEdge[i] = e; e += nodes[i * N + iEdges] * E; } firstEdge[count] = edges.length;
const label = (i) => `${nodeTypes[nodes[i * N + iType]]}:${strings[nodes[i * N + iName]]}`;
const edgeLabel = (e) => { const t = edgeTypes[edges[e + eType]], n = edges[e + eName]; return (t === "element" || t === "hidden") ? `[${n}]` : `${strings[n]}(${t})`; };
const prop = (i, name) => { for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) if (edgeTypes[edges[e + eType]] === "property" && strings[edges[e + eName]] === name) return edges[e + eTo] / N; return -1; };
// reverse index
const inCount = new Uint32Array(count + 1);
for (let i = 0; i < count; i++) for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) inCount[edges[e + eTo] / N]++;
const inStart = new Uint32Array(count + 1); for (let i = 0; i < count; i++) inStart[i + 1] = inStart[i] + inCount[i];
const fill = new Uint32Array(count), inFrom = new Uint32Array(inStart[count]), inEdge = new Uint32Array(inStart[count]);
for (let i = 0; i < count; i++) for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) { const to = edges[e + eTo] / N, p = inStart[to] + fill[to]++; inFrom[p] = i; inEdge[p] = e; }
const imm = []; for (let i = 0; i < count; i++) if (label(i) === "object:Immediate") imm.push(i);
const isImm = new Set(imm);
let ran = 0, pending = 0, destroyedTrue = 0;
for (const i of imm) { const on = prop(i, "_onImmediate"); if (on >= 0 && label(on) === "hidden:system / Oddball") ran++; else pending++; const d = prop(i, "_destroyed"); if (d >= 0 && strings[nodes[d * N + iName]] === "true") destroyedTrue++; }
console.log(`Immediates: ${imm.length}; ran (_onImmediate=null): ${ran}; pending: ${pending}; _destroyed=true: ${destroyedTrue}`);
// lists: follow _idleNext from nodes with no _idlePrev (heads)
const seen = new Set(); const lists = [];
for (const i of imm) { const prev = prop(i, "_idlePrev"); if (prev >= 0 && isImm.has(prev)) continue; // not a head
  let n = i, len = 0, last = i; while (n >= 0 && isImm.has(n) && !seen.has(n)) { seen.add(n); len++; last = n; n = prop(n, "_idleNext"); }
  lists.push({ head: i, tail: last, len }); }
lists.sort((a, b) => b.len - a.len);
console.log(`lists: ${lists.length}; longest: ${lists.slice(0, 5).map((l) => l.len).join(", ")}; immediates not reached from a head: ${imm.length - seen.size}`);
const retainersOf = (n) => { const r = []; for (let p = inStart[n]; p < inStart[n + 1]; p++) { const from = inFrom[p]; if (isImm.has(from)) continue; const et = edgeTypes[edges[inEdge[p] + eType]]; if (et === "weak") continue; r.push(`${edgeLabel(inEdge[p])} ← ${label(from)}`); } return r; };
for (const l of lists.slice(0, 3)) {
  console.log(`\nlist len ${l.len}: head #${l.head} retained by: ${retainersOf(l.head).slice(0, 8).join(" | ") || "(only Immediates)"}`);
  console.log(`  tail #${l.tail} retained by: ${retainersOf(l.tail).slice(0, 8).join(" | ") || "(only Immediates)"}`);
  // sample a middle node's non-Immediate retainers
  let m = l.head; for (let k = 0; k < Math.floor(l.len / 2); k++) m = prop(m, "_idleNext");
  console.log(`  middle #${m} retained by: ${retainersOf(m).slice(0, 8).join(" | ") || "(only Immediates)"}`);
}
