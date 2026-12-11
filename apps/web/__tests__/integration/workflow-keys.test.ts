import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D66 (Phase 11, PR 5f, decision 6): admin.manage_config is split, and nobody
 * loses access. Against the local database:
 *
 * - every role of every tenant: the database is put back as it was before the
 *   migration (no row of the new keys), the migration's own backfill runs, and
 *   then every live role that holds admin.manage_config holds
 *   admin.manage_workflows and admin.manage_notifications at the same levels,
 *   and no other role holds them; one existing member of each of those roles
 *   still reads the workflow configuration as authenticated (RLS and
 *   rbp_has_permission, the same gate as the app). Everything is rolled back;
 * - the app: a custom role that held admin.manage_config before the split
 *   still opens /admin-center/workflows, a version and «Avisos de la empresa»
 *   after the backfill (the real pages and can() through prisma_app), and a
 *   custom role without the key gets 404 before and after.
 */

const env = integrationEnv();
process.env.DATABASE_URL = env.prismaAppDbUrl;

const session: { client: SupabaseClient | null } = { client: null };
const mockGetClaims = vi.fn();
vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({
  getClaims: (...args: unknown[]) => mockGetClaims(...args),
  requireAuth: (...args: unknown[]) => mockGetClaims(...args),
  requireAal2: (...args: unknown[]) => mockGetClaims(...args),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-workflow-keys" }) }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.12" }),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock("next/cache", async () => {
  const actual = await vi.importActual<typeof import("next/cache")>("next/cache");
  return { ...actual, unstable_cache: (fn: () => unknown) => fn, revalidatePath: () => undefined };
});
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
}));
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({ getTenantTimeZone: async () => ({ timeZone: "America/Mexico_City" }) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { default: WorkflowsPage } = await import("@/app/(protected)/admin-center/workflows/page");
const { default: WorkflowVersionPage } = await import("@/app/(protected)/admin-center/workflows/[definitionId]/page");
const { default: NotificationDefaultsPage } = await import("@/app/(protected)/admin-center/notifications/page");
const { ToastProvider } = await import("@/components/ui/toast");
const { messages } = await import("@/lib/i18n/es-MX");

const MIGRATION = readFileSync(
  path.resolve(__dirname, "../../../../supabase/migrations/20261219000100_d66_workflow_notification_keys.sql"),
  "utf-8",
);
const BACKFILL = (() => {
  const match = /-- backfill:begin\n([\s\S]*?)-- backfill:end/.exec(MIGRATION);
  if (!match) throw new Error("the backfill markers are gone");
  return match[1];
})();
// The migration's closing proof (section 4): it raises if a role with
// admin.manage_config lacks a new key, a policy or workflow function still asks
// admin.manage_config, or a role breaks RBP safeguard 4.
const PROOF = (() => {
  const start = MIGRATION.indexOf("-- ─── 4. The proof");
  if (start < 0) throw new Error("the proof section is gone");
  return MIGRATION.slice(start);
})();
const NEW_KEYS = ["admin.manage_workflows", "admin.manage_notifications"] as const;

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let definitionId: string;
/** A custom role made the way roles were before the split: admin.manage_config, no new key. */
let legacy: { roleId: string; groupId: string };
let legacyMember: TestUser;
/** A custom role with the Admin Center and another admin key, but not admin.manage_config. */
let without: { roleId: string; groupId: string };
let withoutMember: TestUser;
let deletedRoleId: string;

function signIn(t: TestTenant, user: TestUser) {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: t.id, appRole: null, aal: "aal2" });
}

async function outcome(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "rendered";
  } catch (error) {
    return (error as Error).message;
  }
}

// The page's client components (the create dialog) read the app's toast provider.
async function render(run: () => Promise<ReactElement>): Promise<string> {
  return renderToStaticMarkup(createElement(ToastProvider, null, await run()));
}

async function levels(roleId: string, key: string, client: pg.Client = db): Promise<string[]> {
  const { rows } = await client.query<{ action: string }>(
    "SELECT action::text AS action FROM public.role_permissions WHERE role_id = $1 AND permission_key = $2 AND deleted_at IS NULL ORDER BY 1",
    [roleId, key],
  );
  return rows.map((r) => r.action);
}

beforeAll(async () => {
  a = await world.createTenant();
  const {
    rows: [def],
  } = await db.query<{ id: string }>(
    "INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type) VALUES ($1, 'llaves', 'Llaves', 'ec_job_information') RETURNING id",
    [a.id],
  );
  definitionId = def.id;

  legacy = await world.createCustomRole(
    a.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_config", "edit"],
    ],
    "all",
  );
  legacyMember = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, legacy, legacyMember.userId);

  without = await world.createCustomRole(
    a.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_object_config", "edit"],
    ],
    "all",
  );
  withoutMember = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, without, withoutMember.userId);

  // A deleted role that held admin.manage_config: the backfill leaves it alone.
  const gone = await world.createCustomRole(
    a.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_config", "edit"],
    ],
    "all",
  );
  deletedRoleId = gone.roleId;
  await db.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [deletedRoleId]);
}, 60_000);

afterAll(async () => {
  await world.cleanup();
  await db.end();
});

describe("the keys (D66, PR 5f, decision 6)", () => {
  it("are in the catalog with view and edit, module platform, category admin, and count in RBP safeguard 4", async () => {
    const { rows } = await db.query(
      `SELECT key, action::text AS action, module::text AS module, category, requires_admin_center, sensitive
         FROM public.rbp_permission_catalog WHERE key = ANY($1) ORDER BY 1, 2`,
      [NEW_KEYS],
    );
    const row = { module: "platform", category: "admin", requires_admin_center: true, sensitive: false };
    expect(rows).toEqual([
      { key: "admin.manage_notifications", action: "edit", ...row },
      { key: "admin.manage_notifications", action: "view", ...row },
      { key: "admin.manage_workflows", action: "edit", ...row },
      { key: "admin.manage_workflows", action: "view", ...row },
    ]);
    // admin.manage_config keeps its single level.
    const { rows: config } = await db.query(
      "SELECT action::text AS action FROM public.rbp_permission_catalog WHERE key = 'admin.manage_config'",
    );
    expect(config).toEqual([{ action: "edit" }]);
  });
});

describe("every role of every tenant keeps the workflow configuration (D66, PR 5f)", () => {
  it("before → after: a live role with admin.manage_config gets both keys at the same levels, one of its members still reads the configuration, and a role without it gains nothing", async () => {
    // Its own connection: the claims it sets for each member would outlive the
    // rollback on a shared one (as an empty setting the triggers cannot read).
    const tx = new pg.Client({ connectionString: env.dbUrl });
    await tx.connect();
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    try {
      // The state before the migration: no row of the new keys anywhere.
      await tx.query("DELETE FROM public.role_permissions WHERE permission_key = ANY($1)", [NEW_KEYS]);
      const { rows: before } = await tx.query<{ tenant_id: string; role_id: string; name: string; actions: string[] }>(
        `SELECT rp.tenant_id, rp.role_id, pr.name, array_agg(DISTINCT rp.action::text ORDER BY rp.action::text) AS actions
           FROM public.role_permissions rp
           JOIN public.permission_roles pr ON pr.id = rp.role_id AND pr.deleted_at IS NULL
          WHERE rp.permission_key = 'admin.manage_config' AND rp.deleted_at IS NULL
          GROUP BY rp.tenant_id, rp.role_id, pr.name`,
      );
      // The seed's Owner and HR Administrator, and this suite's custom role, at least.
      expect(before.map((r) => r.role_id)).toContain(legacy.roleId);
      expect(before.filter((r) => r.name === "Owner").length).toBeGreaterThan(0);
      expect(before.filter((r) => r.name === "HR Administrator").length).toBeGreaterThan(0);

      await tx.query(BACKFILL);
      await tx.query(PROOF);

      // After: every live role, with or without admin.manage_config.
      const { rows: roles } = await tx.query<{ role_id: string; config: string[] | null; workflows: string[] | null; notifications: string[] | null }>(
        `SELECT pr.id AS role_id,
                (SELECT array_agg(rp.action::text ORDER BY rp.action::text) FROM public.role_permissions rp
                  WHERE rp.role_id = pr.id AND rp.permission_key = 'admin.manage_config' AND rp.deleted_at IS NULL) AS config,
                (SELECT array_agg(rp.action::text ORDER BY rp.action::text) FROM public.role_permissions rp
                  WHERE rp.role_id = pr.id AND rp.permission_key = 'admin.manage_workflows' AND rp.deleted_at IS NULL) AS workflows,
                (SELECT array_agg(rp.action::text ORDER BY rp.action::text) FROM public.role_permissions rp
                  WHERE rp.role_id = pr.id AND rp.permission_key = 'admin.manage_notifications' AND rp.deleted_at IS NULL) AS notifications
           FROM public.permission_roles pr WHERE pr.deleted_at IS NULL`,
      );
      expect(roles.length).toBeGreaterThan(before.length);
      for (const role of roles) {
        expect(role.workflows, `role ${role.role_id}: admin.manage_workflows`).toEqual(role.config);
        expect(role.notifications, `role ${role.role_id}: admin.manage_notifications`).toEqual(role.config);
      }
      expect(await levels(without.roleId, "admin.manage_workflows", tx)).toEqual([]);
      expect(await levels(deletedRoleId, "admin.manage_workflows", tx)).toEqual([]);
      expect(await levels(deletedRoleId, "admin.manage_notifications", tx)).toEqual([]);

      // One existing member of each role reads the workflow configuration of its tenant. Each tenant gets a
      // definition first where it has none (rolled back with the rest), so reading it proves something: with
      // none, a member who reads nothing and one who reads everything would both count 0.
      await tx.query(
        `INSERT INTO public.workflow_definitions (tenant_id, code, name, object_type)
         SELECT t, 'it-keys-probe', 'Probe', 'ec_job_information' FROM unnest($1::uuid[]) AS t
          WHERE NOT EXISTS (SELECT 1 FROM public.workflow_definitions d WHERE d.tenant_id = t)`,
        [[...new Set(before.map((r) => r.tenant_id))]],
      );
      let checked = 0;
      for (const role of before) {
        const {
          rows: [member],
        } = await tx.query<{ id: string; auth_uid: string | null }>(
          `SELECT u.id, u.auth_uid FROM public.role_grants rg
             JOIN public.permission_groups g ON g.id = rg.granted_group_id AND g.deleted_at IS NULL
             JOIN public.group_members gm ON gm.group_id = g.id AND gm.deleted_at IS NULL
             JOIN public.users u ON u.id = gm.user_id AND u.tenant_id = rg.tenant_id
            WHERE rg.role_id = $1 AND rg.deleted_at IS NULL
              AND u.deleted_at IS NULL AND u.status = 'ACTIVE'
            ORDER BY u.auth_uid IS NULL, u.id LIMIT 1`,
          [role.role_id],
        );
        if (!member) continue; // A role nobody holds has nobody to keep in.
        // The seed's people have no auth account; inside this rolled-back
        // transaction one gets an identity to act as.
        const authUid = member.auth_uid ?? (await tx.query<{ id: string }>("SELECT gen_random_uuid() AS id")).rows[0].id;
        if (!member.auth_uid) await tx.query("UPDATE public.users SET auth_uid = $1 WHERE id = $2", [authUid, member.id]);
        const {
          rows: [{ total }],
        } = await tx.query<{ total: number }>("SELECT count(*)::int AS total FROM public.workflow_definitions WHERE tenant_id = $1", [role.tenant_id]);

        await tx.query("SET LOCAL ROLE authenticated");
        await tx.query("SELECT set_config('request.jwt.claims', $1, true)", [
          JSON.stringify({ sub: authUid, tenant_id: role.tenant_id, role: "authenticated", aal: "aal2" }),
        ]);
        const {
          rows: [seen],
        } = await tx.query<{ me: string; levels: boolean[]; definitions: number; notices: boolean }>(
          `SELECT public.current_app_user_id()::text AS me,
                  ARRAY(SELECT public.rbp_has_permission('admin.manage_workflows', l::public.rbp_action) FROM unnest($1::text[]) AS l) AS levels,
                  (SELECT count(*)::int FROM public.workflow_definitions) AS definitions,
                  public.rbp_has_permission('admin.manage_notifications', 'edit') AS notices`,
          [role.actions],
        );
        await tx.query("RESET ROLE");
        expect(seen.me, `${role.name} (${role.role_id}): the member acts as themselves`).toBe(member.id);
        expect(seen.levels, `${role.name} (${role.role_id}): admin.manage_workflows at ${role.actions.join(", ")}`).toEqual(role.actions.map(() => true));
        expect(total, `${role.name} (${role.role_id}): the tenant has a definition to read`).toBeGreaterThan(0);
        expect(seen.definitions, `${role.name} (${role.role_id}): the tenant's workflow definitions`).toBe(total);
        expect(seen.notices, `${role.name} (${role.role_id}): admin.manage_notifications edit`).toBe(role.actions.includes("edit"));
        checked += 1;
      }
      // At least the seed's Owner and HR Administrator and this suite's custom role.
      expect(checked).toBeGreaterThanOrEqual(3);

      // The custom role without the key gains nothing: no key, no definition.
      await tx.query("SET LOCAL ROLE authenticated");
      await tx.query("SELECT set_config('request.jwt.claims', $1, true)", [
        JSON.stringify({ sub: withoutMember.authId, tenant_id: a.id, role: "authenticated", aal: "aal2" }),
      ]);
      const {
        rows: [none],
      } = await tx.query<{ view: boolean; edit: boolean; notices: boolean; definitions: number }>(
        `SELECT public.rbp_has_permission('admin.manage_workflows', 'view') AS view,
                public.rbp_has_permission('admin.manage_workflows', 'edit') AS edit,
                public.rbp_has_permission('admin.manage_notifications', 'edit') AS notices,
                (SELECT count(*)::int FROM public.workflow_definitions) AS definitions`,
      );
      await tx.query("RESET ROLE");
      expect(none).toEqual({ view: false, edit: false, notices: false, definitions: 0 });
    } finally {
      await tx.query("ROLLBACK");
      await tx.end();
    }
  }, 60_000);
});

describe("the app keeps the workflow configuration (D66, PR 5f)", () => {
  it("a custom role that held admin.manage_config enters workflows, a version and «Avisos de la empresa» after the backfill; view reads without writing; one without it gets 404", async () => {
    // Before the backfill the configuration no longer asks admin.manage_config:
    // this is the access the migration must carry over.
    signIn(a, legacyMember);
    expect(await outcome(() => WorkflowsPage())).toBe("NOT_FOUND");
    expect(await outcome(() => NotificationDefaultsPage())).toBe("NOT_FOUND");

    await db.query("BEGIN");
    const { rowCount } = await db.query(BACKFILL);
    await db.query("COMMIT");
    expect(rowCount).toBeGreaterThanOrEqual(2);
    expect(await levels(legacy.roleId, "admin.manage_workflows")).toEqual(["edit"]);
    expect(await levels(legacy.roleId, "admin.manage_notifications")).toEqual(["edit"]);
    // Idempotent: a second run adds nothing.
    expect((await db.query(BACKFILL)).rowCount).toBe(0);

    signIn(a, legacyMember);
    const list = await render(() => WorkflowsPage());
    expect(list).toContain(messages.workflowConfig.heading);
    expect(list).toContain("Llaves");
    const version = await render(() => WorkflowVersionPage({ params: Promise.resolve({ definitionId }) }));
    expect(version).toContain("Llaves");
    expect(version).not.toContain(messages.workflowConfig.notices.readOnly);
    expect(await outcome(() => NotificationDefaultsPage())).toBe("rendered");

    // Edit creates and changes; view reads the same pages without a control that writes.
    expect(list).toContain(messages.workflowConfig.newWorkflow);
    const viewer = await world.createCustomRole(
      a.id,
      [
        ["admin_center.access", "view"],
        ["admin.manage_workflows", "view"],
      ],
      "all",
    );
    const viewerMember = await world.addMember(a.id, "employee");
    await world.grantRoleTo(a.id, viewer, viewerMember.userId);
    signIn(a, viewerMember);
    const readList = await render(() => WorkflowsPage());
    expect(readList).toContain("Llaves");
    expect(readList).not.toContain(messages.workflowConfig.newWorkflow);
    const readVersion = await render(() => WorkflowVersionPage({ params: Promise.resolve({ definitionId }) }));
    expect(readVersion).toContain(messages.workflowConfig.notices.readOnly);
    expect(readVersion).not.toContain(messages.workflowConfig.actions.publish);
    expect(await outcome(() => NotificationDefaultsPage())).toBe("NOT_FOUND");

    signIn(a, withoutMember);
    expect(await levels(without.roleId, "admin.manage_workflows")).toEqual([]);
    expect(await outcome(() => WorkflowsPage())).toBe("NOT_FOUND");
    expect(await outcome(() => WorkflowVersionPage({ params: Promise.resolve({ definitionId }) }))).toBe("NOT_FOUND");
    expect(await outcome(() => NotificationDefaultsPage())).toBe("NOT_FOUND");
  }, 60_000);
});
