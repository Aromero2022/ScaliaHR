// The bucket's files in a full backup (D23, D75: manifest version 3). Called by scripts/backup-full.sh and
// scripts/restore-full.sh, never on its own:
//
//   node scripts/storage-snapshot.mjs backup <backup-dir> < list
//     Downloads every file the list names (one "key<TAB>sha256<TAB>size" line per stored_files row not yet purged,
//     read by backup-full.sh in the snapshot of the dumps, under the bucket's lock) into <backup-dir>/files/<key>,
//     checks each against its size and SHA-256, and writes <backup-dir>/files.json.
//   node scripts/storage-snapshot.mjs restore <backup-dir>
//     Checks every file of files.json on disk, then writes them to the bucket. Same key, same bytes: a key names
//     one file id, whose bytes never change.
//   node scripts/storage-snapshot.mjs check-sql <backup-dir>
//     Prints the statement restore-full.sh runs before COMMIT: the restored stored_files rows not yet purged must
//     be exactly files.json's, or the restore rolls back.
//
// Storage: the local stack only (scripts/lib/local-storage.mjs).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { FILE_TYPES, parseObjectKey } from "@scaliahr/storage";
import { localObjectStore, sha256 } from "./lib/local-storage.mjs";

const SHA256 = /^[0-9a-f]{64}$/;

/** One entry of the list or of files.json, refused unless every part has the server's format. */
function checkedEntry(key, hash, size) {
  const parts = parseObjectKey(key);
  if (!parts || !SHA256.test(hash) || !Number.isSafeInteger(size) || size < 1) {
    throw new Error("a file entry is not a stored file's key, SHA-256 and size");
  }
  return { key, sha256: hash, size, contentType: FILE_TYPES[parts.extension] };
}

function readIndex(dir) {
  const index = JSON.parse(readFileSync(path.join(dir, "files.json"), "utf-8"));
  if (!Array.isArray(index)) throw new Error("files.json is not a list");
  return index.map((e) => checkedEntry(e.key, e.sha256, e.size));
}

async function backup(dir) {
  const store = localObjectStore();
  const entries = [];
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (line === "") continue;
    const [key, hash, size, ...rest] = line.split("\t");
    if (rest.length > 0) throw new Error("a line of the file list has more than three fields");
    entries.push(checkedEntry(key, hash, Number(size)));
  }
  for (const entry of entries) {
    const bytes = await store.getBytes(entry.key);
    if (!bytes) throw new Error(`stored file ${parseObjectKey(entry.key).fileId} is missing from storage`);
    if (bytes.byteLength !== entry.size || sha256(bytes) !== entry.sha256) {
      throw new Error(`stored file ${parseObjectKey(entry.key).fileId} does not match its size and SHA-256`);
    }
    const file = path.join(dir, "files", entry.key);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, bytes, { mode: 0o600 });
  }
  const index = entries.map(({ key, sha256: hash, size }) => ({ key, sha256: hash, size }));
  writeFileSync(path.join(dir, "files.json"), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
  console.log(`${entries.length} stored files copied`);
}

async function restore(dir) {
  const entries = readIndex(dir);
  const files = entries.map((entry) => {
    let bytes;
    try {
      bytes = readFileSync(path.join(dir, "files", entry.key));
    } catch {
      throw new Error(`files/${entry.key} is missing from the backup`);
    }
    if (bytes.byteLength !== entry.size || sha256(bytes) !== entry.sha256) {
      throw new Error(`files/${entry.key} is corrupted (SHA-256 mismatch)`);
    }
    return { ...entry, bytes };
  });
  // Every file is checked before the first one is written.
  const store = localObjectStore();
  for (const file of files) await store.put(file.key, file.bytes, file.contentType);
  console.log(`${files.length} stored files written back`);
}

function checkSql(dir) {
  const literal = (value) => `'${String(value).replaceAll("'", "''")}'`;
  const rows = readIndex(dir).map((e) => `(${literal(e.key)}, ${literal(e.sha256)}, ${e.size})`);
  const backupRows = rows.length > 0 ? `VALUES ${rows.join(",\n    ")}` : "SELECT NULL::text, NULL::text, NULL::integer WHERE false";
  process.stdout.write(`DO $restore_files$
BEGIN
  IF EXISTS (
    WITH backup (key, sha256, byte_size) AS (
    ${backupRows}
    ),
    live AS (SELECT key, sha256, byte_size FROM public.stored_files WHERE purged_at IS NULL)
    (SELECT * FROM live EXCEPT ALL SELECT * FROM backup)
    UNION ALL
    (SELECT * FROM backup EXCEPT ALL SELECT * FROM live)
  ) THEN
    RAISE EXCEPTION 'the restored stored_files rows do not match the backup''s files (D75)';
  END IF;
END
$restore_files$;
`);
}

const [command, dir] = process.argv.slice(2);
const commands = { backup, restore, "check-sql": checkSql };
if (!commands[command] || !dir) {
  console.error("::error::usage: node scripts/storage-snapshot.mjs backup|restore|check-sql <backup-dir>");
  process.exit(2);
}
try {
  await commands[command](dir);
} catch (error) {
  console.error(`::error::${error.message}`);
  process.exit(1);
}
