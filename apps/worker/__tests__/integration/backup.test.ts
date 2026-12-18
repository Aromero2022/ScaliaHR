import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { createObjectStore, storageConfigFromEnv } from "@scaliahr/storage";
import pg from "pg";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import { createBoss } from "../../src/boss.js";
import type { TenantExport } from "../../src/backup.js";
import { QUEUES } from "../../src/queues.js";
import { STORAGE_LOCK_KEY_SQL } from "../../src/storage-sweep.js";
import { startWorker } from "../../src/worker.js";

/**
 * D23 — backups against the local Supabase stack, in CI on every PR:
 * the worker exports one tenant, the export restores that tenant without
 * touching any other, and a full backup restores the whole database in place.
 * Both carry the bytes of the tenants' stored files with their SHA-256 and
 * write them back to the local Storage (D75, PR 7a).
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
localUrl("STORAGE_S3_URL");
const storageConfig = storageConfigFromEnv(process.env);
const store = createObjectStore(storageConfig);
const REPO = path.resolve(__dirname, "../../../..");
const scratch = mkdtempSync(path.join(tmpdir(), "backup-test-"));
const admin = new pg.Client({ connectionString: adminUrl });
const worker = new pg.Client({ connectionString: workerUrl });
let boss: PgBoss;
let sender: PgBoss;

interface Fixture {
  tenantId: string;
  authId: string;
  userIds: string[];
}
const a: Fixture = { tenantId: randomUUID(), authId: randomUUID(), userIds: [randomUUID(), randomUUID()] };
const b: Fixture = { tenantId: randomUUID(), authId: randomUUID(), userIds: [randomUUID(), randomUUID()] };

interface FileFixture {
  id: string;
  key: string;
  bytes: Buffer;
}
/** Every key a test wrote to the bucket, removed at the end. */
const writtenKeys: string[] = [];
/** Tenant a's files: one live, one purged (its row stays, its bytes are gone). */
let aLive: FileFixture;
let aPurged: FileFixture;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/**
 * A stored file of tenant f, by its User 1 (the export test deletes User 0): its row, and its bytes unless it
 * is purged. The guard stamps the author from a session, so the fixture writes the row with triggers off.
 */
async function createStoredFile(f: Fixture, state: "live" | "purged"): Promise<FileFixture> {
  const id = randomUUID();
  const bytes = randomBytes(2048);
  const key = `${f.tenantId}/logo/${id}.png`;
  const purged = state === "purged";
  await admin.query("BEGIN");
  try {
    await admin.query("SET LOCAL session_replication_role = replica");
    await admin.query(
      `INSERT INTO public.stored_files
         (id, tenant_id, purpose, content_type, byte_size, width, height, sha256, created_by, deleted_at, deleted_by, purged_at)
       VALUES ($1, $2, 'logo', 'image/png', $3, 64, 64, $4, $5, $6, $7, $6)`,
      [id, f.tenantId, bytes.byteLength, sha256(bytes), f.userIds[1],
        purged ? new Date() : null, purged ? f.userIds[1] : null],
    );
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
  if (!purged) {
    await store.put(key, bytes, "image/png");
    writtenKeys.push(key);
  }
  return { id, key, bytes };
}

async function storedBytes(key: string): Promise<Buffer | null> {
  const bytes = await store.getBytes(key);
  return bytes ? Buffer.from(bytes) : null;
}

async function createFixture(f: Fixture) {
  const slug = `it-${f.tenantId.slice(0, 8)}`;
  await admin.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $3)", [f.tenantId, `Backup ${slug}`, slug]);
  await admin.query(
    `INSERT INTO auth.users (id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
                             created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
     VALUES ($1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', $2, '', now(),
             now(), now(), '{}'::jsonb, '{}'::jsonb)`,
    [f.authId, `${slug}@example.test`],
  );
  for (const [i, id] of f.userIds.entries()) {
    await admin.query(
      `INSERT INTO public.users (id, tenant_id, auth_uid, email, first_name, last_name, status)
       VALUES ($1, $2, $3, $4, $5, 'Backup', 'ACTIVE')`,
      [id, f.tenantId, i === 0 ? f.authId : null, `u${i}-${slug}@example.test`, `User ${i}`],
    );
  }
  await admin.query(
    "INSERT INTO public.user_tenant_memberships (user_id, tenant_id, app_role, is_active) VALUES ($1, $2, 'owner', true)",
    [f.authId, f.tenantId],
  );
  await admin.query(
    `INSERT INTO public.system_configurations (tenant_id, key, value_json)
     VALUES ($1, 'company.branding', '{"primaryColor":"#0F766E","precise":12345678901234567890.123}')`,
    [f.tenantId],
  );
  const pool = await admin.query("INSERT INTO public.talent_pools (tenant_id, name) VALUES ($1, 'Pool') RETURNING id", [
    f.tenantId,
  ]);
  await admin.query("INSERT INTO public.talent_pool_entries (talent_pool_id, user_id) VALUES ($1, $2), ($1, $3)", [
    pool.rows[0].id,
    ...f.userIds,
  ]);
  const plan = await admin.query(
    "INSERT INTO public.succession_plans (tenant_id, position_title) VALUES ($1, 'CEO') RETURNING id",
    [f.tenantId],
  );
  await admin.query("INSERT INTO public.succession_nominees (succession_plan_id, user_id) VALUES ($1, $2)", [
    plan.rows[0].id,
    f.userIds[1],
  ]);
  await admin.query(
    "INSERT INTO public.audit_logs (tenant_id, user_id, action, entity) VALUES ($1, $2, 'FIXTURE', 'test')",
    [f.tenantId, f.userIds[0]],
  );
  // D66 (PR 5f): a published workflow and a reason that names it. The restore leaves out the generated
  // published_code (the database computes it again), and the reason's foreign key to it holds.
  await admin.query(
    `INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type, status, published_at)
     VALUES ($1, 'respaldo', 'Respaldo', 'ec_job_information', 'published', now())`,
    [f.tenantId],
  );
  await admin.query(
    "INSERT INTO public.event_reasons (tenant_id, code, name, event, workflow_code) VALUES ($1, 'R-RESPALDO', 'Respaldo', 'JOB_CHANGE', 'respaldo')",
    [f.tenantId],
  );
  // D66 (PR 5h): a change that waits for approval, with its request: restored with its composite
  // foreign keys to the request and the person, and its values. A person's own change (initiator and
  // subject are User 1): the export test deletes User 0, and a request keeps its people (no cascade).
  const request = await admin.query<{ id: string }>(
    `INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id)
     SELECT $1, d.id, 'ec_job_information', gen_random_uuid(), $2, $3 FROM public.workflow_definitions d
     WHERE d.tenant_id = $1 AND d.code = 'respaldo' RETURNING id`,
    [f.tenantId, f.userIds[1], f.userIds[1]],
  );
  await admin.query(
    `INSERT INTO public.ec_pending_changes
       (tenant_id, object_type, subject_user_id, initiator_user_id, workflow_request_id, start_date, data, fingerprint)
     VALUES ($1, 'ec_job_information', $2, $3, $4, DATE '2027-01-01', '{"job_title":"Gerente","event_reason":"R-RESPALDO"}', md5(''))`,
    [f.tenantId, f.userIds[1], f.userIds[1], request.rows[0].id],
  );
}

/**
 * D68 (PR 6b-2): a person with a password and a required change, made before the full backup, so the full
 * restore brings the change back and it still works against the local Auth. In a tenant of its own (c), so the
 * export of tenant a keeps its counts; its Auth account comes from Auth's admin API.
 */
const c: Fixture = { tenantId: randomUUID(), authId: "", userIds: [randomUUID()] };
const pending = { email: `pending-${c.tenantId.slice(0, 8)}@example.test`, password: `It-${randomUUID()}` };
/** Set by the full restore below, so the check of the required change cannot pass in a run that skipped it. */
let fullRestoreDone = false;
const authUrl = localUrl("SUPABASE_URL");
const anonKey = process.env.SUPABASE_ANON_KEY ?? "";
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
const prismaAppUrl = localUrl("PRISMA_APP_TEST_DB_URL");
const Session = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1) });
const Claims = z.object({ tenant_id: z.string(), password_change_required: z.boolean() });

/** A call to the local Auth's API, its answer parsed by the caller. */
async function gotrue(pathname: string, body: unknown, options: { method?: string; bearer?: string } = {}) {
  if (!anonKey || !serviceKey) throw new Error("the keys of SUPABASE_URL are missing: source scripts/supabase-test-env.sh first.");
  const response = await fetch(`${authUrl}/auth/v1${pathname}`, {
    method: options.method ?? "POST",
    headers: { apikey: anonKey, authorization: `Bearer ${options.bearer ?? anonKey}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    throw new Error(`local Auth answered ${pathname} with HTTP ${response.status} and no JSON`);
  }
}

async function passwordSession(email: string, password: string) {
  const answer = await gotrue("/token?grant_type=password", { email, password });
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return Session.parse(answer.body);
}

function claimsOf(accessToken: string) {
  return Claims.parse(JSON.parse(Buffer.from(accessToken.split(".")[1]!, "base64url").toString("utf-8")));
}

async function securityState(userId: string) {
  const { rows } = await admin.query<{ changed: boolean; must: boolean }>(
    "SELECT password_changed_at IS NOT NULL AS changed, must_change_password AS must FROM public.account_security_states WHERE user_id = $1",
    [userId],
  );
  return rows[0] ?? null;
}

async function createPendingAccount() {
  const created = await gotrue("/admin/users", { email: pending.email, password: pending.password, email_confirm: true }, { bearer: serviceKey });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  c.authId = z.object({ id: z.string().uuid() }).parse(created.body).id;
  const slug = `it-${c.tenantId.slice(0, 8)}`;
  await admin.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $3)", [c.tenantId, `Backup ${slug}`, slug]);
  await admin.query(
    `INSERT INTO public.users (id, tenant_id, auth_uid, email, first_name, last_name, status)
     VALUES ($1, $2, $3, $4, 'Pending', 'Backup', 'ACTIVE')`,
    [c.userIds[0], c.tenantId, c.authId, pending.email],
  );
  await admin.query(
    "INSERT INTO public.user_tenant_memberships (user_id, tenant_id, app_role, is_active) VALUES ($1, $2, 'employee', true)",
    [c.authId, c.tenantId],
  );
  // The defaults (without a row the hook fails closed and asks MFA of everyone, PR 6b-1).
  await admin.query("INSERT INTO public.tenant_login_policies (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING", [c.tenantId]);
  await admin.query(
    `INSERT INTO public.account_security_states (user_id, tenant_id, must_change_password, must_change_reason)
     VALUES ($1, $2, true, 'requested')`,
    [c.userIds[0], c.tenantId],
  );
}

/** Every row of every table an export covers, scoped to one tenant, sorted. */
async function tenantSnapshot(tenantId: string): Promise<Record<string, string[]>> {
  const { rows: tables } = await admin.query<{ table_name: string }>("SELECT table_name FROM public.tenant_backup_tables()");
  const snapshot: Record<string, string[]> = {};
  for (const { table_name } of tables) {
    const { rows } = await admin.query<{ r: string }>("SELECT r FROM public.tenant_export_rows($1, $2) AS r", [
      tenantId,
      table_name,
    ]);
    snapshot[table_name] = rows.map((r) => r.r).sort();
  }
  return snapshot;
}

/** Row count and content hash of every application table, plus accounts and history. */
async function databaseSnapshot(): Promise<Record<string, string>> {
  const { rows: tables } = await admin.query<{ name: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public', 'pgboss', 'ops') AND c.relkind = 'r'
     UNION ALL SELECT unnest(ARRAY['auth.users', 'auth.identities', 'auth.mfa_factors', 'supabase_migrations.schema_migrations'])
     ORDER BY 1`,
  );
  const snapshot: Record<string, string> = {};
  for (const { name } of tables) {
    const { rows } = await admin.query(
      `SELECT count(*) || ':' || md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS s FROM ${name} x`,
    );
    snapshot[name] = rows[0].s;
  }
  return snapshot;
}

/** Why a child process failed, for the error message: its status, signal, spawn error and stderr. */
function failure(what: string, result: ReturnType<typeof spawnSync>): Error {
  return new Error(
    `${what} failed (status ${result.status}, signal ${result.signal}): ${result.error?.message ?? ""} ${result.stderr ?? ""}`,
  );
}

let dbContainer: string | undefined;
/** The local Supabase database container, found once (it runs supabase status). */
function localDbContainer(): string {
  if (dbContainer) return dbContainer;
  const result = spawnSync("bash", ["-c", "source scripts/lib/local-db-container.sh && local_db_container"], {
    cwd: REPO,
    encoding: "utf-8",
  });
  if (result.status !== 0 || !result.stdout.trim()) throw failure("local_db_container", result);
  dbContainer = result.stdout.trim();
  return dbContainer;
}

type Group = Array<string | Group>;

/**
 * Restoring a CHECK flattens a boolean chain nested in a chain of the same operator: (((a) AND (b))
 * AND (c)) comes back as ((a) AND (b) AND (c)). This removes those parentheses and no others, so a
 * regrouping that changes the meaning, such as ((a) OR (b)) AND (c), still shows. Quoted strings are
 * skipped.
 */
function flattenBooleanChains(line: string): string {
  let i = 0;
  const read = (): Group => {
    const parts: Group = [];
    let run = "";
    while (i < line.length) {
      const c = line[i++]!;
      if (c === "'") {
        const end = line.indexOf("'", i);
        const stop = end === -1 ? line.length : end + 1;
        run += c + line.slice(i, stop);
        i = stop;
      } else if (c === "(") {
        if (run) parts.push(run);
        run = "";
        parts.push(read());
      } else if (c === ")") {
        break;
      } else {
        run += c;
      }
    }
    if (run) parts.push(run);
    return parts;
  };
  // A chain is group, operator, group, ... with one operator, AND or OR, throughout.
  const chainOperator = (g: Group): string | null => {
    const op = g[1];
    if (g.length < 3 || g.length % 2 === 0 || (op !== " AND " && op !== " OR ")) return null;
    return g.every((p, k) => (k % 2 === 0 ? typeof p !== "string" : p === op)) ? op : null;
  };
  const flatten = (g: Group): Group => {
    const parts = g.map((p) => (typeof p === "string" ? p : flatten(p)));
    const op = chainOperator(parts);
    return op ? parts.flatMap((p) => (typeof p !== "string" && chainOperator(p) === op ? p : [p])) : parts;
  };
  const print = (g: Group): string => g.map((p) => (typeof p === "string" ? p : `(${print(p)})`)).join("");
  return print(flatten(read()));
}

/**
 * The structure of the whole database, every schema: pg_dump --schema-only, plus the owner, grants
 * and comment of the three restored schemas, which pg_dump leaves out where they equal the default.
 */
async function schemaSnapshot(): Promise<string> {
  const dump = spawnSync(
    "docker",
    ["exec", localDbContainer(), "pg_dump", "-U", "supabase_admin", "-d", "postgres", "--schema-only"],
    { encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (dump.status !== 0) throw failure("pg_dump --schema-only", dump);
  const structure = dump.stdout
    .split("\n")
    // pg_dump puts a new random key on these psql guards each run.
    .filter((line) => !/^\\(un)?restrict /.test(line))
    .map((line) => (/CONSTRAINT \S+ CHECK /.test(line) ? flattenBooleanChains(line) : line))
    .join("\n");
  const { rows } = await admin.query(
    `SELECT nspname, nspowner::regrole::text AS owner, coalesce(nspacl, acldefault('n', nspowner))::text AS acl,
            obj_description(oid, 'pg_namespace') AS comment
       FROM pg_namespace WHERE nspname IN ('public', 'pgboss', 'ops') ORDER BY 1`,
  );
  return `${structure}\n${JSON.stringify(rows)}`;
}

/** The full backup the first full-restore test writes; the tests after it reuse it. */
function fullBackupDir(): string {
  const dir = readdirSync(scratch).find((d) => d.startsWith("full-"));
  if (!dir) throw new Error("No full backup in the scratch directory: the full-restore test did not write one.");
  return path.join(scratch, dir);
}

/** A copy of a full backup, so a test can break it without touching the original. */
function copyBackup(dir: string, name: string): string {
  const copy = path.join(scratch, name);
  cpSync(dir, copy, { recursive: true });
  return copy;
}

interface Manifest {
  version?: number;
  files: Record<string, string>;
}

/** The same, without pgboss: a running worker keeps updating its own bookkeeping. */
async function dataSnapshot(): Promise<Record<string, string>> {
  return Object.fromEntries(Object.entries(await databaseSnapshot()).filter(([name]) => !name.startsWith("pgboss.")));
}

async function requestExport(
  tenantId: string,
  until = ["completed", "failed"],
): Promise<{ state: string; output?: TenantExport }> {
  const id = await sender.send(QUEUES.tenantExport, { tenantId });
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const job = await sender.getJobById(QUEUES.tenantExport, id!);
    if (job && until.includes(job.state)) return { state: job.state, output: job.output as TenantExport };
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`export job ${id} did not finish`);
}

function restoreTenant(tenantId: string, file: string, dbUrl = adminUrl, env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync("node", ["scripts/restore-tenant.mjs", "--tenant", tenantId, "--file", file, "--db-url", dbUrl], {
    cwd: REPO,
    encoding: "utf-8",
    env,
  });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

/**
 * Runs a command while another session holds the bucket's lock (D75), as the storage sweep does for a whole pass:
 * the command must still be waiting after 8 s, check what it has done so far, then finish once the lock is free.
 */
async function runUnderBucketLock(
  command: string,
  args: string[],
  whileWaiting: () => Promise<void> | void,
): Promise<{ early: unknown; code: number | null; output: string }> {
  const holder = new pg.Client({ connectionString: adminUrl });
  await holder.connect();
  try {
    await holder.query(`SELECT pg_advisory_lock(${STORAGE_LOCK_KEY_SQL})`);
    const child = spawn(command, args, { cwd: REPO });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
    const early = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("waiting"), 8_000))]);
    await whileWaiting();
    await holder.query(`SELECT pg_advisory_unlock(${STORAGE_LOCK_KEY_SQL})`);
    return { early, code: await exited, output };
  } finally {
    await holder.end();
  }
}

function script(name: string, ...args: string[]) {
  const result = spawnSync("bash", [`scripts/${name}`, ...args], { cwd: REPO, encoding: "utf-8" });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

beforeAll(async () => {
  await admin.connect();
  await worker.connect();
  await createFixture(a);
  await createFixture(b);
  aLive = await createStoredFile(a, "live");
  aPurged = await createStoredFile(a, "purged");
  await createPendingAccount();
  boss = await startWorker({
    databaseUrl: workerUrl,
    email: { smtp: { host: "127.0.0.1", port: 1 }, from: "no-reply@scaliahr.localhost", appBaseUrl: "http://localhost:3000", linkSecret: "test-link-secret-0000000000000000000000000000000" },
    backupDir: scratch,
    // Unused here: no job in this suite asks Auth for a recovery link (D68).
    auth: { url: "http://127.0.0.1:1", anonKey: "unused-anon-key-for-tests-0000" },
    // The export reads the tenant's files from the local Storage (D75).
    storage: storageConfig,
  });
  sender = createBoss(workerUrl, { supervise: false });
  await sender.start();
});

afterAll(async () => {
  await sender?.stop({ graceful: false });
  await boss?.stop({ graceful: true, timeout: 5_000 });
  // Each fixture in its own transaction: one that fails is rolled back and reported, and the others are still removed.
  const failures: unknown[] = [];
  try {
    for (const f of [a, b, c]) {
      try {
        await admin.query("BEGIN");
        await admin.query("SET LOCAL session_replication_role = replica");
        for (const t of ["talent_pool_entries", "succession_nominees"]) {
          await admin.query(`DELETE FROM public.${t} WHERE user_id = ANY($1::uuid[])`, [f.userIds]);
        }
        const { rows } = await admin.query<{ table_name: string }>(
          "SELECT table_name FROM public.tenant_backup_tables() WHERE parent_table IS NULL AND table_name <> 'tenants'",
        );
        for (const { table_name } of rows) {
          await admin.query(`DELETE FROM public.${table_name} WHERE tenant_id = $1`, [f.tenantId]);
        }
        await admin.query("DELETE FROM public.tenants WHERE id = $1", [f.tenantId]);
        await admin.query("COMMIT");
      } catch (error) {
        failures.push(error);
        await admin.query("ROLLBACK").catch((rollback: unknown) => failures.push(rollback));
      }
      if (f.authId) await admin.query("DELETE FROM auth.users WHERE id = $1", [f.authId]).catch((error: unknown) => failures.push(error));
    }
    for (const key of writtenKeys) await store.delete(key).catch((error: unknown) => failures.push(error));
  } finally {
    await admin.end();
    await worker.end();
    rmSync(scratch, { recursive: true, force: true });
  }
  if (failures.length > 0) throw new AggregateError(failures, "the backup fixtures were not all removed");
});

describe("what a tenant export covers (D23)", () => {
  it("classifies every public table: exported, or left out on purpose", async () => {
    const { rows: all } = await admin.query<{ relname: string }>(
      "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND NOT relispartition",
    );
    const { rows: covered } = await admin.query<{ table_name: string }>("SELECT table_name FROM public.tenant_backup_tables()");
    // rbp_permission_catalog (D63) is global, written only by migrations: every database has it, no tenant owns a row.
    // tenant_module_dependencies (D64) is global too, written only by migrations; tenant_modules has tenant_id and is exported.
    // workflow_object_type_modules (D64, PR 3c) is global too: object type to module, written only by migrations or the platform.
    // workflow_object_types (D66, PR 5f) is global too: the closed list of object types, written only by migrations.
    // mdf_objects and mdf_fields (D66, PR 5b) are the global MDF registry, written only by migrations; each tenant's records
    // and their *_labels rows have tenant_id and are exported.
    const notExported = [
      "rate_limits",
      "user_settings",
      "rbp_permission_catalog",
      "tenant_module_dependencies",
      "workflow_object_type_modules",
      "workflow_object_types",
      "mdf_objects",
      "mdf_fields",
    ];
    const unclassified = all
      .map((r) => r.relname)
      .filter((t) => !covered.some((c) => c.table_name === t) && !notExported.includes(t));
    expect(unclassified, "new table: give it tenant_id, add it as a child in tenant_backup_tables() or justify leaving it out").toEqual([]);
  });

  it("is readable by worker_app only through the export functions", async () => {
    const { rows } = await admin.query<{ role: string; fn: string }>(
      `SELECT r.rolname AS role, f AS fn FROM pg_roles r,
         unnest(ARRAY['public.tenant_backup_tables()', 'public.tenant_export_rows(uuid,text)', 'public.backup_schema_version()',
                      -- D75 (PR 7a): the storage sweep's two functions.
                      'public.storage_unknown_keys(text[])', 'public.storage_purge(integer)']) f
       WHERE r.rolname IN ('anon', 'authenticated', 'service_role', 'prisma_app', 'email_enqueuer', 'worker_app')
         AND has_function_privilege(r.oid, f, 'EXECUTE')`,
    );
    expect([...new Set(rows.map((r) => r.role))]).toEqual(["worker_app"]);
    await expect(worker.query("SELECT id FROM public.users LIMIT 1")).rejects.toMatchObject({ code: "42501" });
  });

  it("refuses tables outside the export instead of reading them", async () => {
    await expect(
      worker.query("SELECT * FROM public.tenant_export_rows($1, 'user_settings')", [a.tenantId]),
    ).rejects.toMatchObject({ code: "22023" });
    await expect(
      worker.query(`SELECT * FROM public.tenant_export_rows($1, 'users; DROP TABLE public.users')`, [a.tenantId]),
    ).rejects.toMatchObject({ code: "22023" });
  });
});

describe("per-tenant export by the worker and restore (D23)", () => {
  let file: string;
  let original: Record<string, string[]>;

  it("writes one file with only that tenant's rows", async () => {
    original = await tenantSnapshot(a.tenantId);
    const job = await requestExport(a.tenantId);
    expect(job.state).toBe("completed");
    file = job.output!.path;
    expect(path.dirname(file)).toBe(path.join(scratch, "tenants", a.tenantId));

    const text = gunzipSync(readFileSync(file)).toString("utf-8");
    expect(text).toContain(a.tenantId);
    expect(text).not.toContain(b.tenantId);
    for (const id of b.userIds) expect(text).not.toContain(id);
    expect(text).toContain("12345678901234567890.123");
    const counts = Object.fromEntries(Object.entries(original).map(([t, rows]) => [t, rows.length]));
    expect(job.output!.counts).toEqual(counts);
    expect(counts).toMatchObject({ tenants: 1, users: 2, talent_pool_entries: 2, succession_nominees: 1, audit_logs: 1, stored_files: 2 });

    // D75: the live file's bytes follow its row; the purged one keeps its row only.
    expect(job.output!.files).toBe(1);
    const fileLines = text.split("\n").filter((line) => line.startsWith("#file\t"));
    expect(fileLines).toHaveLength(1);
    const [, header, base64] = fileLines[0]!.split("\t");
    expect(JSON.parse(header!)).toEqual({ key: aLive.key, sha256: sha256(aLive.bytes), size: aLive.bytes.byteLength });
    expect(Buffer.from(base64!, "base64").equals(aLive.bytes)).toBe(true);
    expect(text).toContain(aPurged.id);
    expect(JSON.parse(text.trimEnd().split("\n").at(-1)!.split("\t")[1]!)).toMatchObject({ files: 1 });
  });

  it("fails the job, writing nothing, when a file its row names is missing from storage (D75)", async () => {
    const missing = await createStoredFile(b, "live");
    await store.delete(missing.key);
    try {
      const job = await requestExport(b.tenantId, ["retry", "failed"]);
      expect(job.state).toBe("retry");
      expect(JSON.stringify(job.output)).toContain(`stored file ${missing.id} is missing from storage`);
      expect(readdirSync(path.join(scratch, "tenants", b.tenantId))).toEqual([]);
    } finally {
      // The full backup below copies every live file.
      await store.put(missing.key, missing.bytes, "image/png");
    }
  });

  it("fails the job for a tenant that does not exist, writing nothing", async () => {
    const missing = randomUUID();
    // The first attempt fails; retries (then the dead letter queue) follow the queue's policy.
    const job = await requestExport(missing, ["retry", "failed"]);
    expect(job.state).toBe("retry");
    expect(JSON.stringify(job.output)).toContain(`tenant ${missing} does not exist`);
    expect(readdirSync(path.join(scratch))).not.toContain(missing);
    expect(readdirSync(path.join(scratch, "tenants"))).not.toContain(missing);
  });

  it("refuses a file for another tenant, a corrupted file or a remote database, changing nothing", async () => {
    const before = await dataSnapshot();

    const wrongTenant = restoreTenant(b.tenantId, file);
    expect(wrongTenant.status).not.toBe(0);
    expect(wrongTenant.output).toContain(`belongs to tenant ${a.tenantId}`);

    const tampered = path.join(scratch, "tampered.export.gz");
    const text = gunzipSync(readFileSync(file)).toString("utf-8").replace("#0F766E", "#000000");
    writeFileSync(tampered, gzipSync(text));
    const corrupted = restoreTenant(a.tenantId, tampered);
    expect(corrupted.status).not.toBe(0);
    expect(corrupted.output).toContain("SHA-256 does not match");

    const remote = restoreTenant(a.tenantId, file, "postgresql://postgres:pw@db.example.invalid:5432/postgres");
    expect(remote.status).not.toBe(0);
    expect(remote.output).toContain("non-local database");

    // D75: a file's bytes changed, a file left out, a non-local storage endpoint.
    const original = gunzipSync(readFileSync(file)).toString("utf-8");
    const fileLine = original.split("\n").find((line) => line.startsWith("#file\t"))!;
    const base64 = fileLine.split("\t")[2]!;
    const changed = `${base64.slice(0, 10)}${base64[10] === "A" ? "B" : "A"}${base64.slice(11)}`;
    const badBytes = path.join(scratch, "bad-bytes.export.gz");
    writeFileSync(badBytes, gzipSync(original.replace(base64, changed)));
    const corruptedFile = restoreTenant(a.tenantId, badBytes);
    expect(corruptedFile.status).not.toBe(0);
    expect(corruptedFile.output).toContain(`file ${aLive.id} does not match its SHA-256`);

    const endLine = original.split("\n").find((line) => line.startsWith("#end\t"))!;
    const end = { ...JSON.parse(endLine.split("\t")[1]!), files: 0 };
    const noFile = path.join(scratch, "no-file.export.gz");
    writeFileSync(noFile, gzipSync(original.replace(`${fileLine}\n`, "").replace(endLine, `#end\t${JSON.stringify(end)}`)));
    const missingFile = restoreTenant(a.tenantId, noFile);
    expect(missingFile.status).not.toBe(0);
    expect(missingFile.output).toContain("its files do not match its stored_files rows");

    // A #file line is outside the rows' hash, so its key and its count are checked on their own: a key under another
    // tenant's prefix, a key the adapter never writes (.svg) and the same file twice are all refused.
    const header = fileLine.split("\t")[1]!;
    const withHeader = (name: string, line: string) => {
      const target = path.join(scratch, name);
      writeFileSync(target, gzipSync(original.replace(fileLine, line)));
      return target;
    };
    const foreignKey = withHeader("foreign-key.export.gz", fileLine.replace(header, header.replace(a.tenantId, b.tenantId)));
    const svgKey = withHeader("svg-key.export.gz", fileLine.replace(header, header.replace(/\.png"/, '.svg"')));
    for (const target of [foreignKey, svgKey]) {
      const refused = restoreTenant(a.tenantId, target);
      expect(refused.status, target).not.toBe(0);
      expect(refused.output, target).toContain("a file's key is not one of the tenant's");
    }
    const twice = restoreTenant(a.tenantId, withHeader("twice.export.gz", `${fileLine}\n${fileLine}`));
    expect(twice.status).not.toBe(0);
    expect(twice.output).toContain("a file appears twice");

    const remoteStorage = restoreTenant(a.tenantId, file, adminUrl, {
      ...process.env,
      STORAGE_S3_URL: "https://storage.example.invalid/storage/v1/s3",
    });
    expect(remoteStorage.status).not.toBe(0);
    expect(remoteStorage.output).toContain("non-local storage");

    expect(await dataSnapshot()).toEqual(before);
  });

  it("brings the tenant back to the export without touching any other tenant", async () => {
    const otherTenantBefore = await tenantSnapshot(b.tenantId);
    const seedTenantBefore = await tenantSnapshot("a0000000-0000-0000-0000-000000000001");

    // After the export: a user is deleted (cascading to its pool entry and
    // audit entry), a setting changes, a new user acts, an old one acts again.
    await admin.query("DELETE FROM public.users WHERE id = $1", [a.userIds[0]]);
    await admin.query("UPDATE public.system_configurations SET value_json = '{}' WHERE tenant_id = $1", [a.tenantId]);
    const newcomer = randomUUID();
    await admin.query(
      `INSERT INTO public.users (id, tenant_id, email, first_name, last_name, status)
       VALUES ($1, $2, $3, 'New', 'User', 'ACTIVE')`,
      [newcomer, a.tenantId, `new-${newcomer}@example.test`],
    );
    await admin.query(
      "INSERT INTO public.audit_logs (tenant_id, user_id, action) VALUES ($1, $2, 'AFTER_EXPORT'), ($1, $3, 'NEWCOMER')",
      [a.tenantId, a.userIds[1], newcomer],
    );
    // D75: the live file's bytes are lost, and a file comes after the export (its row goes with the restore; its
    // bytes stay until the sweep removes them, a day later).
    await store.delete(aLive.key);
    await createStoredFile(a, "live");

    const result = restoreTenant(a.tenantId, file);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain("1 kept, 1 moved to");
    expect(result.output).toContain("rows and 1 files from");
    expect((await storedBytes(aLive.key))?.equals(aLive.bytes)).toBe(true);

    const restored = await tenantSnapshot(a.tenantId);
    const { audit_logs: audit, ...rest } = restored;
    const { audit_logs: originalAudit, ...originalRest } = original;
    expect(rest).toEqual(originalRest);
    expect(audit).toHaveLength(originalAudit.length + 1);
    expect(audit.filter((r) => originalAudit.includes(r))).toHaveLength(originalAudit.length);
    expect(audit.some((r) => r.includes("AFTER_EXPORT"))).toBe(true);
    expect(audit.some((r) => r.includes("NEWCOMER"))).toBe(false);

    const report = readdirSync(path.dirname(file)).find((f) => f.includes(".restore-"));
    const dropped = JSON.parse(readFileSync(path.join(path.dirname(file), report!), "utf-8")).droppedAuditEntries;
    expect(dropped).toHaveLength(1);
    expect(dropped[0]).toContain("NEWCOMER");

    expect(await tenantSnapshot(b.tenantId)).toEqual(otherTenantBefore);
    expect(await tenantSnapshot("a0000000-0000-0000-0000-000000000001")).toEqual(seedTenantBefore);
  });

  it("waits for the bucket's lock before writing a file back (D75)", async () => {
    // The restore holds the lock from its first upload to its COMMIT, so a sweep cannot purge bytes in between.
    await store.delete(aLive.key);
    const run = await runUnderBucketLock(
      "node",
      ["scripts/restore-tenant.mjs", "--tenant", a.tenantId, "--file", file, "--db-url", adminUrl],
      async () => expect(await storedBytes(aLive.key)).toBeNull(),
    );
    expect(run.early, run.output).toBe("waiting");
    expect(run.code, run.output).toBe(0);
    expect((await storedBytes(aLive.key))?.equals(aLive.bytes)).toBe(true);
  }, 60_000);

  it("refuses to restore over a schema version the export was not taken on", async () => {
    const before = await dataSnapshot();
    const stale = path.join(scratch, "stale.export.gz");
    const text = gunzipSync(readFileSync(file)).toString("utf-8").replace(/"schemaVersion":"\d+"/, '"schemaVersion":"20000101000000"');
    writeFileSync(stale, gzipSync(text));
    const result = restoreTenant(a.tenantId, stale);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("restore it on the same schema version");
    expect(await dataSnapshot()).toEqual(before);
  });
});

describe("full backup and in-place restore (D23)", () => {
  it("brings the whole database back, accounts and migration history included", async () => {
    await boss.stop({ graceful: true, timeout: 5_000 });
    await sender.stop({ graceful: false });
    const before = await databaseSnapshot();
    const structureBefore = await schemaSnapshot();

    const backup = script("backup-full.sh", scratch);
    expect(backup.status, backup.output).toBe(0);
    const dir = fullBackupDir();
    // D75: every live file, with its SHA-256 and size, under its key.
    const index = JSON.parse(readFileSync(path.join(dir, "files.json"), "utf-8")) as { key: string; sha256: string; size: number }[];
    expect(index).toContainEqual({ key: aLive.key, sha256: sha256(aLive.bytes), size: aLive.bytes.byteLength });
    expect(index.map((e) => e.key)).not.toContain(aPurged.key);
    expect(readFileSync(path.join(dir, "files", aLive.key)).equals(aLive.bytes)).toBe(true);

    // Disaster: every tenant gone, an account gone, history rewritten, a stray table, a file's bytes gone.
    await store.delete(aLive.key);
    await admin.query("DELETE FROM public.tenants");
    await admin.query("DELETE FROM auth.users WHERE id = $1", [b.authId]);
    await admin.query("DELETE FROM supabase_migrations.schema_migrations WHERE version > '20261101000000'");
    await admin.query("CREATE TABLE public.d23_stray (id int)");
    expect(await databaseSnapshot()).not.toEqual(before);

    const restore = script("restore-full.sh", dir);
    expect(restore.status, restore.output).toBe(0);
    expect(await databaseSnapshot()).toEqual(before);
    expect((await storedBytes(aLive.key))?.equals(aLive.bytes)).toBe(true);
    const { rows } = await admin.query("SELECT to_regclass('public.d23_stray') IS NULL AS gone");
    expect(rows[0].gone).toBe(true);
    // Structure too, in every schema: DROP SCHEMA ... CASCADE also takes the triggers on auth tables
    // whose function lives in public, and app.dump alone leaves public without USAGE for PUBLIC.
    expect(await schemaSnapshot()).toEqual(structureBefore);
    fullRestoreDone = true;
  }, 300_000);

  it("keeps the required change of password working after it (D68, PR 6b-2): the hook, the trigger on auth.users and the recording", async () => {
    expect(fullRestoreDone, "runs right after the full restore above, in the same run").toBe(true);
    // The test above restored the whole database from a backup taken after beforeAll marked this account, and
    // its disaster deleted every tenant first: the required change below came back with the restore.
    expect(await securityState(c.userIds[0]!)).toEqual({ changed: false, must: true });
    const session = await passwordSession(pending.email, pending.password);
    expect(claimsOf(session.access_token)).toEqual(expect.objectContaining({ tenant_id: "", password_change_required: true }));

    const next = `It-${randomUUID()}`;
    const changed = await gotrue("/user", { password: next, current_password: pending.password }, { method: "PUT", bearer: session.access_token });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    // The trigger on auth.users records the change and leaves the required change to the app's recording.
    expect(await securityState(c.userIds[0]!)).toEqual({ changed: true, must: true });

    // What lib/auth/password-change.ts does after Auth took the password: prisma_app, with the account's claims.
    const app = new pg.Client({ connectionString: prismaAppUrl });
    await app.connect();
    try {
      await app.query("BEGIN");
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: c.authId, tenant_id: c.tenantId, role: "authenticated" }),
      ]);
      const { rows } = await app.query<{ recorded: boolean }>("SELECT recorded FROM public.account_password_change_recorded(NULL, NULL)");
      await app.query("COMMIT");
      expect(rows[0]?.recorded).toBe(true);
    } finally {
      await app.end();
    }
    expect(await securityState(c.userIds[0]!)).toEqual({ changed: true, must: false });

    const renewed = await gotrue("/token?grant_type=refresh_token", { refresh_token: session.refresh_token });
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(200);
    expect(claimsOf(Session.parse(renewed.body).access_token)).toEqual(
      expect.objectContaining({ tenant_id: c.tenantId, password_change_required: false }),
    );
  }, 60_000);

  it("leaves the database as it was when the pg_restore of app.dump fails after the DROP", async () => {
    const dir = fullBackupDir();
    // A docker whose pg_restore of app.dump prints one statement and fails, after DROP SCHEMA,
    // TRUNCATE and the accounts went through: psql's input ends at a statement boundary, with no
    // COMMIT. The statement reports, from inside the transaction, that public.tenants is gone (a
    // WARNING: the dumps' SQL sets client_min_messages to warning).
    // Every other call goes to the real docker.
    const realDocker = spawnSync("bash", ["-c", "command -v docker"], { encoding: "utf-8" }).stdout.trim();
    expect(realDocker).not.toBe("");
    const shim = path.join(scratch, "failing-docker");
    mkdirSync(shim);
    writeFileSync(
      path.join(shim, "docker"),
      [
        "#!/usr/bin/env bash",
        'if [[ " $* " == *" pg_restore "* && " $* " != *" -l "* && " $* " != *" --data-only "* ]]; then',
        "  cat <<'SQL'",
        "DO $$ BEGIN RAISE WARNING 'd23 stand-in: tenants present=%', to_regclass('public.tenants') IS NOT NULL; END $$;",
        "SQL",
        '  echo "pg_restore: error: simulated failure" >&2',
        "  exit 1",
        "fi",
        `exec ${JSON.stringify(realDocker)} "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const before = await databaseSnapshot();
    const structureBefore = await schemaSnapshot();

    const result = spawnSync("bash", ["scripts/restore-full.sh", dir], {
      cwd: REPO,
      encoding: "utf-8",
      env: { ...process.env, PATH: `${shim}:${process.env.PATH}` },
    });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status, output).not.toBe(0);
    expect(output).toContain("simulated failure");
    expect(output).toContain("d23 stand-in: tenants present=f");
    expect(await databaseSnapshot()).toEqual(before);
    expect(await schemaSnapshot()).toEqual(structureBefore);
  }, 300_000);

  it("refuses a backup written before manifest version 3, changing nothing", async () => {
    // Version 2 has none of the bucket's files (D75); version 1 has no cross-schema.sql either.
    for (const version of [1, 2]) {
      const dir = copyBackup(fullBackupDir(), `version-${version}`);
      const manifestPath = path.join(dir, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Manifest;
      delete manifest.files["files.json"];
      rmSync(path.join(dir, "files.json"));
      rmSync(path.join(dir, "files"), { recursive: true, force: true });
      if (version === 1) {
        delete manifest.version;
        delete manifest.files["cross-schema.sql"];
        rmSync(path.join(dir, "cross-schema.sql"));
      } else {
        manifest.version = 2;
      }
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const before = await databaseSnapshot();
      const restore = script("restore-full.sh", dir);
      expect(restore.status).not.toBe(0);
      expect(restore.output).toContain(`version-${version} backup`);
      expect(await databaseSnapshot()).toEqual(before);
    }
  }, 120_000);

  it("refuses a file that does not match files.json before writing any, changing nothing (D75)", async () => {
    const dir = copyBackup(fullBackupDir(), "tampered-file");
    writeFileSync(path.join(dir, "files", aLive.key), randomBytes(aLive.bytes.byteLength));
    const before = await databaseSnapshot();
    const restore = script("restore-full.sh", dir);
    expect(restore.status).not.toBe(0);
    expect(restore.output).toContain(`files/${aLive.key} is corrupted (SHA-256 mismatch)`);
    expect(await databaseSnapshot()).toEqual(before);
    expect((await storedBytes(aLive.key))?.equals(aLive.bytes)).toBe(true);
  }, 120_000);

  it("rolls back when the restored stored_files rows and the backup's files differ (D75)", async () => {
    // files.json without the live file, and the manifest's checksum to match: the rows come back from app.dump,
    // and the check before COMMIT finds a live row with no file.
    const dir = copyBackup(fullBackupDir(), "files-without-row");
    const indexPath = path.join(dir, "files.json");
    const index = (JSON.parse(readFileSync(indexPath, "utf-8")) as { key: string }[]).filter((e) => e.key !== aLive.key);
    writeFileSync(indexPath, JSON.stringify(index));
    const manifestPath = path.join(dir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as Manifest;
    manifest.files["files.json"] = sha256(readFileSync(indexPath));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const before = await databaseSnapshot();
    const structureBefore = await schemaSnapshot();
    const restore = script("restore-full.sh", dir);
    expect(restore.status).not.toBe(0);
    expect(restore.output).toContain("the restored stored_files rows do not match the backup's files");
    expect(await databaseSnapshot()).toEqual(before);
    expect(await schemaSnapshot()).toEqual(structureBefore);
  }, 300_000);

  it("waits for the bucket's lock, so the storage sweep never runs while it copies the files (D75)", async () => {
    // The backup takes the lock before its snapshot and keeps it until every file is copied.
    const root = path.join(scratch, "under-lock");
    const run = await runUnderBucketLock("bash", ["scripts/backup-full.sh", root], () => {
      expect(existsSync(root) ? readdirSync(path.join(root, readdirSync(root)[0] ?? "")) : []).not.toContain("app.dump");
    });
    expect(run.early, run.output).toBe("waiting");
    expect(run.code, run.output).toBe(0);
  }, 120_000);

  it("keeps public's grants two backups in a row when PUBLIC had no USAGE", async () => {
    // pg_dump writes public's grants as changes from initdb's ACL, which the restore recreates: a
    // REVOKE from PUBLIC must survive a restore, and a backup of that restored database.
    await admin.query("REVOKE USAGE ON SCHEMA public FROM PUBLIC");
    try {
      const structureBefore = await schemaSnapshot();
      expect(structureBefore).toContain("REVOKE USAGE ON SCHEMA public FROM PUBLIC;");
      for (const generation of [1, 2]) {
        const root = path.join(scratch, `generation-${generation}`);
        const backup = script("backup-full.sh", root);
        expect(backup.status, backup.output).toBe(0);
        const restore = script("restore-full.sh", path.join(root, readdirSync(root)[0]!));
        expect(restore.status, restore.output).toBe(0);
        expect(await schemaSnapshot()).toEqual(structureBefore);
      }
    } finally {
      await admin.query("GRANT USAGE ON SCHEMA public TO PUBLIC");
    }
  }, 300_000);

  it("refuses a cross-schema.sql that does not match its checksum, changing nothing", async () => {
    // The file runs as SQL with the restore's privileges: a change to it must stop the restore.
    const dir = copyBackup(fullBackupDir(), "tampered-cross-schema");
    writeFileSync(path.join(dir, "cross-schema.sql"), "DROP TABLE public.tenants CASCADE;\n", { flag: "a" });
    const before = await databaseSnapshot();
    const restore = script("restore-full.sh", dir);
    expect(restore.status).not.toBe(0);
    expect(restore.output).toContain("cross-schema.sql is missing or corrupted (SHA-256 mismatch)");
    expect(await databaseSnapshot()).toEqual(before);
  }, 120_000);

  it("refuses a backup whose dump does not match its checksum, changing nothing", async () => {
    const dir = fullBackupDir();
    const before = await databaseSnapshot();
    writeFileSync(path.join(dir, "platform.dump"), "corrupted");
    const restore = script("restore-full.sh", dir);
    expect(restore.status).not.toBe(0);
    expect(restore.output).toContain("SHA-256 mismatch");
    expect(await databaseSnapshot()).toEqual(before);
  }, 120_000);
});
