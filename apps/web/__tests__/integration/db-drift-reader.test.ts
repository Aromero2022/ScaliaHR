import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { integrationEnv } from "./helpers/env";

/**
 * D22 — db_drift_reader is the role whose password lives in a GitHub
 * environment without reviewers. It reads the migration history and nothing
 * else: no other table, no write, no bypass. The migrations create it unable
 * to log in; LOGIN and the password are set by hand on a hosted database.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const ROLE = "db_drift_reader";
const HISTORY = "supabase_migrations.schema_migrations";

afterAll(async () => {
  await db.end();
});

/**
 * Runs as the role. It cannot log in, and postgres only holds ADMIN on the
 * roles it creates, so SET is granted inside the transaction and rolled back.
 */
async function asReader(body: () => Promise<void>) {
  await db.query("BEGIN");
  try {
    await db.query(`GRANT ${ROLE} TO CURRENT_USER WITH SET TRUE`);
    await db.query(`SET LOCAL ROLE ${ROLE}`);
    await body();
  } finally {
    await db.query("ROLLBACK");
  }
}

describe("db_drift_reader: what it is", () => {
  it("cannot log in and has no password; three connections, read-only and time-limited by default", async () => {
    const { rows } = await db.query(
      // pg_roles masks the password; pg_authid has it but not the role's settings.
      `SELECT a.rolcanlogin, a.rolinherit, a.rolsuper, a.rolcreaterole, a.rolcreatedb, a.rolbypassrls,
              a.rolreplication, a.rolconnlimit, a.rolpassword, r.rolconfig
       FROM pg_authid a JOIN pg_roles r ON r.oid = a.oid WHERE a.rolname = $1`,
      [ROLE],
    );
    expect(rows).toEqual([
      {
        rolcanlogin: false,
        rolinherit: false,
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolbypassrls: false,
        rolreplication: false,
        rolconnlimit: 3,
        rolpassword: null,
        rolconfig: expect.arrayContaining(["default_transaction_read_only=on", "statement_timeout=10s"]),
      },
    ]);
  });

  // The sync's schema diff compares the hosted role, which has LOGIN, with the migrations.
  it("has the hand-set LOGIN on the drift allowlist", () => {
    const allowlist = readFileSync(path.resolve(__dirname, "../../../../supabase/drift-allowlist.txt"), "utf-8");
    expect(allowlist.split("\n").map((line) => line.trim())).toContain(`ALTER ROLE "${ROLE}" WITH LOGIN;`);
  });

  it("is a member of no role", async () => {
    const { rows } = await db.query(
      "SELECT roleid::regrole::text AS of FROM pg_auth_members WHERE member = $1::regrole",
      [ROLE],
    );
    expect(rows).toEqual([]);
  });
});

describe("db_drift_reader: the migration history", () => {
  it("can read it", async () => {
    await asReader(async () => {
      const { rows } = await db.query<{ version: string }>(`SELECT version FROM ${HISTORY}`);
      expect(rows.length).toBeGreaterThan(0);
    });
  });

  // default_transaction_read_only is a default the role can switch off; the
  // privileges are what keep it from writing.
  it.each([
    `INSERT INTO ${HISTORY} (version) VALUES ('29990101000000')`,
    `UPDATE ${HISTORY} SET version = version`,
    `DELETE FROM ${HISTORY}`,
    `TRUNCATE ${HISTORY}`,
  ])("is denied, read-only switched off: %s", async (statement) => {
    await asReader(async () => {
      await db.query("SET default_transaction_read_only = off");
      await expect(db.query(statement)).rejects.toMatchObject({ code: "42501" });
    });
  });
});

describe("db_drift_reader: nothing else", () => {
  it("has no privilege, table or column, in public, auth, storage, pgboss or ops", async () => {
    const tables = `FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'auth', 'storage', 'pgboss', 'ops') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`;
    const counted = await db.query<{ n: number }>(`SELECT count(DISTINCT n.nspname)::int AS n ${tables}`);
    expect(counted.rows[0].n).toBe(5);
    const { rows } = await db.query(
      `SELECT format('%I.%I', n.nspname, c.relname) AS table, p AS privilege
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p
       WHERE n.nspname IN ('public', 'auth', 'storage', 'pgboss', 'ops') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND (has_table_privilege($1, c.oid, p)
              OR CASE WHEN p = 'DELETE' THEN false ELSE has_any_column_privilege($1, c.oid, p) END)`,
      [ROLE],
    );
    expect(rows).toEqual([]);
  });

  // public grants USAGE to PUBLIC in this database, so its tables are checked above instead.
  it("cannot use auth, storage, pgboss or ops, and can create in no schema", async () => {
    const { rows } = await db.query<{ schema: string; usage: boolean; create: boolean }>(
      `SELECT nspname AS schema, has_schema_privilege($1, oid, 'USAGE') AS usage,
              has_schema_privilege($1, oid, 'CREATE') AS create
       FROM pg_namespace`,
      [ROLE],
    );
    expect(rows.filter((r) => r.create).map((r) => r.schema)).toEqual([]);
    expect(rows.filter((r) => r.usage && ["auth", "storage", "pgboss", "ops"].includes(r.schema))).toEqual([]);
    expect(rows.find((r) => r.schema === "supabase_migrations")?.usage).toBe(true);
  });

  it("cannot execute any SECURITY DEFINER function of public", async () => {
    const { rows } = await db.query(
      `SELECT oid::regprocedure::text AS fn FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace AND prosecdef AND has_function_privilege($1, oid, 'EXECUTE')`,
      [ROLE],
    );
    expect(rows).toEqual([]);
  });

  it("is granted SELECT on the history and no other table, view or column", async () => {
    const { rows: listed } = await db.query(
      `SELECT table_schema, table_name, privilege_type FROM information_schema.role_table_grants WHERE grantee = $1`,
      [ROLE],
    );
    expect(listed).toEqual([
      { table_schema: "supabase_migrations", table_name: "schema_migrations", privilege_type: "SELECT" },
    ]);
    // The view hides grants made by roles postgres does not belong to; the catalog does not.
    const { rows } = await db.query(
      `SELECT c.oid::regclass::text AS object, a.privilege_type AS privilege
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE a.grantee = $1::regrole
       UNION ALL
       SELECT t.attrelid::regclass::text || '.' || t.attname, a.privilege_type
       FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a WHERE a.grantee = $1::regrole`,
      [ROLE],
    );
    expect(rows).toEqual([{ object: HISTORY, privilege: "SELECT" }]);
  });
});

describe("db_drift_reader: nothing else, anywhere", () => {
  // Every object a role is granted something on is a row of pg_shdepend, in
  // this database or shared (dbid 0, a grant on the database itself): a grant
  // on any schema, table, function or sequence shows.
  it("is granted the history schema and the history table, and no other object", async () => {
    const { rows } = await db.query<{ object: string }>(
      `SELECT pg_describe_object(d.classid, d.objid, d.objsubid) AS object
         FROM pg_shdepend d
        WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = $1::regrole
          AND d.dbid IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
        ORDER BY 1`,
      [ROLE],
    );
    expect(rows.map((r) => r.object)).toEqual(["schema supabase_migrations", "table supabase_migrations.schema_migrations"]);
  });
});

describe("scripts/db-drift-check.sh against the local database", () => {
  const REPO = path.resolve(__dirname, "../../../..");

  it("finds every migration of this checkout applied", () => {
    const result = spawnSync("bash", [path.join(REPO, "scripts/db-drift-check.sh")], {
      cwd: REPO,
      encoding: "utf-8",
      env: { ...process.env, DB_READONLY_URL: env.dbUrl },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^Remote is up to date: \d+ migrations\.$/m);
  });

  it("the script's statement runs as the role", async () => {
    await asReader(async () => {
      const { rows } = await db.query("SELECT version FROM supabase_migrations.schema_migrations");
      expect(rows.length).toBeGreaterThan(100);
    });
  });
});
