import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";
import { setModules, type TenantModule } from "./helpers/modules";

/**
 * D64 (Phase 11, PR 3c): a write straight through PostgREST to a module's
 * table is refused while the module is off and goes through when it is on
 * again; the rows written before stay (they are read back as postgres while
 * the module is off, and by the same session once it is on). The tables and
 * their modules are D64's list; shared tables keep their policies.
 */
const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

afterAll(async () => {
  await world.cleanup();
  await db.end();
});

const MODULE_TABLES: Record<string, TenantModule> = {
  performance_goals: "pmgm",
  continuous_feedbacks: "pmgm",
  talent_pools: "sdm",
  talent_pool_entries: "sdm",
  succession_plans: "sdm",
  succession_nominees: "sdm",
  skill_ontology: "tih",
  job_role_skills: "tih",
  employee_skills: "tih",
  lms_tenant_map: "lms",
  lms_user_map: "lms",
};

const RLS_REFUSED = "42501";

/** An UPDATE the module's policy filters out: no error and no row (USING hides the row). */
function noRowUpdated(result: { data: unknown[] | null; error: unknown }): void {
  expect(result.error).toBeNull();
  expect(result.data).toEqual([]);
}

async function rowCount(table: string, id: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table} WHERE id = $1`, [id]);
  return rows[0].n;
}

describe("write policies of the modules' tables (D64, PR 3c)", () => {
  it("only D64's tables carry the module's INSERT and UPDATE policies, restrictive, for authenticated", async () => {
    const { rows } = await db.query<{ tablename: string; policyname: string; cmd: string; permissive: string; roles: string[]; qual: string | null; with_check: string | null }>(
      `SELECT tablename::text, policyname::text, cmd::text, permissive::text, roles::text[] AS roles, qual, with_check
       FROM pg_policies WHERE schemaname = 'public' AND (policyname LIKE '%\\_module\\_active\\_%' OR coalesce(qual, '') || coalesce(with_check, '') LIKE '%rbp_module_write_active%')
       ORDER BY 1, 2`,
    );
    const expected = Object.keys(MODULE_TABLES).flatMap((t) => [`${t}:${t}_module_active_insert:INSERT`, `${t}:${t}_module_active_update:UPDATE`]).sort();
    expect(rows.map((r) => `${r.tablename}:${r.policyname}:${r.cmd}`).sort()).toEqual(expected);
    for (const row of rows) {
      expect(row.permissive, row.policyname).toBe("RESTRICTIVE");
      expect(row.roles, row.policyname).toEqual(["authenticated"]);
      const owner = MODULE_TABLES[row.tablename];
      for (const expr of row.cmd === "INSERT" ? [row.with_check] : [row.qual, row.with_check]) {
        expect(expr, row.policyname).toContain(`rbp_module_write_active('${owner}'::tenant_module)`);
      }
    }
  });

  it("rbp_module_write_active runs only for authenticated and prisma_app, and rbp_module_active stays closed", async () => {
    const { rows } = await db.query<{ role: string; write: boolean; any: boolean }>(
      `SELECT r AS role,
              has_function_privilege(r, 'public.rbp_module_write_active(public.tenant_module)', 'EXECUTE') AS write,
              has_function_privilege(r, 'public.rbp_module_active(uuid, text)', 'EXECUTE') AS any
       FROM unnest(ARRAY['anon', 'authenticated', 'prisma_app', 'service_role']) AS r`,
    );
    expect(Object.fromEntries(rows.map((r) => [r.role, [r.write, r.any]]))).toEqual({
      anon: [false, false],
      authenticated: [true, false],
      prisma_app: [true, false],
      service_role: [false, false],
    });
    const { rows: [fn] } = await db.query<{ secdef: boolean; config: string[] }>(
      `SELECT prosecdef AS secdef, proconfig AS config FROM pg_proc WHERE oid = 'public.rbp_module_write_active(public.tenant_module)'::regprocedure`,
    );
    expect(fn).toEqual({ secdef: true, config: ['search_path=""'] });
  });

  describe("through PostgREST", () => {
    let tenant: TestTenant;

    it("pmgm: an employee's own goal is refused with the module off and goes through on again; the goal stays", async () => {
      tenant = await world.createTenant();
      const goal = (title: string) => ({
        tenant_id: tenant.id,
        user_id: tenant.employee.userId,
        title,
        period_start: "2026-01-01T00:00:00Z",
        period_end: "2026-12-31T00:00:00Z",
      });
      const { data: kept, error: firstError } = await tenant.employee.client.from("performance_goals").insert(goal("antes")).select("id").single();
      expect(firstError).toBeNull();

      await setModules(db, tenant.id, { pmgm: false });
      const refused = await tenant.employee.client.from("performance_goals").insert(goal("apagado"));
      expect(refused.error?.code).toBe(RLS_REFUSED);
      noRowUpdated(await tenant.employee.client.from("performance_goals").update({ title: "cambiado" }).eq("id", kept!.id).select("id"));
      const { rows: [row] } = await db.query<{ title: string }>("SELECT title FROM public.performance_goals WHERE id = $1", [kept!.id]);
      expect(row.title).toBe("antes");

      await setModules(db, tenant.id, { pmgm: true });
      const again = await tenant.employee.client.from("performance_goals").insert(goal("encendido")).select("id").single();
      expect(again.error).toBeNull();
      const updated = await tenant.employee.client.from("performance_goals").update({ title: "cambiado" }).eq("id", kept!.id).select("id, title");
      expect(updated.error).toBeNull();
      expect(updated.data).toEqual([{ id: kept!.id, title: "cambiado" }]);
      expect(await rowCount("performance_goals", kept!.id)).toBe(1);
    });

    it("asks only about the caller's own tenant: another tenant with the module on writes while this one has it off", async () => {
      const other = await world.createTenant();
      await setModules(db, tenant.id, { pmgm: false });
      try {
        const goal = { tenant_id: other.id, user_id: other.employee.userId, title: "otro", period_start: "2026-01-01T00:00:00Z", period_end: "2026-12-31T00:00:00Z" };
        expect((await other.employee.client.from("performance_goals").insert(goal)).error).toBeNull();
        const mine = { ...goal, tenant_id: tenant.id, user_id: tenant.employee.userId, title: "mío" };
        expect((await tenant.employee.client.from("performance_goals").insert(mine)).error?.code).toBe(RLS_REFUSED);
      } finally {
        await setModules(db, tenant.id, { pmgm: true });
      }
    });

    it("tih: the admin's skill and the employee's self-assessment (the RPC) are refused with the module off; on again they go through", async () => {
      const { data: skill, error } = await tenant.admin.client
        .from("skill_ontology")
        .insert({ tenant_id: tenant.id, code: "d64-antes", name: "Antes" })
        .select("id")
        .single();
      expect(error).toBeNull();
      expect((await tenant.employee.client.rpc("upsert_self_assessment", { p_skill_id: skill!.id, p_level: 2 })).error).toBeNull();

      await setModules(db, tenant.id, { tih: false });
      const refused = await tenant.admin.client.from("skill_ontology").insert({ tenant_id: tenant.id, code: "d64-apagado", name: "Apagado" });
      expect(refused.error?.code).toBe(RLS_REFUSED);
      noRowUpdated(await tenant.admin.client.from("skill_ontology").update({ name: "Cambiado" }).eq("id", skill!.id).select("id"));
      const self = await tenant.employee.client.rpc("upsert_self_assessment", { p_skill_id: skill!.id, p_level: 4 });
      expect(self.error?.code).toBe(RLS_REFUSED);
      expect(self.error?.message).toBe("module.inactive");
      const manager = await tenant.manager.client.rpc("set_manager_assessment", { p_user_id: tenant.employee.userId, p_skill_id: skill!.id, p_level: 3 });
      expect(manager.error?.message).toBe("module.inactive");
      const { rows: [kept] } = await db.query<{ name: string; self: number; mgr: number | null }>(
        `SELECT s.name, es.self_assessed_level AS self, es.manager_assessed_level AS mgr
         FROM public.skill_ontology s JOIN public.employee_skills es ON es.skill_id = s.id WHERE s.id = $1`,
        [skill!.id],
      );
      expect(kept).toEqual({ name: "Antes", self: 2, mgr: null });

      await setModules(db, tenant.id, { tih: true });
      expect((await tenant.admin.client.from("skill_ontology").insert({ tenant_id: tenant.id, code: "d64-encendido", name: "Encendido" })).error).toBeNull();
      expect((await tenant.admin.client.from("skill_ontology").update({ name: "Cambiado" }).eq("id", skill!.id).select("id")).data).toEqual([{ id: skill!.id }]);
      expect((await tenant.employee.client.rpc("upsert_self_assessment", { p_skill_id: skill!.id, p_level: 4 })).error).toBeNull();
      expect((await tenant.manager.client.rpc("set_manager_assessment", { p_user_id: tenant.employee.userId, p_skill_id: skill!.id, p_level: 3 })).error).toBeNull();
      const { rows: [after] } = await db.query<{ self: number; mgr: number }>(
        "SELECT self_assessed_level AS self, manager_assessed_level AS mgr FROM public.employee_skills WHERE skill_id = $1",
        [skill!.id],
      );
      expect(after).toEqual({ self: 4, mgr: 3 });
    });

    it("sdm: a talent pool is refused with the module off and goes through on again", async () => {
      await setModules(db, tenant.id, { sdm: true });
      const { data: pool, error } = await tenant.admin.client.from("talent_pools").insert({ tenant_id: tenant.id, name: "Antes" }).select("id").single();
      expect(error).toBeNull();
      await setModules(db, tenant.id, { sdm: false });
      expect((await tenant.admin.client.from("talent_pools").insert({ tenant_id: tenant.id, name: "Apagado" })).error?.code).toBe(RLS_REFUSED);
      noRowUpdated(await tenant.admin.client.from("talent_pools").update({ name: "Cambiado" }).eq("id", pool!.id).select("id"));
      const { rows: [kept] } = await db.query<{ name: string }>("SELECT name FROM public.talent_pools WHERE id = $1", [pool!.id]);
      expect(kept.name).toBe("Antes");
      await setModules(db, tenant.id, { sdm: true });
      expect((await tenant.admin.client.from("talent_pools").insert({ tenant_id: tenant.id, name: "Encendido" })).error).toBeNull();
      expect((await tenant.admin.client.from("talent_pools").update({ name: "Cambiado" }).eq("id", pool!.id).select("id")).data).toEqual([{ id: pool!.id }]);
    });

    it("lms: the tenant's Moodle map is refused with the module off and goes through on again", async () => {
      await setModules(db, tenant.id, { lms: true });
      const { data: map, error } = await tenant.admin.client
        .from("lms_tenant_map")
        .insert({ tenant_id: tenant.id, moodle_category_id: 1, moodle_cohort_id: 1 })
        .select("id")
        .single();
      expect(error).toBeNull();
      await setModules(db, tenant.id, { lms: false });
      noRowUpdated(await tenant.admin.client.from("lms_tenant_map").update({ moodle_cohort_id: 2 }).eq("id", map!.id).select("id"));
      // RLS checks the new row before the unique index, so the refusal is the module's, not a duplicate.
      expect((await tenant.admin.client.from("lms_tenant_map").insert({ tenant_id: tenant.id, moodle_category_id: 1, moodle_cohort_id: 1 })).error?.code).toBe(RLS_REFUSED);
      const { rows: [kept] } = await db.query<{ cohort: number }>("SELECT moodle_cohort_id AS cohort FROM public.lms_tenant_map WHERE id = $1", [map!.id]);
      expect(kept.cohort).toBe(1);
      await setModules(db, tenant.id, { lms: true });
      expect((await tenant.admin.client.from("lms_tenant_map").update({ moodle_cohort_id: 2 }).eq("id", map!.id).select("moodle_cohort_id")).data).toEqual([{ moodle_cohort_id: 2 }]);
    });
  });
});
