// D68 (Phase 11 PR 6e-2, decisions 14 and 15): HR's one-time link end to
// end, against the local stack: a request in account_reset_links (as
// reset_link_request writes it), the worker's relay hands it to
// account.reset_link, the worker asks Auth for the link through its public
// /recover (the Send Email Hook accepts HR's marker while the request is open
// and sends nothing), reads the token once and sends HR's tenant-branded email
// to Mailpit. What this file proves beyond the unit tests and the web's
// contract file: HR's link goes out even where the tenant turned self-service
// off; Auth accepts it once; the request ends 'sent' with the instant Auth made
// the token; at that point the old password stops working and the sessions
// begun before it end, while the session the link begins stays; no live link
// or address stays in pg-boss, in the request's row or in the worker's log; a
// send that certainly never left (a mail server that is down, through the real
// SMTP transport) cuts nothing, while one cut after the message (it may have
// been delivered) closes as 'unknown' and cuts; and a request whose token was
// read but never confirmed closes as 'unknown' and cuts all the same.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import pg from "pg";
import type { PgBoss } from "pg-boss";
import { createSmtpTransport } from "@scaliahr/email";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
import { brandingFromDb } from "../../src/email.js";
import { QUEUES } from "../../src/queues.js";
import { startOutboxRelay, type Relay } from "../../src/relay.js";
import { RESET_LINK_FAILURES, deliverResetLink, type ResetLinkDeps } from "../../src/reset-link.js";
import { startWorker } from "../../src/worker.js";
import { png, publishTheme } from "./theme-fixture.js";

function localUrl(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing: source scripts/supabase-test-env.sh first.`);
  if (!["127.0.0.1", "localhost"].includes(new URL(value).hostname)) {
    throw new Error(`${name} must point to the local Supabase stack`);
  }
  return value;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing: source scripts/supabase-test-env.sh first.`);
  return value;
}

const workerUrl = localUrl("WORKER_TEST_DB_URL");
const adminUrl = localUrl("SUPABASE_TEST_DB_URL");
const mailpitUrl = localUrl("MAILPIT_URL");
const supabaseUrl = localUrl("SUPABASE_URL");
const anonKey = required("SUPABASE_ANON_KEY");
// Test setup only, as the web's TestWorld does: the Auth admin API makes and removes the accounts. The worker
// itself gets the anon key and nothing else.
const serviceKey = required("SUPABASE_SERVICE_ROLE_KEY");
const smtpPort = Number(process.env.MAILPIT_SMTP_PORT);
localUrl("STORAGE_S3_URL");
// PR 7e-2b (D18): HR's link reads the published light logo's copy from the local Storage.
const storageConfig = storageConfigFromEnv(process.env);
const store = createObjectStore(storageConfig);
const writtenKeys: string[] = [];
/** The tenant's email copy: 480 × 80 (the largest), drawn at 240 × 40. */
const linkCopy = png(480, 80);
if (!Number.isInteger(smtpPort)) throw new Error("MAILPIT_SMTP_PORT is missing: source scripts/supabase-test-env.sh first.");

const APP = "http://localhost:3000";
const FROM = "no-reply@scaliahr.localhost";
const LINK = /http:\/\/(it-[0-9a-f]{8})\.localhost:3000\/auth\/confirm#([0-9a-f]{56})/;

const admin = new pg.Client({ connectionString: adminUrl });
// Self-service off: HR's link does not depend on it (decision 15).
const tenantId = randomUUID();
const slug = `it-${tenantId.slice(0, 8)}`;
const authIds: string[] = [];
const mailpitIds: string[] = [];
/** Every line the worker logged while this file ran (log() writes JSON lines to console.log and console.error, D27). */
const logged: string[] = [];
let worker: PgBoss;
let relay: Relay;
let hr: Account;

interface Account {
  authId: string;
  userId: string;
  email: string;
  password: string;
}

interface MailpitMessage {
  ID: string;
  Subject: string;
  From: { Address: string };
  To: { Address: string }[];
  HTML: string;
  Text: string;
  Inline: { ContentType: string; ContentID: string; Size: number }[];
}

function authAdmin(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${supabaseUrl}/auth/v1/admin/${path}`, {
    ...init,
    headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, "content-type": "application/json" },
  });
}

/** An active employee of the tenant, with an Auth account of their own; the password is made at run time. */
async function account(): Promise<Account> {
  const email = `it-${randomUUID()}@example.test`;
  // Upper and lower case, a digit and a symbol: Auth's password requirements (6b-1).
  const password = `It-7${randomBytes(12).toString("base64url")}`;
  const res = await authAdmin("users", { method: "POST", body: JSON.stringify({ email, password, email_confirm: true }) });
  if (!res.ok) throw new Error(`creating the Auth user failed: ${res.status}`);
  const authId = ((await res.json()) as { id: string }).id;
  authIds.push(authId);
  const userId = randomUUID();
  await admin.query(
    `INSERT INTO public.users (id, tenant_id, auth_uid, email, first_name, last_name, status)
     VALUES ($1, $2, $3, $4, 'Enlace', 'Integración', 'ACTIVE')`,
    [userId, tenantId, authId, email],
  );
  await admin.query(
    "INSERT INTO public.user_tenant_memberships (user_id, tenant_id, app_role, is_active) VALUES ($1, $2, 'employee', true)",
    [authId, tenantId],
  );
  return { authId, userId, email, password };
}

/** A request as reset_link_request writes it (its checks are the web's contract file's). */
async function requestFor(who: Account, overrides: Record<string, unknown> = {}): Promise<{ id: string; requestId: string }> {
  const requestId = `req-${randomUUID()}`;
  const columns = { tenant_id: tenantId, user_id: who.userId, requested_by: hr.userId, request_id: requestId, ...overrides };
  const names = Object.keys(columns);
  const { rows } = await admin.query<{ id: string }>(
    `INSERT INTO public.account_reset_links (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
    Object.values(columns),
  );
  return { id: rows[0]!.id, requestId };
}

interface LinkRow {
  status: string;
  failure_code: string | null;
  token_at: Date | null;
  finished_at: Date | null;
}

async function linkRow(id: string): Promise<LinkRow> {
  const { rows } = await admin.query<LinkRow>("SELECT status, failure_code, token_at, finished_at FROM public.account_reset_links WHERE id = $1", [id]);
  return rows[0]!;
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${what} did not happen`);
}

async function mailTo(address: string): Promise<MailpitMessage[]> {
  const res = await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
  if (!res.ok) throw new Error(`Mailpit search failed: ${res.status}`);
  const found = ((await res.json()) as { messages: { ID: string }[] }).messages;
  mailpitIds.push(...found.map((m) => m.ID));
  return Promise.all(found.map(async (m) => (await (await fetch(`${mailpitUrl}/api/v1/message/${m.ID}`)).json()) as MailpitMessage));
}

async function recoveryOf(who: Account): Promise<{ recovery_token: string; recovery_sent_at: Date | null }> {
  const { rows } = await admin.query("SELECT recovery_token, recovery_sent_at FROM auth.users WHERE id = $1", [who.authId]);
  return rows[0];
}

async function stateOf(who: Account): Promise<{ reset_link_sent_at: Date | null; hr_recovery_pending_until: Date | null; recovery_origin: string | null }> {
  const { rows } = await admin.query(
    "SELECT reset_link_sent_at, hr_recovery_pending_until, recovery_origin FROM public.account_security_states WHERE user_id = $1",
    [who.userId],
  );
  return rows[0] ?? { reset_link_sent_at: null, hr_recovery_pending_until: null, recovery_origin: null };
}

async function sessionsOf(who: Account): Promise<string[]> {
  const { rows } = await admin.query<{ id: string }>("SELECT id::text FROM auth.sessions WHERE user_id = $1 ORDER BY created_at", [who.authId]);
  return rows.map((r) => r.id);
}

/** Rows of every table in pg-boss's schema whose text holds `needle`, by table. */
async function inPgBoss(needle: string): Promise<Record<string, number>> {
  const { rows: tables } = await admin.query<{ name: string }>(
    `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'pgboss' AND c.relkind IN ('r', 'p') AND NOT c.relispartition`,
  );
  expect(tables.map((t) => t.name)).toContain("job");
  const found: Record<string, number> = {};
  for (const { name } of tables) {
    const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pgboss."${name}" x WHERE x::text LIKE '%' || $1 || '%'`, [needle]);
    if (rows[0]!.n > 0) found[name] = rows[0]!.n;
  }
  return found;
}

/** The tables of public (partitioned ones once) whose rows hold `needle`, with how many. */
async function inPublic(needle: string): Promise<Record<string, number>> {
  const { rows: tables } = await admin.query<{ name: string }>(
    `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition`,
  );
  expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(["audit_logs", "account_security_states", "account_reset_links"]));
  const found: Record<string, number> = {};
  for (const { name } of tables) {
    const { rows } = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM public."${name}" x WHERE x::text LIKE '%' || $1 || '%'`, [needle]);
    if (rows[0]!.n > 0) found[name] = rows[0]!.n;
  }
  return found;
}

/** Auth's password sign-in, with the anon key, as the login page makes it. */
function signIn(who: Account, password = who.password): Promise<Response> {
  return fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: anonKey, "content-type": "application/json" },
    body: JSON.stringify({ email: who.email, password }),
  });
}

/** Auth's public verify of a recovery token_hash, as the app's /auth/confirm calls it. */
function verify(tokenHash: string): Promise<Response> {
  return fetch(`${supabaseUrl}/auth/v1/verify`, {
    method: "POST",
    headers: { apikey: anonKey, "content-type": "application/json" },
    body: JSON.stringify({ type: "recovery", token_hash: tokenHash }),
  });
}

function linesOf(event: string, linkId: string): Record<string, unknown>[] {
  return logged
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === event && line.linkId === linkId);
}

/** A local port where an SMTP server answers until the message, then cuts the connection (the message may have left). */
function cuttingSmtp(): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.write("220 test ESMTP\r\n");
      let buffer = "";
      let inData = false;
      socket.on("data", (chunk) => {
        buffer += chunk.toString();
        for (let end = buffer.indexOf("\r\n"); end >= 0; end = buffer.indexOf("\r\n")) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (inData) {
            if (line === ".") socket.destroy();
          } else if (line.toUpperCase().startsWith("DATA")) {
            inData = true;
            socket.write("354 go ahead\r\n");
          } else socket.write("250 ok\r\n");
        }
      });
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

/** A local port nothing listens on: a mail server that is down. */
async function downPort(): Promise<number> {
  const server = await new Promise<net.Server>((resolve) => {
    const listening = net.createServer();
    listening.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function workerDeps(transport: ResetLinkDeps["transport"]): ResetLinkDeps {
  return {
    sql: (sql, params) => worker.getDb().executeSql(sql, params),
    auth: { url: supabaseUrl, anonKey },
    branding: brandingFromDb(worker, createObjectStore(storageConfig, { retries: 0 })),
    transport,
    from: FROM,
    appBaseUrl: APP,
    sleep: async () => {},
  };
}

beforeAll(async () => {
  await admin.connect();
  await admin.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Enlace RH', $2)", [tenantId, slug]);
  await admin.query("INSERT INTO public.tenant_login_policies (tenant_id, self_service_reset_enabled) VALUES ($1, false)", [tenantId]);
  await admin.query(`INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES ($1, 'platform.locale', '"es"')`, [tenantId]);
  // PR 7e-2b: the brand is the published theme (company.branding is retired).
  await publishTheme(admin, store, writtenKeys, tenantId, { primary: "#0f766e", light: { copy: { png: linkCopy, width: 480, height: 80 } } });
  for (const method of ["log", "error"] as const) {
    const original = console[method].bind(console);
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
      original(...args);
    });
  }
  hr = await account();
  worker = await startWorker({
    databaseUrl: workerUrl,
    email: { smtp: { host: "127.0.0.1", port: smtpPort }, from: FROM, appBaseUrl: APP, linkSecret: randomBytes(24).toString("hex") },
    backupDir: "/nonexistent",
    auth: { url: supabaseUrl, anonKey },
    // PR 7e-2b: HR's link reads its logo from the local Storage.
    storage: storageConfig,
  });
  relay = startOutboxRelay(worker, { intervalMs: 250 });
});

afterAll(async () => {
  try {
    vi.restoreAllMocks();
    for (const key of writtenKeys) await store.delete(key);
    await relay?.stop();
    await worker?.stop({ graceful: true, timeout: 5_000 });
    if (mailpitIds.length > 0) {
      await fetch(`${mailpitUrl}/api/v1/messages`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ IDs: mailpitIds }),
      });
    }
    await admin.query("DELETE FROM pgboss.job WHERE name IN ('account.reset_link', 'system.dead_letter') AND data->>'tenantId' = $1", [tenantId]);
    const { rows } = await admin.query<{ name: string }>(
      `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND a.attname = 'tenant_id' AND NOT a.attisdropped`,
    );
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    for (const { name } of rows) await admin.query(`DELETE FROM public."${name}" WHERE tenant_id = $1`, [tenantId]);
    await admin.query("DELETE FROM public.tenants WHERE id = $1", [tenantId]);
    await admin.query("COMMIT");
    for (const id of authIds) await authAdmin(`users/${id}`, { method: "DELETE" });
  } finally {
    await admin.end();
  }
});

beforeEach(() => {
  logged.length = 0;
});

describe("HR's one-time link through the worker (D68, PR 6e-2)", () => {
  it("sends HR's branded link even with self-service off; it works once, and the old password and sessions end", async () => {
    const bruno = await account();
    // A session begun with the password before HR asks.
    const before = await signIn(bruno);
    expect(before.status).toBe(200);
    const earlier = await sessionsOf(bruno);
    expect(earlier).toHaveLength(1);

    const { id, requestId } = await requestFor(bruno);
    const row = await until(() => linkRow(id), (r) => !["queued", "sending"].includes(r.status), "the request's close");
    expect(row).toMatchObject({ status: "sent", failure_code: null });

    const messages = await mailTo(bruno.email);
    expect(messages).toHaveLength(1);
    const [m] = messages;
    expect(m!.To.map((r) => r.Address)).toEqual([bruno.email]);
    expect(m!.From.Address).toBe(FROM);
    expect(m!.Subject).toBe("Restablece tu contraseña de Enlace RH");
    expect(m!.Text).toContain("El área de Recursos Humanos de Enlace RH pidió que elijas una contraseña nueva para tu cuenta.");
    expect(m!.Text).toContain("Tu contraseña anterior ya no funciona.");
    // PR 7e-2b (D18): the published light logo's copy, inline under its Content-ID.
    expect(m!.HTML).toMatch(/<img alt="Enlace RH" height="40" src="cid:logo@scaliahr" [^>]*width="240"\/>/);
    expect(m!.Inline.map(({ ContentType, ContentID, Size }) => ({ ContentType, ContentID, Size }))).toEqual([
      { ContentType: "image/png", ContentID: "logo@scaliahr", Size: linkCopy.byteLength },
    ]);
    expect(m!.HTML).not.toContain("cdn.example.test");
    // The published color, lowercase as theme_versions stores it (PR 7e-2b).
    expect(m!.HTML).toContain("background-color:#0f766e");
    const link = LINK.exec(m!.HTML);
    expect(link?.[1]).toBe(slug);
    const token = link![2]!;
    const recovery = await recoveryOf(bruno);
    expect(recovery.recovery_token).toBe(token);

    // The request ends with the instant Auth made the token; from it, the old password and sessions are cut.
    expect(row.token_at?.getTime()).toBe(recovery.recovery_sent_at?.getTime());
    const state = await stateOf(bruno);
    expect(state.reset_link_sent_at?.getTime()).toBe(recovery.recovery_sent_at?.getTime());
    expect(state.recovery_origin).toBeNull();
    expect(state.hr_recovery_pending_until!.getTime()).toBeGreaterThanOrEqual(recovery.recovery_sent_at!.getTime() + 15 * 60_000);
    expect(await sessionsOf(bruno)).toEqual([]);
    const refused = await signIn(bruno);
    expect(refused.ok).toBe(false);
    expect(await refused.text()).toContain("Use the recovery link");

    // The relay's job named the request and the account only; nothing holds the link or the address.
    const job = await worker.getJobById(QUEUES.resetLink, id);
    expect(job?.data).toEqual({ linkId: id, tenantId, userId: bruno.userId });
    expect(await inPgBoss(token)).toEqual({});
    expect(await inPgBoss(bruno.email)).toEqual({});
    // No table of the app holds the token or the link: the request, the audit log, the outbox, the security state.
    expect(await inPublic(token)).toEqual({});
    expect(await inPublic("/auth/confirm")).toEqual({});
    const { rows: rowText } = await admin.query("SELECT x::text AS t FROM public.account_reset_links x WHERE id = $1", [id]);
    expect(rowText[0].t).not.toContain(token);
    expect(rowText[0].t).not.toContain(bruno.email);
    expect(linesOf("reset_link.sent", id)).toEqual([expect.objectContaining({ tenantId, requestId })]);
    expect(logged.filter((line) => line.includes(token) || line.includes(bruno.email) || line.includes("/auth/confirm"))).toEqual([]);

    // The link works once, through the hook's rule 1 (self-service off, HR's window open); the session it began stays.
    const first = await verify(token);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { access_token?: string }).access_token).toBeTruthy();
    expect((await verify(token)).status).toBe(403);
    expect(await sessionsOf(bruno)).toHaveLength(1);
  });

  it("a send to a mail server that is down fails the request and cuts nothing", async () => {
    const elisa = await account();
    expect((await signIn(elisa)).status).toBe(200);
    // Not through the relay: the worker's steps as worker_app, with the real SMTP transport and nothing listening.
    const { id } = await requestFor(elisa, { relayed_at: new Date() });
    const smtp = createSmtpTransport({ host: "127.0.0.1", port: await downPort() });
    try {
      const job = { linkId: id, tenantId, userId: elisa.userId };
      await expect(deliverResetLink(job, workerDeps(smtp), { retryCount: 0, retryLimit: 4 })).resolves.toBe("failed");
    } finally {
      await smtp.close();
    }
    expect(linesOf("reset_link.send_failed", id).map((line) => line.undelivered)).toEqual([true, true, true]);
    expect(await linkRow(id)).toMatchObject({ status: "failed", failure_code: "send_failed" });
    expect((await stateOf(elisa)).reset_link_sent_at).toBeNull();
    expect(await sessionsOf(elisa)).toHaveLength(1);
    expect((await signIn(elisa)).status).toBe(200);
    expect(await mailTo(elisa.email)).toEqual([]);
  });

  it("a send cut after the message closes as 'unknown' at once, and cuts as a sent one does", async () => {
    const iris = await account();
    expect((await signIn(iris)).status).toBe(200);
    const { id } = await requestFor(iris, { relayed_at: new Date() });
    // The real SMTP transport; the server takes the message and drops the connection with no reply: it may have left.
    const server = await cuttingSmtp();
    const smtp = createSmtpTransport({ host: "127.0.0.1", port: (server.address() as net.AddressInfo).port });
    try {
      const job = { linkId: id, tenantId, userId: iris.userId };
      await expect(deliverResetLink(job, workerDeps(smtp), { retryCount: 0, retryLimit: 4 })).resolves.toBe("unknown");
    } finally {
      await smtp.close();
      server.close();
    }
    expect(linesOf("reset_link.send_failed", id).map((line) => line.undelivered)).toEqual([false, false, false]);
    const row = await linkRow(id);
    expect(row).toMatchObject({ status: "unknown", failure_code: null });
    expect((await stateOf(iris)).reset_link_sent_at?.getTime()).toBe(row.token_at?.getTime());
    expect(await sessionsOf(iris)).toEqual([]);
    expect((await signIn(iris)).ok).toBe(false);
    expect(linesOf("reset_link.unknown", id)).toHaveLength(1);
  });

  it("the worker's failure codes are the table's CHECK, less the database's own", async () => {
    const { rows } = await admin.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.account_reset_links'::regclass AND conname = 'account_reset_links_failure_code'",
    );
    const codes = [...rows[0]!.def.matchAll(/'([a-z_]+)'::text/g)].map((match) => match[1]!);
    expect(codes.filter((code) => code !== "expired" && code !== "not_eligible")).toEqual([...RESET_LINK_FAILURES]);
  });

  it("a request read but never confirmed closes as 'unknown' once it outlives the link, and cuts as a sent one does", async () => {
    const leo = await account();
    expect((await signIn(leo)).status).toBe(200);
    const tokenAt = new Date(Date.now() - 16 * 60_000);
    const { id } = await requestFor(leo, {
      status: "sending",
      requested_at: new Date(Date.now() - 17 * 60_000),
      relayed_at: new Date(Date.now() - 17 * 60_000),
      token_at: tokenAt,
    });
    // The relay's next claim sweeps it.
    const row = await until(() => linkRow(id), (r) => r.status !== "sending", "the sweep");
    expect(row).toMatchObject({ status: "unknown", failure_code: null });
    expect((await stateOf(leo)).reset_link_sent_at?.getTime()).toBe(tokenAt.getTime());
    expect(await sessionsOf(leo)).toEqual([]);
    expect((await signIn(leo)).ok).toBe(false);
  });

  it("a queued request that outlived the link fails as expired without asking Auth", async () => {
    const ana = await account();
    const { id } = await requestFor(ana, { requested_at: new Date(Date.now() - 16 * 60_000) });
    const row = await until(() => linkRow(id), (r) => r.status !== "queued", "the sweep");
    expect(row).toMatchObject({ status: "failed", failure_code: "expired" });
    expect((await recoveryOf(ana)).recovery_sent_at).toBeNull();
    expect((await stateOf(ana)).reset_link_sent_at).toBeNull();
  });

  it("account.reset_link retries four times, 60 s apart, inside the link's 15 minutes", async () => {
    // Auth asks 60 s between two links of one address: a retry that waits lands after it, and four of them fit.
    const { rows } = await admin.query(
      "SELECT retry_limit, retry_delay, retry_backoff, expire_seconds, dead_letter FROM pgboss.queue WHERE name = 'account.reset_link'",
    );
    expect(rows).toEqual([{ retry_limit: 4, retry_delay: 60, retry_backoff: false, expire_seconds: 120, dead_letter: "system.dead_letter" }]);
  });
});
