// Manual pass with screen readers (Phase 10, PR 7; docs/RUNBOOK.md §12),
// LOCAL stack only.
//   npm run demo:pasada            node scripts/demo-pasada.mjs crear
//   npm run demo:pasada:limpiar    node scripts/demo-pasada.mjs limpiar
// With no more arguments it reads the stack from `supabase status`; the
// integration test passes <db-url> <supabase-url> <service-role-key> <anon-key>.
//
// `crear` first removes what an earlier run left, then creates four accounts
// @pasada.scaliahr.test linked to people of the demo tenant, and pending
// requests through the D59 engine (workflow_publish, workflow_start and the
// actions), never with INSERTs into requests. The passwords and the admin's
// TOTP secret are printed once, to the terminal; nothing is written to a file.
// It never removes itself. `limpiar` removes only what `crear` made.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { generateSync } from "otplib";
import { assertLocalStack } from "../load/seed.mjs";
import { assertLocalDbUrl } from "./set-local-role-passwords.mjs";

export const PASADA_EMAIL_DOMAIN = "pasada.scaliahr.test";
const E2E_EMAIL_DOMAIN = "e2e.scaliahr.test";
export const DEMO_TENANT = "a0000000-0000-0000-0000-000000000001";
const employee = (n) => `e0000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const SUPABASE_CLI_VERSION = "2.122.1";

/** Who signs in: people of the demo tenant (supabase/seed.sql), the same the e2e uses. */
export const PASADA_ACCOUNTS = {
  // Gabriela Morales (e11), Frontend Developer: no admin rights; she starts every request.
  empleada: { email: `empleada@${PASADA_EMAIL_DOMAIN}`, userId: employee(11), appRole: "employee", totp: false, person: "Gabriela Morales" },
  // Ana Torres (e04), HR Director: hr_admin needs AAL2, so the account gets a verified TOTP factor.
  admin: { email: `admin@${PASADA_EMAIL_DOMAIN}`, userId: employee(4), appRole: "hr_admin", totp: true, person: "Ana Torres" },
  // Laura Díaz (e06) and Pedro Sánchez (e05, Gabriela's manager) approve.
  aprobadora: { email: `aprobadora@${PASADA_EMAIL_DOMAIN}`, userId: employee(6), appRole: "employee", totp: false, person: "Laura Díaz" },
  jefe: { email: `jefe@${PASADA_EMAIL_DOMAIN}`, userId: employee(5), appRole: "employee", totp: false, person: "Pedro Sánchez" },
};

/** Reads DB_URL, API_URL, SERVICE_ROLE_KEY and ANON_KEY from `supabase status --output env`. */
export function parseStatusEnv(text) {
  const values = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (match) values[match[1]] = match[2].replace(/^"(.*)"$/, "$1");
  }
  const missing = ["DB_URL", "API_URL", "SERVICE_ROLE_KEY", "ANON_KEY"].filter((k) => !values[k]);
  if (missing.length > 0) throw new Error(`supabase status did not give ${missing.join(", ")}: is the local stack up (npm run local:up)?`);
  return { dbUrl: values.DB_URL, supabaseUrl: values.API_URL, serviceKey: values.SERVICE_ROLE_KEY, anonKey: values.ANON_KEY };
}

function supabaseStatus() {
  const args = ["status", "--output", "env"];
  try {
    return execFileSync("supabase", args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    if (error?.code !== "ENOENT") throw new Error("supabase status failed: is the local stack up (npm run local:up)?");
  }
  return execFileSync("npx", ["--yes", `supabase@${SUPABASE_CLI_VERSION}`, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
}

async function auth(supabaseUrl, apiKey, route, { method = "POST", token, body } = {}) {
  const res = await fetch(`${supabaseUrl}/auth/v1${route}`, {
    method,
    headers: { apikey: apiKey, Authorization: `Bearer ${token ?? apiKey}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
  });
  const text = await res.text();
  // Only the status: the body of some of these calls holds tokens or the TOTP secret.
  if (!res.ok) throw new Error(`auth ${method} ${route.split("?")[0]} failed: ${res.status}`);
  return text ? JSON.parse(text) : {};
}

/** Enrolls and verifies a TOTP factor; returns its secret and its otpauth:// link. */
async function enrollTotp(supabaseUrl, anonKey, email, password) {
  const session = await auth(supabaseUrl, anonKey, "/token?grant_type=password", { body: { email, password } });
  const factor = await auth(supabaseUrl, anonKey, "/factors", {
    token: session.access_token,
    body: { factor_type: "totp", friendly_name: "pasada" },
  });
  const challenge = await auth(supabaseUrl, anonKey, `/factors/${factor.id}/challenge`, { token: session.access_token, body: {} });
  const verified = await auth(supabaseUrl, anonKey, `/factors/${factor.id}/verify`, {
    token: session.access_token,
    body: { challenge_id: challenge.id, code: generateSync({ secret: factor.totp.secret }) },
  });
  // The script's own session ends here; the person signs in on their own.
  await auth(supabaseUrl, anonKey, "/logout?scope=local", { token: verified.access_token, body: {} });
  return { secret: factor.totp.secret, uri: factor.totp.uri };
}
