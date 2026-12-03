// Byte breakdown of one page's HTML as the load test receives it: the inline RSC
// payload (self.__next_f.push chunks) against the rest, and what repeats in it.
//   node html-breakdown.mjs <page.html>
import { readFileSync } from "node:fs";
const html = readFileSync(process.argv[2], "utf8");
const bytes = (s) => Buffer.byteLength(s);
const scripts = [...html.matchAll(/<script[^>]*>self\.__next_f\.push\(([\s\S]*?)\)<\/script>/g)].map((m) => m[0]);
if (scripts.length === 0) throw new Error("no inline RSC payload (self.__next_f.push) in this page");
const rsc = scripts.reduce((a, s) => a + bytes(s), 0);
const markup = html.replace(/<script[\s\S]*?<\/script>/g, "");
const count = (re, s = html) => (s.match(re) || []).length;
const classBytes = [...markup.matchAll(/ class="([^"]*)"/g)].reduce((a, m) => a + bytes(m[0]), 0);
const svgBytes = [...markup.matchAll(/<svg[\s\S]*?<\/svg>/g)].reduce((a, m) => a + bytes(m[0]), 0);
console.log(["total", bytes(html)].join("\t"));
console.log(["inline RSC payload (self.__next_f.push)", rsc, `${scripts.length} scripts`].join("\t"));
console.log(["other scripts", bytes(html) - rsc - bytes(markup) ].join("\t"));
console.log(["markup (HTML without scripts)", bytes(markup)].join("\t"));
console.log(["  class attributes in markup", classBytes].join("\t"));
console.log(["  <svg> in markup", svgBytes, `${count(/<svg/g, markup)} svg`].join("\t"));
console.log(["  <a href> in markup", count(/<a /g, markup)].join("\t"));
console.log(["  <template> (Suspense boundaries)", count(/<template/g, markup)].join("\t"));
console.log(["  hidden <div hidden id=S:> (streamed segments)", count(/<div hidden id="S:/g, markup)].join("\t"));
const navs = [...markup.matchAll(/<nav[\s\S]*?<\/nav>/g)].map((m) => bytes(m[0]));
console.log(["  <nav> blocks in markup", navs.reduce((a, b) => a + b, 0), navs.join(" + ")].join("\t"));
const dialogs = count(/role="dialog"/g, markup);
console.log(["  role=dialog in markup", dialogs].join("\t"));
