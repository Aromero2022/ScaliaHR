// D68 (Phase 11 PR 6d-2, decision 16 as amended; D20): «Olvidé mi contraseña»
// end to end, against the local stack: the web's producer queues a
// password_reset_request that names the account only, the worker asks Auth
// for the link through its public /recover (the Send Email Hook accepts under
// the worker's marker and sends nothing), reads the token once and sends the
// tenant-branded email through the SMTP adapter to Mailpit. What this file
// proves beyond the unit tests and the web's integration file: the email goes
// to the account's own address with the tenant's brand and a link that Auth
// accepts once; no live link stays in pg-boss (every table of its schema) or in
// the worker's log lines; a stale request, a repeat within 60 s and an account
// whose tenant turned self-service off send nothing; a retry after a failed
// send waits for the account's 60 s, then sends a new link that works; and the
// real queue gives the handler its attempt count, with the retries the wait
// assumes.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { PgBoss } from "pg-boss";
import { createSmtpTransport, type PasswordResetRequestJob } from "@scaliahr/email";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
import { createEmailQueue } from "../../../web/src/lib/email/index.js";
import { brandingFromDb } from "../../src/email.js";
import { deliverPasswordReset, type PasswordResetDeps } from "../../src/password-reset.js";
import { QUEUES } from "../../src/queues.js";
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
const enqueuerUrl = localUrl("EMAIL_ENQUEUER_TEST_DB_URL");
const adminUrl = localUrl("SUPABASE_TEST_DB_URL");
const mailpitUrl = localUrl("MAILPIT_URL");
const supabaseUrl = localUrl("SUPABASE_URL");
const anonKey = required("SUPABASE_ANON_KEY");
// Test setup only, as the web's TestWorld does: the Auth admin API makes and removes the accounts. The worker
// itself gets the anon key and nothing else.
const serviceKey = required("SUPABASE_SERVICE_ROLE_KEY");
const smtpPort = Number(process.env.MAILPIT_SMTP_PORT);
localUrl("STORAGE_S3_URL");
// PR 7e-2b (D18): the reset email reads the published light logo's copy from the local Storage.
const storageConfig = storageConfigFromEnv(process.env);
const store = createObjectStore(storageConfig);
const writtenKeys: string[] = [];
/** The open tenant's email copy: 160 × 40, drawn at its own size. */
const resetCopy = png(160, 40, [124, 58, 237, 255]);
if (!Number.isInteger(smtpPort)) throw new Error("MAILPIT_SMTP_PORT is missing: source scripts/supabase-test-env.sh first.");

const APP = "http://localhost:3000";
const FROM = "no-reply@scaliahr.localhost";
const LINK = /http:\/\/(it-[0-9a-f]{8})\.localhost:3000\/auth\/confirm#([0-9a-f]{56})/;

const admin = new pg.Client({ connectionString: adminUrl });
const queue = createEmailQueue(enqueuerUrl);
const tenants = { open: randomUUID(), closed: randomUUID() };
const slug = (id: string) => `it-${id.slice(0, 8)}`;
const authIds: string[] = [];
const mailpitIds: string[] = [];
/** Every line the worker logged while this file ran (log() writes JSON lines to console.log and console.error, D27). */
const logged: string[] = [];
let worker: PgBoss;

interface Account {
  authId: string;
  userId: string;
  email: string;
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

/** An active employee of `tenantId`, with an Auth account of their own. */
async function account(tenantId: string): Promise<Account> {
  const email = `it-${randomUUID()}@example.test`;
  const res = await authAdmin("users", {
    method: "POST",
    body: JSON.stringify({ email, password: `It-${randomUUID()}`, email_confirm: true }),
  });
  if (!res.ok) throw new Error(`creating the Auth user failed: ${res.status}`);
  const authId = ((await res.json()) as { id: string }).id;
  authIds.push(authId);
  const userId = randomUUID();
  await admin.query(
    `INSERT INTO public.users (id, tenant_id, auth_uid, email, first_name, last_name, status)
     VALUES ($1, $2, $3, $4, 'Reset', 'Integration', 'ACTIVE')`,
    [userId, tenantId, authId, email],
  );
  await admin.query(
    "INSERT INTO public.user_tenant_memberships (user_id, tenant_id, app_role, is_active) VALUES ($1, $2, 'employee', true)",
    [authId, tenantId],
  );
  return { authId, userId, email };
}

/** Queues a request through the web's producer, as requestPasswordReset does, and waits for the worker. */
async function request(who: Account, tenantId: string, requestedAt = new Date()): Promise<{ id: string; requestId: string }> {
  const requestId = `req-${randomUUID()}`;
  const id = await queue.enqueue({
    template: "password_reset_request",
    tenantId,
    userId: who.userId,
    requestId,
    requestedAt: requestedAt.toISOString(),
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const job = await worker.getJobById(QUEUES.email, id);
    if (job && ["completed", "failed"].includes(job.state)) {
      expect(job.state).toBe("completed");
      return { id, requestId };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`email job ${id} did not finish`);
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

/** Rows of every table in pg-boss's schema whose text holds `needle`, by table (a partitioned table with its partitions). */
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

function linesOf(event: string, requestId: string): Record<string, unknown>[] {
  return logged
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === event && line.requestId === requestId);
}

/** Auth's public verify of a recovery token_hash, as the app's /auth/confirm calls it. */
function verify(tokenHash: string): Promise<Response> {
  return fetch(`${supabaseUrl}/auth/v1/verify`, {
    method: "POST",
    headers: { apikey: anonKey, "content-type": "application/json" },
    body: JSON.stringify({ type: "recovery", token_hash: tokenHash }),
  });
}

beforeAll(async () => {
  await admin.connect();
  await admin.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Reset Abierto', $3), ($2, 'Reset Cerrado', $4)", [
    tenants.open,
    tenants.closed,
    slug(tenants.open),
    slug(tenants.closed),
  ]);
  await admin.query(
    `INSERT INTO public.tenant_login_policies (tenant_id, self_service_reset_enabled) VALUES ($1, true), ($2, false)`,
    [tenants.open, tenants.closed],
  );
  await admin.query(`INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES ($1, 'platform.locale', '"es"')`, [
    tenants.open,
  ]);
  // PR 7e-2b: the brand is the published theme (company.branding is retired).
  await publishTheme(admin, store, writtenKeys, tenants.open, { primary: "#7c3aed", light: { copy: { png: resetCopy, width: 160, height: 40 } } });
  for (const method of ["log", "error"] as const) {
    const original = console[method].bind(console);
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
      original(...args);
    });
  }
  worker = await startWorker({
    databaseUrl: workerUrl,
    email: { smtp: { host: "127.0.0.1", port: smtpPort }, from: FROM, appBaseUrl: APP, linkSecret: "test-link-secret-0000000000000000000000000000000" },
    backupDir: "/nonexistent",
    auth: { url: supabaseUrl, anonKey },
    // PR 7e-2b: the reset email reads its logo from the local Storage.
    storage: storageConfig,
  });
});

afterAll(async () => {
  try {
    vi.restoreAllMocks();
    for (const key of writtenKeys) await store.delete(key);
    await queue.stop();
    await worker?.stop({ graceful: true, timeout: 5_000 });
    if (mailpitIds.length > 0) {
      await fetch(`${mailpitUrl}/api/v1/messages`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ IDs: mailpitIds }),
      });
    }
    const ids = Object.values(tenants);
    // A job that failed its last attempt leaves a copy on the dead-letter queue.
    await admin.query("DELETE FROM pgboss.job WHERE name IN ('email.send', 'system.dead_letter') AND data->>'tenantId' = ANY($1::text[])", [ids]);
    const { rows } = await admin.query<{ name: string }>(
      `SELECT c.relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND a.attname = 'tenant_id' AND NOT a.attisdropped`,
    );
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    for (const { name } of rows) await admin.query(`DELETE FROM public."${name}" WHERE tenant_id = ANY($1::uuid[])`, [ids]);
    await admin.query("DELETE FROM public.tenants WHERE id = ANY($1::uuid[])", [ids]);
    await admin.query("COMMIT");
    for (const id of authIds) await authAdmin(`users/${id}`, { method: "DELETE" });
  } finally {
    await admin.end();
  }
});

beforeEach(() => {
  logged.length = 0;
});

describe("«Olvidé mi contraseña» through the worker (D68, PR 6d-2)", () => {
  it("sends the tenant-branded link to the account's own address; Auth accepts it once", async () => {
    const ana = await account(tenants.open);
    const { id, requestId } = await request(ana, tenants.open);

    const messages = await mailTo(ana.email);
    expect(messages).toHaveLength(1);
    const [m] = messages;
    expect(m!.To.map((r) => r.Address)).toEqual([ana.email]);
    expect(m!.From.Address).toBe(FROM);
    expect(m!.Subject).toBe("Restablece tu contraseña de Reset Abierto");
    // PR 7e-2b (D18): the published light logo's copy, inline under its Content-ID.
    expect(m!.HTML).toContain('src="cid:logo@scaliahr"');
    expect(m!.HTML).toMatch(/<img alt="Reset Abierto" height="40" src="cid:logo@scaliahr" [^>]*width="160"\/>/);
    expect(m!.Inline.map(({ ContentType, ContentID, Size }) => ({ ContentType, ContentID, Size }))).toEqual([
      { ContentType: "image/png", ContentID: "logo@scaliahr", Size: resetCopy.byteLength },
    ]);
    expect(m!.HTML).not.toContain("cdn.example.test");
    // The published color, lowercase as theme_versions stores it (PR 7e-2b).
    expect(m!.HTML).toContain("background-color:#7c3aed");
    expect(m!.Text).toContain("El enlace vence en 15 minutos.");
    const link = LINK.exec(m!.HTML);
    expect(link?.[1]).toBe(slug(tenants.open));
    const token = link![2]!;
    expect(m!.Text).toContain(link![0]);
    // The emailed token is the one Auth issued for this account, not one for what was typed.
    expect((await recoveryOf(ana)).recovery_token).toBe(token);

    // The job named the account only; its row and output hold neither the link nor the address.
    const job = await worker.getJobById(QUEUES.email, id);
    expect(Object.keys(job!.data as object).sort()).toEqual(["requestId", "requestedAt", "template", "tenantId", "userId"]);
    expect(await inPgBoss(requestId)).toEqual({ job: 1 }); // the scan sees the job's row
    expect(await inPgBoss(token)).toEqual({});
    expect(await inPgBoss(ana.email)).toEqual({});
    // The worker logged the outcome by request id, and no line holds the link or the address.
    expect(linesOf("password_reset.sent", requestId)).toEqual([expect.objectContaining({ tenantId: tenants.open, attempts: 1 })]);
    expect(logged.filter((line) => line.includes(token) || line.includes(ana.email))).toEqual([]);

    // The link works once: Auth opens a session for it, then refuses it.
    const first = await verify(token);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { access_token?: string }).access_token).toBeTruthy();
    expect((await verify(token)).status).toBe(403);
  });

  it("drops a request that waited more than 5 minutes: no link is made", async () => {
    const ana = await account(tenants.open);
    const { requestId } = await request(ana, tenants.open, new Date(Date.now() - 6 * 60_000));
    expect(linesOf("password_reset.dropped", requestId)).toEqual([expect.objectContaining({ reason: "stale" })]);
    expect((await recoveryOf(ana)).recovery_sent_at).toBeNull();
    expect(await mailTo(ana.email)).toEqual([]);
  });

  it("sends one link for two requests within 60 s", async () => {
    const ana = await account(tenants.open);
    await request(ana, tenants.open);
    const again = await request(ana, tenants.open);
    expect(linesOf("password_reset.dropped", again.requestId)).toEqual([
      expect.objectContaining({ level: "info", reason: "recent", retry: 0 }),
    ]);
    expect(await mailTo(ana.email)).toHaveLength(1);
  });

  it("a retry after a failed send waits for the account's 60 s, then sends a new link that works", async () => {
    // The worker's own steps as worker_app, with pg-boss's retries played by hand: an SMTP that refuses three
    // times (attempt 0), the retry pg-boss runs 30 to 60 s later (attempt 1), and the next one after the window.
    const ana = await account(tenants.open);
    const job: PasswordResetRequestJob = {
      template: "password_reset_request",
      tenantId: tenants.open,
      userId: ana.userId,
      requestId: `req-${randomUUID()}`,
      requestedAt: new Date().toISOString(),
    };
    const smtp = createSmtpTransport({ host: "127.0.0.1", port: smtpPort });
    const deps: PasswordResetDeps = {
      sql: (sql, params) => worker.getDb().executeSql(sql, params),
      auth: { url: supabaseUrl, anonKey },
      branding: brandingFromDb(worker, createObjectStore(storageConfig, { retries: 0 })),
      transport: smtp,
      from: FROM,
      appBaseUrl: APP,
      sleep: async () => {},
    };
    try {
      const refusing = { ...smtp, send: async () => Promise.reject(new Error("421 try again later")) };
      await expect(deliverPasswordReset(job, { ...deps, transport: refusing }, 0)).rejects.toThrow("password reset failed at send");
      const undelivered = (await recoveryOf(ana)).recovery_token;
      expect(undelivered).toMatch(/^[0-9a-f]{56}$/);

      // Within the window: the retry fails again (pg-boss tries later) instead of completing as dropped.
      await expect(deliverPasswordReset(job, deps, 1)).rejects.toThrow("password reset failed at wait");
      expect(linesOf("password_reset.failed", job.requestId).map((line) => [line.level, line.stage, line.retry])).toEqual([
        ["error", "send", 0],
        ["warn", "wait", 1],
      ]);
      expect(await mailTo(ana.email)).toEqual([]);

      // The window has passed (Auth's stamp moved back, as the clock would): a new link, sent and working.
      await admin.query("UPDATE auth.users SET recovery_sent_at = recovery_sent_at - interval '61 seconds' WHERE id = $1", [ana.authId]);
      await expect(deliverPasswordReset(job, deps, 2)).resolves.toBe("sent");
      const messages = await mailTo(ana.email);
      expect(messages).toHaveLength(1);
      const token = LINK.exec(messages[0]!.HTML)![2]!;
      expect(token).not.toBe(undelivered);
      expect((await recoveryOf(ana)).recovery_token).toBe(token);
      expect((await verify(undelivered)).status).toBe(403);
      expect((await verify(token)).status).toBe(200);
      expect(logged.filter((line) => line.includes(token) || line.includes(undelivered) || line.includes(ana.email))).toEqual([]);
    } finally {
      await smtp.close();
    }
  });

  it("email.send retries five times from 30 s with backoff, as the «wait» above assumes", async () => {
    // A retry that waits must land after the account's 60 s: the first comes 30 to 60 s after a failure and the
    // second 60 to 120 s after that, both within RESET_REQUEST_MAX_AGE_MS. Shorter delays would spend every retry
    // inside the window and the person would get no link.
    const { rows } = await admin.query("SELECT retry_limit, retry_delay, retry_backoff, dead_letter FROM pgboss.queue WHERE name = 'email.send'");
    expect(rows).toEqual([{ retry_limit: 5, retry_delay: 30, retry_backoff: true, dead_letter: "system.dead_letter" }]);
  });

  it("pg-boss gives the handler its attempt count: a retry within the window fails «wait», it does not complete as dropped", async () => {
    // Through the real queue and handler. Attempt 0 fails at prepare (worker_app may not run it for that moment);
    // by attempt 1 the account has a fresh link, so it must fail at "wait". Without pg-boss's count, attempt 1 would
    // look like a first one and complete as a «recent» drop.
    const bea = await account(tenants.open);
    const requestId = `req-${randomUUID()}`;
    const data: PasswordResetRequestJob = {
      template: "password_reset_request",
      tenantId: tenants.open,
      userId: bea.userId,
      requestId,
      requestedAt: new Date().toISOString(),
    };
    const prepare = "public.password_reset_prepare(uuid, uuid)";
    const failed = () => linesOf("password_reset.failed", requestId).map((line) => [line.level, line.stage, line.retry]);
    const poll = async <T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const value = await read();
        if (done(value)) return value;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`job for ${requestId} did not get there`);
    };
    await admin.query(`REVOKE EXECUTE ON FUNCTION ${prepare} FROM worker_app`);
    let granted = false;
    try {
      // The job's own options shorten the queue's retries: two attempts, four seconds apart.
      const id = await worker.send(QUEUES.email, data, { retryLimit: 1, retryDelay: 4, retryBackoff: false });
      expect(id).toEqual(expect.any(String));
      await poll(failed, (lines) => lines.length > 0);
      await admin.query("UPDATE auth.users SET recovery_sent_at = now() WHERE id = $1", [bea.authId]);
      await admin.query(`GRANT EXECUTE ON FUNCTION ${prepare} TO worker_app`);
      granted = true;
      const job = await poll(() => worker.getJobById(QUEUES.email, id!), (found) => !!found && ["completed", "failed"].includes(found.state));
      expect(job).toMatchObject({ state: "failed", retryCount: 1 });
      expect(failed()).toEqual([
        ["error", "prepare", 0],
        ["warn", "wait", 1],
      ]);
      expect(linesOf("password_reset.dropped", requestId)).toEqual([]);
      expect(await mailTo(bea.email)).toEqual([]);
    } finally {
      if (!granted) await admin.query(`GRANT EXECUTE ON FUNCTION ${prepare} TO worker_app`);
    }
  });

  it("sends nothing to an account whose tenant turned self-service off", async () => {
    const leo = await account(tenants.closed);
    const { requestId } = await request(leo, tenants.closed);
    expect(linesOf("password_reset.dropped", requestId)).toEqual([expect.objectContaining({ reason: "not_prepared" })]);
    expect((await recoveryOf(leo)).recovery_sent_at).toBeNull();
    expect(await mailTo(leo.email)).toEqual([]);
  });
});
