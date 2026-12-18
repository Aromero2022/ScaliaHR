// Restores one tenant from a per-tenant export (D23) without touching any other
// tenant. LOCAL database and LOCAL storage only until Phase 23:
//   node scripts/restore-tenant.mjs --tenant <uuid> --file <export.gz> [--db-url <url>]
// The storage endpoint and its keys come from STORAGE_S3_* (scripts/lib/local-storage.mjs: local stack only), and
// @scaliahr/storage must be built first (npm run build -w @scaliahr/storage).
//
// In one transaction: replaces every row of the tenant in the tables the export
// covers with the exported ones, keeps the audit entries written after the
// export whose user still exists or that the platform wrote (D64), and refuses to commit if any foreign key is
// left dangling or a count does not match. Audit entries that cannot be kept
// go to a report file next to the export, so nothing disappears silently.
//
// The tenant's files (D75, PR 7a: export version 2) are written back to storage before that transaction, under
// the bucket's advisory lock, which the restore holds until the transaction ends: the storage sweep, which takes
// the same lock, never deletes bytes between their upload and the commit of their rows. A failed restore leaves
// those bytes without a live row, and the sweep removes them a day later.
import { createHash } from "node:crypto";
import { createReadStream, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createGunzip } from "node:zlib";
import pg from "pg";
import { FILE_TYPES, parseObjectKey } from "@scaliahr/storage";
import { localObjectStore, sha256 } from "./lib/local-storage.mjs";
import { assertLocalDbUrl } from "./set-local-role-passwords.mjs";

export const EXPORT_FORMAT = "scaliahr.tenant-export";
export const EXPORT_VERSION = 2;
const LOCAL_DB_URL = "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256 = /^[0-9a-f]{64}$/;
const BATCH = 500;
/** The storage sweep's lock (apps/worker/src/storage-sweep.ts, D75). */
const STORAGE_LOCK_KEY_SQL = "hashtextextended('scaliahr.tenant-files', 0)";

/** One #file line's body: {key, sha256, size}, a tab, then the bytes in base64. */
function readFileLine(body, tenantId) {
  const tab = body.indexOf("\t");
  if (tab < 0) throw new Error("malformed export: a file line has no bytes");
  const header = JSON.parse(body.slice(0, tab));
  const parts = typeof header.key === "string" ? parseObjectKey(header.key) : null;
  if (!parts || parts.tenantId !== tenantId) throw new Error("malformed export: a file's key is not one of the tenant's");
  if (typeof header.sha256 !== "string" || !SHA256.test(header.sha256) || !Number.isSafeInteger(header.size)) {
    throw new Error("malformed export: a file line has no valid SHA-256 or size");
  }
  const bytes = Buffer.from(body.slice(tab + 1), "base64");
  if (bytes.byteLength !== header.size || sha256(bytes) !== header.sha256) {
    throw new Error(`export is corrupted: file ${parts.fileId} does not match its SHA-256`);
  }
  return { key: header.key, sha256: header.sha256, size: header.size, contentType: FILE_TYPES[parts.extension], bytes };
}

/** Every stored_files row not yet purged has its file in the export, and every file its row. */
function checkFilesAgainstRows(rows, files) {
  const live = (rows.get("stored_files") ?? []).map((r) => JSON.parse(r)).filter((r) => r.purged_at === null);
  if (live.length !== files.size) throw new Error("export is corrupted: its files do not match its stored_files rows");
  for (const row of live) {
    const file = files.get(row.key);
    if (!file || file.sha256 !== row.sha256 || file.size !== row.byte_size) {
      throw new Error(`export is corrupted: stored file ${row.id} has no matching file`);
    }
  }
}

/** Reads and checks an export: format, integrity hash, per-table counts, and each file against its row. */
export async function readExport(file) {
  const lines = createInterface({ input: createReadStream(file).pipe(createGunzip()), crlfDelay: Infinity });
  const hash = createHash("sha256");
  const rows = new Map();
  const files = new Map();
  let manifest = null;
  let end = null;
  for await (const line of lines) {
    const tab = line.indexOf("\t");
    if (tab < 0) throw new Error("malformed export: a line has no tab");
    const head = line.slice(0, tab);
    const body = line.slice(tab + 1);
    if (end) throw new Error("malformed export: content after the end line");
    if (head === "#manifest") {
      if (manifest) throw new Error("malformed export: two manifests");
      manifest = JSON.parse(body);
      if (manifest.format !== EXPORT_FORMAT || manifest.version !== EXPORT_VERSION) {
        throw new Error(`not a ${EXPORT_FORMAT} v${EXPORT_VERSION} file`);
      }
      for (const table of manifest.tables) rows.set(table, []);
    } else if (head === "#end") {
      end = JSON.parse(body);
    } else if (head === "#file") {
      if (!manifest) throw new Error("malformed export: a file before the manifest");
      const file = readFileLine(body, manifest.tenantId);
      if (files.has(file.key)) throw new Error("malformed export: a file appears twice");
      files.set(file.key, file);
    } else {
      if (!manifest) throw new Error("malformed export: rows before the manifest");
      if (!rows.has(head)) throw new Error(`malformed export: table ${head} is not in the manifest`);
      hash.update(`${line}\n`);
      rows.get(head).push(body);
    }
  }
  if (!manifest || !end) throw new Error("incomplete export: manifest or end line missing");
  if (hash.digest("hex") !== end.sha256) throw new Error("export is corrupted: SHA-256 does not match");
  let total = 0;
  for (const [table, list] of rows) {
    if (list.length !== end.counts[table]) throw new Error(`export is corrupted: count mismatch in ${table}`);
    total += list.length;
  }
  if (total !== end.rows) throw new Error("export is corrupted: total row count does not match");
  if (files.size !== end.files) throw new Error("export is corrupted: file count does not match");
  checkFilesAgainstRows(rows, files);
  return { manifest, rows, files };
}

async function foreignKeyOrphans(client) {
  const { rows: fks } = await client.query(`
    SELECT c.conname, c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent,
           array(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(n, i)
                 JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.n ORDER BY k.i) AS cols,
           array(SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(n, i)
                 JOIN pg_attribute a ON a.attrelid = c.confrelid AND a.attnum = k.n ORDER BY k.i) AS refs
    FROM pg_constraint c
    WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`);
  const broken = [];
  for (const fk of fks) {
    const q = (name) => client.escapeIdentifier(name);
    const notNull = fk.cols.map((c) => `c.${q(c)} IS NOT NULL`).join(" AND ");
    const match = fk.cols.map((c, i) => `p.${q(fk.refs[i])} = c.${q(c)}`).join(" AND ");
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM ${fk.child} c WHERE ${notNull}
         AND NOT EXISTS (SELECT 1 FROM ${fk.parent} p WHERE ${match})`,
    );
    if (rows[0].n > 0) broken.push(`${fk.conname} (${rows[0].n} rows)`);
  }
  return broken;
}

/** Live stored_files rows of the tenant, as the database computes their keys, against the export's files. */
async function checkRestoredFiles(client, tenantId, files) {
  const { rows } = await client.query(
    "SELECT id, key, sha256, byte_size FROM public.stored_files WHERE tenant_id = $1 AND purged_at IS NULL",
    [tenantId],
  );
  if (rows.length !== files.size) throw new Error("the restored stored_files rows do not match the export's files");
  for (const row of rows) {
    const file = files.get(row.key);
    if (!file || file.sha256 !== row.sha256 || file.size !== row.byte_size) {
      throw new Error(`restored stored file ${row.id} has no matching file`);
    }
  }
}

/** Replaces the tenant's rows with the export's, its files first. Throws, rolling back, on any mismatch. */
export async function restoreTenant(client, tenantId, data, store) {
  const { manifest, rows, files } = data;
  if (manifest.tenantId !== tenantId) {
    throw new Error(`the export belongs to tenant ${manifest.tenantId}, not ${tenantId}`);
  }
  const { rows: v } = await client.query("SELECT public.backup_schema_version() AS version");
  if (v[0].version !== manifest.schemaVersion) {
    throw new Error(
      `the export is from schema ${manifest.schemaVersion} and the database is at ${v[0].version}: restore it on the same schema version`,
    );
  }
  const { rows: tables } = await client.query("SELECT * FROM public.tenant_backup_tables()");
  const names = tables.map((t) => t.table_name);
  if (names.length !== manifest.tables.length || names.some((n) => !manifest.tables.includes(n))) {
    throw new Error("the tables covered by the export differ from this database's");
  }
  const q = (name) => client.escapeIdentifier(name);

  // A sweep holds the lock for one pass: the restore waits for it at most 10 minutes (55P03 after that), never forever.
  await client.query("SET lock_timeout = '10min'");
  try {
    await client.query(`SELECT pg_advisory_lock(${STORAGE_LOCK_KEY_SQL})`);
  } finally {
    await client.query("RESET lock_timeout");
  }
  try {
    for (const file of files.values()) await store.put(file.key, file.bytes, file.contentType);
    return await restoreRows(client, tenantId, tables, rows, files, q);
  } finally {
    // A failed unlock must not hide the restore's own error; ending the session releases the lock anyway.
    try {
      await client.query(`SELECT pg_advisory_unlock(${STORAGE_LOCK_KEY_SQL})`);
    } catch (error) {
      console.warn(`::warning::the storage lock was not released here (${error.message}); it goes when the session ends`);
    }
  }
}

async function restoreRows(client, tenantId, tables, rows, files, q) {
  await client.query("BEGIN");
  try {
    // Foreign keys are checked in bulk before COMMIT instead of row by row.
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query("SET LOCAL lock_timeout = '10s'");

    const exportedAudit = rows.get("audit_logs").map((r) => JSON.parse(r).id);
    const { rows: newer } = await client.query(
      "SELECT to_jsonb(a)::text AS r FROM public.audit_logs a WHERE a.tenant_id = $1 AND NOT (a.id = ANY($2::uuid[]))",
      [tenantId, exportedAudit],
    );

    for (const t of [...tables].reverse()) {
      if (t.parent_table) {
        await client.query(
          `DELETE FROM public.${q(t.table_name)} c USING public.${q(t.parent_table)} p
           WHERE p.id = c.${q(t.parent_column)} AND p.tenant_id = $1`,
          [tenantId],
        );
      } else if (t.table_name === "tenants") {
        await client.query("DELETE FROM public.tenants WHERE id = $1", [tenantId]);
      } else {
        await client.query(`DELETE FROM public.${q(t.table_name)} WHERE tenant_id = $1`, [tenantId]);
      }
    }

    for (const t of tables) {
      const list = rows.get(t.table_name);
      // A generated column takes no value (D66, PR 5f: workflow_definitions.published_code): the
      // database computes it again from the restored row.
      const { rows: stored } = await client.query(
        `SELECT a.attname::text AS name FROM pg_attribute a
         WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
         ORDER BY a.attnum`,
        [`public.${q(t.table_name)}`],
      );
      const columns = stored.map((c) => q(c.name)).join(", ");
      for (let i = 0; i < list.length; i += BATCH) {
        await client.query(
          `INSERT INTO public.${q(t.table_name)} (${columns})
           SELECT ${columns} FROM jsonb_populate_recordset(NULL::public.${q(t.table_name)}, $1::jsonb)`,
          [`[${list.slice(i, i + BATCH).join(",")}]`],
        );
      }
    }

    // Audit entries written after the export stay when their user still exists
    // or when the platform wrote them (no user, D64).
    let kept = [];
    if (newer.length > 0) {
      const res = await client.query(
        `INSERT INTO public.audit_logs
         SELECT r.* FROM jsonb_populate_recordset(NULL::public.audit_logs, $1::jsonb) r
         WHERE r.actor_kind = 'platform' OR EXISTS (SELECT 1 FROM public.users u WHERE u.tenant_id = r.tenant_id AND u.id = r.user_id)
         RETURNING id`,
        [`[${newer.map((n) => n.r).join(",")}]`],
      );
      kept = res.rows.map((r) => r.id);
    }
    const dropped = newer.map((n) => n.r).filter((r) => !kept.includes(JSON.parse(r).id));

    for (const t of tables) {
      const scope = t.parent_table
        ? `FROM public.${q(t.table_name)} c JOIN public.${q(t.parent_table)} p ON p.id = c.${q(t.parent_column)} WHERE p.tenant_id = $1`
        : t.table_name === "tenants"
          ? "FROM public.tenants WHERE id = $1"
          : `FROM public.${q(t.table_name)} WHERE tenant_id = $1`;
      const { rows: c } = await client.query(`SELECT count(*)::int AS n ${scope}`, [tenantId]);
      const expected = rows.get(t.table_name).length + (t.table_name === "audit_logs" ? kept.length : 0);
      if (c[0].n !== expected) throw new Error(`count mismatch in ${t.table_name}: ${c[0].n} instead of ${expected}`);
    }

    const broken = await foreignKeyOrphans(client);
    if (broken.length > 0) throw new Error(`the restore would leave broken foreign keys: ${broken.join(", ")}`);
    await checkRestoredFiles(client, tenantId, files);

    await client.query("COMMIT");
    const counts = Object.fromEntries([...rows].map(([table, list]) => [table, list.length]));
    return { counts, keptAuditEntries: kept.length, droppedAuditEntries: dropped };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      tenant: { type: "string" },
      file: { type: "string" },
      "db-url": { type: "string", default: LOCAL_DB_URL },
    },
  });
  if (!values.tenant || !UUID.test(values.tenant)) throw new Error("--tenant <uuid> is required");
  if (!values.file) throw new Error("--file <export.gz> is required");
  const dbUrl = assertLocalDbUrl(values["db-url"]);
  const store = localObjectStore();

  const data = await readExport(values.file);
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();
  try {
    const result = await restoreTenant(client, values.tenant, data, store);
    const report = `${values.file}.restore-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    writeFileSync(
      report,
      JSON.stringify({ tenantId: values.tenant, restoredAt: new Date().toISOString(), ...result }, null, 2),
      { mode: 0o600 },
    );
    const rowsTotal = Object.values(result.counts).reduce((a, b) => a + b, 0);
    console.log(`restored tenant ${values.tenant}: ${rowsTotal} rows and ${data.files.size} files from ${values.file}`);
    console.log(
      `audit entries after the export: ${result.keptAuditEntries} kept, ${result.droppedAuditEntries.length} moved to ${report}`,
    );
  } finally {
    await client.end();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
