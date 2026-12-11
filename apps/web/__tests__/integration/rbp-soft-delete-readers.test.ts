import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D63, Phase 11 PR 2a: a soft-deleted role, group, grant, permission or
 * membership stops counting in every direct reader of the RBP tables:
 * is_tenant_admin, rbp_has_permission, rbp_user_ids, rbp_context,
 * workflow_resolve_assignees, workflow_publish and the role_grants SELECT
 * policy. Each case deletes one row inside a transaction that is rolled
 * back, and reads as the session the app opens (prisma_app or authenticated
 * with the request's claims).
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;

beforeAll(async () => {
  tenant = await world.createTenant();
});

afterAll(async () => {
  await world.cleanup();
  await db.end();
});

type Deletion = "member" | "grant" | "permission" | "role" | "group";
const DELETIONS: Deletion[] = ["member", "grant", "permission", "role", "group"];

/** Soft-deletes the named membership, grant, role or group, or every permission of the role. */
async function softDelete(what: Deletion, roleId: string, groupId: string, userId: string): Promise<void> {
  const sql: Record<Deletion, [string, unknown[]]> = {
    member: ["UPDATE public.group_members SET deleted_at = now() WHERE group_id = $1 AND user_id = $2", [groupId, userId]],
    grant: ["UPDATE public.role_grants SET deleted_at = now() WHERE role_id = $1 AND granted_group_id = $2", [roleId, groupId]],
    permission: ["UPDATE public.role_permissions SET deleted_at = now() WHERE role_id = $1 AND deleted_at IS NULL", [roleId]],
    role: ["UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [roleId]],
    group: ["UPDATE public.permission_groups SET deleted_at = now() WHERE id = $1", [groupId]],
  };
  const [text, params] = sql[what];
  const { rowCount } = await db.query(text, params);
  expect(rowCount, `${what}: one row soft-deleted`).toBeGreaterThan(0);
}

/**
 * Runs `body` in a transaction on `db` that is always rolled back. The
 * administrator's claims are set for the whole transaction, so a soft delete
 * records who did it as the app's would.
 */
async function rolledBack<T>(body: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: tenant.admin.authId, tenant_id: tenant.id, role: "authenticated" }),
    ]);
    return await body();
  } finally {
    await db.query("ROLLBACK");
  }
}

/**
 * Reads `sql` with `user`'s claims inside the current transaction: as
 * authenticated (the Data API's role), or as the migration owner for the
 * functions only prisma_app executes, whose answer depends on their arguments
 * and the claims, not on the caller's role.
 */
async function readAs<T extends pg.QueryResultRow>(role: "authenticated" | "owner", user: TestUser, sql: string, params: unknown[] = []) {
  await db.query("SAVEPOINT r");
  try {
    if (role === "authenticated") await db.query("SET LOCAL ROLE authenticated");
    await db.query("SELECT set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ sub: user.authId, tenant_id: tenant.id, role: "authenticated" }),
    ]);
    const { rows } = await db.query<T>(sql, params);
    return rows;
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT r");
  }
}

/** The permission readers' answers for the tenant's employee, whose role grants ec.view_own_profile to themself. */
async function permissionReads() {
  const employee = tenant.employee;
  const [hasPermission] = await readAs<{ v: boolean }>(
    "authenticated",
    employee,
    "SELECT public.rbp_has_permission('ec.view_own_profile', 'view') AS v",
  );
  const userIds = await readAs<{ id: string }>("owner", employee, "SELECT public.rbp_user_ids($1, $2, 'ec.view_own_profile', 'view') AS id", [
    tenant.id,
    employee.userId,
  ]);
  const [context] = await readAs<{ ctx: { permissions: { permission_key: string }[] } }>(
    "owner",
    employee,
    "SELECT public.rbp_context($1, $2) AS ctx",
    [tenant.id, employee.userId],
  );
  const visibleGrants = await readAs<{ id: string }>("authenticated", employee, "SELECT id FROM public.role_grants WHERE role_id = $1", [
    tenant.employeeRoleId,
  ]);
  return {
    hasPermission: hasPermission.v,
    userIds: userIds.some((row) => row.id === employee.userId),
    context: context.ctx.permissions.some((p) => p.permission_key === "ec.view_own_profile"),
    visibleGrants: visibleGrants.length > 0,
  };
}

/** Who workflow_resolve_assignees names for the manager's role and group, for a step about the employee. */
async function assigneeReads() {
  const byRole = await db.query<{ id: string }>("SELECT * FROM public.workflow_resolve_assignees($1, 'rbp_role', $2, NULL, NULL, $3) AS id", [
    tenant.id,
    tenant.managerRoleId,
    tenant.employee.userId,
  ]);
  const byGroup = await db.query<{ id: string }>(
    "SELECT * FROM public.workflow_resolve_assignees($1, 'dynamic_group', NULL, $2, NULL, $3) AS id",
    [tenant.id, tenant.managerGroupId, tenant.employee.userId],
  );
  return {
    byRole: byRole.rows.some((row) => row.id === tenant.manager.userId),
    byGroup: byGroup.rows.some((row) => row.id === tenant.manager.userId),
  };
}

const deleteFromEmployee = (what: Deletion) => softDelete(what, tenant.employeeRoleId, tenant.employeeGroupId, tenant.employee.userId);
const deleteFromManager = (what: Deletion) => softDelete(what, tenant.managerRoleId, tenant.managerGroupId, tenant.manager.userId);

describe("RBP readers ignore soft-deleted rows (D63, PR 2a)", () => {
  it("counts every live row before any deletion", async () => {
    expect(await rolledBack(permissionReads)).toEqual({ hasPermission: true, userIds: true, context: true, visibleGrants: true });
    expect(await rolledBack(assigneeReads)).toEqual({ byRole: true, byGroup: true });
  });

  it.each(DELETIONS)("stops granting a permission through a soft-deleted %s", async (what) => {
    const reads = await rolledBack(async () => {
      await deleteFromEmployee(what);
      return permissionReads();
    });
    expect(reads.hasPermission, `${what}: rbp_has_permission`).toBe(false);
    expect(reads.userIds, `${what}: rbp_user_ids`).toBe(false);
    expect(reads.context, `${what}: rbp_context`).toBe(false);
    // The SELECT policy does not hide deleted rows (an UPDATE … RETURNING is
    // checked against it); it stops showing a grant to a former member.
    expect(reads.visibleGrants, `${what}: role_grants SELECT policy`).toBe(what !== "member");
  });

  it.each(DELETIONS)("stops naming approvers through a soft-deleted %s", async (what) => {
    const reads = await rolledBack(async () => {
      await deleteFromManager(what);
      return assigneeReads();
    });
    // A role's approvers come from its grants, not its permissions.
    expect(reads.byRole, `${what}: by role`).toBe(what === "permission");
    // A group's approvers are its members.
    expect(reads.byGroup, `${what}: by group`).toBe(what === "permission" || what === "grant" || what === "role");
  });

  it.each(["member", "grant", "role", "group"] as const)("stops making the administrator an admin when the %s is soft-deleted", async (what) => {
    const read = () => readAs<{ v: boolean }>("authenticated", tenant.admin, "SELECT public.is_tenant_admin() AS v");
    const [before, after] = await rolledBack(async () => {
      const [b] = await read();
      await softDelete(what, tenant.adminRoleId, tenant.adminGroupId, tenant.admin.userId);
      const [a] = await read();
      return [b.v, a.v];
    });
    expect(before).toBe(true);
    expect(after, what).toBe(false);
  });

  it.each([
    ["rbp_role", null],
    ["rbp_role", "role"],
    ["rbp_role", "grant"],
    ["rbp_role", "member"],
    ["dynamic_group", null],
    ["dynamic_group", "group"],
    ["dynamic_group", "member"],
  ] as const)("publishes a %s step only while its reach is live (soft-deleted: %s)", async (type, what) => {
    const outcome = await rolledBack(async () => {
      // The administrator publishes (workflow_publish asks for admin.manage_workflows since D66's PR 5f).
      await db.query(
        "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin.manage_workflows', 'edit')",
        [tenant.id, tenant.adminRoleId],
      );
      const definitionId = randomUUID();
      await db.query(
        `INSERT INTO public.workflow_definitions (id, tenant_id, code, name, object_type)
         VALUES ($1, $2, $3, 'Borrado lógico', 'ec_job_information')`,
        [definitionId, tenant.id, `soft_${randomUUID().slice(0, 8)}`],
      );
      await db.query(
        `INSERT INTO public.workflow_steps (tenant_id, definition_id, position, assignee_type, role_id, group_id)
         VALUES ($1, $2, 1, $3, $4, $5)`,
        [tenant.id, definitionId, type, type === "rbp_role" ? tenant.managerRoleId : null, type === "dynamic_group" ? tenant.managerGroupId : null],
      );
      // Publishing checks updated_at to the microsecond, so it goes as text (a Date keeps milliseconds).
      const { rows } = await db.query<{ updated_at: string }>(
        "SELECT updated_at::text AS updated_at FROM public.workflow_definitions WHERE id = $1",
        [definitionId],
      );
      // The manager's group has one member, the manager.
      if (what) await deleteFromManager(what);
      try {
        await readAs("owner", tenant.admin, "SELECT public.workflow_publish($1, $2::timestamptz)", [definitionId, rows[0].updated_at]);
        return "published";
      } catch (error) {
        return (error as Error).message;
      }
    });
    expect(outcome).toBe(what ? "workflow.invalid_assignee" : "published");
  });
});
