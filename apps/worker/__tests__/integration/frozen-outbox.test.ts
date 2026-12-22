import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { PgBoss } from "pg-boss";
import { createSmtpTransport } from "@scaliahr/email";
import { createObjectStore } from "@scaliahr/storage";
import { brandingFromDb } from "../../src/email.js";
import { handleNotificationJob, type NotificationDeps } from "../../src/notifications.js";
import { QUEUES } from "../../src/queues.js";
import { startOutboxRelay, type Relay } from "../../src/relay.js";
import { startWorker } from "../../src/worker.js";

/**
 * D64 (Phase 11, PR 3c) and D61: the notice of a request whose module is off
 * waits, frozen, against the local database and Mailpit. The claim neither
 * relays nor expires it, even days old; a job already in the queue ends
 * without sending, without a retry and without closing the row, which it
 * releases; once the module is on again the row is relayed under a new job id
 * and sent once. The object type belongs to tih only in this test
 * (workflow_object_type_modules starts empty); since D66's PR 5f it is also in
 * the closed list (workflow_object_types), which that mapping's FK requires.
 */

function localUrl(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing: source scripts/supabase-test-env.sh first.`);
  if (!["127.0.0.1", "localhost"].includes(new URL(value).hostname)) throw new Error(`${name} must point to the local Supabase stack`);
  return value;
}

const workerUrl = localUrl("WORKER_TEST_DB_URL");
const adminUrl = localUrl("SUPABASE_TEST_DB_URL");
const mailpitUrl = localUrl("MAILPIT_URL");
const smtpPort = Number(process.env.MAILPIT_SMTP_PORT);
if (!Number.isInteger(smtpPort)) throw new Error("MAILPIT_SMTP_PORT is missing: source scripts/supabase-test-env.sh first.");

const admin = new pg.Client({ connectionString: adminUrl });
const tenantId = randomUUID();
const recipient = { id: randomUUID(), email: `it-${randomUUID()}@example.test` };
const objectType = `it-frozen-${tenantId.slice(0, 8)}`;
const requestId = randomUUID();
let worker: PgBoss;
let relay: Relay;
let deps: NotificationDeps;

async function messagesTo(address: string): Promise<{ ID: string }[]> {
  const res = await fetch(`${mailpitUrl}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`);
  if (!res.ok) throw new Error(`Mailpit search failed: ${res.status}`);
  return ((await res.json()) as { messages: { ID: string }[] }).messages;
}

async function setTih(enabled: boolean): Promise<void> {
  const { rowCount } = await admin.query("UPDATE public.tenant_modules SET enabled = $2 WHERE tenant_id = $1 AND module = 'tih'", [tenantId, enabled]);
  if (rowCount !== 1) throw new Error(`tenant_modules: expected 1 row for tih, updated ${rowCount}`);
}

/** Runs `statements` as postgres with the foreign keys' triggers off, rolling back if one fails. */
async function withoutForeignKeys(statements: () => Promise<void>): Promise<void> {
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await statements();
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

async function freeze(id: string): Promise<boolean> {
  const { rows } = await worker.getDb().executeSql("SELECT public.notification_outbox_freeze($1) AS released", [id]);
  return rows[0].released as boolean;
}

async function row(id: string) {
  const { rows } = await admin.query<{ status: string; relayed: boolean; generation: number }>(
    "SELECT status::text, relayed_at IS NOT NULL AS relayed, relay_generation AS generation FROM public.notification_outbox WHERE id = $1",
    [id],
  );
  return rows[0];
}

async function finalState(jobId: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const job = await worker.getJobById(QUEUES.notification, jobId);
    if (job && ["completed", "failed"].includes(job.state)) return job.state;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`notification job ${jobId} did not finish`);
}

beforeAll(async () => {
  await admin.connect();
  await admin.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Frozen', $2)", [tenantId, `it-${tenantId.slice(0, 8)}`]);
  await admin.query("INSERT INTO public.tenant_modules (tenant_id, module) VALUES ($1, 'tih')", [tenantId]);
  await admin.query(
    "INSERT INTO public.users (id, tenant_id, email, first_name, last_name, status) VALUES ($1, $2, $3, 'Fede', 'Frío', 'ACTIVE')",
    [recipient.id, tenantId, recipient.email],
  );
  await admin.query("INSERT INTO public.workflow_object_types (object_type, module) VALUES ($1, 'tih')", [objectType]);
  await admin.query("INSERT INTO public.workflow_object_type_modules (object_type, module) VALUES ($1, 'tih')", [objectType]);
  // The request's own definition and people are not needed by the outbox: its foreign keys are bypassed here only.
  await withoutForeignKeys(async () => {
    await admin.query(
      `INSERT INTO public.workflow_requests (id, tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $6)`,
      [requestId, tenantId, randomUUID(), objectType, randomUUID(), recipient.id],
    );
  });

  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const config = {
    databaseUrl: workerUrl,
    email: { smtp: { host: "127.0.0.1", port: smtpPort }, from: "no-reply@scaliahr.localhost", appBaseUrl: "http://localhost:3000", linkSecret: "test-link-secret-0000000000000000000000000000000" },
    backupDir: "/nonexistent",
    // Unused here: no job in this suite asks Auth for a recovery link (D68).
    auth: { url: "http://127.0.0.1:1", anonKey: "unused-anon-key-for-tests-0000" },
    // Unused here: no job in this suite sweeps storage (D75).
    storage: { url: "http://127.0.0.1:1", region: "local", accessKeyId: "unused-access-key", secretAccessKey: "unused-secret-access-key-for-tests" },
  };
  const push = { send: async () => {} };
  worker = await startWorker(config, undefined, push);
  relay = startOutboxRelay(worker, { intervalMs: 3_600_000 });
  deps = {
    db: worker.getDb(),
    branding: brandingFromDb(worker, createObjectStore(config.storage, { retries: 0 })),
    transport: createSmtpTransport(config.email.smtp),
    push,
    from: config.email.from,
    appBaseUrl: config.email.appBaseUrl,
    linkSecret: config.email.linkSecret,
  };
});

afterAll(async () => {
  try {
    await relay?.stop();
    await worker?.stop({ graceful: true, timeout: 5_000 });
    await deps?.transport.close();
    vi.restoreAllMocks();
    const ids = (await messagesTo(recipient.email)).map((m) => m.ID);
    if (ids.length > 0) {
      await fetch(`${mailpitUrl}/api/v1/messages`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ IDs: ids }) });
    }
  } finally {
    try {
      await admin.query("DELETE FROM public.notification_outbox WHERE tenant_id = $1", [tenantId]);
      await withoutForeignKeys(async () => {
        await admin.query("DELETE FROM public.workflow_requests WHERE tenant_id = $1", [tenantId]);
      });
      await admin.query("DELETE FROM public.workflow_object_type_modules WHERE object_type = $1", [objectType]);
      await admin.query("DELETE FROM public.workflow_object_types WHERE object_type = $1", [objectType]);
      await admin.query("DELETE FROM public.users WHERE tenant_id = $1", [tenantId]);
      await admin.query("DELETE FROM public.tenant_modules WHERE tenant_id = $1", [tenantId]);
      await admin.query("DELETE FROM public.tenants WHERE id = $1", [tenantId]);
    } finally {
      await admin.end();
    }
  }
});

describe("a frozen notice (D64, PR 3c)", () => {
  it("is neither relayed nor expired while its module is off, its queued job ends without sending or retrying, and it is sent once when the module is on again", async () => {
    // Two days old: past the claim's day, if the module's change did not count.
    const { rows: [{ id }] } = await admin.query<{ id: string }>(
      `INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, workflow_request_id, created_at)
       VALUES ($1, $2, 'email', 'workflow.approved', $3, now() - interval '2 days') RETURNING id`,
      [tenantId, recipient.id, requestId],
    );
    await setTih(false);

    await relay.tick();
    expect(await row(id)).toEqual({ status: "pending", relayed: false, generation: 0 });

    // A job handed to the queue before the module went off.
    const outcome = await handleNotificationJob({ id, data: { outboxId: id }, retryCount: 0, retryLimit: 5 }, deps, QUEUES.notification);
    expect(outcome).toBe("frozen");
    expect(await row(id)).toEqual({ status: "pending", relayed: false, generation: 1 });
    expect(await messagesTo(recipient.email)).toEqual([]);
    await relay.tick();
    expect(await row(id)).toEqual({ status: "pending", relayed: false, generation: 1 });

    // On again: the module's change starts the day again, and the row goes out under a new job id.
    await setTih(true);
    const { rows: [{ job }] } = await admin.query<{ job: string }>("SELECT md5($1 || ':1')::uuid::text AS job", [id]);
    expect(job).not.toBe(id);
    expect(await relay.tick()).toBeGreaterThanOrEqual(1);
    expect(await finalState(job)).toBe("completed");
    expect(await row(id)).toMatchObject({ status: "sent", generation: 1 });
    expect(await messagesTo(recipient.email)).toHaveLength(1);
  });

  it("is released even if the module came back on before the worker released it, and goes out at the next claim under a new job id", async () => {
    // The race: the delivery answered module.inactive, then the module went on, then the worker released the row.
    const { rows: [{ id }] } = await admin.query<{ id: string }>(
      `INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, workflow_request_id, relayed_at)
       VALUES ($1, $2, 'email', 'workflow.approved', $3, now()) RETURNING id`,
      [tenantId, recipient.id, requestId],
    );
    const before = (await messagesTo(recipient.email)).length;
    expect(await freeze(id)).toBe(true);
    expect(await row(id)).toEqual({ status: "pending", relayed: false, generation: 1 });
    const { rows: [{ job }] } = await admin.query<{ job: string }>("SELECT md5($1 || ':1')::uuid::text AS job", [id]);
    expect(await relay.tick()).toBeGreaterThanOrEqual(1);
    expect(await finalState(job)).toBe("completed");
    expect(await row(id)).toMatchObject({ status: "sent", generation: 1 });
    expect(await messagesTo(recipient.email)).toHaveLength(before + 1);
    // A row that is no longer pending is not released: the worker ends its job as skipped.
    expect(await freeze(id)).toBe(false);
    expect(await row(id)).toMatchObject({ status: "sent", relayed: true, generation: 1 });
  });
});
