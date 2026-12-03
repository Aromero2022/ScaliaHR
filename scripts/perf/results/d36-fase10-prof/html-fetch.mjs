// The HTML of each route as route-cpu.js receives it: one load-big account signed in
// with the same session cookie (chunks of 3180 characters), one GET per route.
//   node html-fetch.mjs <api url> <anon key> <accounts.json> <out dir> <route> ...
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
const [api, anon, accountsFile, out, ...routes] = process.argv.slice(2);
// Local only: the stack's API on loopback, and paths of this app (no //host or @host).
if (!["localhost", "127.0.0.1"].includes(new URL(api).hostname)) throw new Error(`not a local API: ${api}`);
for (const r of routes) if (!/^\/(?!\/)[A-Za-z0-9\/_?=%&.-]*$/.test(r)) throw new Error(`not a local route: ${r}`);
const { accounts, password } = JSON.parse(readFileSync(accountsFile, "utf8"));
const a = accounts.find((x) => x.tenant === "load-big");
if (!a) throw new Error("no load-big account: run load/seed.mjs first");
const res = await fetch(`${api}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: anon, "Content-Type": "application/json" }, body: JSON.stringify({ email: a.email, password }) });
if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`);
const value = `base64-${Buffer.from(JSON.stringify(await res.json())).toString("base64url")}`;
const name = "sb-localhost-auth-token";
const cookie = value.length <= 3180 ? `${name}=${value}` : Array.from({ length: Math.ceil(value.length / 3180) }, (_, i) => `${name}.${i}=${value.slice(i * 3180, (i + 1) * 3180)}`).join("; ");
mkdirSync(out, { recursive: true });
for (const route of routes) {
  const r = await fetch(`http://localhost:3000${route}`, { headers: { cookie }, redirect: "manual" });
  const body = await r.text();
  if (r.status !== 200) throw new Error(`${route}: ${r.status}`);
  const file = `${out}/${route.replace(/[^A-Za-z0-9]/g, "_")}.html`;
  writeFileSync(file, body);
  console.log(`${route}\t${r.status}\t${Buffer.byteLength(body)}\t${file}`);
}
