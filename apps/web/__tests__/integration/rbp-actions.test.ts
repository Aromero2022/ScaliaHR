import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D63 (Phase 11, PR 2a): the Server Actions of «Gestionar roles» against the
 * local database. The real actions run with each person's own session
 * (claims, Supabase client and prisma_app with the claims): each write and
 * its audit entries commit together (entity_id and a diff of ids), a write a
 * safeguard refuses rolls back with its audit rows and reaches the person as
 * the safeguard's Spanish text with the request id, a copy is refused whole,
 * and AAL1, a person without admin.manage_roles (edit) and another tenant's
 * rows are refused before anything is written.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-rbp-actions" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-roles", "x-forwarded-for": "203.0.113.30" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const actions = await import("@/app/(protected)/admin-center/manage-roles/actions");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.roles.errors;
const r = messages.rbp.errors;
/** A refusal's text carries the request id (D27). */
const refused = (text: string) => ({ success: false, error: `${text} Código: req-rbp-actions` });

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** Manages roles in tenant a with a narrow set of permissions (safeguard 1's writer). */
let editor: TestUser;
let systemGroupId: string;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

/** A role's updated_at as the page gets it: the version the editor saw. */
async function seen(roleId: string): Promise<string> {
  const { rows } = await db.query<{ u: string }>("SELECT to_jsonb(updated_at) #>> '{}' AS u FROM public.permission_roles WHERE id = $1", [roleId]);
  return rows[0].u;
}

/** A role's audit entries: by transaction, and inside one (they share created_at) by action. */
async function auditRows(roleId: string) {
  const { rows } = await db.query(
    `SELECT action, user_id, host(ip) AS ip, user_agent, diff FROM public.audit_logs
     WHERE entity = 'permission_role' AND entity_id = $1 ORDER BY created_at, action`,
    [roleId],
  );
  return rows;
}

async function livePermissions(roleId: string): Promise<string[]> {
  const { rows } = await db.query<{ pair: string }>(
    `SELECT permission_key || ':' || action AS pair FROM public.role_permissions
     WHERE role_id = $1 AND deleted_at IS NULL ORDER BY 1`,
    [roleId],
  );
  return rows.map((row) => row.pair);
}

async function liveGrants(roleId: string) {
  const { rows } = await db.query<{ id: string; group_id: string; population: string }>(
    `SELECT id, granted_group_id AS group_id, target_population::text AS population FROM public.role_grants
     WHERE role_id = $1 AND deleted_at IS NULL ORDER BY created_at, id`,
    [roleId],
  );
  return rows;
}

/** Roles of the tenant by name, live or not, and the audit entries that name them. */
async function traces(tenantId: string, name: string) {
  const { rows: roles } = await db.query("SELECT id FROM public.permission_roles WHERE tenant_id = $1 AND name = $2", [tenantId, name]);
  const { rows: audits } = await db.query(
    "SELECT id FROM public.audit_logs WHERE tenant_id = $1 AND entity = 'permission_role' AND diff->>'name' = $2",
    [tenantId, name],
  );
  return { roles: roles.length, audits: audits.length };
}

async function create(input: Record<string, unknown>) {
  const result = await actions.createRoleAction({ description: "", grants: [], ...input });
  if (!result.success) throw new Error(`${String(input.name)}: ${result.error}`);
  return result.data;
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  editor = await world.addMember(a.id, "employee");
  const editorRole = await world.createCustomRole(
    a.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_roles", "edit"],
      ["ec.view_own_profile", "view"],
    ],
    "all",
  );
  await world.grantRoleTo(a.id, editorRole, editor.userId);
  // «Todos los empleados» of tenant a: is_system is written by the platform only (20261207000800).
  systemGroupId = randomUUID();
  await db.query("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'Todos los empleados')", [systemGroupId, a.id]);
  await db.query("UPDATE public.permission_groups SET is_system = true WHERE id = $1", [systemGroupId]);
  for (const tenant of [a, b]) {
    // This suite writes more than the default 30 a minute (D28): the tenant's own limit.
    await db.query(
      `INSERT INTO public.tenant_rate_limits (tenant_id, action, max_tokens, window_seconds) VALUES ($1, 'write', 600, 60)
       ON CONFLICT (tenant_id, action) DO UPDATE SET max_tokens = 600`,
      [tenant.id],
    );
  }
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("Gestionar roles: each write and its audit entries (D63)", () => {
  let roleId: string;

  it("creates a role with its permissions and grants, and returns the roles as saved", async () => {
    signIn(a, a.admin);
    const result = await actions.createRoleAction({
      name: "Analistas",
      description: "Consulta de perfiles",
      permissions: [
        { key: "ec.view_own_profile", action: "view" },
        { key: "ec.view_compensation", action: "view" },
      ],
      grants: [{ groupId: a.employeeGroupId, population: "self" }],
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    roleId = result.data.roleId;

    expect(await livePermissions(roleId)).toEqual(["ec.view_compensation:view", "ec.view_own_profile:view"]);
    const grants = await liveGrants(roleId);
    expect(grants.map((g) => [g.group_id, g.population])).toEqual([[a.employeeGroupId, "self"]]);

    // The action returns the list as the database has it now (no revalidation of the mounted page).
    const saved = result.data.view?.roles.find((role) => role.id === roleId);
    expect(saved).toMatchObject({ name: "Analistas", description: "Consulta de perfiles", isAdminRole: false });
    expect(saved?.grants).toEqual([{ id: grants[0].id, groupId: a.employeeGroupId, population: "self" }]);
    expect(result.data.view?.writer.isTenantAdmin).toBe(true);

    const { rows: ids } = await db.query<{ id: string; pair: string }>(
      `SELECT id, permission_key || ':' || action AS pair FROM public.role_permissions WHERE role_id = $1
       ORDER BY array_position(ARRAY['ec.view_own_profile:view', 'ec.view_compensation:view'], permission_key || ':' || action)`,
      [roleId],
    );
    const context = { user_id: a.admin.userId, ip: "203.0.113.30", user_agent: "vitest-roles" };
    expect(await auditRows(roleId)).toEqual([
      {
        action: "GRANT_CREATED",
        ...context,
        diff: {
          grant_ids: [grants[0].id],
          grants: [{ id: grants[0].id, group_id: a.employeeGroupId, target_population: "self" }],
          granted_to_all_employees: false,
        },
      },
      { action: "PERMISSION_GRANTED", ...context, diff: { permission_ids: ids.map((row) => row.id), permissions: ids.map((row) => row.pair) } },
      { action: "ROLE_CREATED", ...context, diff: { name: "Analistas" } },
    ]);
  });

  it("edits name, permissions and grants in one transaction, soft-deleting what goes, with an entry per kind", async () => {
    signIn(a, a.admin);
    const [oldGrant] = await liveGrants(roleId);
    const { rows: before } = await db.query<{ id: string }>(
      "SELECT id FROM public.role_permissions WHERE role_id = $1 AND permission_key = 'ec.view_compensation'",
      [roleId],
    );
    const result = await actions.updateRoleAction({
      roleId,
      updatedAt: await seen(roleId),
      name: "Analistas de equipo",
      description: "Consulta de perfiles",
      permissions: [
        { key: "ec.view_own_profile", action: "view" },
        { key: "ec.manage_employees", action: "view" },
      ],
      keepGrantIds: [],
      grants: [{ groupId: a.managerGroupId, population: "direct_reports" }],
    });
    expect(result).toMatchObject({ success: true, data: { roleId } });

    expect(await livePermissions(roleId)).toEqual(["ec.manage_employees:view", "ec.view_own_profile:view"]);
    const grants = await liveGrants(roleId);
    expect(grants.map((g) => [g.group_id, g.population])).toEqual([[a.managerGroupId, "direct_reports"]]);
    // Soft delete only: the rows stay, marked by the database with who and when.
    const { rows: gone } = await db.query(
      `SELECT (SELECT deleted_by FROM public.role_grants WHERE id = $1) AS grant_by,
              (SELECT deleted_by FROM public.role_permissions WHERE id = $2) AS permission_by`,
      [oldGrant.id, before[0].id],
    );
    expect(gone[0]).toEqual({ grant_by: a.admin.userId, permission_by: a.admin.userId });

    const { rows: added } = await db.query<{ id: string }>(
      "SELECT id FROM public.role_permissions WHERE role_id = $1 AND permission_key = 'ec.manage_employees'",
      [roleId],
    );
    const entries = (await auditRows(roleId)).slice(3).map((row) => ({ action: row.action, diff: row.diff }));
    expect(entries).toEqual([
      {
        action: "GRANT_CREATED",
        diff: {
          grant_ids: [grants[0].id],
          grants: [{ id: grants[0].id, group_id: a.managerGroupId, target_population: "direct_reports" }],
          granted_to_all_employees: false,
        },
      },
      { action: "GRANT_REVOKED", diff: { grant_ids: [oldGrant.id] } },
      { action: "PERMISSION_GRANTED", diff: { permission_ids: [added[0].id], permissions: ["ec.manage_employees:view"] } },
      { action: "PERMISSION_REVOKED", diff: { permission_ids: [before[0].id], permissions: ["ec.view_compensation:view"] } },
      { action: "ROLE_UPDATED", diff: { name: { from: "Analistas", to: "Analistas de equipo" }, description_changed: false } },
    ]);
  });

  it("refuses an edit of a version that changed since it was read, writing nothing", async () => {
    signIn(a, a.admin);
    const stale = await seen(roleId);
    // Someone else's save in between: every write of the app moves updated_at (touchRole).
    await db.query("UPDATE public.permission_roles SET description = 'Otra', updated_at = now() WHERE id = $1", [roleId]);
    const count = (await auditRows(roleId)).length;
    const result = await actions.updateRoleAction({
      roleId,
      updatedAt: stale,
      name: "Analistas pisados",
      description: "",
      permissions: [],
      keepGrantIds: [],
      grants: [],
    });
    expect(result).toEqual(refused(t.changed));
    expect(await livePermissions(roleId)).toEqual(["ec.manage_employees:view", "ec.view_own_profile:view"]);
    expect((await auditRows(roleId)).length).toBe(count);
  });

  it("two edits of the same version at once: the tenant's lock lets one save and the other reads as changed", async () => {
    signIn(a, a.admin);
    const version = await seen(roleId);
    const { rows: grants } = await db.query<{ id: string }>(
      "SELECT id FROM public.role_grants WHERE role_id = $1 AND deleted_at IS NULL",
      [roleId],
    );
    const count = (await auditRows(roleId)).length;
    const edit = (description: string) =>
      actions.updateRoleAction({
        roleId,
        updatedAt: version,
        name: "Analistas de equipo",
        description,
        permissions: [
          { key: "ec.view_own_profile", action: "view" },
          { key: "ec.manage_employees", action: "view" },
        ],
        keepGrantIds: grants.map((row) => row.id),
        grants: [],
      });
    const results = await Promise.all([edit("Primera"), edit("Segunda")]);
    expect(results.filter((result) => result.success)).toHaveLength(1);
    expect(results.filter((result) => !result.success)).toEqual([refused(t.changed)]);
    const { rows } = await db.query<{ description: string }>("SELECT description FROM public.permission_roles WHERE id = $1", [roleId]);
    expect(["Primera", "Segunda"]).toContain(rows[0].description);
    // One save, one entry: the refused one wrote nothing.
    expect((await auditRows(roleId)).length).toBe(count + 1);
  });

  it("copies the live permissions of a role, without its grants, with copied_from in the entry", async () => {
    signIn(a, a.admin);
    const result = await actions.copyRoleAction({ roleId, name: "Analistas (copia)" });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const copy = result.data.roleId;
    expect(await livePermissions(copy)).toEqual(["ec.manage_employees:view", "ec.view_own_profile:view"]);
    expect(await liveGrants(copy)).toEqual([]);
    const { rows: ids } = await db.query<{ id: string; pair: string }>(
      "SELECT id, permission_key || ':' || action AS pair FROM public.role_permissions WHERE role_id = $1 ORDER BY permission_key, action",
      [copy],
    );
    expect((await auditRows(copy)).map((row) => ({ action: row.action, diff: row.diff }))).toEqual([
      {
        action: "ROLE_CREATED",
        diff: { name: "Analistas (copia)", copied_from: roleId, permission_ids: ids.map((row) => row.id), permissions: ids.map((row) => row.pair) },
      },
    ]);
  });

  it("refuses to deactivate a role with live grants (safeguard 7), and deactivates it once they are revoked", async () => {
    signIn(a, a.admin);
    expect(await actions.deactivateRoleAction({ roleId, updatedAt: await seen(roleId) })).toEqual(refused(r["rbp.in_use.grant"]));
    expect((await auditRows(roleId)).some((row) => row.action === "ROLE_DELETED")).toBe(false);

    const revoke = await actions.updateRoleAction({
      roleId,
      updatedAt: await seen(roleId),
      name: "Analistas de equipo",
      description: "Otra",
      permissions: [
        { key: "ec.view_own_profile", action: "view" },
        { key: "ec.manage_employees", action: "view" },
      ],
      keepGrantIds: [],
      grants: [],
    });
    expect(revoke.success).toBe(true);

    const result = await actions.deactivateRoleAction({ roleId, updatedAt: await seen(roleId) });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.view?.roles.some((role) => role.id === roleId)).toBe(false);
    const { rows } = await db.query("SELECT deleted_by FROM public.permission_roles WHERE id = $1", [roleId]);
    expect(rows[0].deleted_by).toBe(a.admin.userId);
    expect((await auditRows(roleId)).at(-1)).toMatchObject({ action: "ROLE_DELETED", diff: { name: "Analistas de equipo" } });
  });

  it("marks a grant to «Todos los empleados» in its entry", async () => {
    signIn(a, a.admin);
    const { roleId: id } = await create({
      name: "Perfil propio para todos",
      permissions: [{ key: "ec.view_own_profile", action: "view" }],
      grants: [{ groupId: systemGroupId, population: "self" }],
    });
    const entry = (await auditRows(id)).find((row) => row.action === "GRANT_CREATED");
    expect(entry?.diff.granted_to_all_employees).toBe(true);
  });
});

describe("Gestionar roles: what a safeguard refuses rolls back whole, audit included (D63)", () => {
  it("safeguard 1: a permission the writer does not hold, with the population asked", async () => {
    signIn(a, editor);
    const result = await actions.createRoleAction({
      name: "Compensación para todos",
      description: "",
      permissions: [{ key: "ec.view_compensation", action: "view" }],
      grants: [],
    });
    expect(result).toEqual(refused(r["rbp.not_held"]));
    expect(await traces(a.id, "Compensación para todos")).toEqual({ roles: 0, audits: 0 });
  });

  it("a copy hands out every permission of the source: refused whole when one is not held", async () => {
    signIn(a, editor);
    const result = await actions.copyRoleAction({ roleId: a.adminRoleId, name: "Copia del administrador" });
    expect(result).toEqual(refused(r["rbp.not_held"]));
    expect(await traces(a.id, "Copia del administrador")).toEqual({ roles: 0, audits: 0 });

    // What the editor holds, they copy.
    const own = await actions.copyRoleAction({ roleId: a.employeeRoleId, name: "Autoservicio (copia)" });
    expect(own.success).toBe(true);
  });

  it("safeguard 2: no administrator key to «Todos los empleados»", async () => {
    signIn(a, a.admin);
    const result = await actions.createRoleAction({
      name: "Bitácora para todos",
      description: "",
      permissions: [
        { key: "admin_center.access", action: "view" },
        { key: "admin.view_audit_logs", action: "view" },
      ],
      grants: [{ groupId: systemGroupId, population: "self" }],
    });
    expect(result).toEqual(refused(r["rbp.system_group"]));
    expect(await traces(a.id, "Bitácora para todos")).toEqual({ roles: 0, audits: 0 });
  });

  it("safeguard 3, raised at COMMIT: the tenant keeps an administrator", async () => {
    signIn(a, a.admin);
    const permissions = (await livePermissions(a.adminRoleId))
      .filter((pair) => pair !== "admin.manage_tenant:edit")
      .map((pair) => {
        const [key, action] = pair.split(":");
        return { key, action };
      });
    const grantIds = (await liveGrants(a.adminRoleId)).map((g) => g.id);
    const count = (await auditRows(a.adminRoleId)).length;
    const result = await actions.updateRoleAction({
      roleId: a.adminRoleId,
      updatedAt: await seen(a.adminRoleId),
      name: "Tenant Admin",
      description: "",
      permissions,
      keepGrantIds: grantIds,
      grants: [],
    });
    expect(result).toEqual(refused(r["rbp.last_admin"]));
    expect(await livePermissions(a.adminRoleId)).toContain("admin.manage_tenant:edit");
    expect((await auditRows(a.adminRoleId)).length).toBe(count);
  });

  it("safeguard 4, raised at COMMIT: a hub tool needs admin_center.access in the role", async () => {
    signIn(a, a.admin);
    const result = await actions.createRoleAction({
      name: "Solo bitácora",
      description: "",
      permissions: [{ key: "admin.view_audit_logs", action: "view" }],
      grants: [],
    });
    expect(result).toEqual(refused(r["rbp.hub_needs_access"]));
    expect(await traces(a.id, "Solo bitácora")).toEqual({ roles: 0, audits: 0 });
  });

  it("a name a live role already has", async () => {
    signIn(a, a.admin);
    await create({ name: "Duplicado", permissions: [] });
    expect(await actions.createRoleAction({ name: "Duplicado", description: "", permissions: [], grants: [] })).toEqual(refused(t.nameTaken));
    expect(await traces(a.id, "Duplicado")).toEqual({ roles: 1, audits: 1 });
    // A name that reads like a safeguard's code is still a taken name (the SQLSTATE is read first).
    await create({ name: "rbp.last_admin", permissions: [] });
    expect(await actions.createRoleAction({ name: "rbp.last_admin", description: "", permissions: [], grants: [] })).toEqual(
      refused(t.nameTaken),
    );
  });
});

describe("Gestionar roles: refused before anything is written (D63)", () => {
  const input = { name: "Nunca", description: "", permissions: [{ key: "ec.view_own_profile", action: "view" }], grants: [] };

  it("AAL1: MFA first", async () => {
    signIn(a, a.admin, "aal1");
    expect(await actions.createRoleAction(input)).toEqual({ success: false, error: t.needsMfa });
  });

  it("without admin.manage_roles (edit)", async () => {
    signIn(a, a.employee);
    expect(await actions.createRoleAction(input)).toEqual({ success: false, error: t.noPermission });
    signIn(a, a.manager);
    expect(await actions.copyRoleAction({ roleId: a.employeeRoleId, name: "Nunca" })).toEqual({ success: false, error: t.noPermission });
  });

  it("zod: a pair outside the catalog, is_admin_role and duplicates", async () => {
    signIn(a, a.admin);
    expect(await actions.createRoleAction({ ...input, permissions: [{ key: "ec.view_everything", action: "view" }] })).toEqual({
      success: false,
      error: t.unknownPermission,
    });
    expect(await actions.createRoleAction({ ...input, isAdminRole: true })).toEqual({ success: false, error: t.invalidInput });
    expect(
      await actions.createRoleAction({ ...input, permissions: [input.permissions[0], input.permissions[0]] }),
    ).toEqual({ success: false, error: t.duplicate });
    expect(await actions.createRoleAction({ ...input, grants: [{ groupId: a.employeeGroupId, population: "same_department" }] })).toEqual({
      success: false,
      error: t.invalidInput,
    });
    expect(await traces(a.id, "Nunca")).toEqual({ roles: 0, audits: 0 });
  });

  it("another tenant's role or group", async () => {
    signIn(a, a.admin);
    expect(await actions.copyRoleAction({ roleId: b.employeeRoleId, name: "Nunca" })).toEqual(refused(t.notFound));
    expect(await actions.deactivateRoleAction({ roleId: b.managerRoleId, updatedAt: await seen(b.managerRoleId) })).toEqual(
      refused(t.notFound),
    );
    const result = await actions.createRoleAction({ ...input, grants: [{ groupId: b.employeeGroupId, population: "self" }] });
    expect(result.success).toBe(false);
    expect(await traces(a.id, "Nunca")).toEqual({ roles: 0, audits: 0 });
    expect(await liveGrants(b.employeeRoleId)).toHaveLength(1);
  });
});
