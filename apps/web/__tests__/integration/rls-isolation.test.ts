import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PostgrestError, SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import {
  buildRow,
  insertRow,
  loadTableMeta,
  orderByDependencies,
  tenantScopedTables,
  type Row,
  type StoredFixture,
  type TableMeta,
} from "./helpers/fixtures";
import { claimsOf, TestWorld, type TestTenant } from "./helpers/world";

/**
 * Generic tenant-isolation suite.
 *
 * Every public table with a tenant_id column is discovered from the catalog,
 * so new tables are covered without touching this file. Users are real auth
 * users that sign in with a password; their tenant claim comes from
 * custom_access_token_hook. The attacker (A) is a tenant admin under RBP v2.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const TABLES = await tenantScopedTables(db);
const world = new TestWorld(env, db);
const { svc, anon } = world;

// D64: every tenant has its EC row in tenant_modules from birth; that real row is the fixture.
// D68 (PR 6b-1): so does its login policy (one row per tenant).
const REAL_ROW_TABLES = new Set(["users", "user_tenant_memberships", "tenant_modules", "tenant_login_policies"]);

// D18 (PR 7h-1): tables whose migration gives the service key nothing (D77). Nobody but the person reads them.
const SERVICE_ROLE_REFUSED = new Set(["user_display_preferences"]);

interface TenantCtx {
  tenantId: string;
  authUserId: string;
  fixtures: Map<string, StoredFixture>;
  world: TestTenant;
}

const metas = new Map<string, TableMeta>();
let tenantA: TenantCtx;
let tenantB: TenantCtx;
let noTenantUserId: string;
let tokenA: string;
let tokenB: string;
let tokenNoTenant: string;
let asA: SupabaseClient;
let asNoTenant: SupabaseClient;

async function meta(table: string): Promise<TableMeta> {
  if (!metas.has(table)) metas.set(table, await loadTableMeta(db, table));
  return metas.get(table)!;
}

async function storedRow(table: string, where: string, params: unknown[]): Promise<StoredFixture> {
  const { rows } = await db.query<StoredFixture>(
    `SELECT t.ctid::text AS ctid, to_jsonb(t) AS row FROM public."${table}" t WHERE ${where}`,
    params,
  );
  if (rows.length !== 1) throw new Error(`expected one ${table} row for ${where}, got ${rows.length}`);
  return rows[0];
}

async function toCtx(t: TestTenant): Promise<TenantCtx> {
  const fixtures = new Map<string, StoredFixture>();
  fixtures.set("users", await storedRow("users", "id = $1", [t.admin.userId]));
  fixtures.set(
    "user_tenant_memberships",
    await storedRow("user_tenant_memberships", "user_id = $1 AND tenant_id = $2", [t.admin.authId, t.id]),
  );
  fixtures.set("tenant_modules", await storedRow("tenant_modules", "tenant_id = $1 AND module = 'ec'", [t.id]));
  fixtures.set("tenant_login_policies", await storedRow("tenant_login_policies", "tenant_id = $1", [t.id]));
  return { tenantId: t.id, authUserId: t.admin.authId, fixtures, world: t };
}

/**
 * Values a generic row cannot guess: a CHECK across nullable columns.
 * D63 (PR 2b): a group criterion holds exactly one criterion.
 */
const FIXTURE_OVERRIDES: Record<string, Row> = {
  permission_group_criteria: { has_direct_reports: true },
  // D65 (PR 4a): the picklist tables' CHECKs on code, status, locale and order.
  picklists: { code: "fixture_list", status: "active", parent_picklist_id: null },
  picklist_labels: { locale: "es-MX", label: "Lista de prueba" },
  picklist_values: { external_code: "FIXTURE", status: "active", sort_order: 0, parent_value_id: null, effective_end: null },
  picklist_value_labels: { locale: "es-MX", label: "Valor de prueba" },
  // D66 (PR 5c): an active reason names its event (event_reasons_event_required).
  event_reasons: { code: "FIXTURE_REASON", status: "inactive", event: null },
  event_reason_labels: { locale: "es-MX", label: "Motivo de prueba" },
  // D66 (PR 5h): the fingerprint is an md5 in hex (a regex CHECK the generic row skips).
  ec_pending_changes: { fingerprint: "0".repeat(32) },
  // D68 (PR 6b-1): a required change always says why (account_security_states_reason_with_flag).
  account_security_states: { must_change_password: false, must_change_reason: null },
  // D68 (PR 6d-1): the client IP is kept as a base64url SHA-256 (account_login_failures_ip_hash).
  account_login_failures: { ip_hash: "A".repeat(43), lock_step: 0 },
  // D75 (PR 7a): a stored file's hash is a SHA-256 in hex, and its size and pixels stay within its purpose's limits.
  stored_files: {
    purpose: "logo",
    content_type: "image/png",
    byte_size: 100,
    width: 10,
    height: 10,
    sha256: "0".repeat(64),
    deleted_at: null,
    deleted_by: null,
    purged_at: null,
  },
};

/**
 * The overrides of a table's row in a tenant. D64: a user's audit row names
 * the user (audit_logs_actor_kind), here the tenant's admin.
 */
function overridesFor(table: string, ctx: TenantCtx): Row | undefined {
  if (table === "audit_logs") return { user_id: ctx.world.admin.userId };
  // D68 (PR 6e-2): HR asks for someone else's link (account_reset_links_not_self).
  if (table === "account_reset_links") return { user_id: ctx.world.employee.userId, requested_by: ctx.world.admin.userId };
  return FIXTURE_OVERRIDES[table];
}

async function createFixtures(ctx: TenantCtx) {
  const tableMetas: TableMeta[] = [];
  for (const table of TABLES) tableMetas.push(await meta(table));
  const ordered = orderByDependencies(tableMetas);
  for (const tableMeta of ordered) {
    if (REAL_ROW_TABLES.has(tableMeta.name)) continue;
    ctx.fixtures.set(
      tableMeta.name,
      await insertRow(db, tableMeta, buildRow(tableMeta, { ...ctx, overrides: overridesFor(tableMeta.name, ctx) }), {
        bypassForeignKeys: true,
      }),
    );
  }
}

async function countTenantRows(table: string, tenantId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public."${table}" WHERE tenant_id = $1`,
    [tenantId],
  );
  return rows[0].n;
}

async function fixtureIntact(table: string, ctx: TenantCtx): Promise<boolean> {
  const fixture = ctx.fixtures.get(table)!;
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public."${table}" WHERE ctid = $1::tid AND tenant_id = $2`,
    [fixture.ctid, ctx.tenantId],
  );
  return rows[0].n === 1;
}

async function activeTenantOf(authId: string): Promise<string | null> {
  const { rows } = await db.query<{ active_tenant_id: string | null }>(
    "SELECT active_tenant_id FROM public.user_settings WHERE user_id = $1",
    [authId],
  );
  return rows[0]?.active_tenant_id ?? null;
}

function expectDeniedOrEmpty(
  result: { data: unknown[] | null; error: PostgrestError | null },
  context: string,
) {
  if (result.error) {
    expect(result.error.code, `${context}: ${result.error.message}`).toBe("42501");
    return;
  }
  expect(result.data, context).toEqual([]);
}

function expectDeniedOrNoop(error: PostgrestError | null, context: string) {
  if (error) expect(error.code, `${context}: ${error.message}`).toBe("42501");
}

beforeAll(async () => {
  expect(TABLES.length, "no public tables with tenant_id were found").toBeGreaterThan(0);

  const a = await world.createTenant();
  const b = await world.createTenant({ activeTenantSetting: false });
  tenantA = await toCtx(a);
  tenantB = await toCtx(b);
  const noTenant = await world.userWithoutTenant();
  noTenantUserId = noTenant.authId;
  tokenNoTenant = noTenant.token;
  asNoTenant = noTenant.client;

  await createFixtures(tenantA);
  await createFixtures(tenantB);

  tokenA = a.admin.token;
  tokenB = b.admin.token;
  asA = a.admin.client;
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
  }
});

describe("custom_access_token_hook", () => {
  it("runs without error when called directly", async () => {
    // D68 (PR 6b-1, decision 17): tenant A's user is its administrator, so the tenant goes into an AAL2 token
    // only; the AAL1 token carries none (hook-login-policy.test.ts covers every case).
    const call = (aal: string) =>
      db.query<{ claims: Record<string, unknown> }>(
        `SELECT public.custom_access_token_hook(
           jsonb_build_object('user_id', $1::text, 'claims', jsonb_build_object('sub', $1::text, 'aal', $2::text))
         ) -> 'claims' AS claims`,
        [tenantA.authUserId, aal],
      );
    const { rows } = await call("aal2");
    expect(rows[0].claims.tenant_id).toBe(tenantA.tenantId);
    expect(rows[0].claims.app_role).toBe("owner");
    const { rows: aal1 } = await call("aal1");
    expect(aal1[0].claims.tenant_id).toBe("");
    expect(aal1[0].claims.rbp_admin).toBe(true);
  });

  it("injects tenant_id from user_settings.active_tenant_id", () => {
    expect(claimsOf(tokenA).tenant_id).toBe(tenantA.tenantId);
  });

  it("falls back to the first active membership when no active tenant is set", () => {
    expect(claimsOf(tokenB).tenant_id).toBe(tenantB.tenantId);
  });

  it("gives a user without memberships no tenant", () => {
    expect([undefined, null, ""]).toContain(claimsOf(tokenNoTenant).tenant_id);
  });

  it("a user cannot point active_tenant_id at a tenant without membership", async () => {
    const employee = tenantA.world.employee;
    const { error } = await employee.client
      .from("user_settings")
      .update({ active_tenant_id: tenantB.tenantId })
      .eq("user_id", employee.authId);
    expectDeniedOrNoop(error, "update of user_settings.active_tenant_id");
    expect(await activeTenantOf(employee.authId)).toBe(tenantA.tenantId);

    const inserted = await asNoTenant
      .from("user_settings")
      .insert({ user_id: noTenantUserId, active_tenant_id: tenantB.tenantId });
    expectDeniedOrNoop(inserted.error, "insert of user_settings.active_tenant_id");
    expect(await activeTenantOf(noTenantUserId)).toBeNull();
  });

  it("ignores an active_tenant_id the user has no active membership in", async () => {
    const manager = tenantA.world.manager;
    await db.query("UPDATE public.user_settings SET active_tenant_id = $1 WHERE user_id = $2", [
      tenantB.tenantId,
      manager.authId,
    ]);
    try {
      const token = await world.signIn(manager.email);
      expect(claimsOf(token).tenant_id).toBe(tenantA.tenantId);
    } finally {
      await db.query("UPDATE public.user_settings SET active_tenant_id = $1 WHERE user_id = $2", [
        tenantA.tenantId,
        manager.authId,
      ]);
    }
  });

  it("requesting_tenant_id() resolves the tenant of the signed-in user", async () => {
    const { data, error } = await asA.rpc("requesting_tenant_id");
    expect(error).toBeNull();
    expect(data).toBe(tenantA.tenantId);
  });

  it("supabase_auth_admin can resolve it (USAGE on schema public)", async () => {
    const { rows } = await db.query<{ usage: boolean }>(
      "SELECT has_schema_privilege('supabase_auth_admin', 'public', 'USAGE') AS usage",
    );
    expect(rows[0].usage).toBe(true);
  });

  it("is executable only by supabase_auth_admin", async () => {
    const { rows } = await db.query<{ grantee: string; can_execute: boolean }>(`
      SELECT r.rolname AS grantee,
             has_function_privilege(r.rolname, 'public.custom_access_token_hook(jsonb)', 'EXECUTE') AS can_execute
      FROM pg_roles r
      WHERE r.rolname IN ('anon', 'authenticated', 'service_role', 'supabase_auth_admin')
      ORDER BY r.rolname`);
    expect(rows).toEqual([
      { grantee: "anon", can_execute: false },
      { grantee: "authenticated", can_execute: false },
      { grantee: "service_role", can_execute: false },
      { grantee: "supabase_auth_admin", can_execute: true },
    ]);

    const { rows: publicGrant } = await db.query<{ granted: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM pg_proc p,
             aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        WHERE p.oid = 'public.custom_access_token_hook(jsonb)'::regprocedure
          AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
      ) AS granted`);
    expect(publicGrant[0].granted, "PUBLIC can execute the hook").toBe(false);
  });
});

describe("tenant-consistent foreign keys", () => {
  it("no table with tenant_id has a single-column FK to another business table", async () => {
    const { rows } = await db.query<{ constraint: string }>(`
      SELECT format('%s.%s (%s)', con.conrelid::regclass, con.conname, pg_get_constraintdef(con.oid)) AS constraint
      FROM pg_constraint con
      WHERE con.contype = 'f'
        AND con.connamespace = 'public'::regnamespace
        AND array_length(con.conkey, 1) = 1
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = con.conrelid
                    AND a.attname = 'tenant_id' AND NOT a.attisdropped)
        AND EXISTS (SELECT 1 FROM pg_attribute a
                    JOIN pg_class c ON c.oid = a.attrelid
                    WHERE a.attrelid = con.confrelid AND c.relnamespace = 'public'::regnamespace
                      AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      ORDER BY 1`);
    expect(rows.map((r) => r.constraint)).toEqual([]);
  });

  it("rejects references to rows of another tenant", async () => {
    const a = tenantA.world;
    const b = tenantB.world;
    const attempts: [string, string, unknown[]][] = [
      [
        "ec_job_information.manager_id",
        `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, end_date, job_title, manager_id)
         VALUES ($1, $2, DATE '1999-01-01', DATE '1999-12-31', 'Cross', $3)`,
        [a.id, a.employee.userId, b.manager.userId],
      ],
      [
        "group_members.group_id",
        "INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)",
        [a.id, b.adminGroupId, a.employee.userId],
      ],
      [
        "role_grants.role_id",
        `INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population)
         VALUES ($1, $2, $3, 'all')`,
        [a.id, b.adminRoleId, a.employeeGroupId],
      ],
    ];
    for (const [label, sql, params] of attempts) {
      await expect(db.query(sql, params), label).rejects.toMatchObject({ code: "23503" });
    }
  });
});

describe("no hard delete for authenticated", () => {
  it("every permissive DELETE policy is neutralised by a restrictive block", async () => {
    const { rows } = await db.query<{ tablename: string; policyname: string }>(`
      SELECT p.tablename::text, p.policyname::text
      FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.permissive = 'PERMISSIVE'
        AND p.cmd IN ('DELETE', 'ALL')
        AND p.roles && ARRAY['authenticated', 'public']::name[]
        AND NOT EXISTS (
          SELECT 1 FROM pg_policies r
          WHERE r.schemaname = 'public' AND r.tablename = p.tablename
            AND r.permissive = 'RESTRICTIVE' AND r.cmd IN ('DELETE', 'ALL')
            AND r.roles && ARRAY['authenticated', 'public']::name[]
            AND r.qual = 'false'
        )
      ORDER BY 1, 2`);
    expect(rows).toEqual([]);
  });
});

describe("row level security is enabled and forced", () => {
  it("on every table in public", async () => {
    const { rows } = await db.query<{ table_name: string }>(`
      SELECT c.relname AS table_name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
      ORDER BY 1`);
    expect(rows.map((r) => r.table_name)).toEqual([]);
  });
});

describe.each(TABLES)("tenant isolation on public.%s", (table) => {
  it("tenant A cannot read rows of other tenants", async () => {
    const result = await asA.from(table).select("tenant_id").neq("tenant_id", tenantA.tenantId);
    expectDeniedOrEmpty(result, `A read foreign rows of ${table}`);
  });

  it("tenant A cannot insert rows into tenant B", async () => {
    const candidate: Row = buildRow(await meta(table), {
      tenantId: tenantB.tenantId,
      authUserId: noTenantUserId,
      fixtures: tenantB.fixtures,
      overrides: overridesFor(table, tenantB),
    });
    const before = await countTenantRows(table, tenantB.tenantId);
    const { error } = await asA.from(table).insert(candidate);
    expect(await countTenantRows(table, tenantB.tenantId), `A wrote a row into tenant B's ${table}`).toBe(before);
    // Without triggers, any other error comes from checks that run after RLS WITH CHECK passed.
    expectDeniedOrNoop(error, `A insert into tenant B's ${table} reached past RLS`);
  });

  it("tenant A cannot update rows of tenant B", async () => {
    const keep = await asA.from(table).update({ tenant_id: tenantB.tenantId }).eq("tenant_id", tenantB.tenantId);
    expectDeniedOrNoop(keep.error, `A update of tenant B's ${table}`);
    const steal = await asA.from(table).update({ tenant_id: tenantA.tenantId }).eq("tenant_id", tenantB.tenantId);
    expectDeniedOrNoop(steal.error, `A moving tenant B's ${table} rows`);
    expect(await fixtureIntact(table, tenantB), `tenant B's ${table} row was modified by A`).toBe(true);
  });

  it("a user without a tenant claim sees no rows", async () => {
    const result = await asNoTenant.from(table).select("tenant_id").limit(5);
    expectDeniedOrEmpty(result, `user without tenant read ${table}`);
  });

  it("anon sees no rows", async () => {
    const result = await anon.from(table).select("tenant_id").limit(5);
    expectDeniedOrEmpty(result, `anon read ${table}`);
  });

  it(`service_role ${SERVICE_ROLE_REFUSED.has(table) ? "is refused, and the rows of both tenants are there" : "reads rows of every tenant"}`, async () => {
    const { data, error } = await svc
      .from(table)
      .select("tenant_id")
      .in("tenant_id", [tenantA.tenantId, tenantB.tenantId]);
    if (SERVICE_ROLE_REFUSED.has(table)) {
      expect(error?.code).toBe("42501");
      expect(data).toBeNull();
      // Read with the tests' own connection, so an empty table cannot pass for a refusal.
      expect(await countTenantRows(table, tenantA.tenantId)).toBe(1);
      expect(await countTenantRows(table, tenantB.tenantId)).toBe(1);
      return;
    }
    expect(error).toBeNull();
    expect(new Set((data ?? []).map((r) => r.tenant_id))).toEqual(
      new Set([tenantA.tenantId, tenantB.tenantId]),
    );
  });
});

// Last, because a failing policy here would delete the fixtures other tests rely on.
describe.each(TABLES)("no hard delete on public.%s", (table) => {
  it("authenticated cannot delete rows of its own tenant", async () => {
    // A cascade from an earlier table must not silently strip A's admin rights.
    const admin = await asA.rpc("is_tenant_admin");
    expect(admin.data, "attacker A is no longer a tenant admin").toBe(true);
    const { error } = await asA.from(table).delete().eq("tenant_id", tenantA.tenantId);
    // D46: authenticated holds no DELETE privilege on any table, so it is refused, not a no-op.
    expect(error?.code, `A delete on ${table}: ${error?.message}`).toBe("42501");
    expect(await fixtureIntact(table, tenantA), `A deleted its own ${table} row`).toBe(true);
  });
});
