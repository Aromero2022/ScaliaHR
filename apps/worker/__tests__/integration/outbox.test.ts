import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import type { PgBoss } from "pg-boss";
import { createSmtpTransport, verifyUnsubscribeToken, type EmailTransport } from "@scaliahr/email";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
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
import { png, publishTheme } from "./theme-fixture.js";

/**
 * D59 (Phase 10, PR 2): the outbox relay and notification.deliver against the
 * local database and Mailpit. Idempotent (one job and one email per row,
 * however often it is relayed or handled), retries until the last attempt and
 * then a safe code, permanent failures closed at once, push through an
 * adapter, the tenant's time zone in the email, no personal data in the logs,
 * the claim's lease and SKIP LOCKED, and worker_app reaching nothing but its
 * own functions and pg-boss.
 *
 * PR 4: preferences (the person's, else the company's, else on) suppress a
 * row and never the critical workflow.assigned; an assignment notice whose
 * assignment is no longer live is suppressed too; the email's Message-ID is
 * the row's id on every attempt; non-critical emails carry a signed
 * unsubscribe link and the RFC 8058 headers; closed rows go after 90 days.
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

// workflow.approved by default: a non-critical notice that needs no live assignment.
// With a requestId (see addAssignment) the request's foreign key is bypassed.
async function addRow(
  options: { channel?: "email" | "push"; recipientId?: string; tenant?: string; createdAt?: string; event?: string; requestId?: string } = {},
): Promise<string> {
  await admin.query("BEGIN");
  try {
    if (options.requestId) await admin.query("SET LOCAL session_replication_role = replica");
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, workflow_request_id, created_at)
       VALUES ($1, $2, $3, $4, $5, coalesce($6::timestamptz, now())) RETURNING id`,
      [
        options.tenant ?? tenantId,
        options.recipientId ?? recipient.id,
        options.channel ?? "email",
        options.event ?? "workflow.approved",
        options.requestId ?? null,
        options.createdAt ?? null,
      ],
    );
    await admin.query("COMMIT");
    return rows[0].id;
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

/**
 * A live (or released) assignment of the recipient on a request, so an
 * assignment notice is deliverable. The request's own rows are not needed by
 * notification_delivery, so the foreign keys are bypassed here only.
 */
async function addAssignment(kind: "approver" | "contributor", released = false): Promise<string> {
  const requestId = randomUUID();
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(
      `INSERT INTO public.workflow_request_assignees (tenant_id, request_id, step_position, kind, assignee_type, user_id, released_at)
       VALUES ($1, $2, 1, $3, 'person', $4, CASE WHEN $5 THEN now() END)`,
      [tenantId, requestId, kind, recipient.id, released],
    );
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
  return requestId;
}

async function setPreference(userId: string | null, event: string, channel: "email" | "push", enabled: boolean | null): Promise<void> {
  await admin.query(
    `INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, user_id, event_type, channel) DO UPDATE SET enabled = EXCLUDED.enabled`,
    [tenantId, userId, event, channel, enabled],
  );
}

const deliver = (id: string) => handleNotificationJob({ id, data: { outboxId: id }, retryCount: 0, retryLimit: 5 }, deps, QUEUES.notification);

type MailpitMessage = { ID: string; MessageID: string; Subject: string; Text: string; HTML: string };
async function message(id: string): Promise<MailpitMessage> {
  return (await (await fetch(`${mailpitUrl}/api/v1/message/${id}`)).json()) as MailpitMessage;
}
async function headersOf(id: string): Promise<Record<string, string[]>> {
  return (await (await fetch(`${mailpitUrl}/api/v1/message/${id}/headers`)).json()) as Record<string, string[]>;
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
    email: { smtp: { host: "127.0.0.1", port: smtpPort }, from: "no-reply@scaliahr.localhost", appBaseUrl: APP, linkSecret: "test-link-secret-0000000000000000000000000000000" },
    backupDir: "/nonexistent",
    // Unused here: no job in this suite asks Auth for a recovery link (D68).
    auth: { url: "http://127.0.0.1:1", anonKey: "unused-anon-key-for-tests-0000" },
    // Unused here: no job in this suite sweeps storage (D75).
    storage: { url: "http://127.0.0.1:1", region: "local", accessKeyId: "unused-access-key", secretAccessKey: "unused-secret-access-key-for-tests" },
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
    branding: brandingFromDb(worker, createObjectStore(config.storage, { retries: 0 })),
    transport: createSmtpTransport(config.email.smtp),
    push,
    from: config.email.from,
    appBaseUrl: APP,
    linkSecret: config.email.linkSecret,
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
      await admin.query("DELETE FROM public.notification_templates WHERE tenant_id = $1", [tenantId]);
      await removeRequests();
      await admin.query("DELETE FROM public.notification_preferences WHERE tenant_id = ANY($1)", [[tenantId, suspendedId]]);
      await admin.query("DELETE FROM public.workflow_request_assignees WHERE tenant_id = ANY($1)", [[tenantId, suspendedId]]);
      await admin.query("DELETE FROM public.users WHERE tenant_id = ANY($1)", [[tenantId, suspendedId]]);
      await admin.query("DELETE FROM public.system_configurations WHERE tenant_id = $1", [tenantId]);
      await admin.query("DELETE FROM public.tenants WHERE id = ANY($1)", [[tenantId, suspendedId]]);
    } finally {
      await Promise.all([admin.end(), workerDb.end()]);
    }
  }
});

/**
 * D66 (PR 5g): a request of a published workflow named `name`, started by the
 * recipient about another person, on an object: neither id may reach a
 * message. Written as the platform (the engine's guards and foreign keys are
 * not the subject here), each about a new person: one open request each.
 */
async function addRequest(name: string): Promise<{ requestId: string; objectId: string; subjectId: string }> {
  const definitionId = randomUUID();
  const requestId = randomUUID();
  const objectId = randomUUID();
  const subjectId = randomUUID();
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(
      `INSERT INTO public.workflow_definitions (id, tenant_id, code, name, object_type, status, published_at)
       VALUES ($1, $2, $3, $4, 'ec_job_information', 'published', now())`,
      [definitionId, tenantId, `it-${definitionId.slice(0, 8)}`, name],
    );
    await admin.query(
      `INSERT INTO public.workflow_requests (id, tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id)
       VALUES ($1, $2, $3, 'ec_job_information', $4, $5, $6)`,
      [requestId, tenantId, definitionId, objectId, recipient.id, subjectId],
    );
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
  return { requestId, objectId, subjectId };
}

async function removeRequests(): Promise<void> {
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query("DELETE FROM public.workflow_requests WHERE tenant_id = $1", [tenantId]);
    await admin.query("DELETE FROM public.workflow_definitions WHERE tenant_id = $1", [tenantId]);
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

/** Publishes a text of (event, locale) in the test tenant as the platform, retiring the one before; or leaves it a draft. */
async function addTemplate(event: string, locale: "es-MX" | "en-US", subject: string, body: string, publish = true): Promise<void> {
  await admin.query("BEGIN");
  try {
    const { rows } = await admin.query<{ id: string }>(
      "INSERT INTO public.notification_templates (tenant_id, event_type, locale, subject, body) VALUES ($1, $2, $3, $4, $5) RETURNING id",
      [tenantId, event, locale, subject, body],
    );
    if (publish) {
      await admin.query(
        "UPDATE public.notification_templates SET status = 'retired' WHERE tenant_id = $1 AND event_type = $2 AND locale = $3 AND status = 'published'",
        [tenantId, event, locale],
      );
      await admin.query("UPDATE public.notification_templates SET status = 'published', published_at = now() WHERE id = $1", [rows[0].id]);
    }
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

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
    expect(found[0].Subject).toBe("Tu solicitud fue aprobada");
    const sent = await message(found[0].ID);
    const { rows } = await admin.query<{ created_at: Date }>("SELECT created_at FROM public.notification_outbox WHERE id = $1", [id]);
    expect(sent.Text).toContain(formatMoment(rows[0].created_at, "America/Tijuana", "es"));
    expect(sent.HTML).toContain(`http://${slug}.localhost:3000/inbox`);
    // PR 4: the row's id is the Message-ID; the footer links to unsubscribing and the preferences.
    expect(sent.MessageID).toBe(`${id}@scaliahr.localhost`);
    expect(sent.HTML).toContain(`http://${slug}.localhost:3000/profile/notifications`);
    expect(sent.Text).toContain("Dejar de recibir este aviso por correo");
  });

  it("signs a single unsubscribe link per notice, with the RFC 8058 headers, and none on the critical notice", async () => {
    const id = await addRow({ event: "workflow.commented" });
    expect(await deliver(id)).toBe("sent");
    const [found] = (await messagesTo(recipient.email)).filter((m) => m.Subject === "Hay un comentario en tu solicitud");
    mailpitIds.push(found.ID);
    const headers = await headersOf(found.ID);
    expect(headers["List-Unsubscribe-Post"]).toEqual(["List-Unsubscribe=One-Click"]);
    const oneClick = new URL(/^<(.+)>$/.exec(headers["List-Unsubscribe"][0])![1]);
    expect(`${oneClick.origin}${oneClick.pathname}`).toBe(`http://${slug}.localhost:3000/unsubscribe/one-click`);
    const token = oneClick.searchParams.get("t");
    const { rows } = await admin.query<{ created_at: Date }>("SELECT created_at FROM public.notification_outbox WHERE id = $1", [id]);
    expect(verifyUnsubscribeToken(token, deps.linkSecret)).toEqual({
      outboxId: id,
      eventType: "workflow.commented",
      version: 0,
      expiresAt: Math.floor(rows[0].created_at.getTime() / 1000) + 30 * 24 * 3600,
    });
    // The page link in the body carries the same token; another key does not verify it.
    const sent = await message(found.ID);
    expect(sent.HTML.replaceAll("&amp;", "&")).toContain(`http://${slug}.localhost:3000/unsubscribe?t=${token}`);
    expect(verifyUnsubscribeToken(token, "another-secret-000000000000000000000000000000")).toBeNull();

    const requestId = await addAssignment("approver");
    const critical = await addRow({ event: "workflow.assigned", requestId });
    expect(await deliver(critical)).toBe("sent");
    const [assigned] = (await messagesTo(recipient.email)).filter((m) => m.Subject === "Tienes una solicitud por aprobar");
    mailpitIds.push(assigned.ID);
    const criticalHeaders = await headersOf(assigned.ID);
    expect(criticalHeaders["List-Unsubscribe"]).toBeUndefined();
    expect(criticalHeaders["List-Unsubscribe-Post"]).toBeUndefined();
    const criticalMessage = await message(assigned.ID);
    expect(criticalMessage.HTML).not.toContain("/unsubscribe");
    expect(criticalMessage.MessageID).toBe(`${critical}@scaliahr.localhost`);
  });

  it("suppresses what the person or else the company turned off, on each channel, and never the critical notice", async () => {
    const before = pushed.length;
    // The company turns workflow.cancelled off by email; the person has no choice of their own.
    await setPreference(null, "workflow.cancelled", "email", false);
    const byCompany = await addRow({ event: "workflow.cancelled" });
    expect(await deliver(byCompany)).toBe("suppressed:preference.off");
    expect(await row(byCompany)).toEqual({ status: "suppressed", error_code: "preference.off", processed: true, relayed: false });
    // The person's choice wins over the company's.
    await setPreference(recipient.id, "workflow.cancelled", "email", true);
    expect(await deliver(await addRow({ event: "workflow.cancelled" }))).toBe("sent");
    // Back to the company's (NULL): off again.
    await setPreference(recipient.id, "workflow.cancelled", "email", null);
    expect(await deliver(await addRow({ event: "workflow.cancelled" }))).toBe("suppressed:preference.off");
    // Each channel on its own: push off does not stop the email, and the adapter is not called.
    await setPreference(recipient.id, "workflow.rejected", "push", false);
    expect(await deliver(await addRow({ event: "workflow.rejected", channel: "push" }))).toBe("suppressed:preference.off");
    expect(pushed.length).toBe(before);
    expect(await deliver(await addRow({ event: "workflow.rejected" }))).toBe("sent");
    // The critical notice cannot be turned off, by the person or the company, on any channel.
    for (const [who, channel] of [[recipient.id, "email"], [null, "email"], [recipient.id, "push"], [null, "push"]] as const) {
      await expect(setPreference(who, "workflow.assigned", channel, false)).rejects.toMatchObject({ code: "23514" });
    }
    const found = await messagesTo(recipient.email);
    mailpitIds.push(...found.map((m) => m.ID));
    expect(found.filter((m) => m.Subject === "Se canceló una solicitud")).toHaveLength(1);
  });

  it("signs the person's current unsubscribe version, for that event by email only", async () => {
    // As after two unsubscribes the person turned back on: version 2, back to the company's choice.
    await admin.query(
      `INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled, unsubscribe_version)
       VALUES ($1, $2, 'workflow.cc', 'email', NULL, 2)`,
      [tenantId, recipient.id],
    );
    const id = await addRow({ event: "workflow.cc" });
    expect(await deliver(id)).toBe("sent");
    const [found] = (await messagesTo(recipient.email)).filter((m) => m.Subject === "Se aprobó un paso de una solicitud");
    mailpitIds.push(found.ID);
    const oneClick = new URL(/^<(.+)>$/.exec((await headersOf(found.ID))["List-Unsubscribe"][0])![1]);
    expect(verifyUnsubscribeToken(oneClick.searchParams.get("t"), deps.linkSecret)).toMatchObject({ outboxId: id, eventType: "workflow.cc", version: 2 });
  });

  it("suppresses as request.closed before looking at preferences", async () => {
    await setPreference(recipient.id, "workflow.contributor", "email", false);
    const id = await addRow({ event: "workflow.contributor", requestId: randomUUID() });
    expect(await deliver(id)).toBe("suppressed:request.closed");
  });

  it("suppresses an assignment notice whose assignment is no longer live", async () => {
    // No assignment at all, or a released one (the step ended, the request closed or was sent back).
    expect(await deliver(await addRow({ event: "workflow.assigned", requestId: randomUUID() }))).toBe("suppressed:request.closed");
    const released = await addAssignment("approver", true);
    expect(await deliver(await addRow({ event: "workflow.assigned", requestId: released }))).toBe("suppressed:request.closed");
    // An approver's assignment does not keep a contributor's notice alive, nor the other way round.
    const asApprover = await addAssignment("approver");
    const contributorNotice = await addRow({ event: "workflow.contributor", requestId: asApprover });
    expect(await deliver(contributorNotice)).toBe("suppressed:request.closed");
    expect(await row(contributorNotice)).toMatchObject({ status: "suppressed", error_code: "request.closed" });
    const asContributor = await addAssignment("contributor");
    expect(await deliver(await addRow({ event: "workflow.contributor", requestId: asContributor, channel: "push" }))).toBe("sent");
  });

  it("sends a retried row with the same Message-ID and the same bytes", async () => {
    const id = await addRow({ event: "workflow.sent_back" });
    expect(await deliver(id)).toBe("sent");
    // As if the process died after the SMTP server accepted it and before the mark.
    await admin.query("UPDATE public.notification_outbox SET status = 'pending', processed_at = NULL WHERE id = $1", [id]);
    expect(await deliver(id)).toBe("sent");
    const copies = (await messagesTo(recipient.email)).filter((m) => m.Subject === "Tu solicitud fue devuelta");
    mailpitIds.push(...copies.map((m) => m.ID));
    expect(copies).toHaveLength(2);
    const [one, two] = await Promise.all(copies.map((m) => message(m.ID)));
    expect(one.MessageID).toBe(`${id}@scaliahr.localhost`);
    expect(two.MessageID).toBe(one.MessageID);
    expect(two.HTML).toBe(one.HTML);
    expect(two.Text).toBe(one.Text);
  });

  it("deletes rows that closed more than 90 days ago, and only those", async () => {
    const old = await addRow();
    const recent = await addRow();
    await admin.query(
      `UPDATE public.notification_outbox SET status = 'sent', processed_at = now() - CASE WHEN id = $1 THEN interval '91 days' ELSE interval '89 days' END
       WHERE id = ANY($2)`,
      [old, [old, recent]],
    );
    await relay.tick();
    const { rows } = await admin.query<{ id: string }>("SELECT id FROM public.notification_outbox WHERE id = ANY($1)", [[old, recent]]);
    expect(rows.map((r) => r.id)).toEqual([recent]);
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
      eventType: "workflow.approved",
      title: "Tu solicitud fue aprobada",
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

  it("marks only pending rows, and only as sent, failed or suppressed with a code", async () => {
    const id = await addRow();
    await expect(workerDb.query("SELECT public.notification_outbox_mark($1, 'pending', NULL)", [id])).rejects.toMatchObject({ code: "22023" });
    // Suppressed and failed carry a code; sent never does.
    await expect(workerDb.query("SELECT public.notification_outbox_mark($1, 'suppressed', NULL)", [id])).rejects.toMatchObject({ code: "23514" });
    expect((await workerDb.query("SELECT public.notification_outbox_mark($1, 'failed', 'smtp.error') AS m", [id])).rows).toEqual([{ m: true }]);
    expect((await workerDb.query("SELECT public.notification_outbox_mark($1, 'sent', NULL) AS m", [id])).rows).toEqual([{ m: false }]);
    expect(await row(id)).toMatchObject({ status: "failed", error_code: "smtp.error" });
  });

  it("writes no address or name to the logs", () => {
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      // The SMTP reply quotes the address: it is never logged, not even masked.
      for (const secret of [recipient.email, inactive.email, "Rita", "Receptora", "mailbox unavailable", "unsubscribe", "v1."]) {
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
    // D23's backup functions, D20's branding and D18's email logo (PR 7e-2b), D59's three, D64's freeze (PR 3c), D66's published notice text
    // (PR 5g), D68's two steps of a reset link (PR 6d-2), the four of HR's link (PR 6e-2) and D75's two of the
    // storage sweep (PR 7a); nothing in any other schema.
    expect(functions.rows.map((r) => r.name)).toEqual([
      "public.backup_schema_version",
      "public.email_branding",
      "public.email_logo",
      "public.notification_delivery",
      "public.notification_outbox_claim",
      "public.notification_outbox_freeze",
      "public.notification_outbox_mark",
      "public.notification_template_for",
      "public.password_reset_prepare",
      "public.password_reset_token",
      "public.reset_link_claim",
      "public.reset_link_finish",
      "public.reset_link_prepare",
      "public.reset_link_token",
      "public.storage_purge",
      "public.storage_unknown_keys",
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
      "SELECT 1 FROM public.notification_preferences LIMIT 1",
      "SELECT 1 FROM public.notification_templates LIMIT 1",
      "SELECT 1 FROM public.workflow_definitions LIMIT 1",
      "SELECT public.notification_template_publish(gen_random_uuid(), now())",
      "SELECT public.notification_template_reset('workflow.cc', 'es-MX', gen_random_uuid())",
      "SELECT public.notification_unsubscribe('x', gen_random_uuid(), 'workflow.approved', 0)",
      "SELECT public.tenant_time_zone(gen_random_uuid())",
      "SELECT public.tenant_email_locale(gen_random_uuid())",
      "SELECT public.workflow_approve(gen_random_uuid(), NULL)",
      "UPDATE public.notification_outbox SET status = 'sent'",
    ]) {
      await expect(workerDb.query(sql), sql).rejects.toMatchObject({ code: "42501" });
    }
  });
});

describe("the tenant's published text (D66, PR 5g)", () => {
  // A workflow name may hold line breaks and angle brackets: it is the tenant's text, filled in and escaped.
  const WORKFLOW = "Alta <b>de</b> puesto\r\nBcc: espia@example.test";

  it("sends the published version, filled, with the link to the request; one subject line, escaped, without the change's data", async () => {
    await addTemplate(
      "workflow.approved",
      "es-MX",
      "{{workflow}} aprobada en {{empresa}}",
      "Hola.\n\nSe aprobó {{workflow}} en {{empresa}}.\nÁbrela aquí: {{liga}}",
    );
    const { requestId, objectId, subjectId } = await addRequest(WORKFLOW);
    const id = await addRow({ requestId });
    expect(await deliver(id)).toBe("sent");
    const subject = "Alta <b>de</b> puesto Bcc: espia@example.test aprobada en Outbox";
    const [found] = (await messagesTo(recipient.email)).filter((m) => m.Subject === subject);
    expect(found).toBeDefined();
    mailpitIds.push(found.ID);
    const headers = await headersOf(found.ID);
    expect(headers.Bcc).toBeUndefined();
    expect(headers.Subject).toEqual([subject]);
    const sent = await message(found.ID);
    const link = `http://${slug}.localhost:3000/inbox/${requestId}`;
    // The body's paragraphs and its single line break, as written (the text part travels with CRLF).
    expect(sent.Text.replace(/\r\n/g, "\n")).toContain(`Hola.\n\nSe aprobó Alta <b>de</b> puesto Bcc: espia@example.test en Outbox.\nÁbrela aquí: ${link}`);
    expect(sent.HTML).toContain(`href="${link}"`);
    expect(sent.HTML).not.toContain("<b>de</b>");
    expect(sent.HTML).toContain("&lt;b&gt;de&lt;/b&gt;");
    // D59: the event and a link; never the request's object, nor who it is about.
    for (const part of [sent.Text, sent.HTML, sent.Subject]) {
      expect(part).not.toContain(objectId);
      expect(part).not.toContain(subjectId);
    }
  });

  it("sends the platform's text when the published one is of another locale, or only a draft", async () => {
    await addTemplate("workflow.rejected", "en-US", "Rejected at {{empresa}}", "Open {{liga}}");
    await addTemplate("workflow.sent_back", "es-MX", "Borrador sin publicar", "Borrador {{liga}}", false);
    for (const [event, subject] of [
      ["workflow.rejected", "Tu solicitud fue rechazada"],
      ["workflow.sent_back", "Tu solicitud fue devuelta"],
    ] as const) {
      const id = await addRow({ event });
      expect(await deliver(id)).toBe("sent");
      const found = (await messagesTo(recipient.email)).filter((m) => m.Subject === subject);
      expect(found.length, event).toBeGreaterThanOrEqual(1);
      mailpitIds.push(...found.map((m) => m.ID));
    }
    expect((await messagesTo(recipient.email)).filter((m) => m.Subject === "Borrador sin publicar" || m.Subject === "Rejected at Outbox")).toEqual([]);
  });

  it("sends a tenant in English its published en-US text, and the platform's English text where only es-MX is published", async () => {
    await addTemplate("workflow.commented", "en-US", "Comment at {{empresa}}", "Read it at {{liga}}");
    await addTemplate("workflow.commented", "es-MX", "Comentario en {{empresa}}", "Léelo en {{liga}}");
    await addTemplate("workflow.approved", "es-MX", "Aprobada en {{empresa}}", "Ábrela: {{liga}}");
    const setLocale = (locale: string) =>
      admin.query("UPDATE public.system_configurations SET value_json = to_jsonb($2::text) WHERE tenant_id = $1 AND key = 'platform.locale'", [tenantId, locale]);
    await setLocale("en");
    try {
      for (const [event, subject] of [
        ["workflow.commented", "Comment at Outbox"],
        ["workflow.approved", "Your request was approved"],
      ] as const) {
        const id = await addRow({ event });
        expect(await deliver(id)).toBe("sent");
        const found = (await messagesTo(recipient.email)).filter((m) => m.Subject === subject);
        expect(found.length, event).toBeGreaterThanOrEqual(1);
        mailpitIds.push(...found.map((m) => m.ID));
      }
      expect((await messagesTo(recipient.email)).filter((m) => m.Subject === "Comentario en Outbox" || m.Subject === "Aprobada en Outbox")).toEqual([]);
    } finally {
      await setLocale("es");
    }
  });

  it("pushes the published title and the link to the request", async () => {
    await addTemplate("workflow.cc", "es-MX", "Copia: {{workflow}}", "Te copiaron en {{workflow}}: {{liga}}");
    const { requestId } = await addRequest("Baja voluntaria");
    const id = await addRow({ channel: "push", event: "workflow.cc", requestId });
    expect(await deliver(id)).toBe("sent");
    expect(pushed.at(-1)).toEqual({
      tenantId,
      recipientUserId: recipient.id,
      eventType: "workflow.cc",
      title: "Copia: Baja voluntaria",
      url: `http://${slug}.localhost:3000/inbox/${requestId}`,
    });
  });
});

describe("the published brand in a notification (D18, PR 7e-2b)", () => {
  const store = createObjectStore(storageConfigFromEnv(process.env));
  const keys: string[] = [];
  const copy = png(300, 80);

  beforeAll(async () => {
    await publishTheme(admin, store, keys, tenantId, { primary: "#0f766e", light: { copy: { png: copy, width: 300, height: 80 } } });
  });

  afterAll(async () => {
    for (const key of keys) await store.delete(key);
    await admin.query("BEGIN");
    try {
      // The platform's cleanup: the guards let nobody delete a version or a file.
      await admin.query("SET LOCAL session_replication_role = replica");
      await admin.query("DELETE FROM public.theme_versions WHERE tenant_id = $1", [tenantId]);
      await admin.query("DELETE FROM public.stored_files WHERE tenant_id = $1", [tenantId]);
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  });

  it("attaches the logo inline to the email, in the published color; a push never reads it", async () => {
    const getBytes = vi.fn(store.getBytes);
    const branded = { ...deps, branding: brandingFromDb(worker, { getBytes }) };
    const send = (id: string) =>
      handleNotificationJob({ id, data: { outboxId: id }, retryCount: 0, retryLimit: 5 }, branded, QUEUES.notification);

    expect(await send(await addRow({ channel: "push" }))).toBe("sent");
    expect(getBytes).not.toHaveBeenCalled();

    const id = await addRow();
    expect(await send(id)).toBe("sent");
    expect(getBytes).toHaveBeenCalledTimes(1);
    const found = await messagesTo(recipient.email);
    mailpitIds.push(...found.map((m) => m.ID));
    const messages = await Promise.all(found.map((m) => message(m.ID)));
    const sent = messages.find((m) => m.MessageID === `${id}@scaliahr.localhost`) as
      | (MailpitMessage & { Inline: { PartID: string; ContentID: string; ContentType: string }[] })
      | undefined;
    expect(sent!.HTML).toMatch(/<img alt="Outbox" height="40" src="cid:logo@scaliahr" [^>]*width="150"\/>/);
    expect(sent!.HTML).toContain("background-color:#0f766e");
    expect(sent!.Text).toMatch(/^Outbox\r?\n/);
    expect(sent!.Inline).toHaveLength(1);
    expect(sent!.Inline[0]).toMatchObject({ ContentID: "logo@scaliahr", ContentType: "image/png" });
    const part = await fetch(`${mailpitUrl}/api/v1/message/${sent!.ID}/part/${sent!.Inline[0]!.PartID}`);
    expect(Buffer.from(await part.arrayBuffer()).equals(copy)).toBe(true);
  });
});
