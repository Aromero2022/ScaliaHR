// The markup of two HTML answers without their scripts (the inline RSC payload
// and the chunks), with what changes on every build or request made the same:
// chunk and CSS file names, nonces, React ids and UUIDs. Prints whether the two
// are equal and, when not, the first differing tag of each (exit 1). React ids
// are made the same, so a change of id alone is not reported.
//   node markup.mjs <a.html> <b.html>
import { readFileSync } from "node:fs";

const normalize = (html) =>
  html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "")
    .replace(/\/_next\/static\/[^"' )]+/g, "/_next/static/X")
    .replace(/ nonce="[^"]*"/g, "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "UUID")
    .replace(/«[^»]*»/g, "«id»")
    .replace(/_R_[A-Za-z0-9_]*_/g, "_R_id_");
const [fa, fb] = process.argv.slice(2);
if (!fa || !fb) throw new Error("usage: node markup.mjs <a.html> <b.html>");
const [a, b] = [fa, fb].map((f) => normalize(readFileSync(f, "utf8")));
for (const [f, m] of [[fa, a], [fb, b]]) if (!m.includes('id="contenido"')) throw new Error(`${f}: no main#contenido, not a rendered page`);
if (a === b) {
  console.log(`equal markup (${Buffer.byteLength(a)} bytes without scripts)`);
} else {
  const ta = a.split(/(?=<)/), tb = b.split(/(?=<)/);
  let i = 0;
  while (i < ta.length && ta[i] === tb[i]) i++;
  console.log(`different markup: ${Buffer.byteLength(a)} against ${Buffer.byteLength(b)} bytes without scripts; first difference at tag ${i}:`);
  console.log(`A: ${ta.slice(i, i + 3).join("").slice(0, 600)}`);
  console.log(`B: ${tb.slice(i, i + 3).join("").slice(0, 600)}`);
  process.exitCode = 1;
}
