// Screenshots and HTML of each route at 360, 768 and 1280 px in light, dark and
// high contrast (light and dark), signed in as one load-big account with the
// same session cookie as route-cpu.js; for the before/after comparison of
// option a (D60, #107). Local only.
//   node capture.mjs <api url> <anon key> <accounts.json> <out dir> <route> ...
// PLAYWRIGHT_CHROMIUM_PATH picks the browser, as in playwright.config.ts.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { chromium } from "playwright";

const [api, anon, accountsFile, out, ...routes] = process.argv.slice(2);
if (!["localhost", "127.0.0.1"].includes(new URL(api).hostname)) throw new Error(`not a local API: ${api}`);
if (routes.length === 0) throw new Error("no routes");
for (const r of routes) if (!/^\/(?!\/)[A-Za-z0-9\/_?=%&.-]*$/.test(r)) throw new Error(`not a local route: ${r}`);
const BASE = "http://localhost:3000";
const { accounts, password } = JSON.parse(readFileSync(accountsFile, "utf8"));
const account = accounts.find((x) => x.tenant === "load-big");
if (!account) throw new Error("no load-big account: run load/seed.mjs first");
const res = await fetch(`${api}/auth/v1/token?grant_type=password`, {
  method: "POST",
  headers: { apikey: anon, "Content-Type": "application/json" },
  body: JSON.stringify({ email: account.email, password }),
});
if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`);
const value = `base64-${Buffer.from(JSON.stringify(await res.json())).toString("base64url")}`;
const NAME = "sb-localhost-auth-token";
const chunks = value.length <= 3180 ? [[NAME, value]] : Array.from({ length: Math.ceil(value.length / 3180) }, (_, i) => [`${NAME}.${i}`, value.slice(i * 3180, (i + 1) * 3180)]);
const cookies = chunks.map(([name, v]) => ({ name, value: v, domain: "localhost", path: "/", httpOnly: false, sameSite: "Lax" }));

// The theme choice the boot script reads (lib/theme/boot-script.ts).
const MODES = {
  claro: { theme: "light", contrast: "auto" },
  oscuro: { theme: "dark", contrast: "auto" },
  "alto-contraste-claro": { theme: "light", contrast: "more" },
  "alto-contraste-oscuro": { theme: "dark", contrast: "more" },
};
const HEIGHTS = { 360: 800, 768: 1024, 1280: 800 };
const slug = (route) => route.replace(/[^A-Za-z0-9]/g, "_");

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined });
try {
  for (const [width, height] of Object.entries(HEIGHTS).map(([w, h]) => [Number(w), h])) {
    for (const [mode, choice] of Object.entries(MODES)) {
      const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, locale: "es-MX", timezoneId: "America/Mexico_City", reducedMotion: "reduce" });
      await context.addCookies(cookies);
      await context.addInitScript((c) => {
        localStorage.setItem("scalia.theme", c.theme);
        localStorage.setItem("scalia.contrast", c.contrast);
      }, choice);
      const page = await context.newPage();
      for (const route of routes) {
        const response = await page.goto(`${BASE}${route}`, { waitUntil: "networkidle" });
        if (response?.status() !== 200) throw new Error(`${route}: ${response?.status()}`);
        await page.evaluate(() => document.fonts.ready);
        const attrs = await page.evaluate(() => [document.documentElement.dataset.theme, document.documentElement.dataset.contrast].join("/"));
        if (attrs !== `${choice.theme}/${choice.contrast}`) throw new Error(`${route} ${mode}: the page has ${attrs}`);
        // A rendered page with its theme: the content, a navigation and the theme's <style>.
        const rendered = await page.evaluate(() => ({
          main: document.querySelectorAll("main#contenido h1").length > 0,
          nav: document.querySelectorAll('nav[aria-label="Principal"]').length > 0,
          theme: [...document.querySelectorAll("style")].some((s) => (s.textContent ?? "").includes("--theme-")),
        }));
        if (!rendered.main || !rendered.nav || !rendered.theme) throw new Error(`${route} ${mode}: not a rendered page with its theme ${JSON.stringify(rendered)}`);
        const file = `${out}/${slug(route)}-${width}-${mode}.png`;
        await page.screenshot({ path: file, fullPage: true, animations: "disabled", caret: "hide" });
        console.log(file);
      }
      await context.close();
    }
  }
  // The HTML as the server sends it, for the markup comparison.
  const cookie = chunks.map(([n, v]) => `${n}=${v}`).join("; ");
  for (const route of routes) {
    const r = await fetch(`${BASE}${route}`, { headers: { cookie }, redirect: "manual" });
    if (r.status !== 200) throw new Error(`${route}: ${r.status}`);
    const html = await r.text();
    if (!html.includes('id="contenido"')) throw new Error(`${route}: the HTML has no main#contenido`);
    writeFileSync(`${out}/${slug(route)}.html`, html);
  }
} finally {
  await browser.close();
}
