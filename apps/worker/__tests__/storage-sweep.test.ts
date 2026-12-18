import { randomUUID } from "node:crypto";
import type { ListedObject, ObjectStore } from "@scaliahr/storage";
import { describe, expect, it, vi } from "vitest";
import { ORPHAN_AGE_MS, sweepPass, type SweepSql } from "../src/storage-sweep.js";

// D75 (PR 7a): one pass of storage.sweep against a fake bucket and fake SQL.
// The functions themselves (storage_purge, storage_unknown_keys) and the lock
// are tested against the local database in integration/storage-sweep.test.ts.

const NOW = new Date("2026-12-18T12:00:00Z");
const OLD = new Date(NOW.getTime() - ORPHAN_AGE_MS - 1);
const FRESH = new Date(NOW.getTime() - ORPHAN_AGE_MS + 60_000);

const key = (tenantId = randomUUID()) => `${tenantId}/logo/${randomUUID()}.png`;

function fakeStore(pages: ListedObject[][]): ObjectStore & { deleted: string[] } {
  const deleted: string[] = [];
  return {
    deleted,
    put: vi.fn(),
    get: vi.fn(),
    getBytes: vi.fn(),
    delete: vi.fn(async (k: string) => {
      deleted.push(k);
    }),
    list: vi.fn(async (token?: string | null) => {
      const index = token ? Number(token) : 0;
      return { objects: pages[index] ?? [], nextToken: index + 1 < pages.length ? String(index + 1) : null };
    }),
  };
}

function fakeSql(purged: { id: string; key: string }[][], unknown: (keys: string[]) => string[]): SweepSql & { calls: string[] } {
  const calls: string[] = [];
  let purgeCall = 0;
  return {
    calls,
    query: vi.fn(async (text: string, values?: unknown[]) => {
      calls.push(text);
      if (text.includes("storage_purge")) return { rows: purged[purgeCall++] ?? [] };
      if (text.includes("storage_unknown_keys")) return { rows: unknown(values![0] as string[]).map((k) => ({ key: k })) };
      throw new Error(`unexpected SQL: ${text}`);
    }),
  };
}

describe("sweepPass", () => {
  it("deletes the bytes of the purged rows after storage_purge stamps them", async () => {
    const purgedKeys = [key(), key()];
    const store = fakeStore([[]]);
    const sql = fakeSql([purgedKeys.map((k) => ({ id: randomUUID(), key: k }))], () => []);
    const result = await sweepPass(sql, store, NOW);
    expect(result).toEqual({ purged: 2, orphans: 0, foreignKeys: 0 });
    expect(store.deleted).toEqual(purgedKeys);
    // The stamp comes first: the purge's SQL runs before any delete.
    expect(sql.calls[0]).toContain("storage_purge");
  });

  it("asks storage_purge again while a batch comes back full", async () => {
    const full = Array.from({ length: 1000 }, () => ({ id: randomUUID(), key: key() }));
    const store = fakeStore([[]]);
    const sql = fakeSql([full, [{ id: randomUUID(), key: key() }]], () => []);
    expect((await sweepPass(sql, store, NOW)).purged).toBe(1001);
    expect(sql.calls.filter((call) => call.includes("storage_purge"))).toHaveLength(2);
  });

  it("deletes only objects older than 24 hours that no live row names", async () => {
    const orphan = key();
    const known = key();
    const fresh = key();
    const store = fakeStore([
      [
        { key: orphan, size: 10, lastModified: OLD },
        { key: known, size: 10, lastModified: OLD },
        { key: fresh, size: 10, lastModified: FRESH },
      ],
    ]);
    const asked: string[][] = [];
    const sql = fakeSql([[]], (keys) => {
      asked.push(keys);
      return keys.filter((k) => k === orphan);
    });
    const result = await sweepPass(sql, store, NOW);
    expect(result).toEqual({ purged: 0, orphans: 1, foreignKeys: 0 });
    expect(store.deleted).toEqual([orphan]);
    // The fresh object (an upload whose transaction may still commit) is never even asked about.
    expect(asked).toEqual([[orphan, known]]);
  });

  it("keeps and counts keys outside the server's format, on every page", async () => {
    const orphan = key();
    const store = fakeStore([
      [{ key: "notes/readme.txt", size: 1, lastModified: OLD }],
      [
        { key: `${randomUUID()}/logo/${randomUUID()}.svg`, size: 1, lastModified: OLD },
        { key: orphan, size: 1, lastModified: OLD },
      ],
    ]);
    const sql = fakeSql([[]], (keys) => keys);
    const result = await sweepPass(sql, store, NOW);
    expect(result).toEqual({ purged: 0, orphans: 1, foreignKeys: 2 });
    expect(store.deleted).toEqual([orphan]);
    expect(store.list).toHaveBeenCalledTimes(2);
  });

  it("refuses an answer that names a key it was not asked about", async () => {
    const store = fakeStore([[{ key: key(), size: 1, lastModified: OLD }]]);
    const sql = fakeSql([[]], () => [key()]);
    await expect(sweepPass(sql, store, NOW)).rejects.toThrow(/not asked about/);
    expect(store.deleted).toEqual([]);
  });

  it("stops at the first failed delete, so the job is retried", async () => {
    const store = fakeStore([[]]);
    vi.mocked(store.delete).mockRejectedValueOnce(new Error("storage: request_failed (503)"));
    const sql = fakeSql([[{ id: randomUUID(), key: key() }]], () => []);
    await expect(sweepPass(sql, store, NOW)).rejects.toThrow(/request_failed/);
  });
});
