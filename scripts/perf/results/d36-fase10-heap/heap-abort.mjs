// AbortSignals whose reason is an Error: the Error's message, where the signal is retained from, and counts.
//   node heap-abort.mjs <file.heapsnapshot>
import { loadSnapshot } from "./heap-load.mjs";
const [file] = process.argv.slice(2); const h = loadSnapshot(file);
const { nodes, edges, strings, N, E, nodeTypes, edgeTypes, iType, iName, firstEdge, count, eType, eName, eTo } = h;
const lab = (i) => `${nodeTypes[nodes[i * N + iType]]}:${strings[nodes[i * N + iName]]}`;
const edgeLabel = (e) => { const t = edgeTypes[edges[e + eType]], n = edges[e + eName]; return (t === "element" || t === "hidden") ? `[${n}]` : `${strings[n]}(${t})`; };
const prop = (i, name) => { for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) { const t = edgeTypes[edges[e + eType]]; if ((t === "property" || t === "internal") && strings[edges[e + eName]] === name) return edges[e + eTo] / N; } return -1; };
const str = (i) => (i >= 0 && /string/.test(nodeTypes[nodes[i * N + iType]])) ? strings[nodes[i * N + iName]] : (i >= 0 ? lab(i) : "?");
const inCount = new Uint32Array(count + 1);
for (let i = 0; i < count; i++) for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) inCount[edges[e + eTo] / N]++;
const inStart = new Uint32Array(count + 1); for (let i = 0; i < count; i++) inStart[i + 1] = inStart[i] + inCount[i];
const fill = new Uint32Array(count), inFrom = new Uint32Array(inStart[count]), inEdge = new Uint32Array(inStart[count]);
for (let i = 0; i < count; i++) for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) { const to = edges[e + eTo] / N, p = inStart[to] + fill[to]++; inFrom[p] = i; inEdge[p] = e; }
const retainers = (n) => { const r = []; for (let p = inStart[n]; p < inStart[n + 1]; p++) { if (edgeTypes[edges[inEdge[p] + eType]] === "weak") continue; r.push([`${edgeLabel(inEdge[p])} ← ${lab(inFrom[p])}`, inFrom[p]]); } return r; };
const counts = {}; const inc = (k) => (counts[k] = (counts[k] ?? 0) + 1);
const msgs = new Map(); const sigRet = new Map(); let shown = 0;
for (let i = 0; i < count; i++) { const l = lab(i);
  if (l === "object:AbortSignal" || l === "object:Error" || l === "object:Immediate" || l === "object:AbortController" || l === "object:DOMException") inc(l);
  if (l !== "object:AbortSignal") continue;
  const reason = prop(i, "<symbol kReason>"); if (reason < 0) { inc("AbortSignal(no kReason)"); continue; }
  const rl = lab(reason); inc(`AbortSignal.reason=${rl}`);
  if (rl === "object:Error" || rl === "object:DOMException") { const m = str(prop(reason, "message")); msgs.set(m, (msgs.get(m) ?? 0) + 1);
    for (const [d] of retainers(i)) sigRet.set(d, (sigRet.get(d) ?? 0) + 1);
    if (shown < 2) { shown++; console.log(`AbortSignal #${i} reason ${rl} message="${m}"`);
      for (const [d, up] of retainers(i).slice(0, 4)) { console.log(`   ${d}`); for (const [d2, up2] of retainers(up).slice(0, 3)) { console.log(`      ${d2}`); for (const [d3] of retainers(up2).slice(0, 2)) console.log(`         ${d3}`); } } } } }
console.log("\ncounts:", JSON.stringify(counts));
console.log("reason messages:", [...msgs].map(([k, v]) => `${v}×"${k}"`).join(" | "));
console.log("AbortSignal retainers (top 10):"); for (const [k, v] of [...sigRet].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log(`  ${v}\t${k}`);
