import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D63 (Phase 11, PR 2b): the Server Actions of «Gestionar grupos» and «Ver
 * permisos de usuario» against the local database. The real actions run with
 * each person's own session (claims, Supabase client and prisma_app with the
 * claims): each write and its audit entries commit together; a dynamic
 * group's members come from the database's refresh, never from the action; a
 * refusal rolls back with its audit rows and reaches the person as Spanish
 * text with the request id; AAL1, a person without the permission and another
 * tenant's rows are refused before anything is written; every query of a
 * person's permissions is audited.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-rbp-groups" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-groups", "x-forwarded-for": "203.0.113.31" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const groups = await import("@/app/(protected)/admin-center/manage-groups/actions");
const userPermissions = await import("@/app/(protected)/admin-center/user-permissions/actions");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.groups.errors;
const r = messages.rbp.errors;
const refused = (text: string) => ({ success: false, error: `${text} Código: req-rbp-groups` });

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let deptA: string;
let deptB: string;
/** Five more people in department A, so a preview of A counts at least 5. */
const extras: TestUser[] = [];
let systemGroupId: string;

const NO_CRITERIA = { departmentIds: [], locationIds: [], positionIds: [], legalEntityIds: [], hasDirectReports: false };
const sorted = (ids: string[]): string[] => [...ids].sort();

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

async function seen(groupId: string): Promise<string> {
  const { rows } = await db.query<{ u: string }>("SELECT to_jsonb(updated_at) #>> '{}' AS u FROM public.permission_groups WHERE id = $1", [groupId]);
  return rows[0].u;
}

async function members(groupId: string): Promise<{ user_id: string; source: string }[]> {
  const { rows } = await db.query<{ user_id: string; source: string }>(
    "SELECT user_id, source::text AS source FROM public.group_members WHERE group_id = $1 AND deleted_at IS NULL ORDER BY user_id",
    [groupId],
  );
  return rows;
}

async function audits(groupId: string): Promise<{ action: string; diff: Record<string, unknown>; ip: string | null }[]> {
  const { rows } = await db.query(
    `SELECT action, diff, host(ip) AS ip FROM public.audit_logs
     WHERE entity = 'permission_group' AND entity_id = $1 ORDER BY created_at, action`,
    [groupId],
  );
  return rows;
}

async function groupsNamed(tenantId: string, name: string): Promise<number> {
  const { rows } = await db.query("SELECT id FROM public.permission_groups WHERE tenant_id = $1 AND name = $2", [tenantId, name]);
  return rows.length;
}

async function create(input: Record<string, unknown>) {
  const result = await groups.createGroupAction({ description: "", ...input });
  if (!result.success) throw new Error(`${String(input.name)}: ${result.error}`);
  return result.data;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  deptA = randomUUID();
  deptB = randomUUID();
  await db.query(
    "INSERT INTO public.departments (id, tenant_id, name, code) VALUES ($1, $3, 'Depto A', 'DA'), ($2, $3, 'Depto B', 'DB')",
    [deptA, deptB, a.id],
  );
  await db.query("UPDATE public.ec_job_information SET department_id = $2 WHERE user_id = $1 AND end_date IS NULL", [a.manager.userId, deptA]);
  await db.query("UPDATE public.ec_job_information SET department_id = $2 WHERE user_id = $1 AND end_date IS NULL", [a.employee.userId, deptB]);
  for (let i = 0; i < 5; i++) {
    const person = await world.addMember(a.id, "employee");
    await db.query(
      "INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, department_id) VALUES ($1, $2, DATE '2026-01-01', 'Analista', $3)",
      [a.id, person.userId, deptA],
    );
    extras.push(person);
  }
  // «Todos los empleados» of tenant a: is_system and kind are written by the platform only.
  systemGroupId = randomUUID();
  await db.query("INSERT INTO public.permission_groups (id, tenant_id, name, kind) VALUES ($1, $2, 'Todos los empleados', 'dynamic')", [
    systemGroupId,
    a.id,
  ]);
  await db.query("UPDATE public.permission_groups SET is_system = true WHERE id = $1", [systemGroupId]);
  for (const tenant of [a, b]) {
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600`,
      [tenant.id],
    );
  }
}, 120_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("Gestionar grupos: static groups (D63 PR 2b)", () => {
  let groupId: string;

  it("creates a static group with its people, audits both, and returns the groups as saved", async () => {
    signIn(a, a.admin);
    const data = await create({ name: "Comité", membership: { kind: "static", memberIds: [a.manager.userId, a.employee.userId] } });
    groupId = data.groupId;
    expect(await members(groupId)).toEqual(
      sorted([a.manager.userId, a.employee.userId]).map((user_id) => ({ user_id, source: "manual" })),
    );
    const trail = await audits(groupId);
    expect(trail.map((x) => x.action)).toEqual(["GROUP_CREATED", "GROUP_MEMBER_ADDED"]);
    expect(trail[0].diff).toEqual({ name: "Comité", kind: "static" });
    expect(sorted(trail[1].diff.user_ids as string[])).toEqual(sorted([a.manager.userId, a.employee.userId]));
    expect(trail[0].ip).toBe("203.0.113.31");
    const saved = data.view?.groups.find((g) => g.id === groupId);
    expect(saved).toMatchObject({ name: "Comité", kind: "static", memberCount: 2, isSystem: false });
    expect(saved?.members.map((m) => m.userId).sort()).toEqual(sorted([a.manager.userId, a.employee.userId]));
  });

  it("edits the name and the people: removals and additions each audited", async () => {
    const result = await groups.updateGroupAction({
      groupId,
      updatedAt: await seen(groupId),
      name: "Comité de RH",
      description: "",
      membership: { kind: "static", memberIds: [a.manager.userId, extras[0].userId] },
    });
    expect(result.success).toBe(true);
    expect((await members(groupId)).map((m) => m.user_id)).toEqual(sorted([a.manager.userId, extras[0].userId]));
    const actions = (await audits(groupId)).map((x) => x.action);
    expect(actions.slice(2)).toEqual(["GROUP_MEMBER_ADDED", "GROUP_MEMBER_REMOVED", "GROUP_UPDATED"]);
  });

  it("refuses an edit of a version that changed, writing nothing", async () => {
    const before = await audits(groupId);
    const result = await groups.updateGroupAction({
      groupId,
      updatedAt: "2026-01-01T00:00:00+00:00",
      name: "Otro",
      description: "",
      membership: { kind: "static", memberIds: [] },
    });
    expect(result).toEqual(refused(t.changed));
    expect(await audits(groupId)).toEqual(before);
    expect(await members(groupId)).toHaveLength(2);
  });

  it("refuses a change of kind once the group has people", async () => {
    const result = await groups.updateGroupAction({
      groupId,
      updatedAt: await seen(groupId),
      name: "Comité de RH",
      description: "",
      membership: { kind: "dynamic", criteria: { ...NO_CRITERIA, departmentIds: [deptA] } },
    });
    expect(result).toEqual(refused(r["rbp.group_kind_fixed"]));
  });

  it("refuses a person of another tenant whole: no group, no audit", async () => {
    const result = await groups.createGroupAction({
      name: "Con ajeno",
      description: "",
      membership: { kind: "static", memberIds: [a.employee.userId, b.employee.userId] },
    });
    expect(result).toEqual(refused(t.unavailable));
    expect(await groupsNamed(a.id, "Con ajeno")).toBe(0);
  });

  it("refuses a name a live group already has", async () => {
    const result = await groups.createGroupAction({ name: "Comité de RH", description: "", membership: { kind: "static", memberIds: [] } });
    expect(result).toEqual(refused(t.nameTaken));
  });

  it("copies a static group with its people and no grants", async () => {
    const result = await groups.copyGroupAction({ groupId, name: "Copia del comité" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect((await members(result.data.groupId)).map((m) => m.user_id)).toEqual(sorted([a.manager.userId, extras[0].userId]));
    const { rows } = await db.query("SELECT id FROM public.role_grants WHERE granted_group_id = $1", [result.data.groupId]);
    expect(rows).toEqual([]);
    expect((await audits(result.data.groupId))[0].diff).toMatchObject({ copied_from: groupId });
  });

  it("refuses to deactivate a group a grant uses (safeguard 7), then deactivates it once unused", async () => {
    const [{ id: grantId }] = (
      await db.query(
        "INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'self') RETURNING id",
        [a.id, a.employeeRoleId, groupId],
      )
    ).rows;
    const inUse = await groups.deactivateGroupAction({ groupId, updatedAt: await seen(groupId) });
    expect(inUse).toEqual(refused(r["rbp.in_use.grant"]));
    await db.query("UPDATE public.role_grants SET deleted_at = now() WHERE id = $1", [grantId]);
    const done = await groups.deactivateGroupAction({ groupId, updatedAt: await seen(groupId) });
    expect(done.success).toBe(true);
    expect((await audits(groupId)).at(-1)).toMatchObject({ action: "GROUP_DELETED", diff: { name: "Comité de RH", kind: "static" } });
    if (done.success) expect(done.data.view?.groups.some((g) => g.id === groupId)).toBe(false);
  });
});

describe("Gestionar grupos: dynamic groups (D63 PR 2b)", () => {
  let groupId: string;

  it("refuses a dynamic group without criteria before writing", async () => {
    signIn(a, a.admin);
    const result = await groups.createGroupAction({ name: "Vacío", description: "", membership: { kind: "dynamic", criteria: NO_CRITERIA } });
    expect(result).toEqual({ success: false, error: t.noCriteria });
  });

  it("creates a dynamic group whose members the refresh writes at COMMIT", async () => {
    const data = await create({ name: "Depto A", membership: { kind: "dynamic", criteria: { ...NO_CRITERIA, departmentIds: [deptA] } } });
    groupId = data.groupId;
    const expected = sorted([a.manager.userId, ...extras.map((x) => x.userId)]);
    expect(await members(groupId)).toEqual(expected.map((user_id) => ({ user_id, source: "criteria" })));
    const actions = (await audits(groupId)).map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(["GROUP_CREATED", "GROUP_CRITERIA_UPDATED", "GROUP_MEMBERS_REFRESHED"]));
    expect(actions).not.toContain("GROUP_MEMBER_ADDED");
    const saved = data.view?.groups.find((g) => g.id === groupId);
    expect(saved).toMatchObject({ kind: "dynamic", memberCount: 6, members: [] });
    expect(saved?.criteria.departmentIds).toEqual([deptA]);
  });

  it("ANDs the criteria: Depto A and «Tiene reportes directos» leaves only the manager", async () => {
    const result = await groups.updateGroupAction({
      groupId,
      updatedAt: await seen(groupId),
      name: "Depto A",
      description: "",
      membership: { kind: "dynamic", criteria: { ...NO_CRITERIA, departmentIds: [deptA], hasDirectReports: true } },
    });
    expect(result.success).toBe(true);
    expect((await members(groupId)).map((m) => m.user_id)).toEqual([a.manager.userId]);
    const criteria = (await audits(groupId)).filter((x) => x.action === "GROUP_CRITERIA_UPDATED").at(-1);
    expect(criteria?.diff).toEqual({ added: ["has_direct_reports:true"], removed: [] });
  });

  it("ORs within a criterion: Depto A or Depto B takes both departments' people", async () => {
    const result = await groups.updateGroupAction({
      groupId,
      updatedAt: await seen(groupId),
      name: "Depto A",
      description: "",
      membership: { kind: "dynamic", criteria: { ...NO_CRITERIA, departmentIds: [deptA, deptB] } },
    });
    expect(result.success).toBe(true);
    expect((await members(groupId)).map((m) => m.user_id)).toEqual(
      sorted([a.manager.userId, a.employee.userId, ...extras.map((x) => x.userId)]),
    );
  });

  it("copies a dynamic group with its criteria, and the copy gets its members from the refresh", async () => {
    const result = await groups.copyGroupAction({ groupId, name: "Copia de deptos" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(await members(result.data.groupId)).toEqual(await members(groupId));
  });

  it("previews only a count: 5 or more as a number, under 5 as null", async () => {
    expect(await groups.previewGroupAction({ criteria: { ...NO_CRITERIA, departmentIds: [deptA] } })).toEqual({ success: true, data: { count: 6 } });
    expect(await groups.previewGroupAction({ criteria: { ...NO_CRITERIA, departmentIds: [deptB] } })).toEqual({
      success: true,
      data: { count: null },
    });
  });
});

describe("Gestionar grupos: who may (D63 PR 2b)", () => {
  it("never edits, copies or deactivates «Todos los empleados»", async () => {
    signIn(a, a.admin);
    const updatedAt = await seen(systemGroupId);
    const update = await groups.updateGroupAction({
      groupId: systemGroupId,
      updatedAt,
      name: "Otro nombre",
      description: "",
      membership: { kind: "dynamic", criteria: { ...NO_CRITERIA, departmentIds: [deptA] } },
    });
    expect(update).toEqual(refused(t.systemGroup));
    expect(await groups.copyGroupAction({ groupId: systemGroupId, name: "Copia" })).toEqual(refused(t.systemGroup));
    expect(await groups.deactivateGroupAction({ groupId: systemGroupId, updatedAt })).toEqual(refused(t.systemGroup));
  });

  it("refuses AAL1 and a person without admin.manage_permission_groups (edit), preview included", async () => {
    signIn(a, a.admin, "aal1");
    expect(await groups.createGroupAction({ name: "X", description: "", membership: { kind: "static", memberIds: [] } })).toEqual({
      success: false,
      error: t.needsMfa,
    });
    signIn(a, a.employee);
    expect(await groups.createGroupAction({ name: "X", description: "", membership: { kind: "static", memberIds: [] } })).toEqual({
      success: false,
      error: t.noPermission,
    });
    expect(await groups.previewGroupAction({ criteria: { ...NO_CRITERIA, departmentIds: [deptA] } })).toEqual({
      success: false,
      error: t.noPermission,
    });
    expect(await groupsNamed(a.id, "X")).toBe(0);
  });

  it("does not find another tenant's group", async () => {
    signIn(b, b.admin);
    const { rows } = await db.query("SELECT id FROM public.permission_groups WHERE tenant_id = $1 AND name = 'Copia del comité'", [a.id]);
    const result = await groups.copyGroupAction({ groupId: rows[0].id, name: "Robado" });
    expect(result).toEqual(refused(t.notFound));
    expect(await groupsNamed(b.id, "Robado")).toBe(0);
  });
});

describe("Ver permisos de usuario (D63 PR 2b)", () => {
  it("lists what the person holds, with role, group and population, and audits the query", async () => {
    signIn(a, a.admin);
    const result = await userPermissions.viewUserPermissionsAction({ userId: a.employee.userId });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toContainEqual(
      expect.objectContaining({
        permissionKey: "ec.view_own_profile",
        action: "view",
        roleId: a.employeeRoleId,
        groupId: a.employeeGroupId,
        population: "self",
        moduleActive: true,
      }),
    );
    const { rows } = await db.query(
      `SELECT diff, host(ip) AS ip FROM public.audit_logs
       WHERE tenant_id = $1 AND action = 'USER_PERMISSIONS_VIEWED' AND entity = 'user' AND entity_id = $2`,
      [a.id, a.employee.userId],
    );
    expect(rows).toEqual([{ diff: { permissions: result.data.length }, ip: "203.0.113.31" }]);
  });

  it("answers another tenant's person with the one text, and audits nothing", async () => {
    const result = await userPermissions.viewUserPermissionsAction({ userId: b.employee.userId });
    expect(result).toEqual(refused(messages.userPermissions.errors.loadError));
    const { rows } = await db.query("SELECT id FROM public.audit_logs WHERE action = 'USER_PERMISSIONS_VIEWED' AND entity_id = $1", [
      b.employee.userId,
    ]);
    expect(rows).toEqual([]);
  });

  it("refuses AAL1, a person without admin.view_user_permissions and a malformed id", async () => {
    signIn(a, a.admin, "aal1");
    expect(await userPermissions.viewUserPermissionsAction({ userId: a.employee.userId })).toEqual({
      success: false,
      error: messages.userPermissions.errors.needsMfa,
    });
    signIn(a, a.employee);
    expect(await userPermissions.viewUserPermissionsAction({ userId: a.manager.userId })).toEqual({
      success: false,
      error: messages.userPermissions.errors.noPermission,
    });
    expect(await userPermissions.viewUserPermissionsAction({ userId: "nope" })).toEqual({
      success: false,
      error: messages.userPermissions.errors.invalidInput,
    });
  });
});
