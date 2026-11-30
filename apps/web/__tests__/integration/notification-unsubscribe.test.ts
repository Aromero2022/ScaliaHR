import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { signUnsubscribeToken, UNSUBSCRIBE_LINK_DAYS, unsubscribeExpiry } from "@scaliahr/email/notification-links";
import type { NotificationEvent } from "@scaliahr/email/notification-events";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D59 (Phase 10, PR 4): unsubscribing from an email without a session,
 * against the local database. A genuine link turns that notice off by email
 * for the person it was sent to, once (the version moves on), and audits it.
 * A forged or expired link, another tenant's host, the critical notice, a
 * push row, a suspended tenant, an inactive person or a used link change
 * nothing and get the same answer. Only prisma_app executes the function.
 * Then the page's Server Action and the RFC 8058 route, behind the per-IP
 * bucket (10 a minute, fail closed).
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;
const SECRET = "test-link-secret-0000000000000000000000000000000";
process.env.NOTIFICATION_LINK_SECRET = SECRET;

const request = { host: "", ip: "" };
let ipCounter = 0;
function freshIp(): void {
  request.ip = `198.51.100.${++ipCounter}`;
}

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ host: request.host, "x-forwarded-for": request.ip, "user-agent": "vitest" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
}));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-unsubscribe" }) }));

const { unsubscribe } = await import("@/lib/notifications/unsubscribe");
const { confirmUnsubscribe } = await import("@/app/unsubscribe/actions");
const route = await import("@/app/unsubscribe/one-click/route");
const { prisma } = await import("@/lib/db/tenant-client");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;

async function notice(
  options: { tenant?: TestTenant; userId?: string; event?: NotificationEvent; channel?: "email" | "push"; daysAgo?: number } = {},
): Promise<{ id: string; createdAt: Date }> {
  const tenant = options.tenant ?? a;
  const { rows } = await db.query<{ id: string; created_at: Date }>(
    `INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, created_at)
     VALUES ($1, $2, $3, $4, now() - make_interval(days => $5)) RETURNING id, created_at`,
    [tenant.id, options.userId ?? tenant.employee.userId, options.channel ?? "email", options.event ?? "workflow.cc", options.daysAgo ?? 0],
  );
  return { id: rows[0].id, createdAt: rows[0].created_at };
}

function token(row: { id: string; createdAt: Date }, event: NotificationEvent = "workflow.cc", version = 0, options: { secret?: string; expiresAt?: number } = {}) {
  return signUnsubscribeToken(
    { outboxId: row.id, eventType: event, version, expiresAt: options.expiresAt ?? unsubscribeExpiry(row.createdAt) },
    options.secret ?? SECRET,
  );
}

async function preference(tenantId: string, userId: string, event: string): Promise<{ enabled: boolean | null; unsubscribe_version: number } | undefined> {
  const { rows } = await db.query(
    `SELECT enabled, unsubscribe_version FROM public.notification_preferences
     WHERE tenant_id = $1 AND user_id = $2 AND event_type = $3 AND channel = 'email'`,
    [tenantId, userId, event],
  );
  return rows[0];
}

async function audits(tenantId: string): Promise<{ user_id: string; diff: Record<string, unknown> }[]> {
  const { rows } = await db.query("SELECT user_id, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'NOTIFICATION_UNSUBSCRIBED' ORDER BY created_at", [tenantId]);
  return rows;
}

function at(tenant: TestTenant): void {
  request.host = `${tenant.slug}.localhost:3000`;
  freshIp();
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
});

afterAll(async () => {
  try {
    await db.query("DELETE FROM public.notification_outbox WHERE tenant_id = ANY($1)", [[a.id, b.id]]);
    await db.query("DELETE FROM public.notification_preferences WHERE tenant_id = ANY($1)", [[a.id, b.id]]);
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await db.end();
  }
});

describe("notification_unsubscribe (D59, PR 4)", () => {
  it("is executed by prisma_app only", async () => {
    const { rows } = await db.query<{ role: string; can: boolean }>(
      `SELECT r AS role, has_function_privilege(r, 'public.notification_unsubscribe(text, uuid, text, integer)', 'EXECUTE') AS can
       FROM unnest(ARRAY['prisma_app', 'anon', 'authenticated', 'service_role', 'worker_app', 'email_enqueuer']) AS r`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.role, r.can]))).toEqual({
      prisma_app: true,
      anon: false,
      authenticated: false,
      service_role: false,
      worker_app: false,
      email_enqueuer: false,
    });
  });

  it("turns that notice off by email once, for the person it was sent to, and audits it as them", async () => {
    at(a);
    const row = await notice();
    const link = token(row);
    expect(await unsubscribe(link)).toEqual({ outcome: "done", link: expect.objectContaining({ outboxId: row.id, eventType: "workflow.cc", version: 0 }) });
    expect(await preference(a.id, a.employee.userId, "workflow.cc")).toEqual({ enabled: false, unsubscribe_version: 1 });
    expect(await audits(a.id)).toEqual([
      { user_id: a.employee.userId, diff: { event_type: "workflow.cc", channel: "email", source: "email_link" } },
    ]);
    // Used: the same link, or any older one, does nothing more.
    expect(await unsubscribe(link)).toEqual({ outcome: "invalid" });
    expect(await unsubscribe(token(await notice()))).toEqual({ outcome: "invalid" });
    // The next email carries the new version and works once.
    expect(await unsubscribe(token(await notice(), "workflow.cc", 1))).toMatchObject({ outcome: "done" });
    expect(await preference(a.id, a.employee.userId, "workflow.cc")).toEqual({ enabled: false, unsubscribe_version: 2 });
    // Only email and only that notice: push and the other notices stay as they were.
    const { rows } = await db.query("SELECT count(*)::int AS n FROM public.notification_preferences WHERE tenant_id = $1", [a.id]);
    expect(rows[0].n).toBe(1);
  });

  it("does nothing, with the same answer, for any link that does not hold", async () => {
    at(a);
    const before = await db.query("SELECT count(*)::int AS n FROM public.notification_preferences WHERE tenant_id = ANY($1)", [[a.id, b.id]]);
    const auditsBefore = (await audits(a.id)).length;
    const approved = await notice({ event: "workflow.approved" });
    const cases: [string, () => Promise<string>][] = [
      ["another key", async () => token(approved, "workflow.approved", 0, { secret: "another-secret-000000000000000000000000000000000" })],
      ["expired link", async () => token(approved, "workflow.approved", 0, { expiresAt: Math.floor(Date.now() / 1000) - 1 })],
      // Signed with a later expiry, but the row is older than 30 days: the database refuses it too.
      ["row older than 30 days", async () => token(await notice({ event: "workflow.approved", daysAgo: 31 }), "workflow.approved", 0, { expiresAt: Math.floor(Date.now() / 1000) + 3600 })],
      ["another event than the row's", async () => token(approved, "workflow.rejected")],
      ["the critical notice", async () => token(await notice({ event: "workflow.assigned" }), "workflow.assigned")],
      ["a push row", async () => token(await notice({ event: "workflow.approved", channel: "push" }), "workflow.approved")],
      ["a stale version", async () => token(approved, "workflow.approved", 3)],
      ["another tenant's row", async () => token(await notice({ tenant: b, event: "workflow.approved" }), "workflow.approved")],
      ["not a token", async () => "v1.not.a-token"],
    ];
    for (const [name, make] of cases) {
      expect(await unsubscribe(await make()), name).toEqual({ outcome: "invalid" });
    }
    // A genuine link on another tenant's host.
    at(b);
    expect(await unsubscribe(token(approved, "workflow.approved"))).toEqual({ outcome: "invalid" });
    // A suspended tenant, an inactive person.
    at(a);
    const inactive = await world.addMember(a.id, "employee");
    const toInactive = await notice({ userId: inactive.userId, event: "workflow.approved" });
    await db.query("UPDATE public.users SET status = 'INACTIVE' WHERE id = $1", [inactive.userId]);
    expect(await unsubscribe(token(toInactive, "workflow.approved"))).toEqual({ outcome: "invalid" });
    await db.query("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
    try {
      expect(await unsubscribe(token(approved, "workflow.approved"))).toEqual({ outcome: "invalid" });
    } finally {
      await db.query("UPDATE public.tenants SET suspended_at = NULL WHERE id = $1", [a.id]);
    }
    const after = await db.query("SELECT count(*)::int AS n FROM public.notification_preferences WHERE tenant_id = ANY($1)", [[a.id, b.id]]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
    expect((await audits(a.id)).length).toBe(auditsBefore);
    // The genuine one still works afterwards.
    expect(await unsubscribe(token(approved, "workflow.approved"))).toMatchObject({ outcome: "done" });
  });
});

describe("notification_unsubscribe: the version, concurrency and the link's lifetime (D59, PR 4)", () => {
  it("keeps the 30 days of the link in the token and in the database", async () => {
    expect(UNSUBSCRIBE_LINK_DAYS).toBe(30);
    const { rows } = await db.query<{ def: string }>("SELECT pg_get_functiondef('public.notification_unsubscribe(text, uuid, text, integer)'::regprocedure) AS def");
    expect(rows[0].def).toContain(`interval '${UNSUBSCRIBE_LINK_DAYS} days'`);
  });

  it("turns off a choice the person already had, at version 0", async () => {
    at(a);
    await db.query(
      `INSERT INTO public.notification_preferences (tenant_id, user_id, event_type, channel, enabled)
       VALUES ($1, $2, 'workflow.rejected', 'email', true)`,
      [a.id, a.employee.userId],
    );
    expect(await unsubscribe(token(await notice({ event: "workflow.rejected" }), "workflow.rejected"))).toMatchObject({ outcome: "done" });
    expect(await preference(a.id, a.employee.userId, "workflow.rejected")).toEqual({ enabled: false, unsubscribe_version: 1 });
  });

  it("serves one of two clicks on the same link at once", async () => {
    at(a);
    const link = token(await notice({ event: "workflow.cancelled" }), "workflow.cancelled");
    const outcomes = (await Promise.all([unsubscribe(link), unsubscribe(link)])).map((r) => r.outcome).sort();
    expect(outcomes).toEqual(["done", "invalid"]);
    expect(await preference(a.id, a.employee.userId, "workflow.cancelled")).toEqual({ enabled: false, unsubscribe_version: 1 });
  });
});

describe("the unsubscribe page's Server Action and the one-click route (D59, PR 4)", () => {
  const form = (t: string) => {
    const data = new FormData();
    data.set("t", t);
    return data;
  };

  it("redirects to the result, which names the notice only when it was turned off", async () => {
    at(a);
    const row = await notice({ event: "workflow.sent_back" });
    await expect(confirmUnsubscribe({ error: null }, form(token(row, "workflow.sent_back")))).rejects.toMatchObject({
      url: "/unsubscribe/done?e=workflow.sent_back",
    });
    await expect(confirmUnsubscribe({ error: null }, form(token(row, "workflow.sent_back")))).rejects.toMatchObject({ url: "/unsubscribe/done" });
    await expect(confirmUnsubscribe({ error: null }, form("not a token"))).rejects.toMatchObject({ url: "/unsubscribe/done" });
  });

  it("spends one token of the client's bucket per attempt: the eleventh in a minute is refused", async () => {
    at(a);
    for (let i = 0; i < 10; i += 1) {
      await expect(confirmUnsubscribe({ error: null }, form("not a token"))).rejects.toBeInstanceOf(Redirected);
    }
    const refused = await confirmUnsubscribe({ error: null }, form("not a token"));
    expect(refused.error).toMatch(/Intenta de nuevo/);
    // Another client still gets through.
    freshIp();
    await expect(confirmUnsubscribe({ error: null }, form("not a token"))).rejects.toBeInstanceOf(Redirected);
  });

  it("takes the RFC 8058 one-click POST, sends a GET to the page, and refuses anything else", async () => {
    at(a);
    const row = await notice({ event: "workflow.commented" });
    const link = token(row, "workflow.commented");
    const url = `http://${a.slug}.localhost:3000/unsubscribe/one-click?t=${encodeURIComponent(link)}`;
    const post = (body: string) =>
      route.POST(new Request(url, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } }));

    const get = await route.GET(new Request(url));
    expect(get.status).toBe(303);
    expect(get.headers.get("location")).toBe(`/unsubscribe?t=${encodeURIComponent(link)}`);
    expect(await preference(a.id, a.employee.userId, "workflow.commented")).toBeUndefined();

    expect((await post("Unsubscribe")).status).toBe(400);
    expect((await post("List-Unsubscribe=One-Click")).status).toBe(200);
    expect(await preference(a.id, a.employee.userId, "workflow.commented")).toEqual({ enabled: false, unsubscribe_version: 1 });
    // Used: the same answer, nothing more changes.
    const again = await post("List-Unsubscribe=One-Click");
    expect(again.status).toBe(200);
    expect(await preference(a.id, a.employee.userId, "workflow.commented")).toEqual({ enabled: false, unsubscribe_version: 1 });

    for (let i = 0; i < 6; i += 1) await route.GET(new Request(url));
    const limited = await post("List-Unsubscribe=One-Click");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    // A GET spends from the same bucket.
    expect((await route.GET(new Request(url))).status).toBe(429);
  });

  it("caps the body even without a Content-Length, and sends a GET without a token to the page", async () => {
    at(a);
    const url = `http://${a.slug}.localhost:3000/unsubscribe/one-click?t=${encodeURIComponent(token(await notice()))}`;
    const chunked = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 4; i += 1) controller.enqueue(new TextEncoder().encode("x".repeat(100)));
        controller.close();
      },
    });
    const tooLong = await route.POST(new Request(url, { method: "POST", body: chunked, duplex: "half" } as RequestInit));
    expect(tooLong.status).toBe(413);
    const noToken = await route.GET(new Request(`http://${a.slug}.localhost:3000/unsubscribe/one-click`));
    expect(noToken.status).toBe(303);
    expect(noToken.headers.get("location")).toBe("/unsubscribe");
  });

  it("answers a deployment without the secret with an error and its request id, never as an invalid link", async () => {
    at(a);
    const link = token(await notice({ event: "workflow.contributor" }), "workflow.contributor");
    delete process.env.NOTIFICATION_LINK_SECRET;
    try {
      const refused = await confirmUnsubscribe({ error: null }, form(link));
      expect(refused.error).toMatch(/Código: req-unsubscribe$/);
      const url = `http://${a.slug}.localhost:3000/unsubscribe/one-click?t=${encodeURIComponent(link)}`;
      const response = await route.POST(new Request(url, { method: "POST", body: "List-Unsubscribe=One-Click" }));
      expect(response.status).toBe(500);
    } finally {
      process.env.NOTIFICATION_LINK_SECRET = SECRET;
    }
    expect(await preference(a.id, a.employee.userId, "workflow.contributor")).toBeUndefined();
  });
});
