import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import sharp from "sharp";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D75 (Phase 11, PR 7a): the tenants' files against the local database and the local Storage.
 *
 * - public.stored_files: RLS and FORCE, who holds which privilege, no DELETE for anyone, the CHECKs of each
 *   purpose, the generated key, the guard, and the bucket private with no policy for anon or authenticated;
 *   the migration's own insert, run over a bucket left unsafe, sets its privacy and limits again.
 * - Storage itself: anon and authenticated, through its REST API and PostgREST's storage schema, can neither
 *   list, read, upload, sign nor create a bucket; S3 refuses a request without the server's keys.
 * - The StorageAdapter (lib/storage/store.ts): write, record, read with the hash checked, soft delete, and
 *   nothing across tenants.
 * - GET /api/files/<id>: the bytes for the person the link was signed for; every other request the same 404.
 *
 * The link secret and every image are generated at run time.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;
process.env.STORAGE_LINK_SECRET = randomBytes(32).toString("base64url");

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
const mockReportError = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-files" }) }));
vi.mock("@/lib/log/report", () => ({ reportError: (...args: unknown[]) => mockReportError(...args) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-files", "x-forwarded-for": "203.0.113.75" }) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { GET } = await import("@/app/api/files/[fileId]/route");
const { storeObject, recordStoredFile, softDeleteStoredFile, readStoredFile, StoredFileCorrupt } = await import("@/lib/storage/store");
const { ImageRejected } = await import("@/lib/storage/image");
const { PURPOSE_LIMITS } = await import("@/lib/storage/purposes");
const { signedFileUrl, FILE_LINK_TTL_SECONDS } = await import("@/lib/storage/signed-link");
const { asSession } = await import("@/lib/workflows/engine");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);
const store = createObjectStore(storageConfigFromEnv(process.env));

let a: TestTenant;
let b: TestTenant;
/** Every key this suite wrote to the bucket, removed at the end. */
const writtenKeys: string[] = [];

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const scope = (tenant: TestTenant, user: TestUser) => ({ userId: user.authId, tenantId: tenant.id, aal: "aal2" as const });

function png(width = 64, height = 32): Promise<Buffer> {
  const [r, g, bl] = randomBytes(3);
  return sharp({ create: { width, height, channels: 3, background: { r: r!, g: g!, b: bl! } } }).png().toBuffer();
}

/** A logo of the tenant, stored and recorded by the person, as 7e's Server Actions will. */
async function storeLogo(tenant: TestTenant, user: TestUser) {
  const staged = await storeObject({ tenantId: tenant.id, purpose: "logo", bytes: await png() });
  writtenKeys.push(staged.key);
  await asSession(scope(tenant, user), (tx) => recordStoredFile(tx, staged));
  return staged;
}

/** Runs `sql` in a transaction that is rolled back, with the claims given; the SQLSTATE it failed with, or the rows. */
async function attempt(
  client: pg.Client,
  sql: string,
  params: unknown[] = [],
  claims: Record<string, unknown> | null = null,
  replica = false,
): Promise<{ code: string | null; rows: Record<string, unknown>[]; rowCount: number }> {
  await client.query("BEGIN");
  try {
    if (claims) await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    if (replica) await client.query("SET LOCAL session_replication_role = replica");
    const result = await client.query(sql, params);
    return { code: null, rows: result.rows, rowCount: result.rowCount ?? 0 };
  } catch (error) {
    return { code: (error as { code?: string }).code ?? "unknown", rows: [], rowCount: 0 };
  } finally {
    await client.query("ROLLBACK");
  }
}

const claimsOf = (tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") => ({
  sub: user.authId,
  tenant_id: tenant.id,
  role: "authenticated",
  ...(aal === "aal2" ? { aal } : {}),
});

const INSERT = `INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING key, created_by::text AS created_by`;
const row = (tenantId: string, purpose = "logo", contentType = "image/png", size = 100, width = 10, height = 10) => [
  randomUUID(),
  tenantId,
  purpose,
  contentType,
  size,
  width,
  height,
  randomBytes(32).toString("hex"),
];

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  // PR 7c (D75): writing stored_files asks for admin.manage_theme (edit) too, by RESTRICTIVE policies. The writer of
  // each tenant gets it; a.manager gets the view level only.
  for (const tenant of [a, b]) {
    await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, [["admin.manage_theme", "edit"]], "self"), tenant.admin.userId);
  }
  await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin.manage_theme", "view"]], "self"), a.manager.userId);
});

afterAll(async () => {
  try {
    for (const key of writtenKeys) await store.delete(key);
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

describe("stored_files and the bucket: privileges (D75)", () => {
  it("keeps the bucket private, with no policy that lets anon or authenticated in", async () => {
    const { rows } = await db.query(
      "SELECT public, file_size_limit, allowed_mime_types FROM storage.buckets WHERE id = 'tenant-files'",
    );
    expect(rows).toEqual([{ public: false, file_size_limit: "4194304", allowed_mime_types: ["image/png", "image/webp"] }]);
    const { rows: policies } = await db.query(
      `SELECT policyname FROM pg_policies WHERE schemaname = 'storage' AND tablename IN ('objects', 'buckets')
         AND roles && ARRAY['public', 'anon', 'authenticated']::name[]`,
    );
    expect(policies).toEqual([]);
  });

  // scripts/db-reset-sync.sh replays the migration where the bucket already exists (CI's «DB reset sync test»).
  it("the migration's insert, run over a bucket left public, bigger and open to SVG, sets all three again", async () => {
    const migration = readFileSync(
      path.resolve(__dirname, "../../../../supabase/migrations/20270103000100_d75_stored_files.sql"),
      "utf-8",
    );
    const insert = /INSERT INTO storage\.buckets[\s\S]*?;/.exec(migration)?.[0] ?? "";
    expect(insert).toContain("ON CONFLICT (id) DO UPDATE");
    await db.query("BEGIN");
    try {
      const poisoned = await db.query(
        `UPDATE storage.buckets SET public = true, file_size_limit = 1073741824,
           allowed_mime_types = ARRAY['image/svg+xml', 'image/png'] WHERE id = 'tenant-files'`,
      );
      expect(poisoned.rowCount).toBe(1);
      await db.query(insert);
      const { rows } = await db.query(
        "SELECT public, file_size_limit, allowed_mime_types FROM storage.buckets WHERE id = 'tenant-files'",
      );
      expect(rows).toEqual([{ public: false, file_size_limit: "4194304", allowed_mime_types: ["image/png", "image/webp"] }]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("forces RLS, and grants SELECT to prisma_app and service_role, and nothing else on the table", async () => {
    const { rows: rls } = await db.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.stored_files'::regclass",
    );
    expect(rls).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    const { rows } = await db.query<{ role: string; privilege: string }>(
      `SELECT r AS role, p AS privilege
         FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app', 'email_enqueuer']) r,
              unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
        WHERE has_table_privilege(r, 'public.stored_files', p) ORDER BY 1, 2`,
    );
    expect(rows).toEqual([
      { role: "prisma_app", privilege: "SELECT" },
      { role: "service_role", privilege: "SELECT" },
    ]);
  });

  it("lets prisma_app insert the file's description (and, PR 7e-2b, a copy's source) and update deleted_at, and no other column", async () => {
    const { rows } = await db.query<{ column_name: string; ins: boolean; upd: boolean }>(
      `SELECT column_name, has_column_privilege('prisma_app', 'public.stored_files', column_name, 'INSERT') AS ins,
              has_column_privilege('prisma_app', 'public.stored_files', column_name, 'UPDATE') AS upd
         FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'stored_files' ORDER BY 1`,
    );
    expect(rows.filter((r) => r.ins).map((r) => r.column_name)).toEqual(
      ["byte_size", "content_type", "height", "id", "purpose", "sha256", "source_file_id", "tenant_id", "width"],
    );
    expect(rows.filter((r) => r.upd).map((r) => r.column_name)).toEqual(["deleted_at"]);
  });

  it("lets only worker_app run the sweep's functions, and nobody the guard", async () => {
    const { rows } = await db.query<{ role: string; fn: string }>(
      `SELECT r AS role, f AS fn
         FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'prisma_app', 'worker_app', 'email_enqueuer']) r,
              unnest(ARRAY['public.storage_unknown_keys(text[])', 'public.storage_purge(integer)', 'public.stored_file_guard()']) f
        WHERE has_function_privilege(r, f, 'EXECUTE') ORDER BY 1, 2`,
    );
    expect(rows).toEqual([
      { role: "worker_app", fn: "public.storage_purge(integer)" },
      { role: "worker_app", fn: "public.storage_unknown_keys(text[])" },
    ]);
  });
});

describe("stored_files: what a row can say (D75)", () => {
  // The CHECKs hold whatever the guard does: checked here with triggers off, as postgres.
  it.each([
    ["logo", "image/png", 1_048_576, 2000, 2000, null],
    ["logo", "image/png", 1_048_577, 10, 10, "23514"],
    ["logo", "image/png", 100, 2001, 10, "23514"],
    ["favicon", "image/png", 262_144, 512, 512, null],
    ["favicon", "image/png", 262_145, 16, 16, "23514"],
    ["favicon", "image/png", 100, 64, 32, "23514"],
    ["favicon", "image/png", 100, 513, 513, "23514"],
    // PR 7e-2a: a favicon is a square PNG of 32 to 512 px, up to 256 KB.
    ["favicon", "image/png", 100, 32, 32, null],
    ["favicon", "image/png", 100, 31, 31, "23514"],
    ["favicon", "image/webp", 100, 64, 64, "23514"],
    ["favicon", "image/png", 262_144, 512, 512, null],
    ["favicon", "image/png", 100, 513, 513, "23514"],
    ["favicon", "image/png", 100, 64, 65, "23514"],
    ["favicon", "image/png", 262_145, 64, 64, "23514"],
    ["banner", "image/webp", 2_097_152, 3000, 1000, null],
    ["banner", "image/webp", 100, 3000, 1001, "23514"],
    ["login_background", "image/webp", 4_194_304, 3840, 2160, null],
    ["glass_background", "image/png", 100, 3841, 10, "23514"],
    ["glass_background", "image/png", 4_194_305, 10, 10, "23514"],
    ["logo", "image/png", 0, 10, 10, "23514"],
    ["avatar", "image/png", 100, 10, 10, "23514"],
    ["logo", "image/svg+xml", 100, 10, 10, "23514"],
  ])("%s, %s, %i bytes, %ix%i → %s", async (purpose, contentType, size, width, height, expected) => {
    const values = row(a.id, purpose, contentType, size, width, height);
    const result = await attempt(
      db,
      `INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [...values, a.admin.userId],
      null,
      true,
    );
    expect(result.code).toBe(expected);
  });

  // The same numbers, read from PURPOSE_LIMITS: if the app's limits and stored_files_limits_check drift apart, an
  // image the app accepts could fail at the INSERT (or the database could take one the app refuses).
  it.each(Object.keys(PURPOSE_LIMITS))("%s: the database takes exactly PURPOSE_LIMITS", async (purpose) => {
    const limits = PURPOSE_LIMITS[purpose as keyof typeof PURPOSE_LIMITS];
    // PR 7e-2b: a copy names its source (stored_files_source_check); with triggers off, any id stands for one.
    const source = purpose === "email_logo" ? randomUUID() : null;
    const insert = async (size: number, width: number, height: number, contentType = "image/png") =>
      (
        await attempt(
          db,
          `INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256, created_by, source_file_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [...row(a.id, purpose, contentType, size, width, height), a.admin.userId, source],
          null,
          true,
        )
      ).code;
    expect(await insert(limits.maxBytes, limits.maxWidth, limits.maxHeight)).toBeNull();
    expect(await insert(limits.maxBytes + 1, 1, 1)).toBe("23514");
    expect(await insert(1, limits.maxWidth + 1, limits.square ? limits.maxWidth + 1 : 1)).toBe("23514");
    expect(await insert(1, 1, limits.maxHeight + 1)).toBe("23514");
    if (limits.square) expect(await insert(1, 2, 1)).toBe("23514");
    else expect(await insert(1, 2, 1)).toBeNull();
    // PR 7e-2a: the smallest side and the PNG-only purposes, as the app holds them.
    if (limits.minSide !== undefined) {
      expect(await insert(1, limits.minSide, limits.minSide)).toBeNull();
      expect(await insert(1, limits.minSide - 1, limits.minSide - 1)).toBe("23514");
    }
    expect(await insert(1, limits.maxWidth, limits.maxHeight, "image/webp")).toBe(limits.pngOnly === true ? "23514" : null);
  });

  it("refuses a SHA-256 that is not 64 lowercase hex characters", async () => {
    for (const hash of ["A".repeat(64), "a".repeat(63), "g".repeat(64)]) {
      const values = row(a.id);
      values[7] = hash;
      const result = await attempt(db, `${INSERT.split(" RETURNING")[0]}`, values, claimsOf(a, a.admin));
      expect(result.code, hash).toBe("23514");
    }
  });

  it("computes the key from the row, and the author from the session", async () => {
    const values = row(a.id, "banner", "image/webp");
    const result = await attempt(app, INSERT, values, claimsOf(a, a.admin));
    expect(result.code).toBeNull();
    expect(result.rows).toEqual([{ key: `${a.id}/banner/${values[0]}.webp`, created_by: a.admin.userId }]);
    // Nobody names the key, nor (prisma_app) the author.
    const named = await attempt(
      db,
      "INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256, key) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'x')",
      row(a.id),
      claimsOf(a, a.admin),
    );
    expect(named.code).toBe("428C9");
    const author = await attempt(
      app,
      "INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [...row(a.id), a.employee.userId],
      claimsOf(a, a.admin),
    );
    expect(author.code).toBe("42501");
  });

  it("refuses an insert without a session's person, or one that starts deleted", async () => {
    // A signed-in session whose person is not one of the tenant's: the
    // guard has no author to stamp.
    const stranger = { sub: randomUUID(), tenant_id: a.id, role: "authenticated", aal: "aal2" };
    expect((await attempt(db, INSERT, row(a.id), stranger)).code).toBe("42501");
    const deleted = await attempt(
      db,
      "INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256, deleted_at, deleted_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), $9)",
      [...row(a.id), a.admin.userId],
      claimsOf(a, a.admin),
    );
    expect(deleted.code).toBe("42501");
  });

  it("freezes what describes the file, deletes once, and purges only after a delete", async () => {
    const staged = await storeLogo(a, a.admin);
    const update = (set: string) => attempt(db, `UPDATE public.stored_files SET ${set} WHERE id = $1 RETURNING deleted_by::text AS deleted_by, deleted_at`, [staged.id], claimsOf(a, a.employee));
    for (const set of ["sha256 = repeat('0', 64)", "byte_size = 1", "purpose = 'banner'", "tenant_id = gen_random_uuid()", "created_by = NULL", "purged_at = now()"]) {
      expect((await update(set)).code, set).toBe("42501");
    }
    // The guard stamps now() and the session's person, whatever the statement said.
    const deleted = await update("deleted_at = '2000-01-01'");
    expect(deleted.code).toBeNull();
    expect(deleted.rows[0]?.deleted_by).toBe(a.employee.userId);
    expect(new Date(deleted.rows[0]?.deleted_at as string).getFullYear()).toBeGreaterThan(2000);
  });

  it("lets prisma_app write only its tenant's rows at AAL2, and nobody delete a row", async () => {
    expect((await attempt(app, INSERT, row(a.id), claimsOf(a, a.admin, "aal1"))).code).toBe("42501");
    // PR 7c: at AAL2 without admin.manage_theme, or with its view level only, neither an insert nor a soft delete.
    expect((await attempt(app, INSERT, row(a.id), claimsOf(a, a.employee))).code).toBe("42501");
    expect((await attempt(app, INSERT, row(a.id), claimsOf(a, a.manager))).code).toBe("42501");
    const kept = await storeLogo(a, a.admin);
    const softDeleteKept = "UPDATE public.stored_files SET deleted_at = now() WHERE id = $1";
    expect((await attempt(app, softDeleteKept, [kept.id], claimsOf(a, a.employee))).rowCount).toBe(0);
    expect((await attempt(app, softDeleteKept, [kept.id], claimsOf(a, a.manager))).rowCount).toBe(0);
    expect((await attempt(app, softDeleteKept, [kept.id], claimsOf(a, a.admin))).rowCount).toBe(1);
    expect((await attempt(app, INSERT, row(b.id), claimsOf(a, a.admin))).code).toBe("42501");

    const staged = await storeLogo(b, b.admin);
    const softDelete = "UPDATE public.stored_files SET deleted_at = now() WHERE id = $1";
    expect((await attempt(app, softDelete, [staged.id], claimsOf(a, a.admin))).rowCount).toBe(0);
    expect((await attempt(app, softDelete, [staged.id], claimsOf(b, b.admin, "aal1"))).rowCount).toBe(0);
    expect((await attempt(app, softDelete, [staged.id], claimsOf(b, b.admin))).rowCount).toBe(1);
    expect((await attempt(app, "SELECT id FROM public.stored_files WHERE id = $1", [staged.id], claimsOf(a, a.admin))).rows).toEqual([]);
    expect((await attempt(app, "SELECT id FROM public.stored_files WHERE id = $1", [staged.id], claimsOf(b, b.admin))).rows).toHaveLength(1);

    for (const client of [app, db]) {
      const role = client === app ? null : "service_role";
      const sql = role ? "SET LOCAL ROLE service_role; DELETE FROM public.stored_files WHERE id = '" + staged.id + "'" : "DELETE FROM public.stored_files WHERE id = $1";
      const result = await attempt(client, sql, role ? [] : [staged.id], claimsOf(b, b.admin));
      expect(result.code, role ?? "prisma_app").toBe("42501");
    }
    const viaApi = await b.admin.client.from("stored_files").delete().eq("id", staged.id).select("id");
    expect(viaApi.error?.code).toBe("42501");
    const readViaApi = await b.admin.client.from("stored_files").select("id").eq("id", staged.id);
    expect(readViaApi.error?.code).toBe("42501");
  });
});

describe("Storage, reached as anon or as a signed-in person (D75)", () => {
  it("lists, reads, signs and uploads nothing, and creates no bucket", async () => {
    const staged = await storeLogo(a, a.admin);
    for (const [who, client] of [["anon", world.anon], ["authenticated", a.admin.client]] as const) {
      const bucket = client.storage.from("tenant-files");
      const listed = await bucket.list(a.id);
      expect(listed.data ?? [], who).toEqual([]);
      expect((await bucket.download(staged.key)).error, who).not.toBeNull();
      expect((await bucket.createSignedUrl(staged.key, 60)).error, who).not.toBeNull();
      const publicUrl = bucket.getPublicUrl(staged.key).data.publicUrl;
      expect((await fetch(publicUrl)).status, who).not.toBe(200);

      const intruder = `${a.id}/logo/${randomUUID()}.png`;
      const upload = await bucket.upload(intruder, await png(), { contentType: "image/png" });
      expect(upload.error, who).not.toBeNull();
      expect(await store.getBytes(intruder), who).toBeNull();
      expect((await bucket.update(staged.key, await png(), { contentType: "image/png", upsert: true })).error, who).not.toBeNull();
      expect((await bucket.remove([staged.key])).data ?? [], who).toEqual([]);

      expect((await client.storage.createBucket(`it-${randomUUID().slice(0, 8)}`)).error, who).not.toBeNull();
      expect(((await client.storage.listBuckets()).data ?? []).map((x) => x.id), who).not.toContain("tenant-files");
    }
    // The bytes are still the stored ones.
    expect(sha256((await store.getBytes(staged.key))!)).toBe(staged.sha256);
  });

  it("shows no object or bucket through PostgREST's storage schema, and takes no write there", async () => {
    const staged = await storeLogo(a, a.admin);
    for (const [who, client] of [["anon", world.anon], ["authenticated", a.admin.client]] as const) {
      const objects = await client.schema("storage").from("objects").select("name").eq("bucket_id", "tenant-files");
      expect(objects.data ?? [], who).toEqual([]);
      const buckets = await client.schema("storage").from("buckets").select("id").eq("id", "tenant-files");
      expect(buckets.data ?? [], who).toEqual([]);
      const inserted = await client.schema("storage").from("objects").insert({ bucket_id: "tenant-files", name: `${a.id}/logo/${randomUUID()}.png` });
      expect(inserted.error, who).not.toBeNull();
      const renamed = await client.schema("storage").from("objects").update({ name: "x" }).eq("name", staged.key).select("name");
      expect(renamed.data ?? [], who).toEqual([]);
    }
  });

  it("answers S3 only with the server's keys", async () => {
    const staged = await storeLogo(a, a.admin);
    const url = `${process.env.STORAGE_S3_URL}/tenant-files/${staged.key}`;
    expect([400, 401, 403]).toContain((await fetch(url)).status);
    const forged = createObjectStore({ ...storageConfigFromEnv(process.env), secretAccessKey: randomBytes(32).toString("hex") });
    await expect(forged.getBytes(staged.key)).rejects.toMatchObject({ code: "request_failed" });
    await expect(forged.put(`${a.id}/logo/${randomUUID()}.png`, await png(), "image/png")).rejects.toMatchObject({ code: "request_failed" });
  });
});

describe("the StorageAdapter (D75)", () => {
  it("stores, reads back with the hash checked, and soft-deletes a tenant's file", async () => {
    const staged = await storeLogo(a, a.admin);
    expect(staged.key).toBe(`${a.id}/logo/${staged.id}.png`);
    const read = await readStoredFile(scope(a, a.employee), staged.id);
    expect(read?.contentType).toBe("image/png");
    expect(sha256(read!.bytes)).toBe(staged.sha256);
    const { rows } = await db.query("SELECT byte_size, width, height, sha256, created_by::text AS created_by FROM public.stored_files WHERE id = $1", [staged.id]);
    expect(rows).toEqual([{ byte_size: staged.byteSize, width: 64, height: 32, sha256: staged.sha256, created_by: a.admin.userId }]);

    // Nothing of another tenant.
    expect(await readStoredFile(scope(b, b.admin), staged.id)).toBeNull();
    expect(await asSession(scope(b, b.admin), (tx) => softDeleteStoredFile(tx, staged.id))).toBe(false);

    expect(await asSession(scope(a, a.admin), (tx) => softDeleteStoredFile(tx, staged.id))).toBe(true);
    expect(await asSession(scope(a, a.admin), (tx) => softDeleteStoredFile(tx, staged.id))).toBe(false);
    expect(await readStoredFile(scope(a, a.admin), staged.id)).toBeNull();
    // The bytes wait for the purge, 30 days later.
    expect(sha256((await store.getBytes(staged.key))!)).toBe(staged.sha256);
  });

  it("records nothing for a file storeObject did not stage, and a staged one cannot be altered", async () => {
    const staged = await storeObject({ tenantId: a.id, purpose: "logo", bytes: await png() });
    writtenKeys.push(staged.key);
    // A copy that would make the database compute another key (.webp) is refused before the INSERT.
    await expect(
      asSession(scope(a, a.admin), (tx) => recordStoredFile(tx, { ...staged, contentType: "image/webp" })),
    ).rejects.toThrow(/not staged by storeObject/);
    // So is an exact copy: only the object storeObject returned names bytes it wrote.
    await expect(asSession(scope(a, a.admin), (tx) => recordStoredFile(tx, { ...staged }))).rejects.toThrow(
      /not staged by storeObject/,
    );
    expect(() => {
      (staged as { contentType: string }).contentType = "image/webp";
    }).toThrow(TypeError);
    expect((await db.query("SELECT 1 FROM public.stored_files WHERE id = $1", [staged.id])).rows).toEqual([]);
  });

  it("writes nothing for an image it refuses", async () => {
    const before = (await store.list()).objects.filter((o) => o.key.startsWith(`${a.id}/`)).length;
    await expect(storeObject({ tenantId: a.id, purpose: "favicon", bytes: await png(64, 32) })).rejects.toBeInstanceOf(ImageRejected);
    expect((await store.list()).objects.filter((o) => o.key.startsWith(`${a.id}/`)).length).toBe(before);
  });

  it("never serves bytes that are gone or differ from the row's hash", async () => {
    const staged = await storeLogo(a, a.admin);
    await store.put(staged.key, await png(), "image/png");
    await expect(readStoredFile(scope(a, a.admin), staged.id)).rejects.toBeInstanceOf(StoredFileCorrupt);
    await store.delete(staged.key);
    await expect(readStoredFile(scope(a, a.admin), staged.id)).rejects.toBeInstanceOf(StoredFileCorrupt);
  });
});

describe("GET /api/files/<id> (D75)", () => {
  function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
    session.client = user.client;
    mockGetClaims.mockResolvedValue({
      userId: user.authId,
      email: user.email,
      tenantId: tenant.id,
      appRole: null,
      aal,
      mfaStep: false,
      passwordChange: false,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
  }

  async function get(url: string, site: string | null = "same-origin"): Promise<Response> {
    const request = new Request(new URL(url, "http://localhost:3000"), { headers: site ? { "sec-fetch-site": site } : {} });
    const fileId = new URL(request.url).pathname.split("/").at(-1)!;
    return GET(request, { params: Promise.resolve({ fileId }) });
  }

  const link = (tenant: TestTenant, user: TestUser, fileId: string, nowMs = Date.now()) =>
    signedFileUrl({ tenantId: tenant.id, authUid: user.authId, fileId }, nowMs);

  async function expectNotFound(response: Response, why: string) {
    expect(response.status, why).toBe(404);
    expect(await response.text(), why).toBe("");
    expect(response.headers.get("cache-control"), why).toBe("private, no-store");
    expect(response.headers.get("content-type"), why).toBeNull();
  }

  it("serves the file to the person the link was signed for", async () => {
    const staged = await storeLogo(a, a.admin);
    signIn(a, a.employee);
    const url = link(a, a.employee, staged.id);
    const expires = Number(new URL(url, "http://localhost:3000").searchParams.get("e"));
    const before = Math.floor(Date.now() / 1000);
    const response = await get(url);
    const after = Math.floor(Date.now() / 1000);
    expect(response.status).toBe(200);
    expect(sha256(new Uint8Array(await response.arrayBuffer()))).toBe(staged.sha256);
    // PR 7c: the bytes of a file id never change, so the person's browser keeps them while the link holds.
    const maxAge = Number(/^private, max-age=(\d+), immutable$/.exec(response.headers.get("cache-control") ?? "")?.[1]);
    expect(maxAge).toBeGreaterThanOrEqual(expires - after);
    expect(maxAge).toBeLessThanOrEqual(expires - before);
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/png",
      "content-length": String(staged.byteSize),
      "content-disposition": "inline",
      "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin",
      "content-security-policy": "default-src 'none'; sandbox",
    });
    // A request without Sec-Fetch-Site (an older browser), or typed in the address bar, is served too.
    expect((await get(link(a, a.employee, staged.id), null)).status).toBe(200);
    expect((await get(link(a, a.employee, staged.id), "none")).status).toBe(200);
    // A link signed a few seconds ahead (within the clock skew verifyFileLink allows) is still kept at most the TTL.
    const ahead = await get(link(a, a.employee, staged.id, Date.now() + 4_000));
    expect(ahead.status).toBe(200);
    expect(ahead.headers.get("cache-control")).toBe(`private, max-age=${FILE_LINK_TTL_SECONDS}, immutable`);
  });

  it("answers every other request with the same 404", async () => {
    const staged = await storeLogo(a, a.admin);
    const good = link(a, a.employee, staged.id);
    const url = new URL(good, "http://localhost:3000");
    const signature = url.searchParams.get("s")!;
    const tampered = good.replace(signature, `${signature.slice(0, -1)}${signature.endsWith("A") ? "B" : "A"}`);

    signIn(a, a.employee);
    await expectNotFound(await get(link(a, a.employee, staged.id, Date.now() - (FILE_LINK_TTL_SECONDS + 1) * 1000)), "expired");
    await expectNotFound(await get(tampered), "tampered signature");
    await expectNotFound(await get(`${good}&x=1`), "an extra parameter");
    await expectNotFound(await get(good.replace(staged.id, "not-a-uuid")), "not a file id");
    await expectNotFound(await get(good, "cross-site"), "another site");
    await expectNotFound(await get(good, "same-site"), "a sibling subdomain");
    const missing = randomUUID();
    await expectNotFound(await get(link(a, a.employee, missing)), "a file that does not exist");

    signIn(a, a.employee, "aal1");
    await expectNotFound(await get(good), "AAL1");
    signIn(a, a.manager);
    await expectNotFound(await get(good), "another person of the tenant");
    signIn(b, b.admin);
    await expectNotFound(await get(link(b, b.admin, staged.id)), "a person of another tenant, with a link of their own");
    mockGetClaims.mockResolvedValue(null);
    await expectNotFound(await get(good), "no session");

    await asSession(scope(a, a.admin), (tx) => softDeleteStoredFile(tx, staged.id));
    signIn(a, a.employee);
    await expectNotFound(await get(good), "a deleted file");
  });

  it("answers 500 with the request id logged when the bytes do not match the row", async () => {
    const staged = await storeLogo(a, a.admin);
    await store.put(staged.key, await png(), "image/png");
    signIn(a, a.employee);
    mockReportError.mockClear();
    const response = await get(link(a, a.employee, staged.id));
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
    expect(mockReportError).toHaveBeenCalledWith("storage.file_read", expect.any(StoredFileCorrupt), { requestId: "req-files" });
  });
});
