import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { PgBoss } from "pg-boss";
import { createSmtpTransport, type EmailTransport } from "@scaliahr/email";
import { brandingFromDb } from "../../src/email.js";
import {
  formatMoment,
  handleNotificationJob,
  NOTIFICATION_EVENTS,
  type NotificationDeps,
  type PushMessage,
} from "../../src/notifications.js";
import { QUEUES } from "../../src/queues.js";
import { startOutboxRelay, type Relay } from "../../src/relay.js";
import { startWorker } from "../../src/worker.js";

/**
 * D59 (Phase 10, PR 2): the outbox relay and notification.deliver against the
 * local database and Mailpit. Idempotent (one job and one email per row,
 * however often it is relayed or handled), retries until the last attempt and
 * then a safe code, permanent failures closed at once, push through an
 * adapter, the tenant's time zone in the email, no personal data in the logs,
 * the claim's lease and SKIP LOCKED, and worker_app reaching nothing but its
 * own functions and pg-boss.
 */

function localUrl(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing: source scripts/supabase-test-env.sh first.`);
  if (!["127.0.0.1", "localhost"].includes(new URL(value).hostname)) {
    throw new Error(`${name} must point to the local Supabase stack`);
  }
  return value;
}

const workerUrl = localUrl("WORKER_TEST_DB_URL");
const adminUrl = localUrl("SUPABASE_TEST_DB_URL");
const mailpitUrl = localUrl("MAILPIT_URL");
const smtpPort = Number(process.env.MAILPIT_SMTP_PORT);
if (!Number.isInteger(smtpPort)) throw new Error("MAILPIT_SMTP_PORT is missing: source scripts/supabase-test-env.sh first.");

const APP = "http://localhost:3000";
const admin = new pg.Client({ connectionString: adminUrl });
const workerDb = new pg.Client({ connectionString: workerUrl });
const tenantId = randomUUID();
const slug = `it-${tenantId.slice(0, 8)}`;
const suspendedId = randomUUID();
const recipient = { id: randomUUID(), email: `it-${randomUUID()}@example.test` };
const inactive = { id: randomUUID(), email: `it-${randomUUID()}@example.test` };
// The test push adapter fails for this recipient, as a provider that is down.
const pushFails = { id: randomUUID(), email: `it-${randomUUID()}@example.test` };
const pushed: PushMessage[] = [];
const mailpitIds: string[] = [];
const logs: string[] = [];
let worker: PgBoss;
let relay: Relay;
let deps: NotificationDeps;

async function messagesTo(address: string): Promise<{ ID: string; Subject: string }[]> {
  const res = await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
  if (!res.ok) throw new Error(`Mailpit search failed: ${res.status}`);
  return ((await res.json()) as { messages: { ID: string; Subject: string }[] }).messages;
}

async function addRow(options: { channel?: "email" | "push"; recipientId?: string; tenant?: string; createdAt?: string } = {}): Promise<string> {
  const { rows } = await admin.query<{ id: string }>(
    `INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, created_at)
     VALUES ($1, $2, $3, 'workflow.assigned', coalesce($4::timestamptz, now())) RETURNING id`,
    [options.tenant ?? tenantId, options.recipientId ?? recipient.id, options.channel ?? "email", options.createdAt ?? null],
  );
  return rows[0].id;
}

async function row(id: string): Promise<{ status: string; error_code: string | null; processed: boolean; relayed: boolean }> {
  const { rows } = await admin.query(
    "SELECT status::text, error_code, processed_at IS NOT NULL AS processed, relayed_at IS NOT NULL AS relayed FROM public.notification_outbox WHERE id = $1",
    [id],
  );
  return rows[0];
}

async function finalState(id: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const job = await worker.getJobById(QUEUES.notification, id);
    if (job && ["completed", "failed"].includes(job.state)) return job.state;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`notification job ${id} did not finish`);
}

function failingTransport(): EmailTransport {
  return {
    // A real SMTP error quotes the recipient; it must never reach the logs or the job.
    send: async () => {
      throw new Error(`550 mailbox unavailable: ${recipient.email}`);
    },
    close: async () => {},
  };
}

beforeAll(async () => {
  await admin.connect();
  await workerDb.connect();
  await admin.query(
    "INSERT INTO public.tenants (id, name, slug, suspended_at) VALUES ($1, 'Outbox', $2, NULL), ($3, 'Outbox Suspended', $4, now())",
    [tenantId, slug, suspendedId, `it-${suspendedId.slice(0, 8)}`],
  );
  await admin.query(
    `INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES
       ($1, 'platform.timezone', '"America/Tijuana"'), ($1, 'platform.locale', '"es"')`,
    [tenantId],
  );
  await admin.query(
    `INSERT INTO public.users (id, tenant_id, email, first_name, last_name, status) VALUES
       ($1, $3, $4, 'Rita', 'Receptora', 'ACTIVE'), ($2, $3, $5, 'Iván', 'Inactivo', 'INACTIVE'),
       ($6, $7, $8, 'Sara', 'Suspendida', 'ACTIVE'), ($9, $3, $10, 'Pía', 'Push', 'ACTIVE')`,
    [recipient.id, inactive.id, tenantId, recipient.email, inactive.email, randomUUID(), suspendedId, `it-${randomUUID()}@example.test`, pushFails.id, pushFails.email],
  );

  const original = { log: console.log, error: console.error };
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.join(" "));
    original.log(...args);
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logs.push(args.join(" "));
    original.error(...args);
  });

  const config = {
    databaseUrl: workerUrl,
    email: { smtp: { host: "127.0.0.1", port: smtpPort }, from: "no-reply@scaliahr.localhost", appBaseUrl: APP },
    backupDir: "/nonexistent",
  };
  const push = {
    send: async (message: PushMessage) => {
      if (message.recipientUserId === pushFails.id) throw new Error("push provider unavailable");
      pushed.push(message);
    },
  };
  worker = await startWorker(config, undefined, push);
  relay = startOutboxRelay(worker, { intervalMs: 3_600_000 });
  deps = {
    db: worker.getDb(),
    branding: brandingFromDb(worker),
    transport: createSmtpTransport(config.email.smtp),
    push,
    from: config.email.from,
    appBaseUrl: APP,
  };
});

afterAll(async () => {
  try {
    await relay?.stop();
    await worker?.stop({ graceful: true, timeout: 5_000 });
    await deps?.transport.close();
    vi.restoreAllMocks();
    if (mailpitIds.length > 0) {
      await fetch(`${mailpitUrl}/api/v1/messages`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ IDs: mailpitIds }),
      });
    }
  } finally {
    try {
      await admin.query("DELETE FROM public.notification_outbox WHERE tenant_id = ANY($1)", [[tenantId, suspendedId]]);
      await admin.query("DELETE FROM public.users WHERE tenant_id = ANY($1)", [[tenantId, suspendedId]]);
      await admin.query("DELETE FROM public.system_configurations WHERE tenant_id = $1", [tenantId]);
      await admin.query("DELETE FROM public.tenants WHERE id = ANY($1)", [[tenantId, suspendedId]]);
    } finally {
      await Promise.all([admin.end(), workerDb.end()]);
    }
  }
});

async function relayedAt(id: string): Promise<Date | null> {
  const { rows } = await admin.query<{ relayed_at: Date | null }>("SELECT relayed_at FROM public.notification_outbox WHERE id = $1", [id]);
  return rows[0].relayed_at;
}

describe("outbox relay and notification.deliver (D59)", () => {
  it("relays a pending row once and delivers one email, in the tenant's zone and on its subdomain", async () => {
    const id = await addRow();
    // Earlier runs and other suites may have pending rows: only this one is followed.
    expect(await relay.tick()).toBeGreaterThanOrEqual(1);
    const first = await relayedAt(id);
    expect(first).not.toBeNull();
    // A second send with the same id is no new job.
    expect(await worker.send(QUEUES.notification, { outboxId: id }, { id })).toBeNull();
    expect(await finalState(id)).toBe("completed");
    // Within the lease (and once sent) the row is not claimed again.
    await relay.tick();
    expect(await relayedAt(id)).toEqual(first);

    expect(await row(id)).toEqual({ status: "sent", error_code: null, processed: true, relayed: true });
    const found = await messagesTo(recipient.email);
    mailpitIds.push(...found.map((m) => m.ID));
    expect(found).toHaveLength(1);
    expect(found[0].Subject).toBe("Tienes una solicitud por aprobar");
    const message = (await (await fetch(`${mailpitUrl}/api/v1/message/${found[0].ID}`)).json()) as { Text: string; HTML: string };
    const { rows } = await admin.query<{ created_at: Date }>("SELECT created_at FROM public.notification_outbox WHERE id = $1", [id]);
    expect(message.Text).toContain(formatMoment(rows[0].created_at, "America/Tijuana", "es"));
    expect(message.HTML).toContain(`http://${slug}.localhost:3000/inbox`);
  });

  it("never sends a row twice: a later job for it is skipped", async () => {
    const before = (await messagesTo(recipient.email)).length;
    const id = await addRow();
    expect(await handleNotificationJob({ id, data: { outboxId: id }, retryCount: 0, retryLimit: 5 }, deps, QUEUES.notification)).toBe("sent");
    expect(await handleNotificationJob({ id, data: { outboxId: id }, retryCount: 0, retryLimit: 5 }, deps, QUEUES.notification)).toBe("skipped");
    const found = await messagesTo(recipient.email);
    mailpitIds.push(...found.map((m) => m.ID));
    expect(found).toHaveLength(before + 1);
  });

  it("retries a failure until the last attempt, then closes the row with a safe code", async () => {
    const id = await addRow();
    const failing = { ...deps, transport: failingTransport() };
    const job = (retryCount: number) => ({ id, data: { outboxId: id }, retryCount, retryLimit: 5 });
    await expect(handleNotificationJob(job(0), failing, QUEUES.notification)).rejects.toThrow(/^smtp\.error$/);
    expect(await row(id)).toMatchObject({ status: "pending", error_code: null });
    await expect(handleNotificationJob(job(4), failing, QUEUES.notification)).rejects.toThrow(/^smtp\.error$/);
    expect(await row(id)).toMatchObject({ status: "pending" });
    await expect(handleNotificationJob(job(5), failing, QUEUES.notification)).rejects.toThrow(/^smtp\.error$/);
    expect(await row(id)).toEqual({ status: "failed", error_code: "smtp.error", processed: true, relayed: false });
    // Closed: the queue's next attempt, if any, sends nothing.
    expect(await handleNotificationJob(job(5), deps, QUEUES.notification)).toBe("skipped");
  });

  it("retries through the real queue with pg-boss's attempt count, then closes the row", async () => {
    const id = await addRow({ channel: "push", recipientId: pushFails.id });
    // The job's own options shorten the queue's retries: two attempts, one second apart.
    expect(await worker.send(QUEUES.notification, { outboxId: id }, { id, retryLimit: 1, retryDelay: 1, retryBackoff: false })).toBe(id);
    expect(await finalState(id)).toBe("failed");
    expect((await worker.getJobById(QUEUES.notification, id))?.retryCount).toBe(1);
    expect(await row(id)).toEqual({ status: "failed", error_code: "push.error", processed: true, relayed: false });
  });

  it("closes permanent failures at once: an inactive recipient, a suspended tenant", async () => {
    const toInactive = await addRow({ recipientId: inactive.id });
    expect(await handleNotificationJob({ id: toInactive, data: { outboxId: toInactive }, retryCount: 0, retryLimit: 5 }, deps, QUEUES.notification))
      .toBe("failed:recipient.inactive");
    expect(await row(toInactive)).toMatchObject({ status: "failed", error_code: "recipient.inactive" });
    const { rows } = await admin.query<{ id: string }>("SELECT id FROM public.users WHERE tenant_id = $1", [suspendedId]);
    const toSuspended = await addRow({ tenant: suspendedId, recipientId: rows[0].id });
    expect(await handleNotificationJob({ id: toSuspended, data: { outboxId: toSuspended }, retryCount: 0, retryLimit: 5 }, deps, QUEUES.notification))
      .toBe("failed:tenant.suspended");
    expect(await messagesTo(inactive.email)).toEqual([]);
  });

  it("delivers push through the adapter, with ids and a link only", async () => {
    const id = await addRow({ channel: "push" });
    expect(await handleNotificationJob({ id, data: { outboxId: id }, retryCount: 0, retryLimit: 5 }, deps, QUEUES.notification)).toBe("sent");
    expect(pushed.at(-1)).toEqual({
      tenantId,
      recipientUserId: recipient.id,
      eventType: "workflow.assigned",
      title: "Tienes una solicitud por aprobar",
      url: `http://${slug}.localhost:3000/inbox`,
    });
  });

  it("leases a claimed row for 15 minutes; concurrent claims never share a row", async () => {
    const one = await addRow();
    const two = await addRow();
    const other = new pg.Client({ connectionString: workerUrl });
    await other.connect();
    try {
      // A claim in an open transaction holds its rows; a concurrent claim skips them.
      await workerDb.query("BEGIN");
      let held: string[];
      try {
        held = (await workerDb.query<{ id: string }>("SELECT id FROM public.notification_outbox_claim(500) WHERE NOT expired")).rows.map((r) => r.id);
        expect(held).toEqual(expect.arrayContaining([one, two]));
        const meanwhile = (await other.query<{ id: string }>("SELECT id FROM public.notification_outbox_claim(500) WHERE NOT expired")).rows.map((r) => r.id);
        expect(meanwhile.filter((id) => held.includes(id))).toEqual([]);
      } finally {
        // Rolled back, the claim is undone.
        await workerDb.query("ROLLBACK");
      }
      const claimed = (await other.query<{ id: string }>("SELECT id FROM public.notification_outbox_claim(500) WHERE NOT expired")).rows.map((r) => r.id);
      expect(claimed).toEqual(expect.arrayContaining([one, two]));
      // Leased: not claimed again...
      const again = (await other.query<{ id: string }>("SELECT id FROM public.notification_outbox_claim(500) WHERE NOT expired")).rows.map((r) => r.id);
      expect(again).not.toContain(one);
      // ...until the lease runs out.
      await admin.query("UPDATE public.notification_outbox SET relayed_at = now() - interval '16 minutes' WHERE id = $1", [one]);
      const later = (await other.query<{ id: string }>("SELECT id FROM public.notification_outbox_claim(500) WHERE NOT expired")).rows.map((r) => r.id);
      expect(later).toContain(one);
      expect(later).not.toContain(two);
    } finally {
      await other.end();
      await admin.query("UPDATE public.notification_outbox SET status = 'failed', processed_at = now(), error_code = 'db.error' WHERE id = ANY($1)", [[one, two]]);
    }
  });

  it("closes a pending row older than a day as expired instead of sending it", async () => {
    const id = await addRow({ createdAt: new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString() });
    await relay.tick();
    expect(await row(id)).toEqual({ status: "failed", error_code: "outbox.expired", processed: true, relayed: false });
  });

  it("marks only pending rows, and only as sent or failed", async () => {
    const id = await addRow();
    await expect(workerDb.query("SELECT public.notification_outbox_mark($1, 'pending', NULL)", [id])).rejects.toMatchObject({ code: "22023" });
    expect((await workerDb.query("SELECT public.notification_outbox_mark($1, 'failed', 'smtp.error') AS m", [id])).rows).toEqual([{ m: true }]);
    expect((await workerDb.query("SELECT public.notification_outbox_mark($1, 'sent', NULL) AS m", [id])).rows).toEqual([{ m: false }]);
    expect(await row(id)).toMatchObject({ status: "failed", error_code: "smtp.error" });
  });

  it("writes no address or name to the logs", () => {
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      // The SMTP reply quotes the address: it is never logged, not even masked.
      for (const secret of [recipient.email, inactive.email, "Rita", "Receptora", "mailbox unavailable"]) {
        expect(line, line).not.toContain(secret);
      }
    }
  });

  it("knows every event type the database accepts", async () => {
    const { rows } = await admin.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'notification_outbox_event_type_known'",
    );
    const accepted = [...rows[0].def.matchAll(/'(workflow\.[a-z_]+)'/g)].map((m) => m[1]).sort();
    expect(accepted).toEqual([...NOTIFICATION_EVENTS].sort());
  });

  it("gives worker_app nothing outside pg-boss but what PUBLIC reads and its own functions", async () => {
    const tables = await admin.query<{ name: string }>(
      `SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pgboss')
         AND (has_table_privilege('worker_app', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
              OR has_any_column_privilege('worker_app', c.oid, 'SELECT, INSERT, UPDATE, REFERENCES'))
       ORDER BY 1`,
    );
    // Table or column grants, its own or PUBLIC's: only Supabase's two statistics views.
    expect(tables.rows.map((r) => r.name)).toEqual(["extensions.pg_stat_statements", "extensions.pg_stat_statements_info"]);
    const sequences = await admin.query(
      `SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'S' AND n.nspname <> 'pgboss'
         AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege('worker_app', c.oid, 'USAGE, SELECT, UPDATE') ELSE false END`,
    );
    expect(sequences.rows).toEqual([]);
    const functions = await admin.query<{ name: string }>(
      `SELECT n.nspname || '.' || p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pgboss')
         AND has_function_privilege('worker_app', p.oid, 'EXECUTE')
         AND NOT EXISTS (
           SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
           WHERE x.grantee = 0 AND x.privilege_type = 'EXECUTE')
       ORDER BY 1`,
    );
    // D23's backup functions, D20's branding and D59's three; nothing in any other schema.
    expect(functions.rows.map((r) => r.name)).toEqual([
      "public.backup_schema_version",
      "public.email_branding",
      "public.notification_delivery",
      "public.notification_outbox_claim",
      "public.notification_outbox_mark",
      "public.tenant_backup_tables",
      "public.tenant_export_rows",
    ]);
    const creates = await admin.query("SELECT nspname FROM pg_namespace WHERE has_schema_privilege('worker_app', oid, 'CREATE')");
    expect(creates.rows).toEqual([]);
    const role = await admin.query(
      `SELECT r.rolsuper, r.rolbypassrls, r.rolinherit,
              (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
       FROM pg_roles r WHERE r.rolname = 'worker_app'`,
    );
    expect(role.rows).toEqual([{ rolsuper: false, rolbypassrls: false, rolinherit: false, memberships: 0 }]);
  });

  it("gives worker_app its three functions and nothing else", async () => {
    for (const sql of [
      "SELECT 1 FROM public.notification_outbox LIMIT 1",
      "SELECT 1 FROM public.users LIMIT 1",
      "SELECT 1 FROM public.workflow_requests LIMIT 1",
      "SELECT 1 FROM public.workflow_request_assignees LIMIT 1",
      "SELECT public.tenant_time_zone(gen_random_uuid())",
      "SELECT public.workflow_approve(gen_random_uuid(), NULL)",
      "UPDATE public.notification_outbox SET status = 'sent'",
    ]) {
      await expect(workerDb.query(sql), sql).rejects.toMatchObject({ code: "42501" });
    }
  });
});
