// Manual pass with screen readers (Phase 10, PR 7; docs/RUNBOOK.md §12),
// LOCAL stack only.
//   npm run demo:pasada            node scripts/demo-pasada.mjs crear
//   npm run demo:pasada:limpiar    node scripts/demo-pasada.mjs limpiar
// With no more arguments it reads the stack from `supabase status` and the
// prisma_app password from .env.docker; the integration test passes
//   crear <db-url> <prisma-app-db-url> <supabase-url> <service-role-key> <anon-key>
//   limpiar <db-url>
//
// `crear` refuses while another account holds its people (an e2e run), then
// removes what an earlier pasada left and creates four accounts
// @pasada.scaliahr.test linked to people of the demo tenant, and pending
// requests through the D59 engine (workflow_publish, workflow_start and the
// actions), never with INSERTs into requests. The passwords and the admin's
// TOTP secret are printed once, to the terminal; nothing is written to a file.
// On success the pasada stays until `limpiar`; on a failure or Ctrl+C, `crear`
// removes what it made. `limpiar` removes only what `crear` made.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { generateSync } from "otplib";
import { assertLocalStack } from "../load/seed.mjs";
import { assertLocalDbUrl } from "./set-local-role-passwords.mjs";

export const PASADA_EMAIL_DOMAIN = "pasada.scaliahr.test";
const E2E_EMAIL_DOMAIN = "e2e.scaliahr.test";
export const DEMO_TENANT = "a0000000-0000-0000-0000-000000000001";
const employee = (n) => `e0000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const SUPABASE_CLI_VERSION = "2.122.1";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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

/** `supabase status`, with the CLI on the PATH or the version scripts/e2e.sh pins. On Windows, run it inside WSL 2 (RUNBOOK §12.2). */
function supabaseStatus() {
  const args = ["status", "--output", "env"];
  const options = { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 };
  const failed = (error) =>
    new Error(`supabase status failed (${error?.code ?? error?.status ?? "unknown"}): is the local stack up (npm run local:up)?`, { cause: error });
  try {
    return execFileSync("supabase", args, options);
  } catch (error) {
    if (error?.code !== "ENOENT") throw failed(error);
  }
  try {
    return execFileSync("npx", ["--yes", `supabase@${SUPABASE_CLI_VERSION}`, ...args], options);
  } catch (error) {
    throw failed(error);
  }
}

async function auth(supabaseUrl, apiKey, route, { method = "POST", token, body } = {}) {
  const res = await fetch(`${supabaseUrl}/auth/v1${route}`, {
    method,
    headers: { apikey: apiKey, Authorization: `Bearer ${token ?? apiKey}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  // Only the status: the body of some of these calls holds tokens or the TOTP secret.
  if (!res.ok) throw new Error(`auth ${method} ${route.split("?")[0]} failed: ${res.status}`);
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`auth ${method} ${route.split("?")[0]} answered something that is not JSON`);
  }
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

/**
 * The workflows, each published the way Admin Center does it, as the admin.
 * «Tomar acción» groups by object type, named by the registry («Cambios de
 * puesto», «Cambios de datos personales»): since D66's PR 5f a workflow takes
 * a type of the closed list (workflow_object_types). A
 * person step has one approver, so each type has one workflow per approver.
 * No marker in the names: a screen reader would read it.
 */
export const PASADA_WORKFLOWS = [
  { code: "pasada-puesto-laura", name: "Cambio de puesto", objectType: "ec_job_information", approver: "aprobadora" },
  { code: "pasada-datos-laura", name: "Cambio de datos personales", objectType: "ec_personal_information", approver: "aprobadora" },
  { code: "pasada-puesto-pedro", name: "Cambio de puesto", objectType: "ec_job_information", approver: "jefe" },
  { code: "pasada-datos-pedro", name: "Cambio de datos personales", objectType: "ec_personal_information", approver: "jefe" },
];
const PASADA_CODES = PASADA_WORKFLOWS.map((w) => w.code);

/**
 * The request with a history, started first: Laura comments and sends it
 * back, and Gabriela resubmits it, so it waits on Laura again with its log.
 */
export const PASADA_HISTORY = {
  code: "pasada-puesto-laura",
  subject: employee(14),
  comment: "¿Puedes confirmar la fecha de inicio?",
  sendBack: "Falta el centro de costos.",
  resubmit: "Listo, ya lo agregué.",
};

/** [workflow code, subject], started by Gabriela in this order, one transaction each. No subject is its approver. */
const PASADA_REQUESTS = [
  ["pasada-puesto-laura", employee(7)],
  ["pasada-puesto-laura", employee(9)],
  ["pasada-puesto-laura", employee(12)],
  ["pasada-datos-laura", employee(22)],
  ["pasada-puesto-pedro", employee(13)],
  ["pasada-puesto-pedro", employee(20)],
  ["pasada-puesto-pedro", employee(21)],
  ["pasada-datos-pedro", employee(24)],
];

/** What waits on each approver once `crear` is done: object type → count. */
export const PASADA_PENDING = {
  aprobadora: { ec_job_information: 4, ec_personal_information: 1 },
  jefe: { ec_job_information: 3, ec_personal_information: 1 },
};

/** Set by Ctrl+C during `crear`: the next step stops, and `crear` removes what it made. */
let interrupted = false;
function checkpoint() {
  if (interrupted) throw new Error("interrupted (Ctrl+C)");
}

/** One transaction as a person, on the prisma_app connection, with the claims the app's Server Actions set (engine.ts asSession). */
async function asPerson(app, authUid, fn) {
  checkpoint();
  await app.query("BEGIN");
  try {
    await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: authUid, tenant_id: DEMO_TENANT, role: "authenticated" }),
    ]);
    const result = await fn();
    await app.query("COMMIT");
    return result;
  } catch (error) {
    await app.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** The audit entry Admin Center writes in the same transaction (config.ts audit()). */
async function audit(app, action, definitionId, diff) {
  await app.query(
    "SELECT public.write_audit_log(NULL::uuid, NULL::uuid, $1::text, 'workflow_definition', $2::text, $3::jsonb, NULL::inet, NULL::text)",
    [action, definitionId, JSON.stringify(diff)],
  );
}

/** The draft's updated_at as text: a JS Date drops the microseconds and workflow_publish would see a changed draft. */
async function seenAt(app, definitionId) {
  const { rows: [row] } = await app.query("SELECT updated_at::text AS seen FROM public.workflow_definitions WHERE id = $1", [definitionId]);
  return row.seen;
}

/**
 * Creates, routes and publishes one workflow as the admin: the same three
 * writes as createWorkflow, saveStep and publishDraft (lib/workflows/config.ts),
 * under RLS and the D59 guards, and workflow_publish() at the end.
 */
async function publishWorkflow(app, adminUid, workflow, approverUserId) {
  const definitionId = await asPerson(app, adminUid, async () => {
    const used = await app.query("SELECT 1 FROM public.workflow_definitions WHERE tenant_id = $1 AND code = $2 LIMIT 1", [DEMO_TENANT, workflow.code]);
    if (used.rowCount > 0) throw new Error(`the workflow code ${workflow.code} is already used`);
    const { rows: [row] } = await app.query(
      `INSERT INTO public.workflow_definitions (tenant_id, code, name, description, object_type)
       VALUES ($1, $2, $3, NULL, $4) RETURNING id::text AS id`,
      [DEMO_TENANT, workflow.code, workflow.name, workflow.objectType],
    );
    await audit(app, "WORKFLOW_CREATED", row.id, { code: workflow.code, version: 1, name: workflow.name, object_type: workflow.objectType });
    return row.id;
  });
  await asPerson(app, adminUid, async () => {
    const touched = await app.query(
      `UPDATE public.workflow_definitions SET name = name
       WHERE tenant_id = $1 AND id = $2 AND updated_at = $3::timestamptz AND status = 'draft' AND deleted_at IS NULL
       RETURNING code, version`,
      [DEMO_TENANT, definitionId, await seenAt(app, definitionId)],
    );
    if (touched.rowCount !== 1) throw new Error(`the draft of ${workflow.code} changed while it was being routed`);
    const { rows: [step] } = await app.query(
      `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id, group_id, user_id)
       SELECT $1, $2, coalesce(max(s.position), 0) + 1, 'person', NULL, NULL, $3
       FROM public.workflow_steps s WHERE s.tenant_id = $1 AND s.definition_id = $2 AND s.deleted_at IS NULL
       RETURNING id::text AS id`,
      [DEMO_TENANT, definitionId, approverUserId],
    );
    await audit(app, "WORKFLOW_DRAFT_UPDATED", definitionId, {
      code: touched.rows[0].code,
      version: touched.rows[0].version,
      change: "step_added",
      step_id: step.id,
      assignee_type: "person",
      role_id: null,
      group_id: null,
      user_id: approverUserId,
    });
  });
  await asPerson(app, adminUid, async () => {
    const { rows: [row] } = await app.query("SELECT public.workflow_publish($1::uuid, $2::timestamptz) AS version", [
      definitionId,
      await seenAt(app, definitionId),
    ]);
    if (row.version !== 1) throw new Error(`publishing ${workflow.code} gave version ${row.version}`);
  });
}

/** One engine call as a person; returns its text result (a request id for workflow_start). */
async function engine(app, authUid, sql, params) {
  return asPerson(app, authUid, async () => {
    const { rows: [row] } = await app.query(sql, params);
    return row.result;
  });
}

/** Starts the requests through the engine and gives the history request its comment, send-back and resubmission. */
async function seedRequests(app, uid) {
  const start = (code, subject) =>
    engine(app, uid.empleada, "SELECT public.workflow_start($1, gen_random_uuid(), $2, NULL)::text AS result", [code, subject]);
  const history = await start(PASADA_HISTORY.code, PASADA_HISTORY.subject);
  await engine(app, uid.aprobadora, "SELECT public.workflow_comment($1, $2)::text AS result", [history, PASADA_HISTORY.comment]);
  await engine(app, uid.aprobadora, "SELECT public.workflow_send_back($1, $2)::text AS result", [history, PASADA_HISTORY.sendBack]);
  await engine(app, uid.empleada, "SELECT public.workflow_resubmit($1, $2)::text AS result", [history, PASADA_HISTORY.resubmit]);
  for (const [code, subject] of PASADA_REQUESTS) await start(code, subject);
  return history;
}

/** What waits on each approver, by object type, read as postgres: it must be PASADA_PENDING exactly. */
export async function pendingByApprover(db) {
  const { rows } = await db.query(
    `SELECT a.user_id::text AS approver, r.object_type, count(*)::int AS n
     FROM public.workflow_request_assignees a
     JOIN public.workflow_requests r ON r.id = a.request_id AND r.tenant_id = a.tenant_id
     JOIN public.workflow_definitions d ON d.id = r.definition_id
     WHERE a.tenant_id = $1 AND d.code = ANY($2::text[]) AND r.status = 'pending' AND a.released_at IS NULL
     GROUP BY 1, 2`,
    [DEMO_TENANT, PASADA_CODES],
  );
  const byKey = {};
  for (const [key, spec] of Object.entries(PASADA_ACCOUNTS)) {
    const mine = rows.filter((r) => r.approver === spec.userId);
    if (mine.length > 0) byKey[key] = Object.fromEntries(mine.map((r) => [r.object_type, r.n]));
  }
  return byKey;
}

/** The history request's log, oldest first, as postgres. */
async function historyLog(db, requestId) {
  const { rows } = await db.query("SELECT action::text AS action FROM public.workflow_actions WHERE request_id = $1 ORDER BY created_at, id", [requestId]);
  return rows.map((r) => r.action);
}

/** Removes the pasada's workflows with their requests, log, assignments and notices. Runs as postgres. */
async function cleanupWorkflows(db) {
  await db.query("BEGIN");
  let removed;
  try {
    const { rows } = await db.query("SELECT id FROM public.workflow_definitions WHERE tenant_id = $1 AND code = ANY($2::text[])", [DEMO_TENANT, PASADA_CODES]);
    const ids = rows.map((r) => r.id);
    const requests = "SELECT id FROM public.workflow_requests WHERE tenant_id = $1 AND definition_id = ANY($2::uuid[])";
    await db.query(`DELETE FROM public.notification_outbox WHERE tenant_id = $1 AND workflow_request_id IN (${requests})`, [DEMO_TENANT, ids]);
    await db.query(`DELETE FROM public.workflow_actions WHERE tenant_id = $1 AND request_id IN (${requests})`, [DEMO_TENANT, ids]);
    await db.query(`DELETE FROM public.workflow_request_assignees WHERE tenant_id = $1 AND request_id IN (${requests})`, [DEMO_TENANT, ids]);
    const deleted = await db.query("DELETE FROM public.workflow_requests WHERE tenant_id = $1 AND definition_id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query(
      "DELETE FROM public.workflow_step_participants WHERE tenant_id = $1 AND step_id IN (SELECT id FROM public.workflow_steps WHERE definition_id = ANY($2::uuid[]))",
      [DEMO_TENANT, ids],
    );
    await db.query("DELETE FROM public.workflow_steps WHERE tenant_id = $1 AND definition_id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("DELETE FROM public.workflow_definitions WHERE tenant_id = $1 AND id = ANY($2::uuid[])", [DEMO_TENANT, ids]);
    await db.query("COMMIT");
    removed = { workflows: ids.length, requests: deleted.rowCount };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  return removed;
}

/** Removes the pasada's accounts; their memberships, settings, identities, sessions and MFA factors cascade. Runs as postgres. */
async function cleanupAccounts(db) {
  const { rows } = await db.query("SELECT id FROM auth.users WHERE email LIKE $1", [`%@${PASADA_EMAIL_DOMAIN}`]);
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return { accounts: 0 };
  await db.query("BEGIN");
  try {
    // The people go back to having no account, as in seed.sql.
    await db.query("UPDATE public.users SET auth_uid = NULL WHERE auth_uid = ANY($1::uuid[])", [ids]);
    await db.query("DELETE FROM auth.users WHERE id = ANY($1::uuid[])", [ids]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  return { accounts: ids.length };
}

/**
 * What is left of the pasada; every count must be 0 after `limpiar`.
 * accountIds: the accounts it had, for their sessions and factors (they
 * cascade from auth.users, so a deleted account leaves none).
 */
export async function pasadaLeftovers(db, accountIds = []) {
  const { rows: [left] } = await db.query(
    `WITH definitions AS (SELECT id FROM public.workflow_definitions WHERE tenant_id = $1 AND code = ANY($2::text[]))
     SELECT (SELECT count(*) FROM auth.users WHERE email LIKE $3 OR id = ANY($4::uuid[]))::int AS accounts,
            (SELECT count(*) FROM auth.identities WHERE email LIKE $3 OR user_id = ANY($4::uuid[]))::int AS identities,
            (SELECT count(*) FROM auth.sessions WHERE user_id = ANY($4::uuid[]))::int AS sessions,
            (SELECT count(*) FROM auth.mfa_factors WHERE user_id = ANY($4::uuid[]))::int AS factors,
            (SELECT count(*) FROM public.user_tenant_memberships WHERE user_id = ANY($4::uuid[]))::int AS memberships,
            (SELECT count(*) FROM public.users WHERE auth_uid = ANY($4::uuid[]))::int AS linked,
            (SELECT count(*) FROM definitions)::int AS workflows,
            (SELECT count(*) FROM public.workflow_requests r JOIN definitions d ON d.id = r.definition_id)::int AS requests,
            (SELECT count(*) FROM public.notification_outbox o JOIN public.workflow_requests r ON r.id = o.workflow_request_id
               JOIN definitions d ON d.id = r.definition_id)::int AS notices`,
    [DEMO_TENANT, PASADA_CODES, `%@${PASADA_EMAIL_DOMAIN}`, accountIds],
  );
  return left;
}

async function cleanup(db) {
  const { rows } = await db.query("SELECT id FROM auth.users WHERE email LIKE $1", [`%@${PASADA_EMAIL_DOMAIN}`]);
  const removed = { ...(await cleanupWorkflows(db)), ...(await cleanupAccounts(db)) };
  const left = await pasadaLeftovers(db, rows.map((r) => r.id));
  if (Object.values(left).some((n) => n > 0)) throw new Error(`the cleanup left rows behind: ${JSON.stringify(left)}`);
  return removed;
}

/** The log the history request must have: start, Laura's comment and send-back, Gabriela's resubmission. */
export const PASADA_HISTORY_LOG = ["submit", "comment", "send_back", "submit"];

/** The prisma_app connection the engine calls go through, as the app's DATABASE_URL does. */
function assertAppDbUrl(raw) {
  const url = assertLocalDbUrl(raw);
  if (new URL(url).username !== "prisma_app") throw new Error("the engine's connection must be prisma_app, the role the app uses");
  return url;
}

/** The local stack, from `supabase status` and .env.docker (npm run local:up writes it). */
function localStack() {
  const { dbUrl, supabaseUrl, serviceKey, anonKey } = parseStatusEnv(supabaseStatus());
  let envFile;
  try {
    envFile = readFileSync(path.join(REPO_ROOT, ".env.docker"), "utf-8");
  } catch {
    throw new Error("there is no .env.docker: run npm run local:up first");
  }
  const password = /^PRISMA_APP_PASSWORD=(.*)$/m.exec(envFile)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
  if (!password) throw new Error("PRISMA_APP_PASSWORD is not in .env.docker: run npm run local:up first");
  const app = new URL(assertLocalDbUrl(dbUrl));
  app.username = "prisma_app";
  app.password = encodeURIComponent(password);
  return { dbUrl, appDbUrl: app.toString(), supabaseUrl, serviceKey, anonKey };
}

/**
 * Refuses, before touching anything, while something else holds what the
 * pasada needs: e2e accounts (a run going on, or one that did not finish),
 * an account other than the pasada's own linked to one of its people, or an
 * open request of another workflow about one of its subjects (the engine
 * allows one open request per person and object type).
 */
async function assertPeopleFree(db) {
  const { rows: [e2e] } = await db.query("SELECT count(*)::int AS n FROM auth.users WHERE email LIKE $1", [`%@${E2E_EMAIL_DOMAIN}`]);
  if (e2e.n > 0) {
    throw new Error(
      "there are e2e accounts in the database (a run going on, or one that did not finish): wait for it, or remove them with node scripts/e2e-accounts.mjs cleanup <db-url>",
    );
  }
  const ids = Object.values(PASADA_ACCOUNTS).map((a) => a.userId);
  const { rows } = await db.query(
    `SELECT p.id::text AS id, (p.auth_uid IS NOT NULL AND coalesce(u.email, '') NOT LIKE $3) AS taken
     FROM public.users p LEFT JOIN auth.users u ON u.id = p.auth_uid
     WHERE p.tenant_id = $1 AND p.id = ANY($2::uuid[]) AND p.deleted_at IS NULL`,
    [DEMO_TENANT, ids, `%@${PASADA_EMAIL_DOMAIN}`],
  );
  if (rows.length !== ids.length) throw new Error("people of the demo tenant are missing: run supabase db reset (seed.sql) first");
  const taken = rows.filter((r) => r.taken);
  if (taken.length > 0) throw new Error(`people of the demo tenant already have another account: ${taken.map((r) => r.id).join(", ")}`);
  const types = Object.fromEntries(PASADA_WORKFLOWS.map((w) => [w.code, w.objectType]));
  const pairs = [[PASADA_HISTORY.code, PASADA_HISTORY.subject], ...PASADA_REQUESTS].map(([code, subject]) => `${subject}|${types[code]}`);
  const { rows: open } = await db.query(
    `SELECT r.subject_user_id::text AS subject, r.object_type FROM public.workflow_requests r
     JOIN public.workflow_definitions d ON d.id = r.definition_id
     WHERE r.tenant_id = $1 AND r.status IN ('pending', 'sent_back') AND NOT (d.code = ANY($2::text[]))
       AND r.subject_user_id::text || '|' || r.object_type = ANY($3::text[])`,
    [DEMO_TENANT, PASADA_CODES, pairs],
  );
  if (open.length > 0) {
    throw new Error(`another workflow has open requests about the pasada's subjects: ${open.map((o) => `${o.subject} (${o.object_type})`).join(", ")}`);
  }
}

/** Creates one account with its own random password and links it to its person; returns its auth id and password. */
async function createAccount(db, stack, spec) {
  checkpoint();
  // D68 (PR 6b-1): Auth's floor asks a lowercase letter, an uppercase one and a digit; the prefix carries one of each.
  const password = `Pw1-${randomBytes(18).toString("base64url")}`;
  const user = await auth(stack.supabaseUrl, stack.serviceKey, "/admin/users", { body: { email: spec.email, password, email_confirm: true } });
  await db.query("BEGIN");
  try {
    const linked = await db.query("UPDATE public.users SET auth_uid = $1 WHERE id = $2 AND tenant_id = $3 AND auth_uid IS NULL", [
      user.id,
      spec.userId,
      DEMO_TENANT,
    ]);
    if (linked.rowCount !== 1) throw new Error(`could not link ${spec.email}`);
    await db.query("INSERT INTO public.user_tenant_memberships (user_id, tenant_id, app_role) VALUES ($1, $2, $3)", [user.id, DEMO_TENANT, spec.appRole]);
    await db.query("INSERT INTO public.user_settings (user_id, active_tenant_id) VALUES ($1, $2)", [user.id, DEMO_TENANT]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
  const totp = spec.totp ? await enrollTotp(stack.supabaseUrl, stack.anonKey, spec.email, password) : null;
  return { authId: user.id, password, totp };
}

/** approver → object type → count, as one comparable string. */
const flatPending = (pending) =>
  Object.entries(pending).flatMap(([who, types]) => Object.entries(types).map(([type, n]) => `${who}:${type}=${n}`)).sort().join(", ");

/** The only place the passwords and the TOTP secret appear: the terminal, once. */
function printAccess(accounts) {
  const roles = {
    empleada: "sin permisos de admin; inició las solicitudes",
    admin: "hr_admin; pide un código de tu app de autenticación",
    aprobadora: "aprobadora",
    jefe: "jefe de Gabriela, aprobador",
  };
  const lines = [
    "",
    "Pasada manual lista en el tenant demo (Acme Corp).",
    "Las contraseñas se muestran solo esta vez y no se guardan en ningún archivo.",
    "",
  ];
  for (const [key, spec] of Object.entries(PASADA_ACCOUNTS)) {
    lines.push(`  ${spec.person} (${roles[key]})`, `    correo:      ${spec.email}`, `    contraseña:  ${accounts[key].password}`);
    if (accounts[key].totp) {
      lines.push(`    secreto TOTP: ${accounts[key].totp.secret}`, `    enlace TOTP:  ${accounts[key].totp.uri}`);
    }
    lines.push("");
  }
  lines.push(
    "Solicitudes pendientes:",
    "  Laura Díaz: 4 de «Cambios de puesto» (una con comentario, devolución y reenvío) y 1 de «Cambios de datos personales».",
    "  Pedro Sánchez: 3 de «Cambios de puesto» y 1 de «Cambios de datos personales».",
    "",
    "Abre http://localhost:3000 (o http://acme-corp.localhost:3000). Los correos de los avisos llegan a Mailpit.",
    "Al terminar: npm run demo:pasada:limpiar",
    "",
  );
  process.stdout.write(lines.join("\n"));
}

async function crear(stack) {
  const db = new pg.Client({ connectionString: assertLocalStack(stack.dbUrl, stack.supabaseUrl), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  const app = new pg.Client({ connectionString: assertAppDbUrl(stack.appDbUrl), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  await db.connect();
  try {
    try {
      await app.connect();
    } catch (error) {
      throw new Error(`could not connect as prisma_app (${error?.message}): npm run local:up sets its local password`, { cause: error });
    }
    await assertPeopleFree(db); // before any cleanup: a refusal never removes a pasada in use
    await cleanup(db); // what an earlier run left: the pasada is created again from scratch
    try {
      const accounts = {};
      for (const [key, spec] of Object.entries(PASADA_ACCOUNTS)) accounts[key] = await createAccount(db, stack, spec);
      const uid = Object.fromEntries(Object.entries(accounts).map(([key, a]) => [key, a.authId]));
      for (const workflow of PASADA_WORKFLOWS) await publishWorkflow(app, uid.admin, workflow, PASADA_ACCOUNTS[workflow.approver].userId);
      const history = await seedRequests(app, uid);
      const pending = await pendingByApprover(db);
      if (flatPending(pending) !== flatPending(PASADA_PENDING)) throw new Error(`the requests left ${flatPending(pending)}, not ${flatPending(PASADA_PENDING)}`);
      const log = await historyLog(db, history);
      if (log.join() !== PASADA_HISTORY_LOG.join()) throw new Error(`the history request's log is ${log.join(", ")}`);
      checkpoint(); // a Ctrl+C up to here still removes everything
      printAccess(accounts);
    } catch (error) {
      // Nothing half-made stays: without the printed passwords the accounts are of no use.
      await cleanup(db).catch((cleanupError) => {
        const why = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        console.error(`::error::the cleanup after the failure failed too (${why}): run npm run demo:pasada:limpiar`);
      });
      throw error;
    }
  } finally {
    // Both connections close; a failure to close never hides the error above.
    await Promise.allSettled([db.end(), app.end()]);
  }
}

async function limpiar(dbUrl) {
  const db = new pg.Client({ connectionString: assertLocalDbUrl(dbUrl), connectionTimeoutMillis: 10_000, query_timeout: 30_000 });
  await db.connect();
  try {
    const done = await cleanup(db);
    console.log(`Pasada limpia: ${done.accounts} cuentas (con sus sesiones y factores), ${done.workflows} workflows y ${done.requests} solicitudes, con su bitácora, sus asignaciones y sus avisos.`);
  } finally {
    await db.end();
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "crear") {
    if (args.length !== 0 && args.length !== 5) {
      throw new Error("usage: demo-pasada.mjs crear [<db-url> <prisma-app-db-url> <supabase-url> <service-role-key> <anon-key>]");
    }
    const [dbUrl, appDbUrl, supabaseUrl, serviceKey, anonKey] = args;
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.on(signal, () => {
        if (interrupted) process.exit(130);
        interrupted = true;
        console.error("Interrumpido: se borra lo que se alcanzó a crear. Otra vez para salir ya (luego corre npm run demo:pasada:limpiar).");
      });
    }
    return crear(args.length ? { dbUrl, appDbUrl, supabaseUrl, serviceKey, anonKey } : localStack());
  }
  if (command === "limpiar") {
    if (args.length > 1) throw new Error("usage: demo-pasada.mjs limpiar [<db-url>]");
    return limpiar(args[0] ?? parseStatusEnv(supabaseStatus()).dbUrl);
  }
  throw new Error("usage: demo-pasada.mjs crear|limpiar …");
}

/** Run as a command (also through a symlinked checkout), not when a test imports it. */
function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main().catch((error) => {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
