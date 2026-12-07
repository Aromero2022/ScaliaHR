// D64 (Phase 11, PR 3b): what «Módulos activos» shows, read with the session's
// Supabase client under RLS (tenant_modules is readable with
// admin.manage_modules, view or edit; the dependency list by every session).
// The page reads it to render, and the Server Action reads it again to return
// the state as saved (rule of PR 103: no revalidation of the mounted page).
//
// The effective value is computed here with the rule of the database's
// trigger (licensed, enabled and every requirement effective), from the rows
// just read, as the page shows them; getModuleFlags reads the flags once per
// request (PR 3c), so the next request agrees with this list.
import "server-only";
import { queryErrorMessage } from "@/lib/errors/query-error";
import { enumLabel, messages } from "@/lib/i18n/es-MX";
import { createClient } from "@/lib/supabase/server";
import { BASE_MODULE, TENANT_MODULES, type TenantModule } from "./module-flags";

export type ModuleState = "active" | "inactive" | "unlicensed";

export interface ModuleView {
  module: TenantModule;
  name: string;
  state: ModuleState;
  licensed: boolean;
  enabled: boolean;
  /** EC: always on, no switch (D64, decision 2). */
  base: boolean;
  /** Its requirements that are not active: they must be turned on first. */
  blockedBy: TenantModule[];
  /** The modules licensed and on that require it (the guard's rule): they must be turned off first. */
  neededBy: TenantModule[];
}

export interface ModulesViewRead {
  modules: ModuleView[];
  /** D45: the request id message when the list could not be read. */
  error: string | null;
}

interface Row {
  module: string;
  licensed: boolean;
  enabled: boolean;
}

const switchedOn = (row: Row | undefined): boolean => row?.licensed === true && row.enabled === true;

const isModule = (value: string): value is TenantModule => (TENANT_MODULES as readonly string[]).includes(value);

/** The views from the rows and the dependency list, with the trigger's rule for the effective value. */
export function toModulesView(rows: readonly Row[], dependencies: readonly { module: string; requires: string }[]): ModuleView[] {
  const byModule = new Map(rows.filter((r) => isModule(r.module)).map((r) => [r.module as TenantModule, r]));
  const requires = new Map<TenantModule, TenantModule[]>();
  for (const d of dependencies) {
    if (!isModule(d.module) || !isModule(d.requires)) continue;
    requires.set(d.module, [...(requires.get(d.module) ?? []), d.requires]);
  }
  // The trigger's rule: licensed and enabled, then drop any module whose requirement is off, until nothing changes.
  const active = new Set(TENANT_MODULES.filter((m) => switchedOn(byModule.get(m))));
  for (let changed = true; changed; ) {
    changed = false;
    for (const m of [...active]) {
      if ((requires.get(m) ?? []).some((r) => !active.has(r))) {
        active.delete(m);
        changed = true;
      }
    }
  }
  return TENANT_MODULES.map((module) => {
    const row = byModule.get(module);
    const licensed = row?.licensed === true;
    const enabled = row?.enabled === true;
    return {
      module,
      name: enumLabel("tenant_module", module),
      state: active.has(module) ? "active" : licensed ? "inactive" : "unlicensed",
      licensed,
      enabled,
      base: module === BASE_MODULE,
      blockedBy: (requires.get(module) ?? []).filter((r) => !active.has(r)),
      neededBy: TENANT_MODULES.filter((other) => switchedOn(byModule.get(other)) && (requires.get(other) ?? []).includes(module)),
    };
  });
}

export async function loadModulesView(): Promise<ModulesViewRead> {
  const supabase = await createClient();
  const [rows, dependencies] = await Promise.all([
    supabase.from("tenant_modules").select("module, licensed, enabled"),
    supabase.from("tenant_module_dependencies").select("module, requires"),
  ]);
  const error = rows.error ?? dependencies.error;
  if (error) {
    return { modules: [], error: await queryErrorMessage("modules.load", error, messages.modulesPage.errors.loadError) };
  }
  return { modules: toModulesView(rows.data ?? [], dependencies.data ?? []), error: null };
}
