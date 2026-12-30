import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { PERMISSION_MODULE_MAP, PLATFORM_PREFIXES } from "@/lib/authz/can";
import { integrationEnv } from "./helpers/env";
import { TENANT_MODULES, forceEcFlag, setModules, type TenantModule } from "./helpers/modules";
import { TestWorld, claimsOf, type TestTenant } from "./helpers/world";
import { publishedDefinition } from "./helpers/workflows";

/**
 * D64 (Phase 11, PR 3d) against the local database: module_enabled(tenant,
 * module) is the one answer to «is this module on?», and what nobody assigned
 * to a module or to the platform answers false.
 */
const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
const world = new TestWorld(env, db);
const MIGRATION = path.resolve(__dirname, "../../../../supabase/migrations/20270116000100_d64_module_enabled.sql");

let a: TestTenant;
let b: TestTenant;

beforeAll(async () => {
  await db.connect();
  await app.connect();
  a = await world.createTenant();
  b = await world.createTenant();
}, 120_000);

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await db.end();
});

const enabled = async (q: pg.Client, tenantId: string | null, module: string | null) =>
  (await q.query<{ on: boolean | null }>("SELECT public.module_enabled($1::uuid, $2::public.tenant_module) AS on", [tenantId, module])).rows[0].on;
const active = async (q: pg.Client, tenantId: string | null, key: string | null) =>
  (await q.query<{ on: boolean | null }>("SELECT public.rbp_module_active($1::uuid, $2) AS on", [tenantId, key])).rows[0].on;
const typeActive = async (tenantId: string, type: string) =>
  (await db.query<{ on: boolean | null }>("SELECT public.workflow_object_type_active($1, $2) AS on", [tenantId, type])).rows[0].on;

/** Runs `fn` in a transaction with these JWT claims and rolls it back. */
async function withClaims<T>(q: pg.Client, claims: Record<string, unknown> | string, fn: () => Promise<T>): Promise<T> {
  await q.query("BEGIN");
  try {
    await q.query("SELECT set_config('request.jwt.claims', $1, true)", [typeof claims === "string" ? claims : JSON.stringify(claims)]);
    return await fn();
  } finally {
    await q.query("ROLLBACK");
  }
}

async function rolledBack(fn: () => Promise<void>): Promise<void> {
  await db.query("BEGIN");
  try {
    await fn();
  } finally {
    await db.query("ROLLBACK");
  }
}

/** Every module's value for a tenant, by each of the readers. */
async function readers(tenantId: string) {
  const { rows: eff } = await db.query<{ e: string[] }>("SELECT public.tenant_modules_effective($1)::text[] AS e", [tenantId]);
  const { rows: flags } = await db.query<Record<string, boolean>>("SELECT * FROM public.tenant_module_flags($1)", [tenantId]);
  const by = async (read: (m: TenantModule) => boolean | null | Promise<boolean | null>) =>
    Object.fromEntries(await Promise.all(TENANT_MODULES.map(async (m) => [m, await read(m)] as const)));
  return {
    effective: await by((m) => eff[0].e.includes(m)),
    moduleEnabled: await by((m) => enabled(db, tenantId, m)),
    asPrismaApp: await by((m) => enabled(app, tenantId, m)),
    rbpModuleActive: await by((m) => active(db, tenantId, `${m}.key`)),
    flags: await by((m) => flags[0][`is_${m}_active`]),
  };
}

describe("module_enabled() (D64, PR 3d)", () => {
  it("answers each of the twelve modules of each tenant as tenant_modules_effective(), on and off", async () => {
    // Opposite states in the two tenants: neither answers for the other.
    for (const inA of [true, false]) {
      const state = (tenant: "a" | "b", i: number) => (tenant === "a") === (i % 2 === 0) ? inA : !inA;
      for (const [name, tenant] of [["a", a], ["b", b]] as const) {
        const wanted = Object.fromEntries(TENANT_MODULES.map((m, i) => [m, m === "ec" ? true : state(name, i)]));
        const { ec: _base, ...switchable } = wanted;
        await setModules(db, tenant.id, switchable);
        const seen = await readers(tenant.id);
        for (const [reader, values] of Object.entries(seen)) expect(values, `${reader} of ${name}`).toEqual(wanted);
      }
    }
  });

  // rbp_module_active() and tenant_module_flags() read the row themselves (12 nested calls cost 0.8 ms on each page).
  it("rbp_module_active() and tenant_module_flags() answer as it does under every session, module by module", async () => {
    // Every module on in the tenant asked about: only the session can turn one into «no».
    const everyModule = (on: boolean) => Object.fromEntries(TENANT_MODULES.filter((m) => m !== "ec").map((m) => [m, on]));
    await setModules(db, a.id, everyModule(true));
    await setModules(db, b.id, everyModule(false));
    const own = claimsOf(a.employee.token);
    const sessions: [string, Record<string, unknown> | string][] = [
      ["the tenant's", own],
      ["another tenant's", claimsOf(b.employee.token)],
      ["without a tenant", { sub: a.employee.authId, role: "authenticated" }],
      ["with an empty tenant", { ...own, tenant_id: "" }],
      ["with a null tenant", { ...own, tenant_id: null }],
      ["none, left empty", ""],
    ];
    // Its own connection: the setting stays as '' on it afterwards.
    const q = new pg.Client({ connectionString: env.dbUrl });
    await q.connect();
    try {
      for (const ecOff of [false, true]) {
        for (const [name, claims] of sessions) {
          await withClaims(q, claims, async () => {
            if (ecOff) await forceEcFlag(q, a.id, false);
            const wanted: Record<string, boolean | null> = {};
            for (const m of TENANT_MODULES) wanted[m] = await enabled(q, a.id, m);
            const { rows } = await q.query<Record<string, boolean | null>>("SELECT * FROM public.tenant_module_flags($1)", [a.id]);
            expect(rows, name).toHaveLength(1);
            for (const m of TENANT_MODULES) {
              expect(rows[0][`is_${m}_active`], `${m}, flags, session ${name}`).toBe(wanted[m]);
              expect(await active(q, a.id, `${m}.key`), `${m}, key, session ${name}`).toBe(wanted[m]);
            }
            const answers = name === "the tenant's" || name === "none, left empty";
            expect(wanted, name).toEqual(Object.fromEntries(TENANT_MODULES.map((m) => [m, answers && !(m === "ec" && ecOff)])));
            // The platform's keys do not depend on a module; an unknown prefix is off whatever the session.
            expect(await active(q, a.id, "admin.key"), name).toBe(true);
            expect(await active(q, a.id, "nomina.key"), name).toBe(false);
          });
        }
      }
    } finally {
      await q.end();
    }
    const { rows: unknown } = await db.query("SELECT * FROM public.tenant_module_flags('00000000-0000-4000-8000-00000000dead')");
    expect(unknown).toEqual([]);
  });

  it("each module answers for itself alone in the three: with only one on, no other says yes", async () => {
    const q = new pg.Client({ connectionString: env.dbUrl });
    await q.connect();
    try {
      for (const only of TENANT_MODULES) {
        for (const claims of ["", claimsOf(a.employee.token)]) {
          await withClaims(q, claims, async () => {
            await setModules(q, a.id, Object.fromEntries(TENANT_MODULES.filter((m) => m !== "ec").map((m) => [m, m === only])));
            await forceEcFlag(q, a.id, only === "ec");
            const { rows } = await q.query<Record<string, boolean>>("SELECT * FROM public.tenant_module_flags($1)", [a.id]);
            for (const m of TENANT_MODULES) {
              const answers = [await enabled(q, a.id, m), rows[0][`is_${m}_active`], await active(q, a.id, `${m}.key`)];
              expect(answers, `${m} with only ${only} on`).toEqual(Array(3).fill(m === only));
            }
          });
        }
      }
    } finally {
      await q.end();
    }
  });

  it("answers false for EC when its value is off (forced: the database never has it off)", async () => {
    await rolledBack(async () => {
      await forceEcFlag(db, a.id, false);
      expect(await enabled(db, a.id, "ec")).toBe(false);
      expect(await active(db, a.id, "ec.key")).toBe(false);
      expect(await enabled(db, b.id, "ec")).toBe(true);
    });
  });

  it("answers false for a module without a license row, an unknown tenant or a NULL, and refuses a module that does not exist", async () => {
    const fresh = await world.createTenant();
    const { rows } = await db.query<{ module: TenantModule }>("SELECT module::text AS module FROM public.tenant_modules WHERE tenant_id = $1", [fresh.id]);
    const without = TENANT_MODULES.filter((m) => !rows.some((r) => r.module === m));
    expect(without).toContain("wfp");
    for (const m of without) expect(await enabled(db, fresh.id, m), m).toBe(false);
    expect(await enabled(db, "00000000-0000-4000-8000-00000000dead", "ec")).toBe(false);
    expect(await enabled(db, null, "ec")).toBe(false);
    expect(await enabled(db, a.id, null)).toBe(false);
    await expect(enabled(db, a.id, "nomina")).rejects.toMatchObject({ code: "22P02" });
  });

  it("with a session answers only for the session's tenant; without one, for the tenant it receives", async () => {
    const own = claimsOf(a.employee.token);
    for (const q of [db, app]) {
      expect(await withClaims(q, own, () => enabled(q, a.id, "ec"))).toBe(true);
      expect(await withClaims(q, own, () => enabled(q, b.id, "ec"))).toBe(false);
      // MFA pending: the hook leaves the tenant out of the token.
      expect(await withClaims(q, { sub: a.employee.authId, role: "authenticated" }, () => enabled(q, a.id, "ec"))).toBe(false);
      expect(await withClaims(q, { ...own, tenant_id: "" }, () => enabled(q, a.id, "ec"))).toBe(false);
      // A pooled connection keeps the setting as '' after a transaction with claims: that is no session.
      expect(await withClaims(q, "", () => enabled(q, a.id, "ec"))).toBe(true);
      expect(await enabled(q, b.id, "ec")).toBe(true);
    }
  });

  it("is executed by prisma_app alone, is owned by postgres and reads with an empty search_path", async () => {
    const { rows } = await db.query(
      `SELECT r AS role, has_function_privilege(r, 'public.module_enabled(uuid, public.tenant_module)', 'EXECUTE') AS execute
         FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'worker_app', 'prisma_app']) AS r ORDER BY 1`,
    );
    expect(rows).toEqual(["anon", "authenticated", "prisma_app", "service_role", "worker_app"].map((role) => ({ role, execute: role === "prisma_app" })));
    const { rows: fn } = await db.query(
      `SELECT proowner::regrole::text AS owner, prosecdef AS definer, provolatile AS volatile, proconfig AS config
         FROM pg_proc WHERE oid = 'public.module_enabled(uuid, public.tenant_module)'::regprocedure`,
    );
    expect(fn).toEqual([{ owner: "postgres", definer: true, volatile: "s", config: ['search_path=""'] }]);
    for (const client of [a.employee.client, world.svc]) {
      const { error } = await client.rpc("module_enabled", { p_tenant_id: a.id, p_module: "ec" });
      expect(error?.code).toBe("42501");
    }
  });

  it("rbp_context() keeps handing the same twelve values, read from the tenant itself", async () => {
    const switchable = TENANT_MODULES.filter((m) => m !== "ec");
    // One on at a time (EC cannot be off here): two modules swapped would not match.
    for (const only of switchable) {
      await setModules(db, a.id, Object.fromEntries(switchable.map((m) => [m, m === only])));
      const { rows } = await app.query<{ ctx: { tenant: Record<string, boolean> } }>("SELECT public.rbp_context($1, $2) AS ctx", [a.id, a.admin.userId]);
      for (const m of TENANT_MODULES) {
        expect(rows[0].ctx.tenant[`is_${m}_active`], `${m} with only ${only} on`).toBe(m === only || m === "ec");
        expect(await enabled(db, a.id, m), `${m} with only ${only} on`).toBe(m === only || m === "ec");
      }
    }
    await setModules(db, a.id, Object.fromEntries(switchable.map((m) => [m, true])));
  });
});

describe("what nobody assigned to a module or to the platform is off (D64, PR 3d)", () => {
  it("every permission key of the catalog and of the roles has a module or the platform, the same here and in can()", async () => {
    const { rows } = await db.query<{ key: string; module: string | null }>(
      `SELECT k.key, c.module FROM (
         SELECT key FROM public.rbp_permission_catalog UNION SELECT permission_key FROM public.role_permissions
       ) k LEFT JOIN (SELECT DISTINCT key, module FROM public.rbp_permission_catalog) c USING (key)`,
    );
    expect(rows.length).toBeGreaterThan(20);
    const assigned = [...Object.keys(PERMISSION_MODULE_MAP), ...PLATFORM_PREFIXES];
    for (const { key, module } of rows) {
      const prefix = key.split(".")[0];
      expect(assigned, `${key} has no module`).toContain(prefix);
      expect(module, key).toBe(PLATFORM_PREFIXES.has(prefix) ? "platform" : prefix);
    }
    expect(Object.keys(PERMISSION_MODULE_MAP).sort()).toEqual([...TENANT_MODULES].sort());
    await rolledBack(async () => {
      const switchable = TENANT_MODULES.filter((m) => m !== "ec");
      await setModules(db, a.id, Object.fromEntries(switchable.map((m) => [m, false])));
      await forceEcFlag(db, a.id, false);
      for (const { key } of rows) expect(await active(db, a.id, key), key).toBe(PLATFORM_PREFIXES.has(key.split(".")[0]));
    });
  });

  it("a key with an unknown prefix answers false; so does a NULL, and the platform's keys in an unknown tenant", async () => {
    for (const key of ["nomina.ver", "employee_profile.key", "platform.key", "EC.key", " ec.key", "", ".ec", null]) {
      expect(await active(db, a.id, key), String(key)).toBe(false);
    }
    for (const prefix of PLATFORM_PREFIXES) {
      expect(await active(db, a.id, `${prefix}.key`), prefix).toBe(true);
      expect(await active(db, "00000000-0000-4000-8000-00000000dead", `${prefix}.key`), prefix).toBe(false);
      expect(await active(db, null, `${prefix}.key`), prefix).toBe(false);
    }
  });

  it("every listed workflow object type answers for its module, and no stored workflow has a type outside the list", async () => {
    const { rows: types } = await db.query<{ object_type: string; module: TenantModule }>("SELECT object_type, module::text AS module FROM public.workflow_object_types");
    expect(types.length).toBeGreaterThan(0);
    for (const { object_type, module } of types) expect(await typeActive(a.id, object_type), object_type).toBe(await enabled(db, a.id, module));
    const { rows: outside } = await db.query(
      `SELECT DISTINCT d.object_type FROM public.workflow_definitions d
        WHERE d.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM public.workflow_object_types o WHERE o.object_type = d.object_type)`,
    );
    expect(outside).toEqual([]);
  });

  it("a type outside the list answers false: its workflow does not start, and its request and notice stay frozen", async () => {
    expect(await typeActive(a.id, "obj_sin_modulo")).toBe(false);
    await rolledBack(async () => {
      const definitionId = await publishedDefinition(db, { tenantId: a.id, code: "sin-modulo", objectType: "obj_sin_modulo", unlisted: true, steps: [{ type: "person", user: a.admin.userId }] });
      const { rows: [request] } = await db.query<{ id: string }>(
        `INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id, current_step_position)
         VALUES ($1, $2, 'obj_sin_modulo', gen_random_uuid(), $3, $3, 10) RETURNING id`,
        [a.id, definitionId, a.employee.userId],
      );
      const notice = async (requestId: string | null) =>
        (await db.query<{ id: string }>(
          `INSERT INTO public.notification_outbox (tenant_id, recipient_user_id, channel, event_type, workflow_request_id)
           VALUES ($1, $2, 'email', 'workflow.commented', $3) RETURNING id`,
          [a.id, a.employee.userId, requestId],
        )).rows[0].id;
      const frozen = await notice(request.id);
      const free = await notice(null);
      const { rows: claimed } = await db.query<{ id: string }>("SELECT id FROM public.notification_outbox_claim(500)");
      expect(claimed.map((r) => r.id)).toContain(free);
      expect(claimed.map((r) => r.id)).not.toContain(frozen);
      const { rows: delivery } = await db.query("SELECT outcome FROM public.notification_delivery($1)", [frozen]);
      expect(delivery).toEqual([{ outcome: "module.inactive" }]);

      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claimsOf(a.employee.token))]);
      expect((await db.query("SELECT public.workflow_my_request_ids(true) AS id")).rows).not.toContainEqual({ id: request.id });
      await expect(db.query("SELECT public.workflow_start('sin-modulo', gen_random_uuid(), $1, NULL)", [a.employee.userId])).rejects.toMatchObject({
        message: "workflow.module_inactive",
      });
    });
  });
});

describe("the migration stops where a stored type has no module (the user's decision of 2026-12-30)", () => {
  const check = readFileSync(MIGRATION, "utf-8").match(/DO \$\$[\s\S]*?\$\$;/)![0];

  it("runs that check before any change", () => {
    const sql = readFileSync(MIGRATION, "utf-8").replace(/^--.*$/gm, "");
    expect(sql.trimStart().startsWith("DO $$")).toBe(true);
    expect(check).toContain("workflow_object_types");
  });

  it("names the type of a definition or of a request, and passes with every type listed", async () => {
    await rolledBack(async () => {
      await db.query(check);
      await db.query("SAVEPOINT s");
      await publishedDefinition(db, { tenantId: a.id, code: "vieja", objectType: "obj_vieja", unlisted: true, steps: [{ type: "person", user: a.admin.userId }] });
      await expect(db.query(check)).rejects.toThrow("obj_vieja (1 tenants)");
      await db.query("ROLLBACK TO SAVEPOINT s");
      // A workflow and its request, always of the same type (workflow_requests_definition_fkey), are one tenant and not two.
      const definitionId = await publishedDefinition(db, { tenantId: a.id, code: "pedido", objectType: "obj_pedido", unlisted: true, steps: [{ type: "person", user: a.admin.userId }] });
      await db.query(
        `INSERT INTO public.workflow_requests (tenant_id, definition_id, object_type, object_id, initiator_user_id, subject_user_id)
         VALUES ($1, $2, 'obj_pedido', gen_random_uuid(), $3, $3)`,
        [a.id, definitionId, a.employee.userId],
      );
      await expect(db.query(check)).rejects.toThrow("obj_pedido (1 tenants)");
    });
  });
});
