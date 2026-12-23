import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { integrationEnv } from "./helpers/env";

/**
 * D8, D22: schema public and btree_gist are as on a fresh database, whatever
 * state the database was in, so the schema diff against a hosted one is empty.
 * postgres, which is not superuser, can do that only by recreating btree_gist;
 * the three EXCLUDE constraints that use it must come back identical.
 */

const env = integrationEnv();
const MIGRATION = path.resolve(
  __dirname,
  "../../../../supabase/migrations/20270109000100_d8_public_and_btree_gist_as_fresh.sql",
);
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();

afterAll(async () => {
  await db.end();
});

const TABLES = ["ec_compensation", "ec_job_information", "ec_personal_information"] as const;
const constraintOf = (table: string) => `${table}_user_id_daterange_excl`;
const DEFINITION = "EXCLUDE USING gist (user_id WITH =, daterange(start_date, end_date, '[)'::text) WITH &&)";
const EXPECTED_CONSTRAINTS = TABLES.map((table) => ({
  table,
  name: constraintOf(table),
  definition: DEFINITION,
  deferrable: false,
  deferred: false,
  validated: true,
}));

/** btree_gist's member functions. */
const FUNCTIONS = `
  SELECT p.oid, p.proname, p.proacl, p.proargtypes
  FROM pg_depend d
  JOIN pg_extension e ON e.oid = d.refobjid AND e.extname = 'btree_gist'
  JOIN pg_proc p ON p.oid = d.objid
  WHERE d.classid = 'pg_proc'::regclass AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'`;

// The 24 that can be called from SQL; the other 164 take an internal argument.
const SQL_CALLABLE = [
  "cash_dist", "date_dist", "float4_dist", "float8_dist", "int2_dist", "int4_dist",
  "int8_dist", "interval_dist", "oid_dist", "time_dist", "ts_dist", "tstz_dist",
  "gbtreekey16_in", "gbtreekey16_out", "gbtreekey2_in", "gbtreekey2_out", "gbtreekey32_in", "gbtreekey32_out",
  "gbtreekey4_in", "gbtreekey4_out", "gbtreekey8_in", "gbtreekey8_out", "gbtreekey_var_in", "gbtreekey_var_out",
].sort();

async function rolledBack(body: () => Promise<void>) {
  await db.query("BEGIN");
  // These tests take the locks a DROP takes: a busy table fails the test, it does not hang it.
  await db.query("SET LOCAL lock_timeout = '5s'");
  try {
    await body();
  } finally {
    await db.query("ROLLBACK");
  }
}

async function constraints() {
  const { rows } = await db.query(
    `SELECT conrelid::regclass::text AS table, conname AS name, pg_get_constraintdef(oid) AS definition,
            condeferrable AS deferrable, condeferred AS deferred, convalidated AS validated
     FROM pg_constraint WHERE contype = 'x' ORDER BY 1, 2`,
  );
  return rows;
}

async function publicSchema() {
  const { rows } = await db.query<{ owner: string; comment: string | null }>(
    `SELECT nspowner::regrole::text AS owner, obj_description(oid, 'pg_namespace') AS comment
     FROM pg_namespace WHERE nspname = 'public'`,
  );
  const acl = await db.query<{ role: string; privileges: string[] }>(
    `SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS role,
            array_agg(a.privilege_type ORDER BY a.privilege_type)::text[] AS privileges
     FROM pg_namespace n, aclexplode(n.nspacl) a
     WHERE n.nspname = 'public' GROUP BY 1`,
  );
  return { ...rows[0], acl: Object.fromEntries(acl.rows.map((row) => [row.role, row.privileges])) };
}

async function expectPublicAsFresh() {
  expect(await publicSchema()).toEqual({
    owner: "pg_database_owner",
    comment: "standard public schema",
    // Only the owner has CREATE. prisma_test is added by scripts/supabase-test-env.sh.
    acl: {
      PUBLIC: ["USAGE"],
      pg_database_owner: ["CREATE", "USAGE"],
      postgres: ["USAGE"],
      anon: ["USAGE"],
      authenticated: ["USAGE"],
      service_role: ["USAGE"],
      prisma_app: ["USAGE"],
      worker_app: ["USAGE"],
      supabase_auth_admin: ["USAGE"],
      prisma_test: ["USAGE"],
    },
  });
}

async function expectBtreeGistAsFresh() {
  const extension = await db.query(
    "SELECT extnamespace::regnamespace::text AS schema FROM pg_extension WHERE extname = 'btree_gist'",
  );
  expect(extension.rows).toEqual([{ schema: "extensions" }]);
  const count = await db.query(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE proacl IS NULL)::int AS without_acl
     FROM (${FUNCTIONS}) f`,
  );
  expect(count.rows).toEqual([{ total: 188, without_acl: 0 }]);
  // Every one of the 188 has this owner and this ACL, and no other: PUBLIC, the
  // owner and postgres, with no entry for anon, authenticated or service_role.
  const acls = await db.query<{ owner: string; acl: string }>(
    `SELECT DISTINCT p.proowner::regrole::text AS owner, f.proacl::text AS acl
     FROM (${FUNCTIONS}) f JOIN pg_proc p ON p.oid = f.oid`,
  );
  expect(acls.rows).toEqual([
    { owner: "supabase_admin", acl: "{=X/supabase_admin,supabase_admin=X/supabase_admin,postgres=X*/supabase_admin}" },
  ]);
}

/** Inside a transaction: a second open range for the same user must be refused on each table. */
async function expectOverlapsRejected() {
  const [tenant, user] = [randomUUID(), randomUUID()];
  await db.query("INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'D8 probe', $2)", [tenant, `d8-${tenant}`]);
  await db.query(
    "INSERT INTO public.users (id, tenant_id, email, first_name, last_name) VALUES ($1, $2, $3, 'D8', 'Probe')",
    [user, tenant, `${user}@d8-probe.test`],
  );
  const extra: Record<(typeof TABLES)[number], [string, string]> = {
    ec_job_information: ["job_title", "'Probe'"],
    ec_compensation: ["base_salary", "1"],
    ec_personal_information: ["first_name, last_name", "'D8', 'Probe'"],
  };
  for (const table of TABLES) {
    const [columns, values] = extra[table];
    const insert = (start: string) =>
      db.query(
        `INSERT INTO public.${table} (tenant_id, user_id, start_date, ${columns}) VALUES ($1, $2, $3, ${values})`,
        [tenant, user, start],
      );
    await insert("2020-01-01");
    await db.query("SAVEPOINT overlap");
    await expect(insert("2021-01-01"), table).rejects.toMatchObject({ code: "23P01", constraint: constraintOf(table) });
    await db.query("ROLLBACK TO SAVEPOINT overlap");
  }
}

const runMigration = () => db.query(readFileSync(MIGRATION, "utf-8"));

interface Identities {
  constraints: [string, string][];
  extension: string;
  functions: [string, string | null][];
  public: [string, string, string | null];
}

/** What a re-creation or a re-grant would change. */
async function identities() {
  const { rows } = await db.query<Identities>(
    `SELECT (SELECT jsonb_agg(jsonb_build_array(conname, oid::int8) ORDER BY conname)
             FROM pg_constraint WHERE contype = 'x') AS constraints,
            (SELECT oid::int8 FROM pg_extension WHERE extname = 'btree_gist') AS extension,
            (SELECT jsonb_agg(jsonb_build_array(f.oid::int8, f.proacl::text) ORDER BY f.oid)
             FROM (${FUNCTIONS}) f) AS functions,
            (SELECT jsonb_build_array(nspowner::regrole::text, nspacl::text, obj_description(oid, 'pg_namespace'))
             FROM pg_namespace WHERE nspname = 'public') AS public`,
  );
  return rows[0];
}

/**
 * Inside a transaction: btree_gist as migrations 20261023050100 and
 * 20261028010000 leave it on a database created from scratch.
 */
async function beforeTheMigration() {
  for (const table of TABLES) {
    await db.query(`ALTER TABLE public.${table} DROP CONSTRAINT ${constraintOf(table)}`);
  }
  await db.query("DROP EXTENSION btree_gist");
  await db.query("CREATE EXTENSION btree_gist WITH SCHEMA public");
  await db.query("ALTER EXTENSION btree_gist SET SCHEMA extensions");
  for (const table of TABLES) {
    await db.query(
      `ALTER TABLE public.${table} ADD CONSTRAINT ${constraintOf(table)}
       EXCLUDE USING gist (user_id WITH =, daterange(start_date, end_date, '[)') WITH &&)`,
    );
  }
  // Precondition: a state the migration has to change.
  const { rows } = await db.query(
    `SELECT EXISTS (
       SELECT 1 FROM (${FUNCTIONS}) f
       WHERE f.proacl IS NULL
          OR EXISTS (SELECT 1 FROM aclexplode(f.proacl) a WHERE a.grantee = 'anon'::regrole)
     ) AS stale`,
  );
  expect(rows).toEqual([{ stale: true }]);
}

describe("the role that runs the migrations", () => {
  // As on the hosted project: everything below is done without superuser rights.
  it("is postgres, and is not a superuser", async () => {
    const { rows } = await db.query(
      "SELECT current_user::text AS role, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user",
    );
    expect(rows).toEqual([{ role: "postgres", superuser: false }]);
  });
});

describe("schema public is as on a fresh database (D8)", () => {
  it("is owned by pg_database_owner, with its comment and exactly these privileges", async () => {
    await expectPublicAsFresh();
  });

  // Dev's shape, left by the reset script of before 2026-12-13.
  it("is restored by the migration from the shape dev was in", async () => {
    await rolledBack(async () => {
      await db.query("ALTER SCHEMA public OWNER TO postgres");
      await db.query("COMMENT ON SCHEMA public IS NULL");
      await db.query("REVOKE USAGE ON SCHEMA public FROM PUBLIC");
      await db.query("GRANT CREATE ON SCHEMA public TO service_role");
      const shape = await publicSchema();
      expect(shape.owner).toBe("postgres");
      expect(shape.comment).toBeNull();
      expect(shape.acl).not.toHaveProperty("PUBLIC");
      expect(shape.acl.service_role).toEqual(["CREATE", "USAGE"]);
      await runMigration();
      await expectPublicAsFresh();
    });
  });

  // The migration grants and revokes for the roles it knows; any other role that
  // can create objects in public stops it.
  it("makes the migration fail when another role can create objects in it", async () => {
    await rolledBack(async () => {
      await db.query("GRANT CREATE ON SCHEMA public TO prisma_app");
      await expect(runMigration()).rejects.toThrow(/only its owner may create objects in schema public.*prisma_app/);
    });
  });

  // The diff compares each role's own entry, so USAGE through PUBLIC is not enough.
  it("makes the migration fail when a role of the app lost its own USAGE", async () => {
    await rolledBack(async () => {
      await db.query("REVOKE USAGE ON SCHEMA public FROM prisma_app");
      await expect(runMigration()).rejects.toThrow(/no USAGE of their own on schema public: prisma_app /);
    });
  });
});

describe("btree_gist is as on a fresh database (D8)", () => {
  it("lives in extensions, with no grant to the API roles on any of its 188 functions", async () => {
    await expectBtreeGistAsFresh();
  });

  // PUBLIC keeps EXECUTE: supabase_admin owns these functions, so postgres
  // cannot revoke it, neither locally nor on a hosted database. The extensions
  // schema is not exposed by the API.
  it("leaves 24 functions callable from SQL, the other 164 taking an internal argument", async () => {
    const { rows } = await db.query<{ proname: string; internal: boolean }>(
      `SELECT proname, 'internal'::regtype = ANY(proargtypes::oid[]) AS internal FROM (${FUNCTIONS}) f`,
    );
    expect(rows.filter((row) => row.internal)).toHaveLength(164);
    expect(rows.filter((row) => !row.internal).map((row) => row.proname).sort()).toEqual(SQL_CALLABLE);
  });

  // The real situation, stated as it is: EXECUTE on all 188, through PUBLIC and
  // not through a grant of its own. The 164 cannot be used all the same, because
  // SQL has no way to produce a value of type internal, whatever the role.
  it.each(["anon", "authenticated"])("%s holds EXECUTE on all 188 through PUBLIC only", async (role) => {
    const { rows } = await db.query(
      `SELECT count(*) FILTER (WHERE has_function_privilege($1, f.oid, 'EXECUTE'))::int AS executable,
              count(*) FILTER (WHERE EXISTS (
                SELECT 1 FROM aclexplode(f.proacl) a WHERE a.grantee = $1::regrole))::int AS granted_to_it,
              count(*) FILTER (WHERE EXISTS (
                SELECT 1 FROM aclexplode(f.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))::int AS granted_to_public
       FROM (${FUNCTIONS}) f`,
      [role],
    );
    expect(rows).toEqual([{ executable: 188, granted_to_it: 0, granted_to_public: 188 }]);
    await rolledBack(async () => {
      await db.query(`SET LOCAL ROLE ${role}`);
      const distance = await db.query("SELECT extensions.int4_dist(1, 5) AS distance");
      expect(distance.rows).toEqual([{ distance: 4 }]);
    });
  });

  // What makes PUBLIC's EXECUTE reachable only by a role with a database
  // connection: the Data API does not serve the schema.
  it.each(["anon", "service"] as const)("is not exposed by the Data API (%s key)", async (who) => {
    const key = who === "anon" ? env.anonKey : env.serviceKey;
    const res = await fetch(`${env.supabaseUrl}/rest/v1/rpc/int4_dist`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "Content-Profile": "extensions",
      },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(406);
    expect(await res.json()).toMatchObject({ code: "PGRST106" });
  });
});

describe("the EXCLUDE constraints that use btree_gist", () => {
  it("are exactly these three, not deferrable, validated, each on a valid gist index", async () => {
    expect(await constraints()).toEqual(EXPECTED_CONSTRAINTS);
    const { rows } = await db.query(
      `SELECT c.conname AS name, i.relname AS index, x.indisvalid AS valid, am.amname AS method
       FROM pg_constraint c
       JOIN pg_class i ON i.oid = c.conindid
       JOIN pg_index x ON x.indexrelid = i.oid
       JOIN pg_am am ON am.oid = i.relam
       WHERE c.contype = 'x' ORDER BY 1`,
    );
    expect(rows).toEqual(
      TABLES.map((table) => ({ name: constraintOf(table), index: constraintOf(table), valid: true, method: "gist" })),
    );
  });

  it("reject an overlap on each table", async () => {
    await rolledBack(expectOverlapsRejected);
  });
});

describe("migration 20270109000100 (D8, D22)", () => {
  it("changes nothing on a database that is already right", async () => {
    await rolledBack(async () => {
      const before = await identities();
      await runMigration();
      expect(await identities()).toEqual(before);
    });
  });

  // These two prove the refusal and its message. That a failed run leaves the
  // database as it was is proven where no transaction of the test surrounds it:
  // scripts/test-drift-from-dev-state.sh, step 5.
  it("refuses, naming the object, when something else depends on btree_gist", async () => {
    await rolledBack(async () => {
      await beforeTheMigration();
      await db.query("CREATE INDEX drift_probe_gist ON public.ec_job_information USING gist (user_id)");
      await expect(runMigration()).rejects.toThrow(
        /more than the three expected exclusion constraints depends on it: index drift_probe_gist/,
      );
    });
  });

  it("refuses, naming it, when an object is marked as depending on the extension itself", async () => {
    await rolledBack(async () => {
      await beforeTheMigration();
      // DROP EXTENSION would take this index with it, CASCADE or not.
      await db.query("CREATE INDEX drift_probe_marked ON public.ec_job_information (start_date)");
      await db.query("ALTER INDEX public.drift_probe_marked DEPENDS ON EXTENSION btree_gist");
      await expect(runMigration()).rejects.toThrow(
        /more than the three expected exclusion constraints depends on it: index drift_probe_marked/,
      );
    });
  });

  it("refuses when one of the three constraints is missing", async () => {
    await rolledBack(async () => {
      await beforeTheMigration();
      await db.query(`ALTER TABLE public.ec_compensation DROP CONSTRAINT ${constraintOf("ec_compensation")}`);
      await expect(runMigration()).rejects.toThrow(/2 of the three expected exclusion constraints exist/);
    });
  });

  // What cannot be known of a hosted project before its sync, made to happen
  // here: the owner's default privileges give the new functions to someone
  // else, or do not give them to postgres (the ACL is then NULL).
  // supabase_admin only sets the stage; the migration runs as postgres.
  it.each([
    [
      "a grant postgres cannot remove",
      "ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA extensions GRANT EXECUTE ON FUNCTIONS TO anon",
      "GRANT EXECUTE ON FUNCTION extensions.int4_dist(integer, integer) TO anon",
      /and have: .*anon=X/,
    ],
    [
      "no grant to postgres",
      "ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA extensions REVOKE ALL ON FUNCTIONS FROM postgres",
      "REVOKE EXECUTE ON FUNCTION extensions.int4_dist(integer, integer) FROM PUBLIC",
      /and have: NULL$/,
    ],
  ])("fails when the extension comes back with %s", async (_name, defaults, stale, found) => {
    const url = new URL(env.dbUrl);
    url.username = "supabase_admin";
    const admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    try {
      await admin.query("BEGIN");
      await admin.query("SET LOCAL lock_timeout = '5s'");
      await admin.query(defaults);
      // One stale function is enough for the migration to create the extension again.
      await admin.query(stale);
      await admin.query("SET LOCAL ROLE postgres");
      const run = admin.query(readFileSync(MIGRATION, "utf-8"));
      await expect(run).rejects.toThrow(
        /expected to grant EXECUTE to PUBLIC, their owner and postgres, and to no one else/,
      );
      await expect(run).rejects.toThrow(found);
    } finally {
      await admin.query("ROLLBACK");
      await admin.end();
    }
  });

  it("recreates btree_gist and puts the three constraints back as they were", async () => {
    await rolledBack(async () => {
      await beforeTheMigration();
      const before = await constraints();
      const stale = await identities();
      await runMigration();
      expect((await identities()).extension).not.toEqual(stale.extension);
      expect(await constraints()).toEqual(before);
      expect(before).toEqual(EXPECTED_CONSTRAINTS);
      await expectBtreeGistAsFresh();
      await expectOverlapsRejected();
    });
  });
});
