// D63, Phase 11 PR 2a: the writes of «Gestionar roles». Each one is one
// transaction through prisma_app with the session's claims (asSession, the
// pattern of lib/workflows/config.ts): the per-tenant lock first, then the
// writes and their audit entries (write_audit_log, in the same transaction),
// so a write a safeguard refuses rolls back its own audit rows and is logged
// by safeError with the request id and the safeguard's code. No adminPrisma:
// the policies (admin.manage_roles, edit) and the safeguards of
// 20261207002000 to 20261207002400 apply to every write here.
//
// The functions leave the write token (D28), zod, AAL2 and can() to their
// caller: only the Server Actions of manage-roles/actions.ts import them
// (rbp-actions.test.ts).
import "server-only";
import { isIP } from "node:net";
import { headers } from "next/headers";
import { z } from "zod";
import { Prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import { RBP_CATALOG, catalogEntry, pairId } from "./catalog";
import { GRANTABLE_POPULATIONS } from "./rules";

const t = messages.roles.errors;

export type RoleResult<T> = { success: true; data: T } | { success: false; error: string };

// ─── Input: zod, with every key and action checked against the catalog ─────

const id = z.guid();
const name = z.string().trim().min(1, t.name).max(120, t.name);
const description = z
  .string()
  .trim()
  .max(500, t.description)
  .transform((value) => (value === "" ? null : value));
// The role's updated_at exactly as the database wrote it (to the microsecond): the version the editor saw.
const updatedAt = z.string().regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/);

const permission = z
  .object({ key: z.string().max(100), action: z.enum(["view", "edit"]) })
  .strict()
  .refine((p) => catalogEntry(p.key, p.action) !== undefined, t.unknownPermission);
const permissions = z
  .array(permission)
  .max(RBP_CATALOG.length)
  .refine((list) => new Set(list.map(pairId)).size === list.length, t.duplicate);
const newGrant = z.object({ groupId: id, population: z.enum(GRANTABLE_POPULATIONS) }).strict();
const newGrants = z
  .array(newGrant)
  .max(50)
  .refine((list) => new Set(list.map((g) => `${g.groupId}:${g.population}`)).size === list.length, t.duplicate);

export const CreateRole = z.object({ name, description, permissions, grants: newGrants }).strict();
export const UpdateRole = z
  .object({ roleId: id, updatedAt, name, description, permissions, keepGrantIds: z.array(id).max(200), grants: newGrants })
  .strict();
export const CopyRole = z.object({ roleId: id, name }).strict();
export const DeactivateRole = z.object({ roleId: id, updatedAt }).strict();

/** The first message of a failed parse: the field's own text, or the generic one. */
export function inputError(error: z.ZodError): string {
  const message = error.issues[0]?.message;
  return message && Object.values(t).includes(message as never) ? message : t.invalidInput;
}

// ─── Errors ────────────────────────────────────────────────────────────────

export const RBP_ERROR_MESSAGES = messages.rbp.errors;
export type RbpErrorCode = keyof typeof RBP_ERROR_MESSAGES;

/**
 * The safeguard's code in an error from Prisma: a raw query's (P2010, meta
 * carrying the database's SQLSTATE and message) or the transaction's COMMIT,
 * where the deferred triggers (last administrator, hub access) raise. Only the
 * codes listed are recognized; anything else is not the safeguards' to explain.
 */
export function rbpErrorCode(error: unknown): RbpErrorCode | null {
  if (typeof error !== "object" || error === null) return null;
  const meta = (error as { meta?: { message?: unknown } }).meta;
  const texts = [typeof meta?.message === "string" ? meta.message : "", (error as { message?: unknown }).message];
  for (const text of texts) {
    if (typeof text !== "string") continue;
    for (const match of text.matchAll(/\b(rbp\.[a-z_]+(?:\.[a-z_]+)?)\b/g)) {
      if (Object.hasOwn(RBP_ERROR_MESSAGES, match[1])) return match[1] as RbpErrorCode;
    }
  }
  return null;
}

/** A refusal the app itself decides, with the text the person reads. */
class RoleRefusal extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "RoleRefusal";
  }
}

function sqlState(error: unknown): string | null {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2010") return null;
  const code = (error.meta as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : null;
}

/** What the person reads for a failed write; every failure is logged with the request id (D27). */
async function roleError(event: string, error: unknown): Promise<string> {
  if (error instanceof RoleRefusal) return safeError(event, error, error.userMessage);
  // The SQLSTATE first: a duplicate name echoes the name in its message, and a role may be named like a code.
  const state = sqlState(error);
  // permission_roles_tenant_name_live: a live role already has the name.
  if (state === "23505") return safeError(event, error, t.nameTaken);
  // A group of another tenant, or one that is gone (the composite foreign keys).
  if (state === "23503") return safeError(event, error, t.groupUnavailable);
  // The policies refused: the session lost admin.manage_roles (edit).
  if (state === "42501") return safeError(event, error, t.noPermission);
  const code = rbpErrorCode(error);
  if (code) return safeError(`${event}.${code}`, error, RBP_ERROR_MESSAGES[code]);
  return safeError(event, error, t.saveError);
}

// ─── Writes ────────────────────────────────────────────────────────────────

type Tx = Prisma.TransactionClient;
type AuditAction =
  | "ROLE_CREATED"
  | "ROLE_UPDATED"
  | "ROLE_DELETED"
  | "PERMISSION_GRANTED"
  | "PERMISSION_REVOKED"
  | "GRANT_CREATED"
  | "GRANT_REVOKED";

/** The request's client address (when it is one) and user agent, as write_audit_log() records them. */
async function auditContext(): Promise<{ ip: string | null; userAgent: string | null }> {
  const h = await headers();
  const first = h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
  return { ip: isIP(first) ? first : null, userAgent: h.get("user-agent")?.slice(0, 1000) ?? null };
}

/** An audit entry about one role, in the write's own transaction: write_audit_log() takes the tenant and the actor from the claims. */
async function audit(tx: Tx, action: AuditAction, roleId: string, diff: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, 'permission_role', ${roleId},
      ${JSON.stringify(diff)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

/** The per-tenant lock of RBP writes (6301, the key safeguard 3 takes too): one RBP write per tenant at a time. */
async function lockTenant(tx: Tx, scope: SessionScope): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(6301, hashtext(${scope.tenantId}::uuid::text))::text AS locked`;
}

/**
 * Locks the role the editor saw and moves its updated_at, only if it is
 * still live with the updated_at they saw; otherwise it changed or is gone.
 */
async function touchRole(tx: Tx, scope: SessionScope, roleId: string, seen: string): Promise<{ name: string; description: string | null }> {
  const rows = await tx.$queryRaw<{ name: string; description: string | null }[]>`
    UPDATE public.permission_roles SET updated_at = now()
    WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${roleId}::uuid AND updated_at = ${seen}::timestamptz AND deleted_at IS NULL
    RETURNING name, description`;
  if (rows.length === 1) return rows[0];
  const live = await tx.$queryRaw<{ found: number }[]>`
    SELECT 1 AS found FROM public.permission_roles
    WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${roleId}::uuid AND deleted_at IS NULL`;
  throw new RoleRefusal(live.length > 0 ? t.changed : t.notFound);
}

type Permission = { key: string; action: "view" | "edit" };
type NewGrant = { groupId: string; population: (typeof GRANTABLE_POPULATIONS)[number] };

async function addPermissions(tx: Tx, scope: SessionScope, roleId: string, list: readonly Permission[]) {
  const added: { id: string; key: string; action: string }[] = [];
  for (const p of list) {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
      VALUES (${scope.tenantId}::uuid, ${roleId}::uuid, ${p.key}, ${p.action}::public.rbp_action)
      RETURNING id::text AS id`;
    added.push({ id: row.id, key: p.key, action: p.action });
  }
  if (added.length > 0) {
    await audit(tx, "PERMISSION_GRANTED", roleId, { permission_ids: added.map((a) => a.id), permissions: added.map(pairId) });
  }
}

async function addGrants(tx: Tx, scope: SessionScope, roleId: string, list: readonly NewGrant[]) {
  const added: { id: string; groupId: string; population: string; isSystem: boolean }[] = [];
  for (const g of list) {
    const [row] = await tx.$queryRaw<{ id: string; is_system: boolean }[]>`
      INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population)
      VALUES (${scope.tenantId}::uuid, ${roleId}::uuid, ${g.groupId}::uuid, ${g.population}::public.target_population_type)
      RETURNING id::text AS id,
        (SELECT pg.is_system FROM public.permission_groups pg WHERE pg.tenant_id = ${scope.tenantId}::uuid AND pg.id = ${g.groupId}::uuid) AS is_system`;
    added.push({ id: row.id, groupId: g.groupId, population: g.population, isSystem: row.is_system === true });
  }
  if (added.length > 0) {
    await audit(tx, "GRANT_CREATED", roleId, {
      grant_ids: added.map((a) => a.id),
      grants: added.map((a) => ({ id: a.id, group_id: a.groupId, target_population: a.population })),
      // D63: a grant to «Todos los empleados» is marked in its diff.
      granted_to_all_employees: added.some((a) => a.isSystem),
    });
  }
}

/** Runs one write as the session under the tenant's lock, mapping any failure to its text. */
async function write<T>(event: string, scope: SessionScope, fn: (tx: Tx) => Promise<T>): Promise<RoleResult<T>> {
  try {
    return {
      success: true,
      data: await asSession(scope, async (tx) => {
        await lockTenant(tx, scope);
        return fn(tx);
      }),
    };
  } catch (error) {
    return { success: false, error: await roleError(event, error) };
  }
}

/** A new role with its permissions and its grants, in one transaction. */
export function createRole(scope: SessionScope, input: z.infer<typeof CreateRole>) {
  return write("manage_roles.create", scope, async (tx) => {
    const [role] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO public.permission_roles (tenant_id, name, description)
      VALUES (${scope.tenantId}::uuid, ${input.name}, ${input.description})
      RETURNING id::text AS id`;
    await audit(tx, "ROLE_CREATED", role.id, { name: input.name });
    await addPermissions(tx, scope, role.id, input.permissions);
    await addGrants(tx, scope, role.id, input.grants);
    return { roleId: role.id };
  });
}

/**
 * An edit: name and description, the permissions as they should end
 * (field-scoped rows are kept as they are), the grants to keep and the new
 * ones. Revocations go first, so what is added is checked against what stays.
 */
export function updateRole(scope: SessionScope, input: z.infer<typeof UpdateRole>) {
  return write("manage_roles.update", scope, async (tx) => {
    const before = await touchRole(tx, scope, input.roleId, input.updatedAt);
    if (before.name !== input.name || before.description !== input.description) {
      await tx.$executeRaw`
        UPDATE public.permission_roles SET name = ${input.name}, description = ${input.description}
        WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${input.roleId}::uuid`;
      await audit(tx, "ROLE_UPDATED", input.roleId, {
        name: before.name === input.name ? undefined : { from: before.name, to: input.name },
        description_changed: before.description !== input.description,
      });
    }

    const revokedGrants = await tx.$queryRaw<{ id: string }[]>`
      UPDATE public.role_grants SET deleted_at = now()
      WHERE tenant_id = ${scope.tenantId}::uuid AND role_id = ${input.roleId}::uuid AND deleted_at IS NULL
        AND NOT (id = ANY(${input.keepGrantIds}::uuid[]))
      RETURNING id::text AS id`;
    if (revokedGrants.length > 0) {
      await audit(tx, "GRANT_REVOKED", input.roleId, { grant_ids: revokedGrants.map((g) => g.id) });
    }

    const wanted = input.permissions.map(pairId);
    const revoked = await tx.$queryRaw<{ id: string; pair: string }[]>`
      UPDATE public.role_permissions SET deleted_at = now()
      WHERE tenant_id = ${scope.tenantId}::uuid AND role_id = ${input.roleId}::uuid AND deleted_at IS NULL
        AND field_key IS NULL AND NOT ((permission_key || ':' || action::text) = ANY(${wanted}::text[]))
      RETURNING id::text AS id, permission_key || ':' || action::text AS pair`;
    if (revoked.length > 0) {
      await audit(tx, "PERMISSION_REVOKED", input.roleId, { permission_ids: revoked.map((r) => r.id), permissions: revoked.map((r) => r.pair) });
    }

    const live = await tx.$queryRaw<{ pair: string }[]>`
      SELECT permission_key || ':' || action::text AS pair FROM public.role_permissions
      WHERE tenant_id = ${scope.tenantId}::uuid AND role_id = ${input.roleId}::uuid AND deleted_at IS NULL AND field_key IS NULL`;
    const have = new Set(live.map((row) => row.pair));
    await addPermissions(tx, scope, input.roleId, input.permissions.filter((p) => !have.has(pairId(p))));
    await addGrants(tx, scope, input.roleId, input.grants);
    return { roleId: input.roleId };
  });
}

/** «Copiar rol»: a new role with the source's live permissions, no grants; refused whole if one is not held. */
export function copyRole(scope: SessionScope, input: z.infer<typeof CopyRole>) {
  return write("manage_roles.copy", scope, async (tx) => {
    const source = await tx.$queryRaw<{ description: string | null }[]>`
      SELECT description FROM public.permission_roles
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${input.roleId}::uuid AND deleted_at IS NULL`;
    if (source.length !== 1) throw new RoleRefusal(t.notFound);
    const [role] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO public.permission_roles (tenant_id, name, description)
      VALUES (${scope.tenantId}::uuid, ${input.name}, ${source[0].description})
      RETURNING id::text AS id`;
    const copied = await tx.$queryRaw<{ id: string; pair: string }[]>`
      INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action, field_key)
      SELECT ${scope.tenantId}::uuid, ${role.id}::uuid, permission_key, action, field_key
      FROM public.role_permissions
      WHERE tenant_id = ${scope.tenantId}::uuid AND role_id = ${input.roleId}::uuid AND deleted_at IS NULL
      ORDER BY permission_key, action
      RETURNING id::text AS id, permission_key || ':' || action::text AS pair`;
    await audit(tx, "ROLE_CREATED", role.id, {
      name: input.name,
      copied_from: input.roleId,
      permission_ids: copied.map((c) => c.id),
      permissions: copied.map((c) => c.pair),
    });
    return { roleId: role.id };
  });
}

/** Soft delete: refused by the database while a grant, a workflow or an open request uses the role (safeguard 7). */
export function deactivateRole(scope: SessionScope, input: z.infer<typeof DeactivateRole>) {
  return write("manage_roles.deactivate", scope, async (tx) => {
    const before = await touchRole(tx, scope, input.roleId, input.updatedAt);
    await tx.$executeRaw`
      UPDATE public.permission_roles SET deleted_at = now()
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ${input.roleId}::uuid`;
    await audit(tx, "ROLE_DELETED", input.roleId, { name: before.name });
    return { roleId: input.roleId };
  });
}
