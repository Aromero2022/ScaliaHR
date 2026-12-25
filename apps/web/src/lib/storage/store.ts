// D75 (Phase 11, PR 7a): the StorageAdapter. The bytes go to Supabase Storage
// through its S3 endpoint, from the server only, into one private bucket under
// the tenant's prefix; public.stored_files names each object and is read and
// written under the session's RLS (prisma_app, AAL2 for writes). The object's
// key is computed here from the tenant, the purpose, a new id and the type
// (objectKey), and the row's generated column must match it
// (recordStoredFile), so no caller chooses a name or a path.
//
// PR 7e-2b (D18): a logo for light backgrounds is stored with its email copy
// (purpose email_logo, image.ts): both objects are written before the
// transaction, and recordStoredFile() inserts the copy's row, naming its source
// (source_file_id), right after the logo's. The database soft-deletes the copy
// with its logo (stored_file_copy_follows).
//
// A file is stored in two steps, so that no transaction waits on S3:
// storeObject() checks and re-encodes the upload and writes the bytes (outside
// any transaction); recordStoredFile() inserts the row in the caller's
// transaction, next to the caller's own write and its audit entry. If that
// transaction fails, the bytes have no row and the worker's storage.sweep
// removes them after 24 hours.
import "server-only";
import { createHash, randomUUID } from "node:crypto";
import {
  createObjectStore,
  objectKey,
  parseObjectKey,
  storageConfigFromEnv,
  type FileContentType,
  type FilePurpose,
  type ObjectStore,
} from "@scaliahr/storage";
import { prisma } from "@/lib/db/tenant-client";
import type { Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { processImage } from "./image";

let store: ObjectStore | null = null;

/** The S3 client, built on first use from the server's environment (throws StorageError invalid_config). */
function objectStore(): ObjectStore {
  store ??= createObjectStore(storageConfigFromEnv(process.env));
  return store;
}

/** A live row whose bytes are missing or differ from their hash: never served. */
export class StoredFileCorrupt extends Error {
  constructor() {
    super("stored file bytes are missing or do not match their hash");
    this.name = "StoredFileCorrupt";
  }
}

declare const staged: unique symbol;

/**
 * The bytes are in the bucket; the row is not written yet. The brand stops
 * other code from building one without a cast, and recordStoredFile() checks at
 * run time that storeObject() made it (stagedFiles), so no row names bytes that
 * were never written or were described by hand.
 */
export interface StagedFile {
  readonly [staged]: true;
  readonly id: string;
  readonly tenantId: string;
  readonly purpose: FilePurpose;
  readonly key: string;
  readonly contentType: FileContentType;
  readonly byteSize: number;
  readonly width: number;
  readonly height: number;
  readonly sha256: string;
  /** PR 7e-2b: the logo an email copy was made from; null for any other file. */
  readonly sourceFileId: string | null;
  /** PR 7e-2b: a logo's email copy, recorded with it; null for any other file. */
  readonly emailCopy: StagedFile | null;
}

/** The files storeObject() returned, frozen; a copy or a hand-built object is not here. */
const stagedFiles = new WeakSet<StagedFile>();

/**
 * Checks and re-encodes an upload (image.ts; throws ImageRejected for the
 * file's fault, any other error for the server's, SvgRasterizerFailed among
 * them), names it
 * with a new id under the tenant's prefix and writes the bytes. Call it before
 * the transaction that records the file, never inside one.
 */
export async function storeObject(input: {
  tenantId: string;
  /** Never email_logo: a copy is made here from its logo (emailCopy), not from an upload. */
  purpose: Exclude<FilePurpose, "email_logo">;
  bytes: Uint8Array;
  /** PR 7e-2b: a logo for light backgrounds, stored with its email copy (EmailLogoTooComplex when it cannot be). */
  emailCopy?: boolean;
}): Promise<StagedFile> {
  if (input.emailCopy === true && input.purpose !== "logo") throw new Error("stored_files: only a logo has an email copy");
  const image = await processImage(input.bytes, input.purpose, { emailCopy: input.emailCopy === true });
  const id = randomUUID();
  const key = objectKey({ tenantId: input.tenantId, purpose: input.purpose, fileId: id, extension: image.extension });
  await objectStore().put(key, image.bytes, image.contentType);
  let emailCopy: StagedFile | null = null;
  if (image.emailCopy !== null) {
    const copy = image.emailCopy;
    const copyId = randomUUID();
    const copyKey = objectKey({ tenantId: input.tenantId, purpose: "email_logo", fileId: copyId, extension: copy.extension });
    // If this put fails, the logo's bytes have no row either: the sweep removes them after 24 hours.
    await objectStore().put(copyKey, copy.bytes, copy.contentType);
    // Not in stagedFiles: recordStoredFile() takes it only as the logo's copy, never on its own.
    emailCopy = Object.freeze({
      id: copyId,
      tenantId: input.tenantId,
      purpose: "email_logo",
      key: copyKey,
      contentType: copy.contentType,
      byteSize: copy.bytes.byteLength,
      width: copy.width,
      height: copy.height,
      sha256: copy.sha256,
      sourceFileId: id,
      emailCopy: null,
    }) as StagedFile;
  }
  const file = Object.freeze({
    id,
    tenantId: input.tenantId,
    purpose: input.purpose,
    key,
    contentType: image.contentType,
    byteSize: image.bytes.byteLength,
    width: image.width,
    height: image.height,
    sha256: image.sha256,
    sourceFileId: null,
    emailCopy,
  }) as StagedFile;
  stagedFiles.add(file);
  return file;
}

/**
 * Inserts the row of a staged file in the caller's transaction (RLS: the
 * session's tenant, AAL2; the guard stamps created_by and created_at). The file
 * must be one storeObject() returned, and the key the database computes must be
 * the one the bytes were written under.
 */
export async function recordStoredFile(tx: Tx, file: StagedFile): Promise<void> {
  if (!stagedFiles.has(file)) throw new Error("stored_files: the file was not staged by storeObject");
  await insertRow(tx, file);
  // PR 7e-2b: the email copy right after its logo (the guard checks that its source is a live logo of the tenant).
  if (file.emailCopy !== null) await insertRow(tx, file.emailCopy);
}

async function insertRow(tx: Tx, file: StagedFile): Promise<void> {
  const rows = await tx.$queryRaw<{ key: string }[]>`
    INSERT INTO public.stored_files (id, tenant_id, purpose, content_type, byte_size, width, height, sha256, source_file_id)
    VALUES (${file.id}::uuid, ${file.tenantId}::uuid, ${file.purpose}, ${file.contentType},
            ${file.byteSize}, ${file.width}, ${file.height}, ${file.sha256}, ${file.sourceFileId}::uuid)
    RETURNING key`;
  if (rows[0]?.key !== file.key) throw new Error("stored_files: the recorded key differs from the staged one");
}

/**
 * Soft-deletes a file in the caller's transaction (deleted_at once; the guard
 * stamps deleted_by). False when it is not the session tenant's, or already
 * deleted. The bytes stay until the 30-day purge. PR 7e-2b: a logo's email
 * copy goes with it (stored_file_copy_follows, in the database).
 */
export async function softDeleteStoredFile(tx: Tx, fileId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    UPDATE public.stored_files SET deleted_at = now()
    WHERE id = ${fileId}::uuid AND deleted_at IS NULL
    RETURNING id::text AS id`;
  return rows.length === 1;
}

export interface ReadFile {
  bytes: Uint8Array<ArrayBuffer>;
  contentType: FileContentType;
}

/**
 * A live file of the session's tenant (RLS), with its bytes checked against
 * the row's size and hash; null when there is no such file (another tenant's,
 * deleted, or never stored). Throws StoredFileCorrupt when the bytes are gone
 * or differ in size or hash from the row, and StorageError when S3 fails or
 * the object is over MAX_OBJECT_BYTES (too_large), including one that grew past
 * that limit.
 */
export async function readStoredFile(scope: SessionScope, fileId: string, signal?: AbortSignal): Promise<ReadFile | null> {
  const rows = await asSession(scope, (tx) =>
    tx.$queryRaw<{ key: string; content_type: FileContentType; byte_size: number; sha256: string }[]>`
      SELECT key, content_type, byte_size, sha256
      FROM public.stored_files
      WHERE id = ${fileId}::uuid AND deleted_at IS NULL`,
  );
  const row = rows[0];
  if (!row) return null;
  if (parseObjectKey(row.key)?.tenantId !== scope.tenantId) throw new StoredFileCorrupt();

  const bytes = await objectStore().getBytes(row.key, signal);
  if (!bytes || bytes.byteLength !== row.byte_size) throw new StoredFileCorrupt();
  if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) throw new StoredFileCorrupt();
  return { bytes, contentType: row.content_type };
}

/**
 * D18 (PR 7c): a file of a subdomain's published brand, before any session:
 * the logo or the background the published version names, by id and hash,
 * when the tenant is active and the version has the opt-in
 * (public.login_brand_file, which prisma_app alone may run). Null otherwise,
 * for every reason alike. Its bytes are checked as readStoredFile checks them:
 * the key must be in the tenant's prefix, and the size and the hash must match
 * the row (StoredFileCorrupt otherwise).
 */
export async function readLoginBrandFile(slug: string, fileId: string, sha256: string, signal?: AbortSignal): Promise<ReadFile | null> {
  const rows = await prisma.$queryRaw<{ tenant_id: string; key: string; content_type: FileContentType; byte_size: number; sha256: string }[]>`
    SELECT tenant_id::text, key, content_type, byte_size, sha256
    FROM public.login_brand_file(${slug}, ${fileId}::uuid, ${sha256})`;
  const row = rows[0];
  if (!row) return null;
  return checkedBrandBytes(row.tenant_id, row, signal);
}

/** A brand file's row as its SECURITY DEFINER function gives it. */
interface BrandFileRow {
  key: string;
  content_type: FileContentType;
  byte_size: number;
  sha256: string;
}

/**
 * The bytes of a brand file's row, checked as readStoredFile checks them (PR 7e-2a: shared by the login's
 * reader and the session's): the key in the tenant's prefix, and the size and the hash of the row.
 */
async function checkedBrandBytes(tenantId: string, row: BrandFileRow, signal?: AbortSignal): Promise<ReadFile> {
  if (parseObjectKey(row.key)?.tenantId !== tenantId) throw new StoredFileCorrupt();
  const bytes = await objectStore().getBytes(row.key, signal);
  if (!bytes || bytes.byteLength !== row.byte_size) throw new StoredFileCorrupt();
  if (createHash("sha256").update(bytes).digest("hex") !== row.sha256) throw new StoredFileCorrupt();
  return { bytes, contentType: row.content_type };
}

/**
 * D18 (PR 7e-2a): a file of the published brand of the session's tenant, for
 * any session of it (AAL1 or AAL2): the logo for a light or a dark background
 * or the favicon the published version names, by id and hash, when the tenant
 * is active (public.tenant_brand_file, which prisma_app alone may run). Never
 * the login's background, and nothing of a draft or a retired version. The
 * tenant is the one of the session's claims, never one the request names:
 * another tenant's file reads as null, the same as one that does not exist.
 * PR 7f-2: and Glass's background, only while the published preset is Glass;
 * with any other preset it reads as null too. Every null is one query that
 * finds no row: the bucket is read only for a file that is served.
 */
export async function readPublishedBrandFile(tenantId: string, fileId: string, sha256: string, signal?: AbortSignal): Promise<ReadFile | null> {
  const rows = await prisma.$queryRaw<BrandFileRow[]>`
    SELECT key, content_type, byte_size, sha256
    FROM public.tenant_brand_file(${tenantId}::uuid, ${fileId}::uuid, ${sha256})`;
  const row = rows[0];
  if (!row) return null;
  return checkedBrandBytes(tenantId, row, signal);
}
