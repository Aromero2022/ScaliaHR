// Per-constructor count and self size for one snapshot of any size, plus the counts the PR table reports.
//   node heap-counts.mjs <file.heapsnapshot> [topN]
import { loadSnapshot, label } from "./heap-load.mjs";
const [file, topArg] = process.argv.slice(2); const h = loadSnapshot(file);
const m = new Map(); let total = 0;
for (let i = 0; i < h.count; i++) { const k = label(h, i), s = h.nodes[i * h.N + h.iSelf]; total += s; const v = m.get(k) ?? { count: 0, size: 0 }; v.count++; v.size += s; m.set(k, v); }
const mib = (x) => (x / 1048576).toFixed(1);
console.log(`nodes=${h.count} self_MiB=${mib(total)}`);
const keys = ["object:Immediate", "object:Promise", "object:ServerResponse", "object:IncomingMessage", "object:URL", "object:ReadableByteStreamController", "object:_HeadersList", "native:system / JSArrayBufferData", "object:Object", "(string)", "closure:native_bind", "object:system / Context", "object:O", "object:i"];
console.log("KEY\t" + keys.map((k) => `${k}=${m.get(k)?.count ?? 0}`).join("\t"));
console.log(`\nTop ${topArg || 20} by self size:`);
for (const [k, v] of [...m.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, Number(topArg || 20))) console.log(`${k}\t${mib(v.size)} MiB\t${v.count}`);
