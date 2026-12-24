import { afterAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { integrationEnv } from "./helpers/env";

/**
 * D77: an object that postgres creates in public from now on is born without
 * privileges for anon, authenticated and service_role, and a function, in any
 * schema, without EXECUTE for PUBLIC. Each migration grants what its object
 * needs. The default privileges are per creating role: those of postgres are
 * pinned here entry by entry, those of supabase_admin are a known exception,
 * and nothing in public may be owned by another role than postgres.
 */

const env = integrationEnv();
const MIGRATION = path.resolve(
  __dirname,
  "../../../../supabase/migrations/20270110000100_d77_new_objects_without_privileges.sql",
);
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();

afterAll(async () => {
  await db.end();
});

async function rolledBack(body: () => Promise<void>, client: pg.Client = db) {
  await client.query("BEGIN");
  try {
    await body();
  } finally {
    await client.query("ROLLBACK");
  }
}

const API_ROLES = ["anon", "authenticated", "service_role"];
const TABLE_PRIVILEGES = "SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN";

/** One entry per default privilege: "<schema> <object type> <grantee>" -> privileges. `*` is every schema. */
async function defaultPrivileges(creator: string, client: pg.Client = db) {
  const { rows } = await client.query<{ entry: string; privileges: string[] }>(
    `SELECT format('%s %s %s', coalesce(n.nspname, '*'),
                   CASE d.defaclobjtype WHEN 'r' THEN 'tables' WHEN 'S' THEN 'sequences' WHEN 'f' THEN 'functions'
                                        ELSE d.defaclobjtype::text END,
                   CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END) AS entry,
            array_agg(a.privilege_type || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
                      ORDER BY a.privilege_type)::text[] AS privileges
     FROM pg_default_acl d
     LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
     CROSS JOIN LATERAL aclexplode(d.defaclacl) a
     WHERE d.defaclrole = $1::regrole AND (d.defaclnamespace = 0 OR n.nspname = 'public')
     GROUP BY 1`,
    [creator],
  );
  return Object.fromEntries(rows.map((row) => [row.entry, row.privileges]));
}

const ALL_ON_TABLES = ["DELETE", "INSERT", "MAINTAIN", "REFERENCES", "SELECT", "TRIGGER", "TRUNCATE", "UPDATE"];
const ALL_ON_SEQUENCES = ["SELECT", "UPDATE", "USAGE"];

// What 20270110000100 leaves. prisma_app's entries are what D66 left of 20261023030300_app_roles.sql,
// which D77 does not touch. prisma_test's come from scripts/supabase-test-env.sh, which sets them
// only when it creates the role. On a local database rebuilt by scripts/db-reset-sync.sh after the
// tests ran, the role is still there without them and this pin fails for that reason. Seen with
// CLI 3.6.0: `supabase db reset` removes the role, so scripts/supabase-test-env.sh creates it
// again with them.
const POSTGRES_DEFAULTS = {
  "* functions postgres": ["EXECUTE"],
  "public functions postgres": ["EXECUTE"],
  "public sequences postgres": ALL_ON_SEQUENCES,
  "public sequences prisma_app": ["USAGE"],
  "public sequences prisma_test": ["SELECT", "USAGE"],
  "public tables postgres": ALL_ON_TABLES,
  "public tables prisma_app": ["SELECT"],
  "public tables prisma_test": ["DELETE", "INSERT", "SELECT", "UPDATE"],
};

// The exception: postgres may not change them (permission denied to change default privileges).
const SUPABASE_ADMIN_DEFAULTS = Object.fromEntries(
  ["postgres", ...API_ROLES].flatMap((role) => [
    [`public functions ${role}`, ["EXECUTE"]],
    [`public sequences ${role}`, ALL_ON_SEQUENCES],
    [`public tables ${role}`, ALL_ON_TABLES],
  ]),
);

/** Objects of public that another role than postgres owns: relations (tables, views, sequences, indexes), functions and types. */
async function notOwnedByPostgres(client: pg.Client = db) {
  const { rows } = await client.query<{ kind: string; name: string; owner: string }>(
    `SELECT o.kind, o.name, o.owner
     FROM (SELECT 'relation' AS kind, c.relname::text AS name, c.relowner::regrole::text AS owner
             FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relowner <> 'postgres'::regrole
           UNION ALL
           SELECT 'function', p.oid::regprocedure::text, p.proowner::regrole::text
             FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proowner <> 'postgres'::regrole
           UNION ALL
           SELECT 'type', t.typname::text, t.typowner::regrole::text
             FROM pg_type t WHERE t.typnamespace = 'public'::regnamespace AND t.typowner <> 'postgres'::regrole) o
     ORDER BY o.kind, o.name COLLATE "C"`,
  );
  return rows;
}

/** A table, a view, a sequence and a function in public, and a function in another schema, as a migration creates them. */
async function createProbes() {
  await db.query("CREATE TABLE public.d77_table (id int)");
  await db.query("CREATE VIEW public.d77_view AS SELECT id FROM public.d77_table");
  await db.query("CREATE SEQUENCE public.d77_sequence");
  await db.query("CREATE FUNCTION public.d77_function() RETURNS int LANGUAGE sql AS 'SELECT 1'");
  await db.query("CREATE SCHEMA d77_schema");
  await db.query("CREATE FUNCTION d77_schema.d77_function() RETURNS int LANGUAGE sql AS 'SELECT 1'");
}

/** What each role may do on the probes; `public` is the PUBLIC pseudo-role. */
async function probePrivileges(roles: string[]) {
  const { rows } = await db.query<{
    role: string;
    table: boolean;
    view: boolean;
    sequence: boolean;
    function: boolean;
    functionElsewhere: boolean;
  }>(
    `SELECT r AS role,
            has_table_privilege(r, 'public.d77_table', $2) AS table,
            has_table_privilege(r, 'public.d77_view', $2) AS view,
            has_sequence_privilege(r, 'public.d77_sequence', 'USAGE, SELECT, UPDATE') AS sequence,
            has_function_privilege(r, 'public.d77_function()', 'EXECUTE') AS function,
            has_function_privilege(r, 'd77_schema.d77_function()', 'EXECUTE') AS "functionElsewhere"
     FROM unnest($1::text[]) r ORDER BY 1`,
    [roles, TABLE_PRIVILEGES],
  );
  return rows;
}

const NOTHING = { table: false, view: false, sequence: false, function: false, functionElsewhere: false };

/** The schemas ("-" is every schema) where a default of postgres gives EXECUTE on new functions to PUBLIC. */
async function functionDefaultsForPublic() {
  const { rows } = await db.query<{ schema: string }>(
    `SELECT d.defaclnamespace::regnamespace::text AS schema
     FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
     WHERE d.defaclrole = 'postgres'::regrole AND d.defaclobjtype = 'f' AND a.grantee = 0`,
  );
  return rows;
}

describe("the role that creates the objects of public", () => {
  it("is postgres, and is not a superuser", async () => {
    const { rows } = await db.query(
      "SELECT current_user::text AS role, rolsuper AS superuser FROM pg_roles WHERE rolname = current_user",
    );
    expect(rows).toEqual([{ role: "postgres", superuser: false }]);
  });

  it("owns every relation, function and type of public: none is supabase_admin's, whose defaults give everything", async () => {
    expect(await notOwnedByPostgres()).toEqual([]);
  });
});

describe("a new object of public is born without privileges (D77)", () => {
  it("gives anon, authenticated, service_role and PUBLIC nothing on a new table, view, sequence or function", async () => {
    await rolledBack(async () => {
      await createProbes();
      expect(await probePrivileges([...API_ROLES, "public"])).toEqual([
        { role: "anon", ...NOTHING },
        { role: "authenticated", ...NOTHING },
        { role: "public", ...NOTHING },
        { role: "service_role", ...NOTHING },
      ]);
    });
  });

  it("names exactly these grantees on the new objects: the owner, and prisma_app's and prisma_test's own defaults", async () => {
    await rolledBack(async () => {
      await createProbes();
      const { rows } = await db.query<{ object: string; grantees: string[] }>(
        `SELECT o.object,
                ARRAY(SELECT DISTINCT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                      FROM aclexplode(o.acl) a ORDER BY 1)::text[] AS grantees
         FROM (SELECT relname::text AS object, relacl AS acl FROM pg_class
                WHERE oid IN ('public.d77_table'::regclass, 'public.d77_view'::regclass, 'public.d77_sequence'::regclass)
               UNION ALL
               SELECT oid::regprocedure::text, proacl FROM pg_proc
                WHERE oid IN ('public.d77_function()'::regprocedure, 'd77_schema.d77_function()'::regprocedure)) o
         ORDER BY 1`,
      );
      expect(rows).toEqual([
        { object: "d77_function()", grantees: ["postgres"] },
        { object: "d77_schema.d77_function()", grantees: ["postgres"] },
        { object: "d77_sequence", grantees: ["postgres", "prisma_app", "prisma_test"] },
        { object: "d77_table", grantees: ["postgres", "prisma_app", "prisma_test"] },
        { object: "d77_view", grantees: ["postgres", "prisma_app", "prisma_test"] },
      ]);
    });
  });

  it("leaves prisma_app its default SELECT and USAGE, and no EXECUTE through PUBLIC", async () => {
    await rolledBack(async () => {
      await createProbes();
      const { rows } = await db.query(
        `SELECT has_table_privilege('prisma_app', 'public.d77_table', 'SELECT') AS select,
                has_table_privilege('prisma_app', 'public.d77_table', 'INSERT, UPDATE, DELETE') AS write,
                has_sequence_privilege('prisma_app', 'public.d77_sequence', 'USAGE') AS usage,
                has_function_privilege('prisma_app', 'public.d77_function()', 'EXECUTE') AS execute`,
      );
      expect(rows).toEqual([{ select: true, write: false, usage: true, execute: false }]);
    });
  });

  // The rule D77 sets for every later migration: a function a policy calls is granted to the roles
  // the policy applies to, or their queries fail.
  it("refuses a query whose RLS policy calls a new function, until that function is granted", async () => {
    await rolledBack(async () => {
      await db.query("CREATE FUNCTION public.d77_policy_check() RETURNS boolean LANGUAGE sql STABLE AS 'SELECT true'");
      await db.query("CREATE TABLE public.d77_guarded (id int)");
      await db.query("ALTER TABLE public.d77_guarded ENABLE ROW LEVEL SECURITY");
      await db.query("ALTER TABLE public.d77_guarded FORCE ROW LEVEL SECURITY");
      await db.query(
        "CREATE POLICY d77_guarded_select ON public.d77_guarded FOR SELECT TO authenticated USING (public.d77_policy_check())",
      );
      await db.query("GRANT SELECT ON public.d77_guarded TO authenticated");
      await db.query("INSERT INTO public.d77_guarded VALUES (1)");

      await db.query("SAVEPOINT before_grant");
      await db.query("SET LOCAL ROLE authenticated");
      await expect(db.query("SELECT id FROM public.d77_guarded")).rejects.toMatchObject({
        code: "42501",
        message: "permission denied for function d77_policy_check",
      });
      await db.query("ROLLBACK TO SAVEPOINT before_grant");

      await db.query("GRANT EXECUTE ON FUNCTION public.d77_policy_check() TO authenticated");
      await db.query("SET LOCAL ROLE authenticated");
      expect((await db.query("SELECT id FROM public.d77_guarded")).rows).toEqual([{ id: 1 }]);
    });
  });
});

describe("the default privileges of public are exactly those of the migration (D77)", () => {
  it("postgres: nothing for anon, authenticated, service_role or PUBLIC, in public or in every schema", async () => {
    expect(await defaultPrivileges("postgres")).toEqual(POSTGRES_DEFAULTS);
  });

  // Known exception, pending for Phase 23 (ROADMAP). A database rebuilt by scripts/db-reset-sync.sh
  // has none: DROP SCHEMA public removes them and postgres cannot put them back.
  it("supabase_admin: the ones Supabase's image sets, or none", async () => {
    expect([SUPABASE_ADMIN_DEFAULTS, {}]).toContainEqual(await defaultPrivileges("supabase_admin"));
  });

  // The pin above reads public and the row for every schema. A default of postgres in another
  // schema, such as pgboss, could still open the functions created there.
  it("postgres: no default privilege, in any schema, gives a new function to PUBLIC", async () => {
    expect(await functionDefaultsForPublic()).toEqual([]);
  });

  it("the migration can run again and changes nothing", async () => {
    await rolledBack(async () => {
      await db.query(readFileSync(MIGRATION, "utf-8"));
      expect(await defaultPrivileges("postgres")).toEqual(POSTGRES_DEFAULTS);
    });
  });

  it("the migration closes the defaults Supabase sets, and a default for PUBLIC in public", async () => {
    await rolledBack(async () => {
      // The defaults scripts/db-reset-sync.sh sets before it replays the migrations: Supabase's
      // for the three roles and the built-in EXECUTE for PUBLIC. PUBLIC is added to each default
      // of public, which no script does.
      await db.query(
        `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO PUBLIC, anon, authenticated, service_role;
         ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON SEQUENCES TO PUBLIC, anon, authenticated, service_role;
         ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON FUNCTIONS TO PUBLIC, anon, authenticated, service_role;
         ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC`,
      );
      expect(await defaultPrivileges("postgres")).not.toEqual(POSTGRES_DEFAULTS);
      await db.query(readFileSync(MIGRATION, "utf-8"));
      expect(await defaultPrivileges("postgres")).toEqual(POSTGRES_DEFAULTS);
    });
  });
});

describe("the auth hooks stay closed (D77)", () => {
  it("only supabase_auth_admin, besides the owner, may execute them", async () => {
    const { rows } = await db.query<{ hook: string; grantees: string[] }>(
      `SELECT p.oid::regprocedure::text AS hook,
              ARRAY(SELECT DISTINCT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                    FROM aclexplode(p.proacl) a ORDER BY 1)::text[] AS grantees
       FROM pg_proc p
       WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('custom_access_token_hook', 'send_email_hook')
       ORDER BY 1`,
    );
    expect(rows).toEqual([
      { hook: "custom_access_token_hook(jsonb)", grantees: ["postgres", "supabase_auth_admin"] },
      { hook: "send_email_hook(jsonb)", grantees: ["postgres", "supabase_auth_admin"] },
    ]);
  });
});

describe("negative controls", () => {
  it("a default grant to anon is reported by the pin, and reaches the next table", async () => {
    await rolledBack(async () => {
      await db.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO anon");
      expect(await defaultPrivileges("postgres")).toEqual({ ...POSTGRES_DEFAULTS, "public tables anon": ["SELECT"] });
      await createProbes();
      expect(await probePrivileges(["anon"])).toEqual([{ role: "anon", ...NOTHING, table: true, view: true }]);
    });
  });

  it("PostgreSQL's built-in EXECUTE for PUBLIC is reported by the pin, and reaches the next function in any schema", async () => {
    await rolledBack(async () => {
      await db.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC");
      // With that grant the ACL equals PostgreSQL's built-in default, and PostgreSQL deletes the row
      // instead of keeping one that names PUBLIC: what the pin sees is that the row is gone.
      const { "* functions postgres": _global, ...withoutGlobal } = POSTGRES_DEFAULTS;
      expect(await defaultPrivileges("postgres")).toEqual(withoutGlobal);
      await createProbes();
      expect(await probePrivileges(["anon", "public"])).toEqual([
        { role: "anon", ...NOTHING, function: true, functionElsewhere: true },
        { role: "public", ...NOTHING, function: true, functionElsewhere: true },
      ]);
    });
  });

  it("a default grant of EXECUTE to PUBLIC in another schema is reported", async () => {
    await rolledBack(async () => {
      await db.query("ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA pgboss GRANT EXECUTE ON FUNCTIONS TO PUBLIC");
      expect(await functionDefaultsForPublic()).toEqual([{ schema: "pgboss" }]);
    });
  });

  // supabase_admin only sets the stage: it is the role whose defaults no migration can close.
  it("an object of public that supabase_admin owns is reported", async () => {
    const url = new URL(env.dbUrl);
    url.username = "supabase_admin";
    const admin = new pg.Client({ connectionString: url.toString() });
    await admin.connect();
    try {
      await rolledBack(async () => {
        await admin.query("CREATE TABLE public.d77_admin_table (id int)");
        await admin.query("CREATE FUNCTION public.d77_admin_function() RETURNS int LANGUAGE sql AS 'SELECT 1'");
        expect(await notOwnedByPostgres(admin)).toEqual([
          { kind: "function", name: "d77_admin_function()", owner: "supabase_admin" },
          { kind: "relation", name: "d77_admin_table", owner: "supabase_admin" },
          { kind: "type", name: "_d77_admin_table", owner: "supabase_admin" },
          { kind: "type", name: "d77_admin_table", owner: "supabase_admin" },
        ]);
      }, admin);
    } finally {
      await admin.end();
    }
  });
});
