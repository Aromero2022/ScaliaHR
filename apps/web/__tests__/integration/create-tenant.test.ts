import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld } from "./helpers/world";

const env = integrationEnv();

// D28: createTenant spends a tenant_create token through prisma_app, the role the server uses.
const prismaAppUrl = process.env.PRISMA_APP_TEST_DB_URL;
if (!prismaAppUrl) throw new Error("PRISMA_APP_TEST_DB_URL is not set: source scripts/supabase-test-env.sh");
process.env.DATABASE_URL = prismaAppUrl;
process.env.ADMIN_DATABASE_URL = env.dbUrl;

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  unstable_cache: (fn: () => unknown) => fn,
}));

const mockGetUser = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createClient: vi.fn().mockResolvedValue({
    auth: {
      getUser: () => mockGetUser(),
      refreshSession: vi.fn().mockResolvedValue({}),
    },
  }),
}));

const { createTenant } = await import("@/lib/admin/create-tenant");
const { adminPrisma } = await import("@/lib/db/admin-client");
const { prisma } = await import("@/lib/db/tenant-client");
const { getTenantTimeZone } = await import("@/lib/tenant/get-tenant-time-zone");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let authUser: { authId: string; email: string };
let createdTenantId: string | null = null;

let existingAuthUser: { authId: string; email: string };
let existingTenantId: string;

beforeAll(async () => {
  authUser = await world.createAuthUser();
  // D57: an email in another case and with spaces must still be stored in one form.
  mockGetUser.mockResolvedValue({
    data: { user: { id: authUser.authId, email: ` ${authUser.email.toUpperCase()} ` } },
    error: null,
  });

  existingAuthUser = await world.createAuthUser();
  existingTenantId = randomUUID();
  await db.query(
    `INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Existing Co', $2)`,
    [existingTenantId, `existing-${existingTenantId.slice(0, 8)}`],
  );
  await db.query(
    `INSERT INTO public.users (auth_uid, tenant_id, email, first_name, last_name, status)
     VALUES ($1::uuid, $2, $3, 'Existing', 'User', 'ACTIVE')`,
    [existingAuthUser.authId, existingTenantId, existingAuthUser.email],
  );
}, 15_000);

afterAll(async () => {
  try {
    if (createdTenantId) {
      const tables = [
        "role_permissions", "role_grants", "group_members",
        "permission_roles", "permission_groups",
        "user_tenant_memberships",
      ];
      for (const t of tables) {
        await db.query(`DELETE FROM public."${t}" WHERE tenant_id = $1`, [createdTenantId]);
      }
      await db.query(`DELETE FROM public.user_settings WHERE active_tenant_id = $1`, [createdTenantId]);
      await db.query("DELETE FROM public.users WHERE auth_uid = $1::uuid", [authUser.authId]);
      await db.query("DELETE FROM public.tenants WHERE id = $1", [createdTenantId]);
    }
    await db.query("DELETE FROM public.users WHERE auth_uid = $1::uuid", [existingAuthUser.authId]);
    await db.query("DELETE FROM public.tenants WHERE id = $1", [existingTenantId]);
    await world.cleanup();
  } finally {
    await db.end();
    await adminPrisma.$disconnect();
    await prisma.$disconnect();
  }
}, 15_000);

describe("createTenant() produces same structure as seed.sql demo tenant", () => {
  it("creates all 4 roles, 3 groups, and full permission set", async () => {
    const result = await createTenant({
      name: "CT Integration Test",
      slug: `ct-it-${Date.now()}`,
      rfc: "",
      modules: {
        employee_central: true,
        recruiting: false,
        performance: true,
        lms: true,
      },
    });

    expect(result).toHaveProperty("success", true);
    expect(result).toHaveProperty("tenantId");
    createdTenantId = (result as { tenantId: string }).tenantId;

    const { rows: roles } = await db.query<{ name: string; is_admin_role: boolean }>(
      `SELECT name, is_admin_role FROM public.permission_roles WHERE tenant_id = $1 ORDER BY name`,
      [createdTenantId],
    );
    expect(roles.map((r) => r.name).sort()).toEqual([
      "Employee (Self-Service)", "HR Administrator", "Manager", "Owner",
    ]);
    expect(roles.filter((r) => r.is_admin_role).map((r) => r.name).sort()).toEqual([
      "HR Administrator", "Owner",
    ]);

    const { rows: groups } = await db.query<{ name: string }>(
      `SELECT name FROM public.permission_groups WHERE tenant_id = $1 ORDER BY name`,
      [createdTenantId],
    );
    expect(groups.map((g) => g.name).sort()).toEqual([
      "All Administrators", "All Employees", "All Managers",
    ]);

    const { rows: grants } = await db.query<{
      role_name: string; group_name: string; target_population: string;
    }>(
      `SELECT pr.name AS role_name, pg.name AS group_name, rg.target_population
       FROM public.role_grants rg
       JOIN public.permission_roles pr ON pr.id = rg.role_id
       JOIN public.permission_groups pg ON pg.id = rg.granted_group_id
       WHERE rg.tenant_id = $1
       ORDER BY pr.name, pg.name`,
      [createdTenantId],
    );
    expect(grants).toEqual(
      expect.arrayContaining([
        { role_name: "Owner", group_name: "All Administrators", target_population: "all" },
        { role_name: "HR Administrator", group_name: "All Administrators", target_population: "all" },
        { role_name: "Employee (Self-Service)", group_name: "All Employees", target_population: "self" },
        { role_name: "Manager", group_name: "All Managers", target_population: "direct_reports" },
      ]),
    );
    expect(grants).toHaveLength(4);
  }, 30_000);

  it("D64: licenses EC and the chosen modules in tenant_modules, on, with LICENSE_CHANGED by the platform", async () => {
    expect(createdTenantId).not.toBeNull();
    const { rows: modules } = await db.query<{ module: string; licensed: boolean; enabled: boolean; updated_by: string | null }>(
      "SELECT module::text, licensed, enabled, updated_by FROM public.tenant_modules WHERE tenant_id = $1 ORDER BY module",
      [createdTenantId],
    );
    expect(modules).toEqual(
      ["ec", "lms", "pmgm"].map((module) => ({ module, licensed: true, enabled: true, updated_by: null })),
    );
    const { rows: flags } = await db.query("SELECT is_ec_active, is_pmgm_active, is_lms_active, is_rcm_active FROM public.tenants WHERE id = $1", [
      createdTenantId,
    ]);
    expect(flags).toEqual([{ is_ec_active: true, is_pmgm_active: true, is_lms_active: true, is_rcm_active: false }]);

    const { rows: audit } = await db.query<{ entity_id: string; actor_kind: string; user_id: string | null; diff: Record<string, unknown> }>(
      "SELECT entity_id, actor_kind, user_id, diff FROM public.audit_logs WHERE tenant_id = $1 AND action = 'LICENSE_CHANGED' ORDER BY entity_id",
      [createdTenantId],
    );
    expect(audit).toEqual(
      ["ec", "lms", "pmgm"].map((module) => ({
        entity_id: module,
        actor_kind: "platform",
        user_id: null,
        diff: { module, before: { licensed: false }, after: { licensed: true, enabled: true }, cause: "tenant_created" },
      })),
    );

    const { rows: key } = await db.query<{ name: string }>(
      `SELECT pr.name FROM public.role_permissions rp JOIN public.permission_roles pr ON pr.id = rp.role_id
       WHERE rp.tenant_id = $1 AND rp.permission_key = 'admin.manage_modules' AND rp.action = 'edit' AND rp.deleted_at IS NULL
       ORDER BY pr.name`,
      [createdTenantId],
    );
    expect(key.map((r) => r.name)).toEqual(["HR Administrator", "Owner"]);
  });

  it("D57: stores the owner's email trimmed and in lower case, equal to auth.users", async () => {
    const { rows } = await db.query(
      `SELECT u.email, au.email AS auth_email
       FROM public.users u JOIN auth.users au ON au.id = u.auth_uid
       WHERE u.tenant_id = $1 AND u.auth_uid = $2::uuid`,
      [createdTenantId, authUser.authId],
    );
    expect(rows).toEqual([{ email: authUser.email, auth_email: authUser.email }]);
  });

  it("D42: writes platform.timezone and platform.locale, so the zone needs no fallback", async () => {
    if (!createdTenantId) throw new Error("createTenant did not produce a tenant");

    const { rows } = await db.query<{ key: string; value_json: unknown }>(
      `SELECT key, value_json FROM public.system_configurations WHERE tenant_id = $1 AND key LIKE 'platform.%' ORDER BY key`,
      [createdTenantId],
    );
    expect(rows).toEqual([
      { key: "platform.locale", value_json: "es" },
      { key: "platform.timezone", value_json: "America/Mexico_City" },
    ]);
    expect(await getTenantTimeZone(createdTenantId)).toEqual({ timeZone: "America/Mexico_City", isFallback: false });
  });

  it("D68 (PR 6b-1): writes the login policy row with the defaults, so the hook does not fail closed", async () => {
    if (!createdTenantId) throw new Error("createTenant did not produce a tenant");
    const { rows } = await db.query(
      `SELECT password_min_length, password_require_symbol, password_max_age_days, policy_started_at,
              mfa_required_for, login_identifier, lockout_threshold, lockout_steps_minutes, self_service_reset_enabled, updated_by
         FROM public.tenant_login_policies WHERE tenant_id = $1`,
      [createdTenantId],
    );
    expect(rows).toEqual([
      {
        password_min_length: 8,
        password_require_symbol: false,
        password_max_age_days: null,
        policy_started_at: null,
        mfa_required_for: "admins",
        login_identifier: "email",
        lockout_threshold: 5,
        lockout_steps_minutes: [1, 5, 15],
        self_service_reset_enabled: true,
        updated_by: null,
      },
    ]);
  });

  it("D65 (PR 4b): seeds the system picklists, es-MX labels, MXN and USD the only active currencies; seeding again changes nothing", async () => {
    const snapshot = async () =>
      (
        await db.query<{ picklist: string; code: string; status: string; locked: boolean; label: string }>(
          `SELECT p.code AS picklist, v.external_code AS code, v.status, v.is_locked AS locked, l.label
             FROM public.picklists p
             JOIN public.picklist_values v ON v.tenant_id = p.tenant_id AND v.picklist_id = p.id
             JOIN public.picklist_value_labels l ON l.tenant_id = v.tenant_id AND l.value_id = v.id AND l.locale = 'es-MX'
            WHERE p.tenant_id = $1
            ORDER BY 1, 2`,
          [createdTenantId],
        )
      ).rows;
    const seeded = await snapshot();
    const { rows: expected } = await db.query<{ picklist: string; code: string; status: string; locked: boolean; label: string }>(
      `SELECT picklist_code AS picklist, external_code AS code, CASE WHEN active THEN 'active' ELSE 'inactive' END AS status,
              locked, label
         FROM public.picklists_system_values() ORDER BY 1, 2`,
    );
    expect(seeded).toEqual(expected);
    const { rows: lists } = await db.query<{ code: string; is_system: boolean; status: string }>(
      `SELECT code, is_system, status FROM public.picklists WHERE tenant_id = $1 ORDER BY code`,
      [createdTenantId],
    );
    expect(lists).toEqual(
      // D66 (PR 5c): ec_event replaces event_reason among the system lists; a new tenant gets its reasons as records.
      ["country", "currency", "ec_event", "gender", "marital_status", "nationality_legacy", "pay_group", "skill_category"].map(
        (code) => ({ code, is_system: true, status: "active" }),
      ),
    );
    const { rows: reasons } = await db.query<{ code: string; event: string; status: string }>(
      "SELECT code, event, status FROM public.event_reasons WHERE tenant_id = $1 ORDER BY code",
      [createdTenantId],
    );
    expect(reasons).toEqual(
      [
        ["ANNUAL_REVIEW", "PAY_CHANGE"], ["DATA_CHANGE", "DATA_CHANGE"], ["HIRE", "HIRE"], ["PAY_CHANGE", "PAY_CHANGE"],
        ["PROMOTION", "PROMOTION"], ["REHIRE", "REHIRE"], ["TRANSFER", "TRANSFER"],
      ].map(([code, event]) => ({ code, event, status: "active" })),
    );
    expect(seeded.filter((v) => v.picklist === "currency" && v.status === "active").map((v) => v.code)).toEqual(["MXN", "USD"]);
    expect(seeded.filter((v) => v.picklist === "country")).toHaveLength(249);
    expect(seeded.find((v) => v.picklist === "country" && v.code === "MX")?.label).toBe("México");
    expect(seeded.filter((v) => v.picklist === "skill_category").map((v) => [v.code, v.locked])).toEqual([
      ["language", true], ["soft", true], ["technical", true],
    ]);
    // D66 (PR 5c): the reasons are records now (above); the system list is ec_event, closed, its eight values locked.
    expect(seeded.filter((v) => v.picklist === "event_reason")).toEqual([]);
    expect(seeded.filter((v) => v.picklist === "ec_event").map((v) => [v.code, v.locked, v.status])).toEqual(
      ["DATA_CHANGE", "HIRE", "JOB_CHANGE", "PAY_CHANGE", "PROMOTION", "REHIRE", "TERMINATION", "TRANSFER"].map((code) => [code, true, "active"]),
    );

    await db.query(`SELECT public.picklists_seed_system($1)`, [createdTenantId]);
    expect(await snapshot()).toEqual(seeded);
  });

  it("Owner + HR Admin share same admin permissions as seed.sql", async () => {
    if (!createdTenantId) throw new Error("createTenant did not produce a tenant");

    const { rows: ownerPerms } = await db.query<{ permission_key: string; action: string }>(
      `SELECT rp.permission_key, rp.action
       FROM public.role_permissions rp
       JOIN public.permission_roles pr ON pr.id = rp.role_id
       WHERE rp.tenant_id = $1 AND pr.name = 'Owner'
       ORDER BY rp.permission_key, rp.action`,
      [createdTenantId],
    );

    const { rows: hrPerms } = await db.query<{ permission_key: string; action: string }>(
      `SELECT rp.permission_key, rp.action
       FROM public.role_permissions rp
       JOIN public.permission_roles pr ON pr.id = rp.role_id
       WHERE rp.tenant_id = $1 AND pr.name = 'HR Administrator'
       ORDER BY rp.permission_key, rp.action`,
      [createdTenantId],
    );

    const ownerKeys = new Set(ownerPerms.map((p) => `${p.permission_key}:${p.action}`));
    const hrKeys = new Set(hrPerms.map((p) => `${p.permission_key}:${p.action}`));

    expect(ownerKeys.has("admin.manage_tenant:edit")).toBe(true);
    expect(ownerKeys.has("admin.manage_billing:edit")).toBe(true);
    expect(hrKeys.has("admin.manage_tenant:edit")).toBe(false);
    expect(hrKeys.has("admin.manage_billing:edit")).toBe(false);

    for (const shared of [
      "admin_center.access:view", "arco.manage:view",
      "ec.manage_employees:view", "ec.manage_employees:edit",
      // D66 (PR 5f): admin.manage_config keeps rate limits and system configuration; workflows and notices have their own keys.
      "admin.manage_config:edit", "admin.manage_workflows:edit", "admin.manage_notifications:edit",
      // D68 (PR 6a): «Configuración de la empresa».
      "admin.manage_company_settings:edit",
    ]) {
      expect(ownerKeys.has(shared)).toBe(true);
      expect(hrKeys.has(shared)).toBe(true);
    }
  });

  it("Employee (Self-Service) has correct permissions", async () => {
    if (!createdTenantId) throw new Error("createTenant did not produce a tenant");

    const { rows } = await db.query<{ permission_key: string; action: string }>(
      `SELECT rp.permission_key, rp.action
       FROM public.role_permissions rp
       JOIN public.permission_roles pr ON pr.id = rp.role_id
       WHERE rp.tenant_id = $1 AND pr.name = 'Employee (Self-Service)'
       ORDER BY rp.permission_key, rp.action`,
      [createdTenantId],
    );
    const keys = new Set(rows.map((r) => `${r.permission_key}:${r.action}`));

    for (const expected of [
      "ec.view_own_profile:view", "ec.view_org_chart:view",
      "pmgm.view_own_goals:view", "pmgm.view_own_goals:edit",
      "pmgm.give_feedback:edit", "lms.access:view",
      "tih.ontology:view", "tih.employee_skills:view", "tih.employee_skills:edit",
    ]) {
      expect(keys.has(expected), `missing ${expected}`).toBe(true);
    }
    expect(keys.has("admin_center.access:view")).toBe(false);
  });

  it("Manager has correct permissions (including tih.manager_assessment:edit)", async () => {
    if (!createdTenantId) throw new Error("createTenant did not produce a tenant");

    const { rows } = await db.query<{ permission_key: string; action: string }>(
      `SELECT rp.permission_key, rp.action
       FROM public.role_permissions rp
       JOIN public.permission_roles pr ON pr.id = rp.role_id
       WHERE rp.tenant_id = $1 AND pr.name = 'Manager'
       ORDER BY rp.permission_key, rp.action`,
      [createdTenantId],
    );
    const keys = new Set(rows.map((r) => `${r.permission_key}:${r.action}`));

    for (const expected of [
      "ec.view_team_profiles:view", "pmgm.manage_team_goals:edit",
      "tih.manager_assessment:edit",
    ]) {
      expect(keys.has(expected), `missing ${expected}`).toBe(true);
    }
    expect(keys.has("ec.manage_employees:edit")).toBe(false);
  });

  it("owner is in All Administrators AND All Employees groups", async () => {
    if (!createdTenantId) throw new Error("createTenant did not produce a tenant");

    const { rows: userRows } = await db.query<{ id: string }>(
      "SELECT id FROM public.users WHERE auth_uid = $1::uuid",
      [authUser.authId],
    );
    const userId = userRows[0].id;

    const { rows: memberships } = await db.query<{ group_name: string }>(
      `SELECT pg.name AS group_name
       FROM public.group_members gm
       JOIN public.permission_groups pg ON pg.id = gm.group_id
       WHERE gm.tenant_id = $1 AND gm.user_id = $2::uuid
       ORDER BY pg.name`,
      [createdTenantId, userId],
    );
    expect(memberships.map((m) => m.group_name).sort()).toEqual([
      "All Administrators", "All Employees",
    ]);
  });

  it("permission set matches seed.sql demo tenant exactly", async () => {
    if (!createdTenantId) throw new Error("createTenant did not produce a tenant");
    const demoTid = "a0000000-0000-0000-0000-000000000001";

    const permQuery = `
      SELECT pr.name AS role_name, rp.permission_key, rp.action::text
      FROM public.role_permissions rp
      JOIN public.permission_roles pr ON pr.id = rp.role_id
      WHERE rp.tenant_id = $1
      ORDER BY pr.name, rp.permission_key, rp.action
    `;

    const grantQuery = `
      SELECT pr.name AS role_name, pg.name AS group_name, rg.target_population::text
      FROM public.role_grants rg
      JOIN public.permission_roles pr ON pr.id = rg.role_id
      JOIN public.permission_groups pg ON pg.id = rg.granted_group_id
      WHERE rg.tenant_id = $1
      ORDER BY pr.name, pg.name
    `;

    const [ctPerms, seedPerms] = await Promise.all([
      db.query<{ role_name: string; permission_key: string; action: string }>(permQuery, [createdTenantId]),
      db.query<{ role_name: string; permission_key: string; action: string }>(permQuery, [demoTid]),
    ]);

    const toSet = (rows: { role_name: string; permission_key: string; action: string }[]) =>
      rows.map((r) => `${r.role_name}|${r.permission_key}|${r.action}`).sort();

    expect(toSet(ctPerms.rows)).toEqual(toSet(seedPerms.rows));

    const [ctGrants, seedGrants] = await Promise.all([
      db.query<{ role_name: string; group_name: string; target_population: string }>(grantQuery, [createdTenantId]),
      db.query<{ role_name: string; group_name: string; target_population: string }>(grantQuery, [demoTid]),
    ]);

    const grantSet = (rows: { role_name: string; group_name: string; target_population: string }[]) =>
      rows.map((r) => `${r.role_name}|${r.group_name}|${r.target_population}`).sort();

    expect(grantSet(ctGrants.rows)).toEqual(grantSet(seedGrants.rows));
  });

  it("rejects if auth user already belongs to another tenant", async () => {
    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: existingAuthUser.authId, email: existingAuthUser.email } },
      error: null,
    });

    const result = await createTenant({
      name: "Should Fail",
      slug: `ct-fail-${Date.now()}`,
      rfc: "",
      modules: {
        employee_central: true,
        recruiting: false,
        performance: true,
        lms: true,
      },
    });

    expect(result).toHaveProperty("error", "El usuario ya pertenece a otra empresa");
    expect(result).not.toHaveProperty("success");
  });

  it("refuses the fourth attempt of an account within the hour (D28)", async () => {
    const someone = await world.createAuthUser();
    const asSomeone = { data: { user: { id: someone.authId, email: someone.email } }, error: null };
    const invalid = { name: "x", slug: "x", rfc: "", modules: { employee_central: true as const, recruiting: false, performance: false, lms: false } };
    for (let i = 0; i < 3; i++) {
      mockGetUser.mockResolvedValueOnce(asSomeone);
      const result = await createTenant(invalid);
      expect(result.error).toBe("El nombre debe tener al menos 2 caracteres");
    }
    mockGetUser.mockResolvedValueOnce(asSomeone);
    await expect(createTenant(invalid)).resolves.toEqual({ error: "Demasiados intentos. Intenta de nuevo en 60 minutos." });
  });
});
