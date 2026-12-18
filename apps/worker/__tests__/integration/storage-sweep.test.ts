import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
import pg from "pg";
import { STORAGE_LOCK_KEY_SQL, sweepStorage } from "../../src/storage-sweep.js";

/**
 * D75 (Phase 11, PR 7a): storage.sweep against the local Supabase stack, as
 * worker_app, with the bucket's real S3 endpoint. The sweep never deletes the
 * bytes of a live row; it deletes orphans only once they are 24 hours old,
 * purges a soft-deleted file 30 days after its delete, keeps a key outside the
 * server's format, and does nothing while another process holds the bucket's
 * lock. «24 hours later» is the pass's `now`, since S3 sets the objects' dates.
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
const supabaseUrl = localUrl("SUPABASE_URL");
localUrl("STORAGE_S3_URL");
const store = createObjectStore(storageConfigFromEnv(process.env));
const admin = new pg.Client({ connectionString: adminUrl });

const DAY_MS = 24 * 60 * 60 * 1000;
const tenantId = randomUUID();
const userId = randomUUID();
const writtenKeys: string[] = [];

type FileState = "live" | "deleted_yesterday" | "deleted_31_days_ago" | "purged";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function putBytes(key: string): Promise<void> {
  await store.put(key, randomBytes(512), "image/png");
  writtenKeys.push(key);
}

/** A row in a given state and its bytes; the guard stamps dates from now(), so the row is written with triggers off. */
async function storedFile(state: FileState): Promise<{ id: string; key: string }> {
  const id = randomUUID();
  const key = `${tenantId}/logo/${id}.png`;
  const bytes = randomBytes(512);
  const deletedAgo = { live: null, deleted_yesterday: 1, deleted_31_days_ago: 31, purged: 40 }[state];
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(
      `INSERT INTO public.stored_files
         (id, tenant_id, purpose, content_type, byte_size, width, height, sha256, created_by, deleted_at, deleted_by, purged_at)
       VALUES ($1, $2, 'logo', 'image/png', $3, 32, 32, $4, $5,
               now() - make_interval(days => $6::int), CASE WHEN $6::int IS NULL THEN NULL ELSE $5::uuid END,
               CASE WHEN $7 THEN now() - interval '9 days' END)`,
      [id, tenantId, bytes.byteLength, sha256(bytes), userId, deletedAgo, state === "purged"],
    );
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
  await store.put(key, bytes, "image/png");
  writtenKeys.push(key);
  return { id, key };
}

const exists = async (key: string) => (await store.getBytes(key)) !== null;

/**
 * An object under a key the adapter refuses to write (StorageError invalid_key), put, read and removed through the
 * local Storage REST API with the local service_role key, as bytes from outside the server would be.
 */
function foreignObject(method: "POST" | "GET" | "DELETE", key: string, body?: Buffer): Promise<Response> {
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_ROLE_KEY is missing: source scripts/supabase-test-env.sh first.");
  const path = method === "GET" ? "object/authenticated" : "object";
  return fetch(`${supabaseUrl}/storage/v1/${path}/tenant-files/${key}`, {
    method,
    headers: { Authorization: `Bearer ${serviceKey}`, apikey: serviceKey, ...(body ? { "Content-Type": "image/png" } : {}) },
    body: body ? new Uint8Array(body) : undefined,
  });
}
const purgedAt = async (id: string) =>
  (await admin.query<{ purged_at: Date | null }>("SELECT purged_at FROM public.stored_files WHERE id = $1", [id])).rows[0]
    ?.purged_at ?? null;

beforeAll(async () => {
  await admin.connect();
  const slug = `it-${tenantId.slice(0, 8)}`;
  await admin.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $3)", [tenantId, `Sweep ${slug}`, slug]);
  await admin.query(
    `INSERT INTO public.users (id, tenant_id, email, first_name, last_name, status)
     VALUES ($1, $2, $3, 'Sweep', 'Test', 'ACTIVE')`,
    [userId, tenantId, `sweep-${slug}@example.test`],
  );
});

afterAll(async () => {
  const failures: unknown[] = [];
  try {
    for (const key of writtenKeys) await store.delete(key).catch((error: unknown) => failures.push(error));
    await admin.query("BEGIN");
    await admin.query("SET LOCAL session_replication_role = replica");
    const { rows } = await admin.query<{ table_name: string }>(
      "SELECT table_name FROM public.tenant_backup_tables() WHERE parent_table IS NULL AND table_name <> 'tenants'",
    );
    for (const { table_name } of rows) await admin.query(`DELETE FROM public.${table_name} WHERE tenant_id = $1`, [tenantId]);
    await admin.query("DELETE FROM public.tenants WHERE id = $1", [tenantId]);
    await admin.query("COMMIT");
  } catch (error) {
    failures.push(error);
    await admin.query("ROLLBACK").catch((rollback: unknown) => failures.push(rollback));
  } finally {
    await admin.end();
  }
  if (failures.length > 0) throw new AggregateError(failures, "the sweep fixtures were not all removed");
});

/** A pass that must run: a skipped one fails here, so a count is never read from it. */
async function sweepRan(now: Date) {
  const result = await sweepStorage(workerUrl, store, now);
  if (result.skipped) throw new Error("the sweep was skipped: another process held the bucket's lock");
  return result;
}

describe("storage.sweep against the local stack (D75, PR 7a)", () => {
  it("keeps every live file and purges only files deleted more than 30 days ago", async () => {
    const live = await storedFile("live");
    const yesterday = await storedFile("deleted_yesterday");
    const expired = await storedFile("deleted_31_days_ago");
    const orphan = `${tenantId}/logo/${randomUUID()}.png`;
    await putBytes(orphan);

    const first = await sweepRan(new Date());
    expect(first.purged).toBeGreaterThanOrEqual(1);
    expect(await purgedAt(expired.id)).not.toBeNull();
    expect(await exists(expired.key)).toBe(false);
    expect(await purgedAt(yesterday.id)).toBeNull();
    expect(await exists(yesterday.key)).toBe(true);
    expect(await exists(live.key)).toBe(true);
    // An orphan written a moment ago may be an upload whose transaction is still open.
    expect(await exists(orphan)).toBe(true);

    const later = await sweepRan(new Date(Date.now() + DAY_MS + 60_000));
    expect(later.orphans).toBeGreaterThanOrEqual(1);
    expect(await exists(orphan)).toBe(false);
    expect(await exists(live.key)).toBe(true);
    expect(await exists(yesterday.key)).toBe(true);
  });

  it("deletes, after 24 hours, the bytes a purge left behind, and keeps a key outside the server's format", async () => {
    const leftBehind = await storedFile("purged");
    const foreign = `${tenantId}/notes-${randomUUID()}.png`;
    await expect(store.put(foreign, randomBytes(8), "image/png")).rejects.toMatchObject({ code: "invalid_key" });
    const put = await foreignObject("POST", foreign, randomBytes(512));
    expect(put.status).toBe(200);
    try {
      const result = await sweepRan(new Date(Date.now() + DAY_MS + 60_000));
      expect(result.foreignKeys).toBeGreaterThanOrEqual(1);
      expect(await exists(leftBehind.key)).toBe(false);
      expect((await foreignObject("GET", foreign)).status).toBe(200);
    } finally {
      await foreignObject("DELETE", foreign);
    }
  });

  it("does nothing while another process holds the bucket's lock", async () => {
    const expired = await storedFile("deleted_31_days_ago");
    const orphan = `${tenantId}/banner/${randomUUID()}.png`;
    await putBytes(orphan);
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    try {
      await holder.query(`SELECT pg_advisory_lock(${STORAGE_LOCK_KEY_SQL})`);
      const result = await sweepStorage(workerUrl, store, new Date(Date.now() + DAY_MS + 60_000));
      expect(result).toEqual({ skipped: true });
      expect(await purgedAt(expired.id)).toBeNull();
      expect(await exists(expired.key)).toBe(true);
      expect(await exists(orphan)).toBe(true);
    } finally {
      await holder.query(`SELECT pg_advisory_unlock(${STORAGE_LOCK_KEY_SQL})`);
      await holder.end();
    }
    const after = await sweepStorage(workerUrl, store, new Date(Date.now() + DAY_MS + 60_000));
    expect(after.skipped).toBe(false);
    expect(await purgedAt(expired.id)).not.toBeNull();
    expect(await exists(orphan)).toBe(false);
  });

  it("runs one sweep at a time: the queue is «exclusive», with two retries, an hour to run and the dead letter queue", async () => {
    // startStorageSweep asks every hour; «exclusive» keeps at most one job waiting or running, so the requests
    // neither pile up nor run two passes at once (D75).
    const { rows } = await admin.query(
      "SELECT policy, retry_limit, retry_delay, retry_backoff, expire_seconds, dead_letter FROM pgboss.queue WHERE name = 'storage.sweep'",
    );
    expect(rows).toEqual([
      { policy: "exclusive", retry_limit: 2, retry_delay: 60, retry_backoff: true, expire_seconds: 3600, dead_letter: "system.dead_letter" },
    ]);
  });

  it("reaches stored_files as worker_app through the two functions only", async () => {
    const worker = new pg.Client({ connectionString: workerUrl });
    await worker.connect();
    try {
      const read = await worker.query("SELECT 1 FROM public.stored_files LIMIT 1").catch((error: { code?: string }) => error);
      expect((read as { code?: string }).code).toBe("42501");
      const tooMany = await worker
        .query("SELECT * FROM public.storage_unknown_keys($1::text[])", [Array.from({ length: 1001 }, () => "x")])
        .catch((error: { code?: string }) => error);
      expect((tooMany as { code?: string }).code).toBe("22023");
    } finally {
      await worker.end();
    }
  });
});
