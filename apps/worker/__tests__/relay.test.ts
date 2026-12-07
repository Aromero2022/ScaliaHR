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

function fakeBoss(claimed: Claimed[], send: (id: string) => Promise<string | null>) {
  const sent: string[] = [];
  const payloads: unknown[] = [];
  const boss = {
    getDb: () => ({ executeSql: async () => ({ rows: claimed.map((row) => ({ job_id: row.id, ...row })) }) }),
    send: async (_queue: string, data: unknown, options: { id: string }) => {
      sent.push(options.id);
      payloads.push(data);
      return send(options.id);
    },
    on: () => boss,
  };
  return { boss: boss as unknown as PgBoss, sent, payloads };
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
