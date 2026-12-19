import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";
import { forceEcFlag, modulesFromFlags, setModules } from "./helpers/modules";
import { messages } from "@/lib/i18n/es-MX";
import { PERMISSION_MODULE_MAP } from "@/lib/authz/can";
import { ADMIN_TOOLS, toolPermissions } from "@/lib/admin-center/tools";
import { RBP_CATALOG } from "@/lib/rbp/catalog";

/**
 * D63, Phase 11 PR 2a: the permission catalog, against the local database.
 * The rows are exactly D63's list (category and sensitive included) and the
 * app's copy in lib/rbp/catalog.ts; every
 * row has an es-MX label and every label a row; the module agrees with
 * PERMISSION_MODULE_MAP and rbp_module_active; the hub tools' permissions are
 * the rows that require the Admin Center; nobody but a migration writes it;
 * and role_permissions cannot name a pair it does not list.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await app.connect();
const world = new TestWorld(env, db);
let tenant: TestTenant;

beforeAll(async () => {
  tenant = await world.createTenant();
});

afterAll(async () => {
  await world.cleanup();
  await app.end();
  await db.end();
});

interface CatalogRow {
  key: string;
  action: "view" | "edit";
  module: string;
  category: "user" | "admin";
  requires_admin_center: boolean;
  sensitive: boolean;
  deprecated: boolean;
}

async function catalog(): Promise<CatalogRow[]> {
  const { rows } = await db.query<CatalogRow>("SELECT * FROM public.rbp_permission_catalog ORDER BY key, action");
  return rows;
}

const pair = (row: { key: string; action: string }) => `${row.key}:${row.action}`;

/** D63, «category and sensitive, per row of the catalog». */
const ADMIN = [
  "admin_center.access:view",
  "admin.manage_billing:edit",
  // D68 (PR 6a): «Configuración de la empresa» (the time zone and the language).
  "admin.manage_company_settings:edit",
  "admin.manage_company_settings:view",
  "admin.manage_config:edit",
  // D68 (PR 6b-3): «Contraseña e inicio de sesión» (the password rules and who must use MFA).
  "admin.manage_login_policy:edit",
  "admin.manage_login_policy:view",
  "admin.manage_modules:edit",
  "admin.manage_modules:view",
  // D66 (PR 5f): admin.manage_config split into the workflows' and the notifications' own keys.
  "admin.manage_notifications:edit",
  "admin.manage_notifications:view",
  // D66 (PR 5e): «Configurar objetos» and «Configurar Employee Central».
  "admin.manage_object_config:edit",
  "admin.manage_object_config:view",
  "admin.manage_picklists:edit",
  "admin.manage_picklists:view",
  "admin.manage_permission_groups:edit",
  "admin.manage_roles:edit",
  "admin.manage_tenant:edit",
  // D18 (PR 7c): «Tema», outside the Admin Center (answer 10 of PR 7).
  "admin.manage_theme:edit",
  "admin.manage_theme:view",
  // D68 (PR 6d-1): «Cuentas de usuario» (the locked accounts and their unlock), the one sensitive admin key.
  "admin.manage_user_accounts:edit",
  "admin.manage_user_accounts:view",
  "admin.manage_workflows:edit",
  "admin.manage_workflows:view",
  // D68 (PR 6e-1): the reset of another person's access (the temporary password), a second sensitive admin key.
  "admin.reset_user_access:edit",
  "admin.reset_user_access:view",
  "admin.view_audit_logs:view",
  "admin.view_user_permissions:view",
  "arco.manage:view",
  "ec.manage_compensation:edit",
  "ec.manage_employees:edit",
  "ec.manage_employees:view",
  // D66 (PR 5c): the event reasons' own key.
  "ec.manage_event_reasons:edit",
  "ec.manage_event_reasons:view",
  // D66 (PR 5d): the job structures' own key.
  "ec.manage_job_structure:edit",
  "ec.manage_job_structure:view",
  "ec.manage_org_structure:edit",
  "ec.manage_positions:edit",
  "pmgm.manage_goal_plans:edit",
  "sdm.manage_succession:edit",
  "tih.job_requirements:edit",
  "tih.ontology:edit",
];
const USER_SENSITIVE = [
  "ec.view_compensation:view",
  "ec.view_team_profiles:view",
  "pmgm.manage_team_goals:edit",
  "pmgm.view_team_feedback:view",
  "sdm.nominate_successors:edit",
  "tih.employee_skills:edit",
  "tih.manager_assessment:edit",
];
const USER = [
  "ec.view_org_chart:view",
  "ec.view_own_profile:view",
  "lms.access:view",
  "pmgm.give_feedback:edit",
  "pmgm.view_own_goals:edit",
  "pmgm.view_own_goals:view",
  "tih.employee_skills:view",
  "tih.job_requirements:view",
  "tih.ontology:view",
];
/**
 * The pairs a hub tool opens: its permission and, for a tool that takes the key's edit level too (D64), that level;
 * D66 (PR 5c): its alternative permissions as well («Gestionar datos» opens with ec.manage_event_reasons; PR 5d:
 * with ec.manage_job_structure too).
 */
const toolPairs = (permission: (typeof ADMIN_TOOLS)[number]["permission"]) =>
  toolPermissions(permission).flatMap((p) => (p.orEdit ? [pair(p), pair({ key: p.key, action: "edit" })] : [pair(p)]));

describe("the RBP permission catalog (D63, PR 2a)", () => {
  it("lists D63's 34 pairs and D64's 2 with their category and sensitivity, none deprecated", async () => {
    const rows = await catalog();
    // 38 until D66's PR 5c added ec.manage_event_reasons (view and edit); 40 until PR 5d added ec.manage_job_structure;
    // 42 until PR 5e added admin.manage_object_config; 44 until PR 5f split admin.manage_workflows and
    // admin.manage_notifications (view and edit) from admin.manage_config; 48 until D68's PR 6a added
    // admin.manage_company_settings (view and edit); 50 until PR 6b-3 added admin.manage_login_policy (view and edit);
    // 52 until PR 6d-1 added admin.manage_user_accounts (view and edit); 54 until PR 6e-1 added
    // admin.reset_user_access (view and edit); 56 until D18's PR 7c added admin.manage_theme (view and edit).
    expect(rows).toHaveLength(58);
    const by = (filter: (row: CatalogRow) => boolean) => rows.filter(filter).map(pair).sort();
    expect(by((row) => row.category === "admin")).toEqual([...ADMIN].sort());
    // D68 (PR 6d-1): one admin key is sensitive, the one that acts on another person's account.
    // PR 6e-1: and admin.reset_user_access, which acts on another person's sign-in too.
    expect(by((row) => row.category === "admin" && row.sensitive)).toEqual([
      "admin.manage_user_accounts:edit",
      "admin.manage_user_accounts:view",
      "admin.reset_user_access:edit",
      "admin.reset_user_access:view",
    ]);
    expect(by((row) => row.category === "user" && row.sensitive)).toEqual([...USER_SENSITIVE].sort());
    expect(by((row) => row.category === "user" && !row.sensitive)).toEqual([...USER].sort());
    expect(by((row) => row.deprecated)).toEqual([]);
  });

  it("is the catalog the app checks against (lib/rbp/catalog.ts): the same rows, field by field", async () => {
    const rows = (await catalog()).map((row) => ({
      key: row.key,
      action: row.action,
      module: row.module,
      category: row.category,
      requiresAdminCenter: row.requires_admin_center,
      sensitive: row.sensitive,
    }));
    const order = (a: { key: string; action: string }, b: { key: string; action: string }) =>
      `${a.key}:${a.action}`.localeCompare(`${b.key}:${b.action}`);
    expect([...RBP_CATALOG].sort(order)).toEqual(rows.sort(order));
  });

  it("has an es-MX label for every row and a row for every label", async () => {
    const labels = Object.entries(messages.rbp.permissions).flatMap(([key, actions]) =>
      Object.entries(actions).map(([action, label]) => ({ key, action, label })),
    );
    expect(labels.map(pair).sort()).toEqual((await catalog()).map(pair).sort());
    for (const { key, action, label } of labels) expect(label.trim(), `${key}:${action}`).not.toBe("");
  });

  it("names the module that can() and rbp_module_active() read for the key's prefix", async () => {
    const rows = await catalog();
    await db.query("BEGIN");
    try {
      // Every rented module off: only the platform's keys stay on.
      const switchable = Object.values(PERMISSION_MODULE_MAP).filter((c) => c !== "is_ec_active");
      await setModules(db, tenant.id, modulesFromFlags(switchable, () => false));
      await forceEcFlag(db, tenant.id, false); // D64: EC never goes off; forced for this reader test, rolled back.
      for (const row of rows) {
        const prefix = row.key.split(".")[0];
        const { rows: active } = await db.query<{ on: boolean }>("SELECT public.rbp_module_active($1, $2) AS on", [tenant.id, row.key]);
        if (row.module === "platform") {
          expect(PERMISSION_MODULE_MAP[prefix], pair(row)).toBeUndefined();
          expect(active[0].on, pair(row)).toBe(true);
        } else {
          expect(prefix, pair(row)).toBe(row.module);
          expect(PERMISSION_MODULE_MAP[prefix], pair(row)).toBeDefined();
          expect(active[0].on, pair(row)).toBe(false);
        }
      }
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("marks as requiring the Admin Center exactly the hub tools' permissions", async () => {
    const rows = await catalog();
    const hub = rows.filter((row) => row.requires_admin_center).map(pair).sort();
    const tools = [...new Set(ADMIN_TOOLS.filter((tool) => !tool.withoutAdminCenter).flatMap((tool) => toolPairs(tool.permission)))];
    // D66 (PR 5g): none is reserved any more: the notification screen gives admin.manage_notifications at view its
    // tool (PR 5f had kept that pair aside), so every hub permission is a tool's, and every tool's is the hub's.
    expect(tools).toContain("admin.manage_notifications:view");
    expect(hub).toEqual([...tools].sort());
    expect(hub).not.toContain("admin_center.access:view");
    // D18 (PR 7c): a tool that opens without the Admin Center has every pair in the catalog, none of them marked.
    const alone = [...new Set(ADMIN_TOOLS.filter((tool) => tool.withoutAdminCenter).flatMap((tool) => toolPairs(tool.permission)))].sort();
    expect(alone).toEqual(["admin.manage_theme:edit", "admin.manage_theme:view"]);
    expect(rows.filter((row) => alone.includes(pair(row))).map((row) => [pair(row), row.requires_admin_center]).sort()).toEqual(
      alone.map((p) => [p, false]),
    );
  });

  it("refuses a hub key outside the administrator category, by its CHECK", async () => {
    await db.query("BEGIN");
    try {
      await expect(
        db.query(
          "INSERT INTO public.rbp_permission_catalog (key, action, module, category, requires_admin_center) VALUES ('x.tool', 'view', 'platform', 'user', true)",
        ),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await db.query("ROLLBACK");
    }
  });

  it("is read by authenticated and prisma_app, written by no app role, and has RLS enabled and forced", async () => {
    const { rows: rls } = await db.query<{ enabled: boolean; forced: boolean }>(
      "SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced FROM pg_class WHERE oid = 'public.rbp_permission_catalog'::regclass",
    );
    expect(rls).toEqual([{ enabled: true, forced: true }]);
    const { rows: grants } = await db.query<{ grantee: string; privilege_type: string }>(
      `SELECT grantee, privilege_type FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name = 'rbp_permission_catalog'
          AND grantee IN ('anon', 'authenticated', 'prisma_app', 'service_role', 'PUBLIC')
        ORDER BY 1, 2`,
    );
    expect(grants).toEqual([
      { grantee: "authenticated", privilege_type: "SELECT" },
      { grantee: "prisma_app", privilege_type: "SELECT" },
    ]);

    const anon = await world.anon.from("rbp_permission_catalog").select("key");
    expect(anon.error?.code).toBe("42501");
    const read = await tenant.employee.client.from("rbp_permission_catalog").select("key, action");
    expect(read.error).toBeNull();
    // 54 until D68's PR 6e-1 added admin.reset_user_access (view and edit); 56 until D18's PR 7c added
    // admin.manage_theme (view and edit).
    expect(read.data).toHaveLength(58);
    const write = await tenant.admin.client
      .from("rbp_permission_catalog")
      .insert({ key: "admin.everything", action: "edit", module: "platform", category: "admin" });
    expect(write.error?.code).toBe("42501");
  });

  it("keeps role_permissions to the catalog's pairs: an unknown key or a known key with another action is refused", async () => {
    // The FK, from a platform session (no safeguard runs there, D63).
    await db.query("BEGIN");
    try {
      const insert = (key: string, action: string) =>
        db.query("INSERT INTO public.role_permissions (id, tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, $4, $5)", [
          randomUUID(),
          tenant.id,
          tenant.employeeRoleId,
          key,
          action,
        ]);
      await db.query("SAVEPOINT s");
      await expect(insert("admin.everything", "edit")).rejects.toMatchObject({ code: "23503" });
      await db.query("ROLLBACK TO SAVEPOINT s");
      await expect(insert("arco.manage", "edit")).rejects.toMatchObject({ code: "23503" });
    } finally {
      await db.query("ROLLBACK");
    }

    // Through prisma_app, the administrator is refused too: nobody holds a pair the catalog lacks (safeguard 1).
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: tenant.admin.authId, tenant_id: tenant.id, role: "authenticated" }),
      ]);
      const insert = (key: string, action: string) =>
        app.query(
          "INSERT INTO public.role_permissions (id, tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, $4, $5)",
          [randomUUID(), tenant.id, tenant.employeeRoleId, key, action],
        );
      await app.query("SAVEPOINT s");
      await expect(insert("admin.everything", "edit")).rejects.toMatchObject({ code: "P0001", message: "rbp.not_held" });
      await app.query("ROLLBACK TO SAVEPOINT s");
      await expect(insert("arco.manage", "edit")).rejects.toMatchObject({ code: "P0001", message: "rbp.not_held" });
    } finally {
      await app.query("ROLLBACK");
    }
  });
});
