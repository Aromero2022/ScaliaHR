import { parseObjectKey, type ObjectStore } from "@scaliahr/storage";
import pg from "pg";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import { errorFields, log } from "./log.js";
import { QUEUES } from "./queues.js";

/**
 * D75 (Phase 11, PR 7a): storage.sweep keeps the tenant-files bucket and
 * public.stored_files in step. A pass:
 *
 * 1. Purge: storage_purge() stamps purged_at on files soft-deleted more than
 *    30 days ago and returns their keys; the bytes are deleted after the stamp,
 *    so a live row (purged_at null) always has its bytes. If a delete fails, the
 *    bytes are an orphan of the next pass.
 * 2. Orphans: the bucket's objects older than 24 hours whose key no live row
 *    names (storage_unknown_keys) are deleted: an upload whose transaction
 *    failed, or bytes a purge left behind. A key outside the server's format is
 *    never deleted, only counted.
 *
 * The pass holds a session advisory lock on its own connection; the tenant
 * restore (scripts/restore-tenant.mjs) and the full backup
 * (scripts/backup-full.sh) take the same lock, so the sweep never deletes bytes
 * a restore has just written or a backup is copying. A pass that finds the lock
 * taken does nothing. The logs carry counts, never keys.
 */

/** The lock's key, the same in scripts/restore-tenant.mjs and scripts/backup-full.sh. */
export const STORAGE_LOCK_KEY_SQL = "hashtextextended('scaliahr.tenant-files', 0)";
export const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const PURGE_BATCH = 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface SweepResult {
  /** True when another process held the lock and the pass did nothing. */
  skipped: boolean;
  purged: number;
  orphans: number;
  /** Objects older than 24 hours whose key is not in the server's format: kept, and counted. */
  foreignKeys: number;
}

export interface SweepSql {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

const PurgedRows = z.array(z.object({ id: z.guid(), key: z.string() }).strict());
const UnknownRows = z.array(z.object({ key: z.string() }).strict());

/** One pass, on a connection that already holds the lock. Exported for its unit test. */
export async function sweepPass(sql: SweepSql, store: ObjectStore, now: Date): Promise<Omit<SweepResult, "skipped">> {
  let purged = 0;
  for (;;) {
    const { rows } = await sql.query("SELECT id::text AS id, key FROM public.storage_purge($1)", [PURGE_BATCH]);
    const batch = PurgedRows.parse(rows);
    for (const { key } of batch) {
      await store.delete(key);
      purged += 1;
    }
    if (batch.length < PURGE_BATCH) break;
  }

  let orphans = 0;
  let foreignKeys = 0;
  const cutoff = now.getTime() - ORPHAN_AGE_MS;
  let token: string | null = null;
  do {
    const page = await store.list(token);
    const old = page.objects.filter((object) => object.lastModified.getTime() < cutoff).map((object) => object.key);
    const keys = old.filter((key) => parseObjectKey(key) !== null);
    foreignKeys += old.length - keys.length;
    if (keys.length > 0) {
      const { rows } = await sql.query("SELECT key FROM public.storage_unknown_keys($1::text[]) AS key", [keys]);
      const asked = new Set(keys);
      for (const { key } of UnknownRows.parse(rows)) {
        if (!asked.has(key)) throw new Error("storage_unknown_keys returned a key it was not asked about");
        await store.delete(key);
        orphans += 1;
      }
    }
    token = page.nextToken;
  } while (token);

  return { purged, orphans, foreignKeys };
}

/** A pass on a connection of its own, under the bucket's lock. */
export async function sweepStorage(databaseUrl: string, store: ObjectStore, now: Date = new Date()): Promise<SweepResult> {
  const client = new pg.Client({ connectionString: databaseUrl, application_name: "scaliahr-storage-sweep" });
  await client.connect();
  try {
    const { rows } = await client.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock(${STORAGE_LOCK_KEY_SQL}) AS locked`);
    if (!rows[0]?.locked) return { skipped: true, purged: 0, orphans: 0, foreignKeys: 0 };
    try {
      return { skipped: false, ...(await sweepPass(client, store, now)) };
    } finally {
      await client.query(`SELECT pg_advisory_unlock(${STORAGE_LOCK_KEY_SQL})`);
    }
  } finally {
    await client.end();
  }
}

/**
 * pg-boss scheduling stays off (D17): a timer asks for a sweep when the worker
 * starts and every hour. The queue's «exclusive» policy keeps at most one job
 * waiting or running, so a request while one is there is dropped (send
 * returns null).
 */
export function startStorageSweep(boss: PgBoss, intervalMs: number = SWEEP_INTERVAL_MS): { stop(): void } {
  const request = () =>
    void boss.send(QUEUES.storageSweep, {}).catch((error: unknown) => {
      log("error", "storage.sweep_request_failed", { error: errorFields(error) });
    });
  request();
  const timer = setInterval(request, intervalMs);
  timer.unref();
  boss.on("stopped", () => clearInterval(timer));
  return { stop: () => clearInterval(timer) };
}
