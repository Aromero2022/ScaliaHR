// The hidden objects that retain executed Immediates at element [2]: their V8 name, their fields, and their own retainers (2 hops).
//   node heap-holder.mjs <file.heapsnapshot>
import { loadSnapshot } from "./heap-load.mjs";
const [file] = process.argv.slice(2); const h = loadSnapshot(file);
const { nodes, edges, strings, N, E, nodeTypes, edgeTypes, iType, iName, iSelf, firstEdge, count, eType, eName, eTo } = h;
const lab = (i) => `${nodeTypes[nodes[i * N + iType]]}:${strings[nodes[i * N + iName]]}`;
const edgeLabel = (e) => { const t = edgeTypes[edges[e + eType]], n = edges[e + eName]; return (t === "element" || t === "hidden") ? `[${n}]` : `${strings[n]}(${t})`; };
const inCount = new Uint32Array(count + 1);
for (let i = 0; i < count; i++) for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) inCount[edges[e + eTo] / N]++;
const inStart = new Uint32Array(count + 1); for (let i = 0; i < count; i++) inStart[i + 1] = inStart[i] + inCount[i];
const fill = new Uint32Array(count), inFrom = new Uint32Array(inStart[count]), inEdge = new Uint32Array(inStart[count]);
for (let i = 0; i < count; i++) for (let e = firstEdge[i]; e < firstEdge[i + 1]; e += E) { const to = edges[e + eTo] / N, p = inStart[to] + fill[to]++; inFrom[p] = i; inEdge[p] = e; }
const retainers = (n, skipImm = true) => { const r = []; for (let p = inStart[n]; p < inStart[n + 1]; p++) { const from = inFrom[p]; const l = lab(from); if (skipImm && l === "object:Immediate") continue; if (edgeTypes[edges[inEdge[p] + eType]] === "weak") continue; r.push([`${edgeLabel(inEdge[p])} ← ${l}`, from]); } return r; };
const holders = new Map(); let shown = 0;
for (let i = 0; i < count; i++) { if (lab(i) !== "object:Immediate") continue;
  for (const [desc, from] of retainers(i)) { if (!desc.startsWith("[2] ←")) continue; const k = lab(from); holders.set(k, (holders.get(k) ?? 0) + 1);
    if (shown < 3) { shown++; console.log(`holder ${k} (self ${nodes[from * N + iSelf]} B) fields: ${[...Array.from({ length: 0 })].join("")}`);
      const fields = []; for (let e = firstEdge[from]; e < firstEdge[from + 1]; e += E) fields.push(`${edgeLabel(e)}→${lab(edges[e + eTo] / N)}`); console.log(`   ${fields.slice(0, 10).join("; ")}`);
      const up1 = retainers(from, false); console.log(`   retained by: ${up1.slice(0, 5).map(([d]) => d).join(" | ")}`);
      for (const [, up] of up1.slice(0, 2)) { const up2 = retainers(up, false); console.log(`      ${lab(up)} retained by: ${up2.slice(0, 5).map(([d]) => d).join(" | ")}`);
        for (const [, up3] of up2.slice(0, 1)) console.log(`         ${lab(up3)} retained by: ${retainers(up3, false).slice(0, 5).map(([d]) => d).join(" | ")}`); } } } }
console.log("\nholder types:", [...holders].map(([k, v]) => `${k}×${v}`).join(", "));
