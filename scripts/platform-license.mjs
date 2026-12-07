#!/usr/bin/env node
// D64 (Phase 11 PR 3a): the platform licenses a tenant's module, as
// Provisioning does in SuccessFactors. Until Phase 12's console, this script
// is the platform's only tool for it.
//
//   node --env-file=.env.docker scripts/platform-license.mjs \
//     --tenant <uuid> --module <module> (--grant | --revoke) [--note <text>] [--cascade]
//
// It connects as adminPrisma does (ADMIN_DATABASE_URL, the postgres role, D30)
// and only to a local database (CLAUDE.md). In one transaction it locks the
// tenant, writes tenant_modules.licensed and writes LICENSE_CHANGED to the
// tenant's audit log with the platform as the actor. A first license inserts
// the row, and the module starts enabled; a license given back keeps the
// tenant's last choice. Revoking a module that a switched-on module requires
// is refused by the database unless --cascade, which first switches those
// dependents off (MODULE_DEACTIVATED, by the platform) and names them in
// LICENSE_CHANGED. EC is the base module and is never revoked here. A note
// replaces the row's note only when given; the audit entry keeps both. A
// command that changes nothing says why (already_licensed, not_licensed) and
// writes no audit entry.
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { assertLocalDbUrl } from "./set-local-role-passwords.mjs";

export const MODULES = ["ec", "pmgm", "sdm", "rcm", "lms", "onb", "comp", "wfa", "wfp", "tme", "tih", "pos_mgmt"];

const base = {
  tenant: z.guid(),
  note: z.string().trim().min(1).max(500).optional(),
};

/**
 * One action per command, each with only its own options (D64, PR 3b): a grant
 * takes no --cascade, and EC is never revoked (decision 2).
 */
export const argsSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("grant"), module: z.enum(MODULES), ...base }).strict(),
  z
    .object({
      action: z.literal("revoke"),
      module: z.enum(MODULES).refine((m) => m !== "ec", { message: "EC is the base module: its license is a condition of having a tenant" }),
      cascade: z.boolean(),
      ...base,
    })
    .strict(),
]);

/**
 * Applies one license change in one transaction.
 * @param {import("@prisma/client").PrismaClient} prisma a client connected as the platform (postgres)
 * @param {z.infer<typeof argsSchema>} args
 * @returns {Promise<{ changed: boolean, switchedOff: string[], reason?: "already_licensed" | "not_licensed" }>}
 */
export async function applyLicense(prisma, args) {
  return prisma.$transaction(async (tx) => {
    const tenant = await tx.$queryRaw`SELECT id FROM public.tenants WHERE id = ${args.tenant}::uuid FOR UPDATE`;
    if (tenant.length !== 1) throw new Error(`tenant ${args.tenant} not found`);

    const rows = await tx.$queryRaw`
      SELECT licensed, enabled, license_note FROM public.tenant_modules
      WHERE tenant_id = ${args.tenant}::uuid AND module = ${args.module}::public.tenant_module`;
    const before = rows[0] ?? null;

    if (args.action === "grant") {
      if (before?.licensed) return { changed: false, switchedOff: [], reason: "already_licensed" };
      if (before) {
        one(await tx.$executeRaw`
          UPDATE public.tenant_modules SET licensed = true, license_note = coalesce(${args.note ?? null}, license_note)
          WHERE tenant_id = ${args.tenant}::uuid AND module = ${args.module}::public.tenant_module`);
      } else {
        await tx.$executeRaw`
          INSERT INTO public.tenant_modules (tenant_id, module, license_note)
          VALUES (${args.tenant}::uuid, ${args.module}::public.tenant_module, ${args.note ?? null})`;
      }
      const after = { licensed: true, enabled: before ? before.enabled : true };
      await audit(tx, args.tenant, "LICENSE_CHANGED", args.module, {
        module: args.module,
        before: before ? { licensed: false, enabled: before.enabled } : null,
        after,
        note: args.note ?? null,
        previous_note: before?.license_note ?? null,
      });
      return { changed: true, switchedOff: [] };
    }

    if (!before?.licensed) return { changed: false, switchedOff: [], reason: "not_licensed" };

    // The switched-on modules that require this one, directly or not, deepest
    // first, so each is off before the module it requires.
    const dependents = args.cascade
      ? await tx.$queryRaw`
          WITH RECURSIVE dep(module, depth) AS (
            SELECT d.module, 1 FROM public.tenant_module_dependencies d
            WHERE d.requires = ${args.module}::public.tenant_module
            UNION
            SELECT d.module, dep.depth + 1 FROM public.tenant_module_dependencies d
            JOIN dep ON d.requires = dep.module
            WHERE dep.depth < 12
          )
          SELECT tm.module::text AS module, max(dep.depth) AS depth
          FROM dep
          JOIN public.tenant_modules tm
            ON tm.tenant_id = ${args.tenant}::uuid AND tm.module = dep.module AND tm.licensed AND tm.enabled
          GROUP BY tm.module
          ORDER BY max(dep.depth) DESC, tm.module`
      : [];

    const switchedOff = [];
    for (const d of dependents) {
      one(await tx.$executeRaw`
        UPDATE public.tenant_modules SET enabled = false
        WHERE tenant_id = ${args.tenant}::uuid AND module = ${d.module}::public.tenant_module`);
      await audit(tx, args.tenant, "MODULE_DEACTIVATED", d.module, {
        module: d.module,
        before: { enabled: true },
        after: { enabled: false },
        cause: { license_revoked: args.module },
      });
      switchedOff.push(d.module);
    }

    one(await tx.$executeRaw`
      UPDATE public.tenant_modules SET licensed = false, license_note = coalesce(${args.note ?? null}, license_note)
      WHERE tenant_id = ${args.tenant}::uuid AND module = ${args.module}::public.tenant_module`);
    await audit(tx, args.tenant, "LICENSE_CHANGED", args.module, {
      module: args.module,
      before: { licensed: true, enabled: before.enabled },
      after: { licensed: false, enabled: before.enabled },
      note: args.note ?? null,
      previous_note: before.license_note ?? null,
      switched_off: switchedOff,
    });
    return { changed: true, switchedOff };
  });
}

/** Each write names one row; the tenant's lock makes any other count a bug, never a silent success. */
function one(count) {
  if (count !== 1) throw new Error(`expected to write one tenant_modules row, wrote ${count}`);
}

async function audit(tx, tenantId, action, module, diff) {
  await tx.$queryRaw`
    SELECT public.platform_write_audit_log(
      ${tenantId}::uuid, ${action}, 'tenant_module', ${module}, ${JSON.stringify(diff)}::jsonb
    )`;
}

/** @param {string[]} argv */
export function parseLicenseArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tenant: { type: "string" },
      module: { type: "string" },
      grant: { type: "boolean", default: false },
      revoke: { type: "boolean", default: false },
      note: { type: "string" },
      cascade: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const { grant, revoke, cascade, ...rest } = values;
  if (grant === revoke) throw new Error("pass exactly one of --grant and --revoke");
  // --cascade is passed on only when given, so a grant with it is refused by the grant's own schema.
  return argsSchema.parse(grant ? { action: "grant", ...rest, ...(cascade ? { cascade } : {}) } : { action: "revoke", ...rest, cascade });
}

async function main() {
  const args = parseLicenseArgs(process.argv.slice(2));
  const url = process.env.ADMIN_DATABASE_URL;
  assertLocalDbUrl(url);
  const prisma = new PrismaClient({ datasourceUrl: url });
  try {
    const result = await applyLicense(prisma, args);
    console.log(JSON.stringify({ tenant: args.tenant, module: args.module, ...result }));
    if (!result.changed) console.warn(`nothing changed: ${result.reason}${args.note ? "; the note was not written" : ""}`);
  } finally {
    await prisma.$disconnect();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((err) => {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
