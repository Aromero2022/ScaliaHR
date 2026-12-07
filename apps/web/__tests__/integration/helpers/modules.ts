import type pg from "pg";

/** D64: the modules of `tenants.is_*_active`, in the order of the `tenant_module` enum (tenant-modules.test.ts compares them). */
export const TENANT_MODULES = ["ec", "pmgm", "sdm", "rcm", "lms", "onb", "comp", "wfa", "wfp", "tme", "tih", "pos_mgmt"] as const;
export type TenantModule = (typeof TENANT_MODULES)[number];

/**
 * Sets a tenant's modules as the platform does (the test's pg client connects
 * as postgres): `true` licenses the module and switches it on; `false` takes
 * the license away from a licensed module (a module never licensed has no row
 * and is already off). `tenants.is_*_active` follows through the database's
 * trigger (D64); no test sets those columns as fixture state.
 */
export async function setModules(
  db: pg.Client | pg.PoolClient,
  tenantId: string,
  modules: Partial<Record<TenantModule, boolean>>,
): Promise<void> {
  for (const [module, on] of Object.entries(modules) as [TenantModule, boolean][]) {
    if (on) {
      await db.query(
        `INSERT INTO public.tenant_modules (tenant_id, module) VALUES ($1, $2::public.tenant_module)
         ON CONFLICT (tenant_id, module) DO UPDATE SET licensed = true, enabled = true
           WHERE NOT (public.tenant_modules.licensed AND public.tenant_modules.enabled)`,
        [tenantId, module],
      );
    } else {
      await db.query(
        `UPDATE public.tenant_modules SET licensed = false
         WHERE tenant_id = $1 AND module = $2::public.tenant_module AND licensed`,
        [tenantId, module],
      );
    }
    const { rows } = await db.query<{ on: boolean }>(
      `SELECT $2::public.tenant_module = ANY (public.tenant_modules_effective($1)) AS on
       FROM public.tenants WHERE id = $1`,
      [tenantId, module],
    );
    if (rows.length !== 1) throw new Error(`setModules: no tenant ${tenantId}`);
    if (rows[0].on !== on) throw new Error(`setModules: ${module} is ${rows[0].on ? "on" : "off"} in ${tenantId}, expected ${on ? "on" : "off"}`);
  }
}

/** The module whose effective flag is `tenants.<column>` (is_<module>_active). */
export function moduleOfFlag(column: string): TenantModule {
  const found = TENANT_MODULES.find((m) => column === `is_${m}_active`);
  if (!found) throw new Error(`not a module flag: ${column}`);
  return found;
}

/** Every module of `columns` set to `on` (see setModules). */
export function modulesFromFlags(columns: readonly string[], on: (column: string) => boolean): Partial<Record<TenantModule, boolean>> {
  return Object.fromEntries(columns.map((column) => [moduleOfFlag(column), on(column)]));
}

/**
 * Writes `tenants.is_ec_active` past D64's guard, for tests of the readers of
 * the flag (can(), rbp_module_active, RLS) in the one state the database
 * otherwise never reaches: EC off (decision 2). It runs in a transaction with
 * SET LOCAL session_replication_role = replica, so no trigger fires for this
 * one UPDATE and only in this session: other sessions keep the guard (an
 * ALTER TABLE … DISABLE TRIGGER would turn it off for everyone). Inside a
 * caller's transaction it uses a savepoint and puts the role back right after
 * the UPDATE, so the caller's later statements keep their triggers. `true`
 * puts the flag back where tenant_modules has it.
 */
export async function forceEcFlag(db: pg.Client | pg.PoolClient, tenantId: string, on: boolean): Promise<void> {
  const write = async () => {
    await db.query("SET LOCAL session_replication_role = replica");
    await db.query("UPDATE public.tenants SET is_ec_active = $2 WHERE id = $1", [tenantId, on]);
    await db.query("SET LOCAL session_replication_role = origin");
  };
  let inTransaction = true;
  try {
    await db.query("SAVEPOINT force_ec_flag");
  } catch (error) {
    // 25P01: no transaction in progress (a savepoint needs one).
    if ((error as { code?: string }).code !== "25P01") throw error;
    inTransaction = false;
  }
  if (inTransaction) {
    try {
      await write();
      await db.query("RELEASE SAVEPOINT force_ec_flag");
    } catch (error) {
      await db.query("ROLLBACK TO SAVEPOINT force_ec_flag");
      throw error;
    }
    return;
  }
  await db.query("BEGIN");
  try {
    await write();
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
