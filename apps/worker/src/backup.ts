import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import type { ObjectStore } from "@scaliahr/storage";
import { z } from "zod";
import { JobError } from "./job-error.js";

// D23 — per-tenant logical export. One gzip file per run:
//   #manifest\t{format, version, tenantId, schemaVersion, createdAt, tables}
//   <table>\t<row as JSON, exactly as Postgres printed it>
//   #file\t{key, sha256, size}\t<the bytes in base64>
//   #end\t{counts, rows, sha256 of every row line, files}
// One #file line per stored file not yet purged (D75, PR 7a: version 2), after
// the rows; its key, SHA-256 and size are its stored_files row's, which the row
// hash already covers. scripts/restore-tenant.mjs reads it back.

export const EXPORT_FORMAT = "scaliahr.tenant-export";
export const EXPORT_VERSION = 2;

export const TenantExportJob = z.object({ tenantId: z.guid() }).strict();

export interface SqlRunner {
  executeSql(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

export interface TenantExport {
  path: string;
  rows: number;
  counts: Record<string, number>;
  files: number;
}

/** What the export needs from a stored_files row; the row itself goes out whole. */
const StoredFileRowSchema = z.object({
  id: z.guid(),
  key: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byte_size: z.number().int().positive(),
  purged_at: z.string().nullable(),
});
type StoredFileRow = z.infer<typeof StoredFileRowSchema>;

export async function exportTenant(
  db: SqlRunner,
  store: Pick<ObjectStore, "getBytes">,
  tenantId: string,
  backupDir: string,
  now: Date = new Date(),
): Promise<TenantExport> {
  const { rows: tableRows } = await db.executeSql("SELECT table_name FROM public.tenant_backup_tables()");
  const tables = (tableRows as { table_name: string }[]).map((r) => r.table_name);
  const { rows: versionRows } = await db.executeSql("SELECT public.backup_schema_version() AS version");
  const schemaVersion = (versionRows[0] as { version: string }).version;

  const tenant = await db.executeSql("SELECT r FROM public.tenant_export_rows($1, 'tenants') AS r", [tenantId]);
  if (tenant.rows.length !== 1) throw new JobError("export.failed", { message: `tenant ${tenantId} does not exist` });

  const dir = path.join(backupDir, "tenants", tenantId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${now.toISOString().replace(/[:.]/g, "-")}.export.gz`);
  const partial = `${file}.partial`;

  const counts: Record<string, number> = {};
  const hash = createHash("sha256");
  let total = 0;
  const files: StoredFileRow[] = [];

  async function* lines(): AsyncGenerator<string> {
    const manifest = {
      format: EXPORT_FORMAT,
      version: EXPORT_VERSION,
      tenantId,
      schemaVersion,
      createdAt: now.toISOString(),
      tables,
    };
    yield `#manifest\t${JSON.stringify(manifest)}\n`;
    for (const table of tables) {
      const { rows } = await db.executeSql("SELECT r FROM public.tenant_export_rows($1, $2) AS r", [tenantId, table]);
      counts[table] = rows.length;
      for (const row of rows as { r: string }[]) {
        const line = `${table}\t${row.r}\n`;
        hash.update(line);
        total += 1;
        if (table === "stored_files") {
          const file = StoredFileRowSchema.parse(JSON.parse(row.r));
          if (file.purged_at === null) files.push(file);
        }
        yield line;
      }
    }
    // A file the row says is there must be there, whole: otherwise the export fails and its job retries
    // (a purge that ran meanwhile leaves the row purged, and the next attempt skips it).
    for (const file of files) {
      const bytes = await store.getBytes(file.key);
      if (!bytes) throw new JobError("export.failed", { message: `stored file ${file.id} is missing from storage` });
      if (bytes.byteLength !== file.byte_size || createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
        throw new JobError("export.failed", { message: `stored file ${file.id} does not match its size and SHA-256` });
      }
      const header = JSON.stringify({ key: file.key, sha256: file.sha256, size: file.byte_size });
      yield `#file\t${header}\t${Buffer.from(bytes).toString("base64")}\n`;
    }
    yield `#end\t${JSON.stringify({ counts, rows: total, sha256: hash.digest("hex"), files: files.length })}\n`;
  }

  try {
    await pipeline(Readable.from(lines()), createGzip(), createWriteStream(partial, { mode: 0o600 }));
    await rename(partial, file);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  return { path: file, rows: total, counts, files: files.length };
}
