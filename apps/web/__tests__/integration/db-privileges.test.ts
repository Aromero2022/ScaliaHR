import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D25 — app roles hold no privilege that bypasses RLS or acts like DDL, the
 * audit log is insert-only for them, and the Supabase advisors report nothing.
 */

const env = integrationEnv();
const REPO = path.resolve(__dirname, "../../../..");
const RISKY = ["TRUNCATE", "TRIGGER", "REFERENCES", "MAINTAIN"];
const APP_ROLES = ["anon", "authenticated", "prisma_app", "worker_app", "email_enqueuer", "authenticator"];

const db = new pg.Client({ connectionString: env.dbUrl });
const app = new pg.Client({ connectionString: env.prismaDbUrl });
await db.connect();
await app.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;

beforeAll(async () => {
  tenant = await world.createTenant();
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await app.end();
    await db.end();
  }
});

describe("table privileges of the app roles (D25)", () => {
  it("none holds TRUNCATE, TRIGGER, REFERENCES or MAINTAIN on any table of public, pgboss or ops", async () => {
    const { rows } = await db.query<{ role: string; table: string; privilege: string }>(
      `SELECT r.rolname AS role, format('%I.%I', n.nspname, c.relname) AS table, p AS privilege
       FROM pg_roles r
       CROSS JOIN pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN unnest($2::text[]) p
       WHERE r.rolname = ANY($1::text[])
         AND n.nspname IN ('public', 'pgboss', 'ops')
         AND c.relkind IN ('r', 'p', 'v', 'm')
         AND has_table_privilege(r.oid, c.oid, p)
       ORDER BY 1, 2, 3`,
      [APP_ROLES, RISKY],
    );
    expect(rows).toEqual([]);
  });

  it("a table added by a later migration starts without them", async () => {
    await db.query("BEGIN");
    try {
      await db.query("CREATE TABLE public.d25_probe (id int)");
      const { rows } = await db.query<{ role: string; select: boolean; risky: boolean }>(
        `SELECT r AS role,
                has_table_privilege(r, 'public.d25_probe', 'SELECT') AS select,
                has_table_privilege(r, 'public.d25_probe', 'TRUNCATE')
                  OR has_table_privilege(r, 'public.d25_probe', 'TRIGGER')
                  OR has_table_privilege(r, 'public.d25_probe', 'REFERENCES')
                  OR has_table_privilege(r, 'public.d25_probe', 'MAINTAIN') AS risky
         FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r ORDER BY 1`,
      );
      // Since D77 none of Supabase's default grants apply to a new table.
      expect(rows).toEqual([
        { role: "anon", select: false, risky: false },
        { role: "authenticated", select: false, risky: false },
        { role: "service_role", select: false, risky: false },
      ]);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("refuses TRUNCATE from an app connection, as itself or as authenticated", async () => {
    await expect(app.query("TRUNCATE public.users")).rejects.toMatchObject({ code: "42501" });
    await app.query("BEGIN");
    try {
      await app.query("SET LOCAL ROLE authenticated");
      await expect(app.query("TRUNCATE public.audit_logs")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.query("ROLLBACK");
    }
  });
});

describe("audit log is insert-only for the app (D25)", () => {
  async function auditCount() {
    const { rows } = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.audit_logs WHERE tenant_id = $1 AND action = 'AUTH_LOGIN'",
      [tenant.id],
    );
    return rows[0].n;
  }

  it("the tenant owner can neither change nor delete entries", async () => {
    const before = await auditCount();
    expect(before).toBeGreaterThan(0);
    await tenant.admin.client.from("audit_logs").update({ action: "D25_TAMPERED" }).eq("tenant_id", tenant.id);
    // D46: authenticated holds no DELETE privilege, so the request is refused outright.
    const deleted = await tenant.admin.client.from("audit_logs").delete().eq("tenant_id", tenant.id);
    expect(deleted.error?.code).toBe("42501");
    expect(await auditCount()).toBe(before);
    const { rows } = await db.query("SELECT 1 FROM public.audit_logs WHERE action = 'D25_TAMPERED'");
    expect(rows).toEqual([]);
  });

  it("an app connection acting for the tenant cannot change, delete or truncate entries", async () => {
    const before = await auditCount();
    await app.query("BEGIN");
    try {
      await app.query("SET LOCAL ROLE authenticated");
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ tenant_id: tenant.id, app_role: "owner", sub: tenant.admin.authId }),
      ]);
      const updated = await app.query("UPDATE public.audit_logs SET action = 'D25_TAMPERED' WHERE tenant_id = $1", [tenant.id]);
      expect(updated.rowCount).toBe(0);
      // D46: authenticated holds no DELETE privilege; the savepoint keeps the transaction usable.
      await app.query("SAVEPOINT d46_delete");
      await expect(app.query("DELETE FROM public.audit_logs WHERE tenant_id = $1", [tenant.id])).rejects.toMatchObject({ code: "42501" });
      await app.query("ROLLBACK TO SAVEPOINT d46_delete");
      await expect(app.query("TRUNCATE public.audit_logs")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await app.query("ROLLBACK");
    }
    expect(await auditCount()).toBe(before);
  });
});

describe("rate_limits (D25, D28)", () => {
  it("is not reachable from the Data API, directly or through the limiter", async () => {
    const direct = await tenant.employee.client.from("rate_limits").select("id");
    expect(direct.error?.code).toBe("42501");
    // D28: only the server (prisma_app) spends tokens; see rate-limiting.test.ts.
    const viaRpc = await tenant.employee.client.rpc("rate_limit_consume", {
      p_key: `d25-${tenant.id}`,
      p_action: "d25_probe",
      p_max_tokens: 5,
      p_window_seconds: 60,
    });
    expect(viaRpc.error?.code).toBe("42501");
  });
});

describe("the public schema (D25)", () => {
  // As Supabase's Postgres image creates it. scripts/db-reset-sync.sh (Step 2)
  // recreates it the same way, and its drift check compares the result with the
  // migrations applied to a fresh database, owner, privileges and comment
  // included.
  it("is owned by pg_database_owner, PUBLIC may only use it and no role of the app or the Data API may create objects in it", async () => {
    const { rows: schema } = await db.query<{ owner: string; comment: string | null; public_privileges: string[] }>(
      `SELECT n.nspowner::regrole::text AS owner,
              obj_description(n.oid, 'pg_namespace') AS comment,
              ARRAY(SELECT a.privilege_type FROM aclexplode(n.nspacl) a WHERE a.grantee = 0 ORDER BY 1) AS public_privileges
         FROM pg_namespace n WHERE n.nspname = 'public'`,
    );
    expect(schema).toEqual([{ owner: "pg_database_owner", comment: "standard public schema", public_privileges: ["USAGE"] }]);

    const roles = [...APP_ROLES, "service_role", "supabase_auth_admin"];
    const { rows } = await db.query<{ role: string; can_use: boolean; can_create: boolean }>(
      `SELECT r.rolname AS role,
              has_schema_privilege(r.oid, 'public', 'USAGE') AS can_use,
              has_schema_privilege(r.oid, 'public', 'CREATE') AS can_create
         FROM pg_roles r WHERE r.rolname = ANY($1::text[]) ORDER BY 1`,
      [roles],
    );
    expect(rows.map((r) => r.role)).toEqual([...roles].sort());
    expect(rows.filter((r) => r.can_create)).toEqual([]);
    expect(rows.filter((r) => !r.can_use)).toEqual([]);
  });
});

describe("Supabase advisors (D25)", () => {
  it("report no security or performance finding on the local database", () => {
    const run = spawnSync("node", ["scripts/check-advisors.mjs"], { cwd: REPO, encoding: "utf-8" });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
  }, 120_000);
});
