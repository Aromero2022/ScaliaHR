import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";
import { setModules } from "./helpers/modules";

/**
 * D64 (Phase 11, PR 3b): the Server Action of «Módulos activos» against the
 * local database, with each person's own session (claims, Supabase client and
 * prisma_app with the claims). The switch and its audit entry commit in one
 * transaction; the database's guard decides the license and the dependencies
 * and the person reads its codes in Spanish, with the request id; AAL1, a
 * person without admin.manage_modules (edit) and a view-only holder are
 * refused before anything is written; a tenant's switch never moves another
 * tenant's modules.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("@/lib/supabase/claims", () => ({ getClaims: (...args: unknown[]) => mockGetClaims(...args) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-modules" }) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "user-agent": "vitest-modules", "x-forwarded-for": "203.0.113.64" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn(), unstable_cache: (fn: (...a: unknown[]) => unknown) => fn }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { setModuleAction } = await import("@/app/(protected)/admin-center/modules/actions");
const { setModule } = await import("@/lib/tenant/modules-admin");
const { loadModulesView } = await import("@/lib/tenant/modules-view");
const { can } = await import("@/lib/authz/can");
const { messages } = await import("@/lib/i18n/es-MX");
const { prisma } = await import("@/lib/db/tenant-client");

const t = messages.modulesPage.errors;
const refused = (text: string) => ({ success: false, error: `${text} Código: req-modules` });

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;

function signIn(tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2") {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: tenant.id, appRole: null, aal });
}

async function moduleRow(tenantId: string, module: string): Promise<{ licensed: boolean; enabled: boolean; updated_by: string | null } | null> {
  const { rows } = await db.query(
    "SELECT licensed, enabled, updated_by FROM public.tenant_modules WHERE tenant_id = $1 AND module = $2::public.tenant_module",
    [tenantId, module],
  );
  return rows[0] ?? null;
}

async function flag(tenantId: string, module: string): Promise<boolean> {
  const { rows } = await db.query<{ on: boolean }>(`SELECT is_${module}_active AS on FROM public.tenants WHERE id = $1`, [tenantId]);
  return rows[0].on;
}

interface AuditRow {
  action: string;
  entity_id: string;
  actor_kind: string;
  user_id: string | null;
  diff: Record<string, unknown>;
  ip: string | null;
  user_agent: string | null;
}

async function moduleAudits(tenantId: string): Promise<AuditRow[]> {
  const { rows } = await db.query<AuditRow>(
    `SELECT action, entity_id, actor_kind, user_id, diff, host(ip) AS ip, user_agent FROM public.audit_logs
     WHERE tenant_id = $1 AND entity = 'tenant_module' AND action LIKE 'MODULE_%' ORDER BY created_at, id`,
    [tenantId],
  );
  return rows;
}

async function flagsOf(tenantId: string): Promise<Record<string, boolean>> {
  const { rows } = await db.query("SELECT * FROM public.tenant_module_flags($1)", [tenantId]);
  return rows[0];
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  // a's managers may see the list (view) and nothing more.
  await db.query(
    `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
     VALUES ($1, $2, 'admin_center.access', 'view'), ($1, $2, 'admin.manage_modules', 'view')`,
    [a.id, a.managerRoleId],
  );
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
    await db.query("DELETE FROM public.tenant_module_dependencies WHERE (module, requires) IN (('sdm', 'pmgm'))");
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), prisma.$disconnect()]);
  }
});

describe("Módulos activos: the switch (D64, PR 3b)", () => {
  it("turns a licensed module off and on, with the flag, the audit entry and the list as saved, in one transaction", async () => {
    signIn(a, a.admin);
    const bBefore = await flagsOf(b.id);

    const off = await setModuleAction({ module: "pmgm", enabled: false });
    expect(off.success).toBe(true);
    if (!off.success) return;
    expect(off.data.changed).toBe(true);
    expect(off.data.modules?.find((m) => m.module === "pmgm")).toMatchObject({ state: "inactive", licensed: true, enabled: false });
    expect(await moduleRow(a.id, "pmgm")).toEqual({ licensed: true, enabled: false, updated_by: a.admin.userId });
    expect(await flag(a.id, "pmgm")).toBe(false);
    // can() answers module_inactive at once: it reads the flag in every request.
    expect(await can(a.admin.userId, "pmgm.manage_goal_plans", "edit")).toEqual({ allowed: false, reason: "module_inactive" });

    const on = await setModuleAction({ module: "pmgm", enabled: true });
    expect(on).toMatchObject({ success: true, data: { changed: true } });
    expect(await flag(a.id, "pmgm")).toBe(true);
    expect(await can(a.admin.userId, "pmgm.manage_goal_plans", "edit")).toEqual({ allowed: true });

    expect(await moduleAudits(a.id)).toEqual([
      {
        action: "MODULE_DEACTIVATED",
        entity_id: "pmgm",
        actor_kind: "user",
        user_id: a.admin.userId,
        diff: { module: "pmgm", before: { enabled: true, active: true }, after: { enabled: false, active: false }, switched_with: [] },
        ip: "203.0.113.64",
        user_agent: "vitest-modules",
      },
      {
        action: "MODULE_ACTIVATED",
        entity_id: "pmgm",
        actor_kind: "user",
        user_id: a.admin.userId,
        diff: { module: "pmgm", before: { enabled: false, active: false }, after: { enabled: true, active: true }, switched_with: [] },
        ip: "203.0.113.64",
        user_agent: "vitest-modules",
      },
    ]);
    // One transaction: the audit entry carries the time of the switch's own transaction (now(), which the guard wrote in updated_at).
    const { rows } = await db.query<{ same: boolean }>(
      `SELECT (SELECT max(created_at) FROM public.audit_logs WHERE tenant_id = $1 AND action = 'MODULE_ACTIVATED')
            = (SELECT updated_at FROM public.tenant_modules WHERE tenant_id = $1 AND module = 'pmgm') AS same`,
      [a.id],
    );
    expect(rows[0].same).toBe(true);
    // The other tenant: nothing moved, nothing audited.
    expect(await flagsOf(b.id)).toEqual(bBefore);
    expect(await moduleAudits(b.id)).toEqual([]);
  });

  it("changes nothing, and audits nothing, when the module already is as asked", async () => {
    signIn(a, a.admin);
    const before = (await moduleAudits(a.id)).length;
    expect(await setModuleAction({ module: "tih", enabled: true })).toMatchObject({ success: true, data: { changed: false } });
    expect(await moduleAudits(a.id)).toHaveLength(before);
  });

  it("refuses AAL1, a person without the permission and a view-only holder before writing anything", async () => {
    const before = (await moduleAudits(a.id)).length;
    signIn(a, a.admin, "aal1");
    expect(await setModuleAction({ module: "tih", enabled: false })).toEqual({ success: false, error: t.needsMfa });
    signIn(a, a.employee);
    expect(await setModuleAction({ module: "tih", enabled: false })).toEqual({ success: false, error: t.noPermission });
    signIn(a, a.manager);
    expect(await setModuleAction({ module: "tih", enabled: false })).toEqual({ success: false, error: t.noPermission });
    expect(await moduleRow(a.id, "tih")).toMatchObject({ licensed: true, enabled: true });
    expect(await moduleAudits(a.id)).toHaveLength(before);
  });

  it("answers can() for each level: edit for the admin, view alone for the manager, neither for the employee", async () => {
    // What the page asks (D62): view or edit to see the list, edit to switch; neither is a 404.
    expect(await can(a.admin.userId, "admin.manage_modules", "edit")).toEqual({ allowed: true });
    expect((await can(a.manager.userId, "admin.manage_modules", "view")).allowed).toBe(true);
    expect((await can(a.manager.userId, "admin.manage_modules", "edit")).allowed).toBe(false);
    expect((await can(a.employee.userId, "admin.manage_modules", "view")).allowed).toBe(false);
    expect((await can(a.employee.userId, "admin.manage_modules", "edit")).allowed).toBe(false);
  });

  it("refuses the write itself to a view-only session that got past the app's check: the policy hides the row from the UPDATE", async () => {
    // setModule straight, as if can() had said yes: RLS asks edit for the UPDATE, zero rows is noPermission, never a no-op.
    signIn(a, a.manager);
    const before = (await moduleAudits(a.id)).length;
    expect(await setModule({ userId: a.manager.authId, tenantId: a.id }, { module: "tih", enabled: false })).toEqual(refused(t.noPermission));
    expect(await moduleRow(a.id, "tih")).toMatchObject({ licensed: true, enabled: true });
    expect(await moduleAudits(a.id)).toHaveLength(before);
  });

  it("rolls the switch back when its audit entry cannot be written: both or neither", async () => {
    signIn(a, a.admin);
    const before = (await moduleAudits(a.id)).length;
    // A test trigger refuses the module's audit entry; dropped in finally (the files run one at a time).
    await db.query(`CREATE FUNCTION public.test_refuse_module_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.entity = 'tenant_module' THEN RAISE EXCEPTION 'test: audit refused'; END IF; RETURN NEW; END $$`);
    await db.query(`CREATE TRIGGER test_refuse_module_audit BEFORE INSERT ON public.audit_logs
      FOR EACH ROW EXECUTE FUNCTION public.test_refuse_module_audit()`);
    try {
      expect(await setModuleAction({ module: "tih", enabled: false })).toEqual(refused(t.saveError));
    } finally {
      await db.query("DROP TRIGGER IF EXISTS test_refuse_module_audit ON public.audit_logs");
      await db.query("DROP FUNCTION IF EXISTS public.test_refuse_module_audit()");
    }
    expect(await moduleRow(a.id, "tih")).toMatchObject({ licensed: true, enabled: true });
    expect(await flag(a.id, "tih")).toBe(true);
    expect(await moduleAudits(a.id)).toHaveLength(before);
  });

  it("shows the list to a view-only holder, and nothing to a person without the key", async () => {
    signIn(a, a.manager);
    const view = await loadModulesView();
    expect(view.error).toBeNull();
    const state = Object.fromEntries(view.modules.map((m) => [m.module, m.state]));
    expect(state).toMatchObject({ ec: "active", pmgm: "active", tih: "active", rcm: "unlicensed" });
    signIn(a, a.employee);
    const none = await loadModulesView();
    // RLS hides every row: each module reads as without license, none as active.
    expect(none.modules.filter((m) => m.state !== "unlicensed")).toEqual([]);
  });

  it("refuses EC and anything zod does not take", async () => {
    signIn(a, a.admin);
    for (const input of [{ module: "ec", enabled: false }, { module: "pmgm", enabled: false, tenantId: b.id }, { module: "payroll", enabled: true }, null]) {
      expect(await setModuleAction(input)).toEqual({ success: false, error: t.invalidInput });
    }
    expect(await moduleRow(a.id, "ec")).toMatchObject({ licensed: true, enabled: true });
  });

  it("refuses a module without license: never licensed, or licensed and taken away (module.not_licensed)", async () => {
    signIn(a, a.admin);
    const before = (await moduleAudits(a.id)).length;
    expect(await setModuleAction({ module: "rcm", enabled: true })).toEqual(refused(t["module.not_licensed"]));
    await setModules(db, a.id, { lms: true });
    await setModules(db, a.id, { lms: false });
    await db.query("UPDATE public.tenant_modules SET enabled = false WHERE tenant_id = $1 AND module = 'lms'", [a.id]);
    // The row exists, unlicensed and off: the database's guard refuses it.
    expect(await setModuleAction({ module: "lms", enabled: true })).toEqual(refused(t["module.not_licensed"]));
    expect(await moduleRow(a.id, "lms")).toMatchObject({ licensed: false, enabled: false });
    expect(await flag(a.id, "lms")).toBe(false);
    expect(await moduleAudits(a.id)).toHaveLength(before);
  });

  it("follows the dependencies of a test list, naming the module to change first, and audits a dependent that moves with a switch", async () => {
    signIn(a, a.admin);
    // A test list: sdm requires pmgm (removed in afterAll; the files run one at a time).
    await setModules(db, a.id, { sdm: true });
    await db.query("INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('sdm', 'pmgm')");
    try {
      const before = (await moduleAudits(a.id)).length;
      expect(await setModuleAction({ module: "pmgm", enabled: false })).toEqual(refused(t["module.required_by_active"]("Sucesión y desarrollo")));
      expect(await moduleRow(a.id, "pmgm")).toMatchObject({ enabled: true });
      expect(await moduleAudits(a.id)).toHaveLength(before);
      const view = await loadModulesView();
      expect(view.modules.find((m) => m.module === "pmgm")).toMatchObject({ neededBy: ["sdm"] });

      // sdm off first, then pmgm; sdm cannot come back while pmgm is off.
      expect(await setModuleAction({ module: "sdm", enabled: false })).toMatchObject({ success: true });
      expect(await setModuleAction({ module: "pmgm", enabled: false })).toMatchObject({ success: true });
      expect(await setModuleAction({ module: "sdm", enabled: true })).toEqual(refused(t["module.requires_inactive"]("Desempeño y metas")));
      expect(await moduleRow(a.id, "sdm")).toMatchObject({ enabled: false });

      // sdm switched on while pmgm was off (the list arrived after): turning pmgm on brings sdm with it.
      await db.query("DELETE FROM public.tenant_module_dependencies WHERE module = 'sdm' AND requires = 'pmgm'");
      expect(await setModuleAction({ module: "sdm", enabled: true })).toMatchObject({ success: true });
      await db.query("INSERT INTO public.tenant_module_dependencies (module, requires) VALUES ('sdm', 'pmgm')");
      expect(await flag(a.id, "sdm")).toBe(false);
      const blocked = (await loadModulesView()).modules.find((m) => m.module === "sdm");
      expect(blocked).toMatchObject({ state: "inactive", enabled: true, blockedBy: ["pmgm"] });

      expect(await setModuleAction({ module: "pmgm", enabled: true })).toMatchObject({ success: true });
      expect([await flag(a.id, "pmgm"), await flag(a.id, "sdm")]).toEqual([true, true]);
      expect((await moduleAudits(a.id)).at(-1)).toMatchObject({
        action: "MODULE_ACTIVATED",
        entity_id: "pmgm",
        diff: { module: "pmgm", after: { enabled: true, active: true }, switched_with: ["sdm"] },
      });
    } finally {
      await db.query("DELETE FROM public.tenant_module_dependencies WHERE module = 'sdm' AND requires = 'pmgm'");
    }
  });

  it("keeps each tenant's switch to its own modules", async () => {
    const aBefore = await flagsOf(a.id);
    signIn(b, b.admin);
    expect(await setModuleAction({ module: "tih", enabled: false })).toMatchObject({ success: true, data: { changed: true } });
    expect(await flag(b.id, "tih")).toBe(false);
    expect(await flagsOf(a.id)).toEqual(aBefore);
    expect((await moduleAudits(a.id)).filter((r) => r.entity_id === "tih")).toEqual([]);
    // b's list shows b's state, a's shows a's.
    expect((await loadModulesView()).modules.find((m) => m.module === "tih")).toMatchObject({ state: "inactive" });
    signIn(a, a.admin);
    expect((await loadModulesView()).modules.find((m) => m.module === "tih")).toMatchObject({ state: "active" });
  });
});
