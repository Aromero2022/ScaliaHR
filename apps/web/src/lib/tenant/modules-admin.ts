// D64 (Phase 11, PR 3b): the tenant's switch of a licensed module, written by
// «Módulos activos». It runs through prisma_app with the session's claims
// (asSession): RLS asks admin.manage_modules (edit) for the UPDATE, prisma_app
// holds UPDATE of `enabled` only, and the guard trigger refuses a module
// without license (module.not_licensed) and the dependencies
// (module.requires_inactive, module.required_by_active). The switch, the
// effective flags the trigger derives and the audit entry share one
// transaction, under the per-tenant lock of the RBP writes (6301, lib/rbp/session-write.ts).
import "server-only";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { enumLabel, messages } from "@/lib/i18n/es-MX";
import { auditContext, lockTenant, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { BASE_MODULE, TENANT_MODULES, moduleFlagKey, toModuleFlags, type TenantModule } from "./module-flags";

const t = messages.modulesPage.errors;

export type ModuleResult<T> = { success: true; data: T } | { success: false; error: string };

/** The switchable modules: every one but the base module, which the tenant cannot turn off. */
const SWITCHABLE = TENANT_MODULES.filter((m): m is Exclude<TenantModule, typeof BASE_MODULE> => m !== BASE_MODULE);

export const SetModule = z
  .object({
    module: z.enum(SWITCHABLE as [Exclude<TenantModule, typeof BASE_MODULE>, ...Exclude<TenantModule, typeof BASE_MODULE>[]], {
      message: t.invalidInput,
    }),
    enabled: z.boolean({ message: t.invalidInput }),
  })
  .strict();
export type SetModuleInput = z.infer<typeof SetModule>;

// ─── Errors ────────────────────────────────────────────────────────────────

type GuardCode = "module.not_licensed" | "module.requires_inactive" | "module.required_by_active";

/** A refusal the app itself decides, with the text the person reads. */
class ModuleRefusal extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "ModuleRefusal";
  }
}

/** «Desempeño y metas, Sucesión y desarrollo» from the guard's DETAIL («pmgm, sdm»). */
function moduleNames(detail: string): string {
  return detail
    .split(",")
    .map((code) => code.trim())
    .filter(Boolean)
    .map((code) => enumLabel("tenant_module", code))
    .join(messages.modulesPage.namesJoin);
}

/**
 * The guard's code and the modules it names, from a raw query's error (P2010:
 * meta.message carries «ERROR: <code>» and «DETAIL: <names>»), or null.
 */
export function moduleGuardRefusal(error: unknown): { code: GuardCode; names: string } | null {
  if (typeof error !== "object" || error === null) return null;
  // Only the guard's own RAISE: a raw query's error (P2010) with SQLSTATE P0001.
  const { code: prismaCode, meta } = error as { code?: unknown; meta?: { code?: unknown; message?: unknown } };
  if (prismaCode !== "P2010" || meta?.code !== "P0001") return null;
  const text = typeof meta.message === "string" ? meta.message : "";
  const code = /\b(module\.(?:not_licensed|requires_inactive|required_by_active))\b/.exec(text)?.[1] as GuardCode | undefined;
  if (!code) return null;
  return { code, names: moduleNames(/^DETAIL:\s*(.*)$/m.exec(text)?.[1] ?? "") };
}

/** What the person reads for a failed switch; every failure is logged with the request id (D27). */
async function moduleError(event: string, error: unknown): Promise<string> {
  if (error instanceof ModuleRefusal) return safeError(event, error, error.userMessage);
  const refusal = moduleGuardRefusal(error);
  if (refusal) {
    const text = refusal.code === "module.not_licensed" ? t["module.not_licensed"] : t[refusal.code](refusal.names);
    return safeError(`${event}.${refusal.code}`, error, text);
  }
  // The policy refused: the session lost admin.manage_modules (edit).
  if (sqlState(error) === "42501") return safeError(event, error, t.noPermission);
  return safeError(event, error, t.saveError);
}

// ─── Write ─────────────────────────────────────────────────────────────────

type AuditAction = "MODULE_ACTIVATED" | "MODULE_DEACTIVATED";

/** The audit entry of a switch, in the switch's own transaction (tx): write_audit_log() takes the tenant and the actor from the claims. */
async function audit(tx: Tx, action: AuditAction, module: TenantModule, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, 'tenant_module', ${module},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

async function write<T>(event: string, scope: SessionScope, fn: (tx: Tx) => Promise<T>): Promise<ModuleResult<T>> {
  try {
    return {
      success: true,
      data: await asSession(scope, async (tx) => {
        await lockTenant(tx, scope);
        return fn(tx);
      }),
    };
  } catch (error) {
    return { success: false, error: await moduleError(event, error) };
  }
}

/** The tenant's effective modules, as the trigger derived them (public.tenant_module_flags()), read inside the write's transaction. */
async function effective(tx: Tx, tenantId: string): Promise<TenantModule[]> {
  const rows = await tx.$queryRaw<Record<string, unknown>[]>`SELECT * FROM public.tenant_module_flags(${tenantId}::uuid)`;
  // No row would read as every module off and leave a wrong audit entry: an error, never a guess.
  if (!rows[0]) throw new Error("tenant_module_flags returned no row");
  const flags = toModuleFlags(rows[0]);
  return TENANT_MODULES.filter((m) => flags[moduleFlagKey(m)]);
}

/**
 * Turns a licensed module on or off. Nothing changes, and nothing is audited,
 * when it already is as asked. The entry names the module and every other
 * module whose effective value moved with it (a dependent of a module turned on).
 */
export async function setModule(scope: SessionScope, input: SetModuleInput): Promise<ModuleResult<{ changed: boolean }>> {
  const { module, enabled } = input;
  return write(`modules.${enabled ? "activate" : "deactivate"}`, scope, async (tx) => {
    const rows = await tx.$queryRaw<{ licensed: boolean; enabled: boolean }[]>`
      SELECT licensed, enabled FROM public.tenant_modules
      WHERE tenant_id = ${scope.tenantId}::uuid AND module = ${module}::public.tenant_module`;
    const row = rows[0];
    // No row: the platform never licensed it (D64). RLS also hides a row of another tenant, and every row
    // from a session that lost admin.manage_modules after authorize() (a narrow window).
    if (!row) throw new ModuleRefusal(t["module.not_licensed"]);
    if (row.enabled === enabled) return { changed: false };

    const before = await effective(tx, scope.tenantId);
    const updated = await tx.$executeRaw`
      UPDATE public.tenant_modules SET enabled = ${enabled}
      WHERE tenant_id = ${scope.tenantId}::uuid AND module = ${module}::public.tenant_module`;
    // Zero rows means the policy hid the row (admin.manage_modules lost): an error, never a silent no-op.
    if (updated !== 1) throw new ModuleRefusal(t.noPermission);
    const after = await effective(tx, scope.tenantId);

    const movedWith = TENANT_MODULES.filter((m) => m !== module && before.includes(m) !== after.includes(m));
    await audit(tx, enabled ? "MODULE_ACTIVATED" : "MODULE_DEACTIVATED", module, {
      module,
      before: { enabled: row.enabled, active: before.includes(module) },
      after: { enabled, active: after.includes(module) },
      switched_with: movedWith,
    });
    return { changed: true };
  });
}

/** The first zod message the person can read, or the generic one. */
export function moduleInputError(error: z.ZodError): string {
  const message = error.issues[0]?.message;
  return message && Object.values(t).includes(message as never) ? message : t.invalidInput;
}
