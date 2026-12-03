// Loads a V8 .heapsnapshot of any size: the file is scanned as bytes, "nodes" and "edges" are
// parsed as flat integer arrays, "strings" and "snapshot" are JSON.parse'd from their own slices
// (each far below the string limit), so a 1 GB snapshot loads without a 1 GB JS string.
import { readFileSync } from "node:fs";
function findKey(buf, key, from = 0) { const i = buf.indexOf(`"${key}":`, from); if (i < 0) throw new Error(`no "${key}" in snapshot`); return i; }
function parseIntArray(buf, start) { // start at '[', returns {arr, end}
  let i = start + 1; const out = []; let n = 0, inNum = false, neg = false;
  for (; i < buf.length; i++) { const c = buf[i];
    if (c >= 48 && c <= 57) { n = n * 10 + (c - 48); inNum = true; }
    else { if (inNum) { out.push(neg ? -n : n); n = 0; inNum = false; neg = false; } if (c === 45) neg = true; else if (c === 93) break; }
  }
  return { arr: out, end: i };
}
function sliceJson(buf, start) { // start at '[' or '{', returns the matching slice (strings aware)
  let depth = 0, inStr = false, esc = false; const open = buf[start]; const close = open === 91 ? 93 : 125;
  for (let i = start; i < buf.length; i++) { const c = buf[i];
    if (inStr) { if (esc) esc = false; else if (c === 92) esc = true; else if (c === 34) inStr = false; continue; }
    if (c === 34) inStr = true; else if (c === open) depth++; else if (c === close) { depth--; if (depth === 0) return buf.subarray(start, i + 1); } }
  throw new Error("unbalanced json");
}
export function loadSnapshot(file) {
  const buf = readFileSync(file);
  const metaAt = findKey(buf, "snapshot"); const snapshot = JSON.parse(sliceJson(buf, buf.indexOf(123, metaAt + 11)).toString("utf8"));
  const nAt = findKey(buf, "nodes"); const nodes = parseIntArray(buf, buf.indexOf(91, nAt + 7));
  const eAt = findKey(buf, "edges", nodes.end); const edges = parseIntArray(buf, buf.indexOf(91, eAt + 7));
  const sAt = findKey(buf, "strings", edges.end); const strings = JSON.parse(sliceJson(buf, buf.indexOf(91, sAt + 9)).toString("utf8"));
  const { meta } = snapshot; const nf = meta.node_fields, ef = meta.edge_fields, N = nf.length, E = ef.length;
  const h = { nodes: nodes.arr, edges: edges.arr, strings, N, E, nodeTypes: meta.node_types[0], edgeTypes: meta.edge_types[0],
    iType: nf.indexOf("type"), iName: nf.indexOf("name"), iId: nf.indexOf("id"), iSelf: nf.indexOf("self_size"), iEdges: nf.indexOf("edge_count"),
    eType: ef.indexOf("type"), eName: ef.indexOf("name_or_index"), eTo: ef.indexOf("to_node") };
  h.count = h.nodes.length / N; h.firstEdge = new Uint32Array(h.count + 1);
  for (let i = 0, e = 0; i < h.count; i++) { h.firstEdge[i] = e; e += h.nodes[i * N + h.iEdges] * E; } h.firstEdge[h.count] = h.edges.length;
  return h;
}
export const label = (h, i) => { const t = h.nodeTypes[h.nodes[i * h.N + h.iType]], n = h.strings[h.nodes[i * h.N + h.iName]];
  if (t === "object" || t === "closure" || t === "regexp" || t === "native" || t === "synthetic") return `${t}:${n}`;
  if (t === "string" || t === "concatenated string" || t === "sliced string") return "(string)";
  if (t === "array") return `array:${n}`; if (t === "code") return "(code)"; return t; };
