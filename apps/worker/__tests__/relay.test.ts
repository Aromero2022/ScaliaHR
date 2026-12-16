import { afterEach, describe, expect, it, vi } from "vitest";
import type { PgBoss } from "pg-boss";
import { tenantUrl } from "../src/notifications.js";
import { startOutboxRelay } from "../src/relay.js";

/**
 * D59: the relay's pass without a database. A failed send does not stop the
 * batch, a row whose job already exists is counted apart, expired rows are
 * reported, and stop() waits for a pass in progress. The job's id is the
 * claim's job_id (D64, PR 3c): the row's id, or a new one once a frozen row
 * was released.
 */

type Claimed = { id: string; expired: boolean; job_id?: string };
type ClaimedLink = { id: string; tenant_id: string; user_id: string };

/** Answers each claim by its SQL: the outbox's rows, and HR's reset link requests (D68, PR 6e-2), or a claim's failure. */
function fakeBoss(
  claimed: Claimed[] | Error,
  send: (id: string) => Promise<string | null>,
  links: ClaimedLink[] | Error = [],
) {
  const sent: string[] = [];
  const queues: string[] = [];
  const payloads: unknown[] = [];
  const answer = async <T,>(rows: T[] | Error, map: (row: T) => unknown) => {
    if (rows instanceof Error) throw rows;
    return { rows: rows.map(map) };
  };
  const boss = {
    getDb: () => ({
      executeSql: async (sql: string) => {
        if (sql.includes("notification_outbox_claim")) return answer(claimed, (row) => ({ job_id: row.id, ...row }));
        if (sql.includes("reset_link_claim")) return answer(links, (row) => row);
        throw new Error(`unexpected SQL: ${sql}`);
      },
    }),
    send: async (queue: string, data: unknown, options: { id: string }) => {
      sent.push(options.id);
      queues.push(queue);
      payloads.push(data);
      return send(options.id);
    },
    on: () => boss,
  };
  return { boss: boss as unknown as PgBoss, sent, queues, payloads };
}

function events(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown>[] {
  return spy.mock.calls.map((call: unknown[]) => JSON.parse(String(call[0])) as Record<string, unknown>);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("outbox relay pass (D59)", () => {
  it("keeps going after a failed send and counts new jobs, existing jobs and failures apart", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { boss, sent } = fakeBoss(
      [
        { id: "00000000-0000-4000-8000-00000000000a", expired: false },
        { id: "00000000-0000-4000-8000-00000000000b", expired: false },
        { id: "00000000-0000-4000-8000-00000000000c", expired: false },
        { id: "00000000-0000-4000-8000-0000000000ff", expired: true },
      ],
      async (id) => {
        if (id === "00000000-0000-4000-8000-00000000000a") throw new Error("connection reset");
        return id === "00000000-0000-4000-8000-00000000000b" ? null : id;
      },
    );
    const relay = startOutboxRelay(boss, { intervalMs: 3_600_000 });
    expect(await relay.tick()).toBe(1);
    await relay.stop();

    // The expired row is not handed to the queue.
    expect(sent).toEqual(["00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b", "00000000-0000-4000-8000-00000000000c"]);
    expect(events(err)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "outbox.send_failed", outboxId: "00000000-0000-4000-8000-00000000000a" }),
        expect.objectContaining({ event: "outbox.expired", count: 1, level: "warn" }),
      ]),
    );
    expect(events(out)).toEqual([expect.objectContaining({ event: "outbox.relayed", count: 1, existing: 1, failed: 1 })]);
  });

  it("stop() waits for the pass in progress and no pass starts after it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { boss, sent } = fakeBoss(
      [
        { id: "00000000-0000-4000-8000-00000000000a", expired: false },
        { id: "00000000-0000-4000-8000-00000000000b", expired: false },
      ],
      async (id) => {
        await gate;
        return id;
      },
    );
    const relay = startOutboxRelay(boss, { intervalMs: 3_600_000 });
    const pass = relay.tick();
    // The pass is sending its first row when the worker stops.
    await vi.waitFor(() => expect(sent).toEqual(["00000000-0000-4000-8000-00000000000a"]));
    let stopped = false;
    const stopping = relay.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await stopping;
    // The row in flight finishes; the rest wait for their lease.
    expect(await pass).toBe(1);
    expect(sent).toEqual(["00000000-0000-4000-8000-00000000000a"]);
    expect(await relay.tick()).toBe(0);
  });
});

describe("tenantUrl (D20, D21)", () => {
  it("puts the link on the inbox of the tenant's subdomain of the app", () => {
    expect(tenantUrl("https://scaliahr.example/app?x=1#y", "acme-corp")).toBe("https://acme-corp.scaliahr.example/inbox");
  });

  it("refuses a slug that is not one DNS label", () => {
    for (const slug of ["", "evil.example/", "a/b", "a?b", "a#b", "a.b", "-a", "A", "a_b", "x".repeat(64)]) {
      expect(() => tenantUrl("https://scaliahr.example", slug), slug).toThrow();
    }
  });
});

describe("outbox relay job id (D64, PR 3c)", () => {
  it("sends a released row under the claim's new job id, with the row's id in the payload (D64, PR 3c)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const row = "00000000-0000-4000-8000-00000000000a";
    const released = "9d5ed678-fe57-bcca-6101-40957afab571";
    const { boss, sent, payloads } = fakeBoss([{ id: row, expired: false, job_id: released }], async (id) => id);
    const relay = startOutboxRelay(boss, { intervalMs: 60_000 });
    try {
      expect(await relay.tick()).toBe(1);
      expect(sent).toEqual([released]);
      expect(payloads).toEqual([{ outboxId: row }]);
    } finally {
      await relay.stop();
    }
  });
});

describe("reset link relay pass (D68, PR 6e-2)", () => {
  const tenant = "a0000000-0000-4000-8000-000000000001";
  const link = (n: string): ClaimedLink => ({ id: `00000000-0000-4000-8000-0000000001${n}`, tenant_id: tenant, user_id: `e0000000-0000-4000-8000-0000000000${n}` });

  it("hands each claimed request to account.reset_link under its own id, with the account only", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { boss, sent, queues, payloads } = fakeBoss([], async (id) => id, [link("01"), link("02")]);
    const relay = startOutboxRelay(boss, { intervalMs: 3_600_000 });
    try {
      expect(await relay.tick()).toBe(2);
      expect(sent).toEqual([link("01").id, link("02").id]);
      expect(queues).toEqual(["account.reset_link", "account.reset_link"]);
      expect(payloads).toEqual([
        { linkId: link("01").id, tenantId: tenant, userId: link("01").user_id },
        { linkId: link("02").id, tenantId: tenant, userId: link("02").user_id },
      ]);
    } finally {
      await relay.stop();
    }
  });

  it("a failed claim of one pass does not stop the other", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const row = { id: "00000000-0000-4000-8000-00000000000a", expired: false };

    const linksDown = fakeBoss([row], async (id) => id, new Error("reset_link_claim failed"));
    const relay = startOutboxRelay(linksDown.boss, { intervalMs: 3_600_000 });
    expect(await relay.tick()).toBe(1);
    await relay.stop();
    expect(linksDown.queues).toEqual(["notification.deliver"]);
    expect(events(err)).toEqual([expect.objectContaining({ event: "reset_link.relay_failed" })]);

    err.mockClear();
    const outboxDown = fakeBoss(new Error("notification_outbox_claim failed"), async (id) => id, [link("01")]);
    const second = startOutboxRelay(outboxDown.boss, { intervalMs: 3_600_000 });
    // The tick reports the outbox's failure; the request was still handed over.
    expect(await second.tick()).toBe(0);
    await second.stop();
    expect(outboxDown.queues).toEqual(["account.reset_link"]);
    expect(events(err)).toEqual([expect.objectContaining({ event: "outbox.relay_failed" })]);
    expect(events(out)).toEqual(expect.arrayContaining([expect.objectContaining({ event: "reset_link.relayed", count: 1 })]));
  });

  it("keeps going after a failed send and counts existing jobs apart", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { boss, sent } = fakeBoss(
      [],
      async (id) => {
        if (id === link("01").id) throw new Error("connection reset");
        return id === link("02").id ? null : id;
      },
      [link("01"), link("02"), link("03")],
    );
    const relay = startOutboxRelay(boss, { intervalMs: 3_600_000 });
    expect(await relay.tick()).toBe(1);
    await relay.stop();
    expect(sent).toEqual([link("01").id, link("02").id, link("03").id]);
    expect(events(err)).toEqual([expect.objectContaining({ event: "reset_link.relay_send_failed", linkId: link("01").id })]);
    expect(events(out)).toEqual([expect.objectContaining({ event: "reset_link.relayed", count: 1, existing: 1, failed: 1 })]);
  });
});
