// Pixel comparison of the screenshots of two capture.mjs runs with the same file
// names, in Chromium's canvas: per file, whether both have the same size, how
// many pixels differ in any channel, and the box that holds them. Exits with 1
// when a file is in one directory only, the sizes differ or any pixel differs.
//   node compare.mjs <dir A> <dir B> > <tsv>
import { readdirSync, readFileSync } from "node:fs";
import { chromium } from "playwright";

const [a, b] = process.argv.slice(2);
if (!a || !b) throw new Error("usage: node compare.mjs <dir A> <dir B>");
const pngs = (d) => readdirSync(d).filter((f) => f.endsWith(".png")).sort();
const files = pngs(a);
const onlyA = files.filter((f) => !pngs(b).includes(f)), onlyB = pngs(b).filter((f) => !files.includes(f));
if (files.length === 0 || onlyA.length || onlyB.length) throw new Error(`no screenshots in ${a}, or without a pair: ${[...onlyA, ...onlyB].join(" ")}`);
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined });
let total = 0, sizes = 0;
try {
const page = await browser.newPage();
console.log("file\tsize A\tsize B\tdiff_pixels\tdiff_pct\tdiff_box (x,y,w,h)");
for (const f of files) {
  const [da, db] = [a, b].map((d) => `data:image/png;base64,${readFileSync(`${d}/${f}`).toString("base64")}`);
  const r = await page.evaluate(async ([ua, ub]) => {
    const load = (u) => new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = ko; i.src = u; });
    const [ia, ib] = await Promise.all([load(ua), load(ub)]);
    const w = Math.max(ia.width, ib.width), h = Math.max(ia.height, ib.height);
    const px = (img) => { const c = new OffscreenCanvas(w, h); const x = c.getContext("2d"); x.drawImage(img, 0, 0); return x.getImageData(0, 0, w, h).data; };
    const [pa, pb] = [px(ia), px(ib)];
    let n = 0, x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let i = 0; i < pa.length; i += 4) {
      if (pa[i] !== pb[i] || pa[i + 1] !== pb[i + 1] || pa[i + 2] !== pb[i + 2] || pa[i + 3] !== pb[i + 3]) {
        n++; const p = i / 4, x = p % w, y = (p - x) / w;
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      }
    }
    return { sa: `${ia.width}x${ia.height}`, sb: `${ib.width}x${ib.height}`, n, pct: (100 * n) / (w * h), box: n ? `${x0},${y0},${x1 - x0 + 1},${y1 - y0 + 1}` : "-" };
  }, [da, db]);
  total += r.n;
  if (r.sa !== r.sb) sizes++;
  console.log([f, r.sa, r.sb, r.n, r.pct.toFixed(4), r.box].join("\t"));
}
} finally {
  await browser.close();
}
console.log(`# ${files.length} screenshots, ${sizes} with another size, ${total} differing pixels in all`);
if (total > 0 || sizes > 0) process.exitCode = 1;
