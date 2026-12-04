// The inline RSC payload of one page's HTML, decoded into its rows (id:value), the
// largest first, with the start of each: what the flight data carries.
//   node rsc-rows.mjs <page.html> [top]
import { readFileSync } from "node:fs";
const html = readFileSync(process.argv[2], "utf8");
const top = Number(process.argv[3] ?? 15);
const flight = [...html.matchAll(/<script[^>]*>self\.__next_f\.push\(([\s\S]*?)\)<\/script>/g)]
  .map((m) => JSON.parse(m[1])).filter((c) => c[0] === 1).map((c) => c[1]).join("");
if (!flight) throw new Error("no inline RSC payload (self.__next_f.push) in this page");
const rows = flight.split(/\n(?=[0-9a-f]+:)/);
console.log(["decoded bytes", Buffer.byteLength(flight), `${rows.length} rows`].join("\t"));
for (const r of rows.sort((a, b) => Buffer.byteLength(b) - Buffer.byteLength(a)).slice(0, top))
  console.log([Buffer.byteLength(r), r.slice(0, 160).replace(/\s+/g, " ")].join("\t"));
