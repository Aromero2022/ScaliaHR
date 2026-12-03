// For every Immediate list: the non-Immediate retainers of ANY node in it (histogram across lists),
// the real _destroyed/_onImmediate values, and what the 'native_bind' bound functions bind to.
//   node heap-chain2.mjs <file.heapsnapshot>
import { loadSnapshot, label } from "./heap-load.mjs";
const [file] = process.argv.slice(2); const h = loadSnapshot(file);
const { nodes, edges, strings, N, E, nodeTypes, edgeTypes, iType, iName, firstEdge, count, eType, eName, eTo } = h;
const edgeLabel = (e) => { const t = edgeTypes[edges[e + eType]], n = edges[e + eName]; return (t === "element" || t === "hidden") ? `[${n}]` : `${strings[n]}(${t})`; };
const prop = (i, name) => { for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) if (edgeTypes[edges[e + eType]] === "property" && strings[edges[e + eName]] === name) return edges[e + eTo] / N; return -1; };
const oddball = (i) => { if (i < 0) return "?"; if (nodeTypes[nodes[i * N + iType]] !== "hidden") return label(h, i); for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) { const t = edges[e + eTo] / N; if (nodeTypes[nodes[t * N + iType]] === "string") return strings[nodes[t * N + iName]]; } return "hidden"; };
const inCount = new Uint32Array(count + 1);
for (let i = 0; i < count; i++) for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) inCount[edges[e + eTo] / N]++;
const inStart = new Uint32Array(count + 1); for (let i = 0; i < count; i++) inStart[i + 1] = inStart[i] + inCount[i];
const fill = new Uint32Array(count), inFrom = new Uint32Array(inStart[count]), inEdge = new Uint32Array(inStart[count]);
for (let i = 0; i < count; i++) for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) { const to = edges[e + eTo] / N, p = inStart[to] + fill[to]++; inFrom[p] = i; inEdge[p] = e; }
const imm = []; for (let i = 0; i < count; i++) if (label(h, i) === "object:Immediate") imm.push(i);
const isImm = new Set(imm);
const dv = new Map(), ov = new Map();
for (const i of imm) { const d = oddball(prop(i, "_destroyed")); dv.set(d, (dv.get(d) ?? 0) + 1); const o = oddball(prop(i, "_onImmediate")); ov.set(o, (ov.get(o) ?? 0) + 1); }
console.log(`Immediates ${imm.length}; _destroyed: ${[...dv].map(([k, v]) => `${k}×${v}`).join(", ")}; _onImmediate: ${[...ov].map(([k, v]) => `${k}×${v}`).join(", ")}`);
// lists and their external retainers
const seen = new Set(); const extHist = new Map(); let lists = 0, listsWithExt = 0, nodesWithExt = 0;
for (const i of imm) { const prev = prop(i, "_idlePrev"); if (prev >= 0 && isImm.has(prev)) continue; lists++;
  let n = i; const ext = new Map(); let any = false;
  while (n >= 0 && isImm.has(n) && !seen.has(n)) { seen.add(n);
    for (let p = inStart[n]; p < inStart[n + 1]; p++) { const from = inFrom[p]; if (isImm.has(from)) continue; const et = edgeTypes[edges[inEdge[p] + eType]]; if (et === "weak") continue;
      const k = `${edgeLabel(inEdge[p])} ← ${label(h, from)}`; ext.set(k, (ext.get(k) ?? 0) + 1); any = true; nodesWithExt++; }
    n = prop(n, "_idleNext"); }
  if (any) listsWithExt++; for (const [k, v] of ext) extHist.set(k, (extHist.get(k) ?? 0) + v); }
console.log(`lists ${lists}; lists with an external retainer ${listsWithExt}; nodes with external retainers ${nodesWithExt}`);
console.log("external retainers of Immediates (top 12):"); for (const [k, v] of [...extHist].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${v}\t${k}`);
// bound functions: what they bind
const bh = new Map(); let nb = 0;
for (let i = 0; i < count && nb < 200000; i++) { if (label(h, i) !== "closure:native_bind") continue; nb++;
  const parts = []; for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) { const l = edgeLabel(e); if (/bound_this|bound_function/.test(l)) parts.push(`${l}→${label(h, edges[e + eTo] / N)}`); }
  const k = parts.join("; "); bh.set(k, (bh.get(k) ?? 0) + 1); }
console.log(`\nnative_bind ${nb}; bound targets (top 8):`); for (const [k, v] of [...bh].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${v}\t${k}`);
