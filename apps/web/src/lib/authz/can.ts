import { cache } from "react";
import { Prisma, prisma } from "@/lib/db/tenant-client";
import type { PrismaClient } from "@/lib/db/tenant-client";
import { getClaims } from "@/lib/supabase/claims";
import type { UserId } from "@/lib/authz/user-id";

type RbpAction = "view" | "edit";

type CanResult = {
  allowed: boolean;
  reason?: string;
};

export type { RbpAction, CanResult };

export const PERMISSION_MODULE_MAP: Record<string, string> = {
  ec: "is_ec_active",
  pmgm: "is_pmgm_active",
  tih: "is_tih_active",
  lms: "is_lms_active",
  sdm: "is_sdm_active",
  rcm: "is_rcm_active",
  onb: "is_onb_active",
  comp: "is_comp_active",
  wfa: "is_wfa_active",
  wfp: "is_wfp_active",
  tme: "is_tme_active",
  pos_mgmt: "is_pos_mgmt_active",
};

/** The prefixes of the platform's own keys: no module turns them off. rbp_module_active() names the same (__tests__/integration/module-enabled.test.ts). */
export const PLATFORM_PREFIXES: ReadonlySet<string> = new Set(["admin", "admin_center", "arco"]);

// --- Permission context: loaded once per request via React.cache() ---

type GrantRow = {
  role_id: string;
  target_population: string;
  /** D63: the group of the population «Un grupo» (group); null for every other population. */
  target_group_id?: string | null;
};

type PermissionRow = {
  role_id: string;
  permission_key: string;
  action: string;
  field_key: string | null;
};

type PermissionContext = {
  tenantId: string;
  moduleFlags: Record<string, boolean>;
  grants: GrantRow[];
  permissions: PermissionRow[];
};

type ContextRow = {
  tenant: Record<string, unknown> | null;
  grants: GrantRow[];
  permissions: PermissionRow[];
};

// D47: one call to public.rbp_context(), which only prisma_app may execute.
// It used to read role_grants and group_members as authenticated; those are
// now limited to the caller's own rows, and can() answers for any user id.
async function loadPermissionContext(
  userId: string,
  tenantId: string,
): Promise<PermissionContext> {
  const rows = await prisma.$queryRaw<{ ctx: ContextRow }[]>(Prisma.sql`
    SELECT public.rbp_context(${tenantId}::uuid, ${userId}::uuid) AS ctx
  `);
  const row = rows[0]?.ctx;
  const tenant = row?.tenant ?? null;
  const grants = row?.grants ?? [];
  const permissions = row?.permissions ?? [];
  const moduleFlags: Record<string, boolean> = {};
  for (const [prefix, col] of Object.entries(PERMISSION_MODULE_MAP)) {
    moduleFlags[prefix] = tenant?.[col] === true;
  }

  return { tenantId, moduleFlags, grants, permissions };
}

const loadPermissionContextCached = cache(loadPermissionContext);

// --- Evaluation against preloaded context ---

/** D64 (PR 3d): a key whose prefix is neither a module's nor the platform's is off, as in rbp_module_active(). */
function moduleInactive(ctx: PermissionContext, permissionKey: string): boolean {
  const prefix = permissionKey.split(".")[0];
  return !PLATFORM_PREFIXES.has(prefix) && ctx.moduleFlags[prefix] !== true;
}

function evaluateFromContext(
  ctx: PermissionContext,
  userId: string,
  permissionKey: string,
  action: RbpAction,
  fieldKey?: string,
): CanResult {
  if (moduleInactive(ctx, permissionKey)) {
    return { allowed: false, reason: "module_inactive" };
  }

  if (ctx.grants.length === 0) {
    return { allowed: false, reason: "no_group_membership" };
  }

  const matchingPerms = ctx.permissions.filter(
    (p) =>
      p.permission_key === permissionKey &&
      p.action === action &&
      // PR 127: a row with no field_key covers every field of its key (as rbp_person_holds reads it).
      (fieldKey ? p.field_key === null || p.field_key === fieldKey : true),
  );

  if (matchingPerms.length === 0) {
    return { allowed: false, reason: "no_permission" };
  }

  const permittedRoleIds = new Set(matchingPerms.map((p) => p.role_id));
  const hasAny = ctx.grants.some((g) => permittedRoleIds.has(g.role_id));
  return hasAny
    ? { allowed: true }
    : { allowed: false, reason: "no_matching_grant" };
}

async function evaluateTargetPopulation(
  ctx: PermissionContext,
  userId: string,
  tenantId: string,
  permissionKey: string,
  action: RbpAction,
  targetUserId: string,
  fieldKey?: string,
): Promise<CanResult> {
  if (moduleInactive(ctx, permissionKey)) {
    return { allowed: false, reason: "module_inactive" };
  }

  if (ctx.grants.length === 0) {
    return { allowed: false, reason: "no_group_membership" };
  }

  const matchingPerms = ctx.permissions.filter(
    (p) =>
      p.permission_key === permissionKey &&
      p.action === action &&
      // PR 127: a row with no field_key covers every field of its key (as rbp_person_holds reads it).
      (fieldKey ? p.field_key === null || p.field_key === fieldKey : true),
  );

  if (matchingPerms.length === 0) {
    return { allowed: false, reason: "no_permission" };
  }

  const permittedRoleIds = new Set(matchingPerms.map((p) => p.role_id));
  const permittedGrants = ctx.grants.filter((g) => permittedRoleIds.has(g.role_id));
  const populations = new Set(permittedGrants.map((g) => g.target_population));

  // D47: the union of every population that grants the permission, like the
  // RLS policies (rbp_visible_user_ids). Before, the first direct_reports or
  // same_department grant decided alone, so a manager who was also an HR
  // administrator (all) could be refused depending on the grants' order.
  if (populations.has("all")) return { allowed: true };
  if (populations.has("self") && targetUserId === userId) return { allowed: true };
  for (const population of ["direct_reports", "all_reports", "same_department"] as const) {
    if (!populations.has(population)) continue;
    // The membership comes from public.rbp_target_in_population(), the same
    // population the policies read; only prisma_app may execute it.
    const rows = await prisma.$queryRaw<{ match: boolean }[]>(Prisma.sql`
      SELECT public.rbp_target_in_population(${tenantId}::uuid, ${userId}::uuid, ${targetUserId}::uuid, ${population}, NULL::uuid) AS match
    `);
    if (rows[0]?.match) return { allowed: true };
  }
  // D63: «Un grupo», one question per target group (the live members of a live group).
  const targetGroups = new Set(
    permittedGrants.filter((g) => g.target_population === "group" && g.target_group_id).map((g) => g.target_group_id as string),
  );
  for (const groupId of targetGroups) {
    const rows = await prisma.$queryRaw<{ match: boolean }[]>(Prisma.sql`
      SELECT public.rbp_target_in_population(${tenantId}::uuid, ${userId}::uuid, ${targetUserId}::uuid, 'group', ${groupId}::uuid) AS match
    `);
    if (rows[0]?.match) return { allowed: true };
  }
  return { allowed: false, reason: "target_population_mismatch" };
}

// --- Public API ---

/**
 * userId is the subject, from the session; the target, when given, is a UserId (see user-id.ts).
 * fieldKey (PR 127) asks for one field of the key: a permission row with no field_key covers every
 * field, one with a field_key covers that field only, as rbp_person_holds() reads it in the database.
 * Without fieldKey any row of the key answers, field-scoped ones included.
 */
export async function can(
  userId: string,
  permissionKey: string,
  action: RbpAction,
  targetUserId?: UserId,
  fieldKey?: string,
): Promise<CanResult> {
  const claims = await getClaims();
  if (!claims?.tenantId) {
    return { allowed: false, reason: "no_tenant" };
  }

  const ctx = await loadPermissionContextCached(userId, claims.tenantId);

  if (!targetUserId || targetUserId === userId) {
    return evaluateFromContext(ctx, userId, permissionKey, action, fieldKey);
  }

  return evaluateTargetPopulation(
    ctx,
    userId,
    claims.tenantId,
    permissionKey,
    action,
    targetUserId,
    fieldKey,
  );
}

/**
 * Whether the user holds the permission over someone other than themselves.
 * userId is the subject from the session (bizUser.id), never a target. It
 * first asks what can() asks without a target (the module is active and one of
 * the user's grants carries the permission), then whether one of those grants
 * has a population other than «self»: all, direct_reports, all_reports,
 * same_department, or group with its group set. It does not ask whether that
 * population has anyone in it today; the rows the page then reads still come
 * through RLS, so an empty population shows an empty list. It takes no
 * fieldKey: it answers for the permission as a whole. /skills-hub asks it to
 * decide whether to show the team.
 */
export async function canAny(
  userId: string,
  permissionKey: string,
  action: RbpAction,
): Promise<CanResult> {
  const claims = await getClaims();
  if (!claims?.tenantId) {
    return { allowed: false, reason: "no_tenant" };
  }

  const ctx = await loadPermissionContextCached(userId, claims.tenantId);
  const own = evaluateFromContext(ctx, userId, permissionKey, action);
  if (!own.allowed) return own;

  const permittedRoleIds = new Set(
    ctx.permissions.filter((p) => p.permission_key === permissionKey && p.action === action).map((p) => p.role_id),
  );
  // A «group» grant without its group reaches no one, as in can(); the CHECK
  // on role_grants keeps one from being stored.
  const reachesOthers = ctx.grants.some(
    (g) =>
      permittedRoleIds.has(g.role_id) &&
      g.target_population !== "self" &&
      (g.target_population !== "group" || Boolean(g.target_group_id)),
  );
  return reachesOthers ? { allowed: true } : { allowed: false, reason: "self_only" };
}

export async function canMany(
  userId: string,
  keys: string[],
  action: RbpAction,
): Promise<Map<string, CanResult>> {
  const claims = await getClaims();
  const results = new Map<string, CanResult>();

  if (!claims?.tenantId) {
    for (const key of keys) {
      results.set(key, { allowed: false, reason: "no_tenant" });
    }
    return results;
  }

  const ctx = await loadPermissionContextCached(userId, claims.tenantId);

  for (const key of keys) {
    results.set(key, evaluateFromContext(ctx, userId, key, action));
  }

  return results;
}

/**
 * PR 127: which of fieldKeys the user may act on over the target, each as can() with that fieldKey
 * answers it. Fields whose matching rows come from the same roles share one answer, so the
 * population is asked once per set of roles, not once per field.
 */
export async function canFields(
  userId: string,
  permissionKey: string,
  action: RbpAction,
  targetUserId: UserId,
  fieldKeys: readonly string[],
): Promise<Set<string>> {
  const allowed = new Set<string>();
  const claims = await getClaims();
  if (!claims?.tenantId) return allowed;
  const tenantId = claims.tenantId;

  const ctx = await loadPermissionContextCached(userId, tenantId);
  const byRoles = new Map<string, Promise<CanResult>>();
  const answers = fieldKeys.map((fieldKey) => {
    const roles = ctx.permissions
      .filter((p) => p.permission_key === permissionKey && p.action === action && (p.field_key === null || p.field_key === fieldKey))
      .map((p) => p.role_id)
      .sort()
      .join(",");
    let answer = byRoles.get(roles);
    if (!answer) {
      answer =
        targetUserId === userId
          ? Promise.resolve(evaluateFromContext(ctx, userId, permissionKey, action, fieldKey))
          : evaluateTargetPopulation(ctx, userId, tenantId, permissionKey, action, targetUserId, fieldKey);
      byRoles.set(roles, answer);
    }
    return answer.then((result) => ({ fieldKey, result }));
  });
  for (const { fieldKey, result } of await Promise.all(answers)) if (result.allowed) allowed.add(fieldKey);
  return allowed;
}
