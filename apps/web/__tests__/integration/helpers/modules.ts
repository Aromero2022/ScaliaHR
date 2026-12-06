import type pg from "pg";

/** D64: the modules of `tenants.is_*_active`, one per `tenant_module` value. */
export type TenantModule =
  | "ec" | "pmgm" | "sdm" | "rcm" | "lms" | "onb" | "comp" | "wfa" | "wfp" | "tme" | "tih" | "pos_mgmt";

/**
 * Sets a tenant's modules as the platform does (the test's pg client connects
 * as postgres): `true` licenses the module and switches it on; `false` takes
 * the license away. `tenants.is_*_active` follows through the database's
 * trigger (D64); no test writes those columns directly.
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
  }
}

/** The module whose effective flag is `tenants.<column>` (is_<module>_active). */
export function moduleOfFlag(column: string): TenantModule {
  const match = /^is_([a-z_]+)_active$/.exec(column);
  if (!match) throw new Error(`not a module flag: ${column}`);
  return match[1] as TenantModule;
}

/** Every module of `columns` set to `on` (see setModules). */
export function modulesFromFlags(columns: readonly string[], on: (column: string) => boolean): Partial<Record<TenantModule, boolean>> {
  return Object.fromEntries(columns.map((column) => [moduleOfFlag(column), on(column)]));
}
