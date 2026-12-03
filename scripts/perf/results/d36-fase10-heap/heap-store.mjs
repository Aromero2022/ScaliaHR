// Next's request stores (the objects holding cacheController): what retains them, and how many are retained by
// long-lived handles (TCP, Timeout, Socket, Pool...) vs only by in-flight work.
//   node heap-store.mjs <file.heapsnapshot>
import { loadSnapshot } from "./heap-load.mjs";
const [file] = process.argv.slice(2); const h = loadSnapshot(file);
const { nodes, edges, strings, N, E, nodeTypes, edgeTypes, iType, iName, firstEdge, count, eType, eName, eTo } = h;
const lab = (i) => `${nodeTypes[nodes[i * N + iType]]}:${strings[nodes[i * N + iName]]}`;
const edgeLabel = (e) => { const t = edgeTypes[edges[e + eType]], n = edges[e + eName]; return (t === "element" || t === "hidden") ? `[${n}]` : `${strings[n]}(${t})`; };
const hasProp = (i, name) => { for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) if (edgeTypes[edges[e + eType]] === "property" && strings[edges[e + eName]] === name) return true; return false; };
const inCount = new Uint32Array(count + 1);
for (let i = 0; i < count; i++) for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) inCount[edges[e + eTo] / N]++;
const inStart = new Uint32Array(count + 1); for (let i = 0; i < count; i++) inStart[i + 1] = inStart[i] + inCount[i];
const fill = new Uint32Array(count), inFrom = new Uint32Array(inStart[count]), inEdge = new Uint32Array(inStart[count]);
for (let i = 0; i < count; i++) for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) { const to = edges[e + eTo] / N, p = inStart[to] + fill[to]++; inFrom[p] = i; inEdge[p] = e; }
const stores = []; for (let i = 0; i < count; i++) if (hasProp(i, "cacheController")) stores.push(i);
const kinds = new Map(); const ret = new Map(); let byHandle = 0, byPromiseOnly = 0, byImmediate = 0;
for (const s of stores) { kinds.set(lab(s), (kinds.get(lab(s)) ?? 0) + 1);
  const rs = new Set(); for (let p = inStart[s]; p < inStart[s + 1]; p++) { if (edgeTypes[edges[inEdge[p] + eType]] === "weak") continue; rs.add(`${edgeLabel(inEdge[p])} ← ${lab(inFrom[p])}`); }
  for (const r of rs) ret.set(r, (ret.get(r) ?? 0) + 1);
  const arr = [...rs]; if (arr.some((r) => /object:(TCP|Timeout|Socket|TLSWrap|Pipe|Pool|Client|Immediate)\b/.test(r))) byHandle++;
  if (arr.some((r) => /object:Immediate/.test(r))) byImmediate++;
  if (arr.length && arr.every((r) => /object:Promise/.test(r))) byPromiseOnly++; }
console.log(`request stores (with cacheController): ${stores.length} — kinds ${[...kinds].map(([k, v]) => `${k}×${v}`).join(", ")}`);
console.log(`retained by a handle/Immediate: ${byHandle} (by an Immediate: ${byImmediate}); retained only by Promises: ${byPromiseOnly}`);
console.log("store retainers (top 14):"); for (const [k, v] of [...ret].sort((a, b) => b[1] - a[1]).slice(0, 14)) console.log(`  ${v}\t${k}`);
