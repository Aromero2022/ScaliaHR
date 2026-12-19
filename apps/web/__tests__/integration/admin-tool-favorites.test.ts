import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D62 (Phase 11, PR 1): the Admin Center hub against the local database.
 *
 * admin_tool_favorites: ENABLE + FORCE RLS; each person reads and writes only
 * their own rows in their own tenant (an administrator does not read other
 * people's); nobody deletes (unmarking is deleted_at, and marking again
 * reuses the row); anon gets nothing; tool_id keeps the registry's shape.
 *
 * Permissions: usableAdminTools, the hub, a tool's page and the favorites'
 * action run with the real can() (rbp_context through prisma_app) and each
 * person's own session. A person without admin_center.access sees no tool,
 * and the hub, the layout and a tool's page answer 404; one with the Admin
 * Center but without a tool's permission does not see that tool, its page
 * answers 404, and the action refuses to mark it.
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
  // D67 (PR 5i): the protected layout hands SessionKeeper the token's seconds left.
  tokenSecondsLeft: () => 900,
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => session.client }));
vi.mock("@/lib/log/request-context", () => ({ requestContext: async () => ({ requestId: "req-admin-favorites" }) }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.11" }),
  // The protected layout reads the sidebar's cookie.
  cookies: async () => ({ get: () => undefined }),
}));
// unstable_cache needs Next's incremental cache; the tenant time zone still reads through it (the module flags no longer do, D64 PR 3c).
vi.mock("next/cache", async () => {
  const actual = await vi.importActual<typeof import("next/cache")>("next/cache");
  return { ...actual, unstable_cache: (fn: () => unknown) => fn };
});
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  // The hub's search, rendered to markup below, only navigates when an option is chosen.
  useRouter: () => ({ push: () => undefined }),
}));
// The page reads the tenant's zone through unstable_cache, which needs Next's incremental cache.
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({ getTenantTimeZone: async () => ({ timeZone: "America/Mexico_City" }) }));
vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return { ...actual, cache: (fn: (...a: unknown[]) => unknown) => fn };
});

const { setAdminToolFavorite } = await import("@/app/(protected)/admin-center/actions");
const { default: AdminCenterLayout } = await import("@/app/(protected)/admin-center/layout");
const { default: ProtectedLayout } = await import("@/app/(protected)/layout");
const { ProtectedShell } = await import("@/components/navigation/protected-shell");
const { default: AdminCenterPage } = await import("@/app/(protected)/admin-center/page");
const { default: RateLimitsPage } = await import("@/app/(protected)/admin-center/rate-limits/page");
const { default: AuditLogPage } = await import("@/app/(protected)/admin-center/audit-log/page");
const { default: ArcoPage } = await import("@/app/(protected)/admin-center/arco/page");
const { usableAdminTools } = await import("@/lib/admin-center/access");
const { loadFavoriteToolIds, setFavorite } = await import("@/lib/admin-center/favorites");
const { prisma } = await import("@/lib/db/tenant-client");
const { AdminHub } = await import("@/components/admin-center/admin-hub");
const { ToastProvider } = await import("@/components/ui/toast");
const { toToolView } = await import("@/lib/admin-center/tools");
const { messages } = await import("@/lib/i18n/es-MX");

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
let otherAdmin: TestUser;

function signIn(t: TestTenant, user: TestUser) {
  session.client = user.client;
  mockGetClaims.mockResolvedValue({ userId: user.authId, email: user.email, tenantId: t.id, appRole: null, aal: "aal2" });
}

async function stored(tenantId: string): Promise<{ id: string; user_id: string; tool_id: string; deleted: boolean }[]> {
  const { rows } = await db.query(
    `SELECT id, user_id, tool_id, deleted_at IS NOT NULL AS deleted FROM public.admin_tool_favorites
     WHERE tenant_id = $1 ORDER BY user_id, tool_id`,
    [tenantId],
  );
  return rows;
}

async function blocked(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "rendered";
  } catch (error) {
    return (error as Error).message;
  }
}

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  // A second administrator of a, in the same admin group (same permissions as a.admin).
  otherAdmin = await world.addMember(a.id, "hr_admin");
  await db.query("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [
    a.id,
    a.adminGroupId,
    otherAdmin.userId,
  ]);
  // The world's admin role has admin_center.access, arco.manage, admin.manage_roles (edit) and admin.view_audit_logs,
  // and none of admin.manage_config, admin.manage_workflows or admin.manage_notifications (D66, PR 5f): rate limits,
  // system configuration, workflows and notices stay out of its reach.
  await db.query(
    `INSERT INTO public.admin_tool_favorites (tenant_id, user_id, tool_id) VALUES ($1, $2, 'manage-roles'), ($3, $4, 'arco')`,
    [a.id, otherAdmin.userId, b.id, b.admin.userId],
  );
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await prisma.$disconnect();
    await db.end();
  }
});

describe("admin_tool_favorites: schema and privileges (D62)", () => {
  it("has RLS enabled and forced, one policy per command and a restrictive DELETE for everyone", async () => {
    const { rows: rls } = await db.query(
      "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.admin_tool_favorites'::regclass",
    );
    expect(rls).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    const { rows: policies } = await db.query(
      `SELECT policyname, cmd, permissive, roles::text[] AS roles FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'admin_tool_favorites' ORDER BY policyname`,
    );
    expect(policies).toEqual([
      { policyname: "admin_tool_favorites_insert", cmd: "INSERT", permissive: "PERMISSIVE", roles: ["authenticated"] },
      { policyname: "admin_tool_favorites_no_delete", cmd: "DELETE", permissive: "RESTRICTIVE", roles: ["public"] },
      // D66 (PR 5a): a direct write asks the hub's permission, as the Server Action does.
      { policyname: "admin_tool_favorites_rbp_write_insert", cmd: "INSERT", permissive: "RESTRICTIVE", roles: ["authenticated"] },
      { policyname: "admin_tool_favorites_rbp_write_update", cmd: "UPDATE", permissive: "RESTRICTIVE", roles: ["authenticated"] },
      { policyname: "admin_tool_favorites_select", cmd: "SELECT", permissive: "PERMISSIVE", roles: ["authenticated"] },
      { policyname: "admin_tool_favorites_update", cmd: "UPDATE", permissive: "PERMISSIVE", roles: ["authenticated"] },
    ]);
  });

  it("grants by column: read all, insert the favorite, update only deleted_at; nothing to anon, worker_app or email_enqueuer", async () => {
    const columns = ["id", "tenant_id", "user_id", "tool_id", "created_at", "updated_at", "deleted_at"];
    const privileges = async (role: string) => {
      const out: Record<string, string[]> = {};
      for (const privilege of ["SELECT", "INSERT", "UPDATE"]) {
        const { rows: found } = await db.query<{ col: string }>(
          `SELECT c AS col FROM unnest($1::text[]) AS c
           WHERE has_column_privilege($2, 'public.admin_tool_favorites', c, $3) ORDER BY c`,
          [columns, role, privilege],
        );
        out[privilege] = found.map((r) => r.col);
      }
      const { rows: table } = await db.query(
        `SELECT has_table_privilege($1, 'public.admin_tool_favorites', 'DELETE') AS d,
                has_table_privilege($1, 'public.admin_tool_favorites', 'TRUNCATE') AS t`,
        [role],
      );
      return { ...out, DELETE: table[0].d, TRUNCATE: table[0].t };
    };
    const app = {
      SELECT: [...columns].sort(),
      INSERT: ["tenant_id", "tool_id", "user_id"],
      UPDATE: ["deleted_at"],
      DELETE: false,
      TRUNCATE: false,
    };
    expect(await privileges("authenticated")).toEqual(app);
    expect(await privileges("prisma_app")).toEqual(app);
    for (const role of ["anon", "worker_app", "email_enqueuer"]) {
      expect(await privileges(role), role).toEqual({ SELECT: [], INSERT: [], UPDATE: [], DELETE: false, TRUNCATE: false });
    }
  });

  it("keeps one active favorite per person and tool with a partial unique index; the unmarked ones stay", async () => {
    const { rows } = await db.query(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'admin_tool_favorites' AND indexdef LIKE 'CREATE UNIQUE INDEX%'
       AND indexname <> 'admin_tool_favorites_pkey'`,
    );
    expect(rows.map((r) => r.indexdef)).toEqual([
      "CREATE UNIQUE INDEX admin_tool_favorites_active_key ON public.admin_tool_favorites USING btree (tenant_id, user_id, tool_id) WHERE (deleted_at IS NULL)",
    ]);
    // A person of their own, so the other tests' rows stay as they are.
    const someone = await world.addMember(a.id, "employee");
    const unmarked = await db.query(
      "INSERT INTO public.admin_tool_favorites (tenant_id, user_id, tool_id, deleted_at) VALUES ($1, $2, 'audit-log', now()) RETURNING id",
      [a.id, someone.userId],
    );
    await db.query("INSERT INTO public.admin_tool_favorites (tenant_id, user_id, tool_id) VALUES ($1, $2, 'audit-log')", [a.id, someone.userId]);
    await expect(
      db.query("INSERT INTO public.admin_tool_favorites (tenant_id, user_id, tool_id) VALUES ($1, $2, 'audit-log')", [a.id, someone.userId]),
    ).rejects.toMatchObject({ code: "23505" });
    // Clearing deleted_at on an unmarked row while another is active is refused too.
    await expect(db.query("UPDATE public.admin_tool_favorites SET deleted_at = NULL WHERE id = $1", [unmarked.rows[0].id])).rejects.toMatchObject({
      code: "23505",
    });
  });

  it("keeps a person in their own tenant (foreign key), one active row per person and tool, and the registry's id shape", async () => {
    await expect(
      db.query("INSERT INTO public.admin_tool_favorites (tenant_id, user_id, tool_id) VALUES ($1, $2, 'arco')", [a.id, b.admin.userId]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      db.query("INSERT INTO public.admin_tool_favorites (tenant_id, user_id, tool_id) VALUES ($1, $2, 'manage-roles')", [a.id, otherAdmin.userId]),
    ).rejects.toMatchObject({ code: "23505" });
    for (const toolId of ["ARCO", "a b", "../arco", "", "x".repeat(64)]) {
      const { error } = await a.admin.client.from("admin_tool_favorites").insert({ tenant_id: a.id, user_id: a.admin.userId, tool_id: toolId });
      expect(error?.code, toolId).toBe("23514");
    }
  });
});

describe("admin_tool_favorites: each person's own rows, in their own tenant (D62)", () => {
  it("shows a person only their own favorites: not another administrator's, not another tenant's", async () => {
    const seen = async (user: TestUser) => {
      const { data, error } = await user.client.from("admin_tool_favorites").select("tenant_id, user_id, tool_id");
      expect(error).toBeNull();
      return (data ?? []).map((r) => `${r.tenant_id === a.id ? "a" : "b"}:${r.tool_id}`).sort();
    };
    expect(await seen(otherAdmin)).toEqual(["a:manage-roles"]);
    expect(await seen(a.admin)).toEqual([]);
    expect(await seen(a.employee)).toEqual([]);
    expect(await seen(b.admin)).toEqual(["b:arco"]);
    const anon = await world.anon.from("admin_tool_favorites").select("tool_id");
    expect(anon.error?.code).toBe("42501");
  });

  it("refuses writing a favorite for another person or in another tenant", async () => {
    for (const row of [
      { tenant_id: a.id, user_id: otherAdmin.userId, tool_id: "arco" },
      { tenant_id: b.id, user_id: b.admin.userId, tool_id: "audit-log" },
      { tenant_id: b.id, user_id: a.admin.userId, tool_id: "audit-log" },
    ]) {
      const { error } = await a.admin.client.from("admin_tool_favorites").insert(row);
      expect(error?.code).toBe("42501");
    }
    // Another person's row: the update reaches no row (RLS), and theirs stays as it was.
    const { data, error } = await a.admin.client
      .from("admin_tool_favorites")
      .update({ deleted_at: new Date().toISOString() })
      .eq("user_id", otherAdmin.userId)
      .select("id");
    expect(error).toBeNull();
    expect(data).toEqual([]);
    const other = await b.admin.client.from("admin_tool_favorites").update({ deleted_at: new Date().toISOString() }).eq("tenant_id", a.id).select("id");
    expect(other.data).toEqual([]);
    expect((await stored(a.id)).find((r) => r.user_id === otherAdmin.userId)).toMatchObject({ tool_id: "manage-roles", deleted: false });
  });

  it("refuses moving a row to another tool, person or tenant (only deleted_at is updatable)", async () => {
    for (const change of [{ tool_id: "arco" }, { user_id: a.admin.userId }, { tenant_id: b.id }]) {
      const { error } = await otherAdmin.client.from("admin_tool_favorites").update(change).eq("tool_id", "manage-roles");
      expect(error?.code).toBe("42501");
    }
  });

  it("never deletes a row: not one's own, not another person's, not another tenant's", async () => {
    const before = [...(await stored(a.id)), ...(await stored(b.id))];
    const own = await otherAdmin.client.from("admin_tool_favorites").delete().eq("tool_id", "manage-roles");
    expect(own.error?.code).toBe("42501");
    const others = await a.admin.client.from("admin_tool_favorites").delete().eq("user_id", otherAdmin.userId);
    expect(others.error?.code).toBe("42501");
    const otherTenant = await a.admin.client.from("admin_tool_favorites").delete().eq("tenant_id", b.id);
    expect(otherTenant.error?.code).toBe("42501");
    expect([...(await stored(a.id)), ...(await stored(b.id))]).toEqual(before);
  });
});

describe("usableAdminTools and the pages, with the real can() (D62)", () => {
  it("gives a person without admin_center.access no tool, and the layout, the hub and a tool's page answer 404", async () => {
    signIn(a, a.employee);
    expect(await usableAdminTools(a.employee.userId, a.id)).toEqual([]);
    expect(await blocked(() => AdminCenterLayout({ children: null }))).toBe("NOT_FOUND");
    expect(await blocked(() => AdminCenterPage())).toBe("NOT_FOUND");
    expect(await blocked(() => AuditLogPage())).toBe("NOT_FOUND");
  });

  it("lists to an administrator the tools of their permissions only; a tool's page without its permission answers 404", async () => {
    signIn(a, a.admin);
    // D66 (PR 5c): «Gestionar datos» through ec.manage_event_reasons (edit), which the world's admin role holds
    // (PR 5d: and ec.manage_job_structure); the role has no ec.manage_org_structure. PR 5e: «Configurar objetos»
    // through admin.manage_object_config (edit).
    expect((await usableAdminTools(a.admin.userId, a.id)).map((tool) => tool.id)).toEqual([
      "modules", "picklists", "manage-data", "configure-objects", "manage-roles", "manage-groups", "user-permissions", "audit-log", "arco",
    ]);
    // admin.manage_config is not the admin role's here: rate limits are neither listed nor open.
    expect(await blocked(() => RateLimitsPage())).toBe("NOT_FOUND");
    expect(await blocked(() => AuditLogPage())).toBe("rendered");
  });

  it("gives ⌘K the same tools as the hub: none to an employee, and only an administrator's own", async () => {
    signIn(a, a.employee);
    expect(await paletteToolIds()).toEqual([]);
    signIn(a, a.admin);
    // Rate limits (admin.manage_config) are not the admin role's here: not in ⌘K either.
    // D66 (PR 5c): «Gestionar datos» too, through ec.manage_event_reasons, as in the hub; PR 5e: «Configurar objetos».
    expect(await paletteToolIds()).toEqual([
      "modules", "picklists", "manage-data", "configure-objects", "manage-roles", "manage-groups", "user-permissions", "audit-log", "arco",
    ]);
  });
});

describe("a person with admin.manage_theme alone (D18, PR 7c)", () => {
  it("lists and opens only «Tema», in the hub and in ⌘K, without the hub's summary or any other tool", async () => {
    const editor = await world.addMember(a.id, "employee");
    await world.grantRoleTo(a.id, await world.createCustomRole(a.id, [["admin.manage_theme", "edit"]], "self"), editor.userId);
    signIn(a, editor);
    expect((await usableAdminTools(editor.userId, a.id)).map((tool) => tool.id)).toEqual(["theme"]);
    expect(await paletteToolIds()).toEqual(["theme"]);
    expect(await blocked(() => AdminCenterLayout({ children: null }))).toBe("rendered");
    // The hub hands its tools to Hub; the summary (counts of the tenant's people and activity) is not theirs to see.
    const page = layoutElements(await AdminCenterPage());
    const hubTools = page.find((element) => Array.isArray(element.props.tools))?.props.tools as { id: string }[];
    expect(hubTools.map((tool) => tool.id)).toEqual(["theme"]);
    const summary = (tree: TreeElement[]) => tree.some((element) => typeof element.type === "function" && element.type.name === "Summary");
    expect(summary(page)).toBe(false);
    signIn(a, a.admin);
    expect(summary(layoutElements(await AdminCenterPage()))).toBe(true);
    signIn(a, editor);
    expect(await blocked(() => AuditLogPage())).toBe("NOT_FOUND");
    expect(await blocked(() => RateLimitsPage())).toBe("NOT_FOUND");
  });
});

/** The tools the protected layout hands to ⌘K (through ProtectedShell's tools prop), for the signed-in person. */
async function paletteToolIds(): Promise<string[]> {
  const found = layoutElements(await ProtectedLayout({ children: null })).filter((element) => element.type === ProtectedShell);
  expect(found).toHaveLength(1);
  return (found[0].props.tools as { id: string }[]).map((tool) => tool.id);
}

type TreeElement = { type: unknown; props: Record<string, unknown> };

/** Every element of the tree the layout returns (not rendered further), reached through any prop. */
function layoutElements(node: unknown): TreeElement[] {
  if (Array.isArray(node)) return node.flatMap(layoutElements);
  if (!node || typeof node !== "object" || !("props" in node) || !("type" in node)) return [];
  const element = node as TreeElement;
  return [element, ...Object.values(element.props).flatMap(layoutElements)];
}

describe("the protected layout's own output (D41, PR 5e)", () => {
  // React Flight sends any element past about 3,200 characters of a row in a later row; under an
  // HTML element, the bundled React's replay of that element fails its hydration (see ProtectedShell).
  it("holds only components, no HTML element, and hands the page to ProtectedShell, for an employee and for an administrator with ⌘K tools", async () => {
    const page = createElement(function Page() {
      return null;
    });
    for (const [person, hasTools] of [[a.employee, false], [a.admin, true]] as const) {
      signIn(a, person);
      const elements = layoutElements(await ProtectedLayout({ children: page }));
      const shells = elements.filter((element) => element.type === ProtectedShell);
      expect(shells).toHaveLength(1);
      // The page is ProtectedShell's own child: no element of the layout sits between them.
      expect(shells[0].props.children).toBe(page);
      // The administrator's tools are what makes the layout's row long enough to be split.
      expect((shells[0].props.tools as unknown[]).length > 0).toBe(hasTools);
      expect(elements.filter((element) => typeof element.type === "string").map((element) => element.type)).toEqual([]);
    }
  });
});

describe("setAdminToolFavorite and loadFavoriteToolIds (D62)", () => {
  it("marks, unmarks and marks again with a new row; no row is ever deleted", async () => {
    signIn(a, a.admin);
    const mine = async () => (await stored(a.id)).filter((r) => r.user_id === a.admin.userId && r.tool_id === "arco");
    expect(await setAdminToolFavorite({ toolId: "arco", favorite: true })).toEqual({ favorite: true });
    const [first] = await mine();
    expect(first).toMatchObject({ tool_id: "arco", deleted: false });
    expect(await loadFavoriteToolIds()).toEqual({ data: ["arco"], error: null });

    expect(await setAdminToolFavorite({ toolId: "arco", favorite: false })).toEqual({ favorite: false });
    expect(await mine()).toEqual([{ ...first, deleted: true }]);
    expect(await loadFavoriteToolIds()).toEqual({ data: [], error: null });

    // Marking twice, as a double click would, keeps one active row; the unmarked one stays.
    expect(await setAdminToolFavorite({ toolId: "arco", favorite: true })).toEqual({ favorite: true });
    expect(await setAdminToolFavorite({ toolId: "arco", favorite: true })).toEqual({ favorite: true });
    const rows = await mine();
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({ ...first, deleted: true });
    expect(rows.filter((r) => !r.deleted)).toHaveLength(1);
    expect(rows.find((r) => !r.deleted)?.id).not.toBe(first.id);
    expect(await loadFavoriteToolIds()).toEqual({ data: ["arco"], error: null });

    // Through the Data API, as the person: clearing deleted_at on the unmarked row while another is active is refused.
    const { error } = await a.admin.client.from("admin_tool_favorites").update({ deleted_at: null }).eq("id", first.id);
    expect(error?.code).toBe("23505");
    expect(await mine()).toEqual(rows);
  });

  it("throws any error but an active favorite's: here RLS refusing a row for another tenant", async () => {
    signIn(a, a.admin);
    await expect(setFavorite(a.admin.client, { tenantId: b.id, userId: a.admin.userId }, "arco", true)).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("refuses a tool the person may not use, an unknown id and a person without the Admin Center, writing nothing", async () => {
    const before = await stored(a.id);
    signIn(a, a.admin);
    expect(await setAdminToolFavorite({ toolId: "rate-limits", favorite: true })).toEqual({ error: messages.adminCenter.hub.favoriteError });
    expect(await setAdminToolFavorite({ toolId: "payroll", favorite: true })).toEqual({ error: messages.adminCenter.hub.favoriteError });
    expect(await setAdminToolFavorite({ toolId: "arco", favorite: "yes" })).toEqual({ error: messages.adminCenter.hub.favoriteError });
    signIn(a, a.employee);
    expect(await setAdminToolFavorite({ toolId: "arco", favorite: true })).toEqual({ error: messages.adminCenter.hub.favoriteError });
    expect(await stored(a.id)).toEqual(before);
  });

  it("refuses an aal1 session before reading anything, even an administrator's (an action can be posted from any path)", async () => {
    const before = await stored(a.id);
    signIn(a, a.admin);
    mockGetClaims.mockResolvedValue({ userId: a.admin.authId, email: a.admin.email, tenantId: a.id, appRole: null, aal: "aal1" });
    expect(await setAdminToolFavorite({ toolId: "arco", favorite: false })).toEqual({ error: messages.adminCenter.hub.favoriteNeedsMfa });
    expect(await stored(a.id)).toEqual(before);
  });

  it("reads only the person's own favorites, in their tenant", async () => {
    signIn(a, otherAdmin);
    expect(await loadFavoriteToolIds()).toEqual({ data: ["manage-roles"], error: null });
    signIn(b, b.admin);
    expect(await loadFavoriteToolIds()).toEqual({ data: ["arco"], error: null });
    signIn(a, a.employee);
    expect(await loadFavoriteToolIds()).toEqual({ data: [], error: null });
  });
});

describe("a favorite the person may no longer use never shows (D62)", () => {
  it("leaves out an id the registry no longer has, and the hub shows no tool the person may not use", async () => {
    // Rows as a retired tool or a revoked permission would leave them: 'payroll' is not in the registry (it passes
    // the CHECK), and the world's admin role has no admin.manage_config, so 'rate-limits' is not usable.
    await db.query(
      `INSERT INTO public.admin_tool_favorites (tenant_id, user_id, tool_id) VALUES ($1, $2, 'payroll'), ($1, $2, 'rate-limits')`,
      [b.id, b.admin.userId],
    );
    signIn(b, b.admin);
    const favorites = await loadFavoriteToolIds();
    expect(favorites.error).toBeNull();
    expect([...(favorites.data ?? [])].sort()).toEqual(["arco", "rate-limits"]);

    const tools = (await usableAdminTools(b.admin.userId, b.id)).map(toToolView);
    const html = renderToStaticMarkup(
      createElement(ToastProvider, null, createElement(AdminHub, { tools, favorites: favorites.data ?? [], favoritesError: null, setFavorite: async () => ({}) })),
    );
    const favoritesSection = html.slice(html.indexOf('id="admin-favorites"'), html.indexOf('id="admin-tools"'));
    expect(favoritesSection).toContain('href="/admin-center/arco"');
    expect(favoritesSection).not.toContain("rate-limits");
    expect(html).not.toContain("/admin-center/rate-limits");
    expect(html).not.toContain("payroll");
  });

  it("offers no favorite buttons when the favorites could not be read: their state would be a guess", async () => {
    signIn(b, b.admin);
    const tools = (await usableAdminTools(b.admin.userId, b.id)).map(toToolView);
    const html = renderToStaticMarkup(
      createElement(ToastProvider, null, createElement(AdminHub, { tools, favorites: [], favoritesError: "No pudimos cargar tus favoritos.", setFavorite: async () => ({}) })),
    );
    expect(html).not.toContain("aria-pressed");
    expect(html).toContain('href="/admin-center/arco"');
  });
});

describe("the same tool marked twice at once, and a person with only some tools (D62)", () => {
  it("keeps one active favorite when two marks race (a double click, two tabs)", async () => {
    signIn(b, b.admin);
    const results = await Promise.all([
      setAdminToolFavorite({ toolId: "audit-log", favorite: true }),
      setAdminToolFavorite({ toolId: "audit-log", favorite: true }),
    ]);
    expect(results).toEqual([{ favorite: true }, { favorite: true }]);
    expect((await stored(b.id)).filter((r) => r.tool_id === "audit-log" && !r.deleted)).toHaveLength(1);
  });

  it("neither lists ARCO nor opens it, by URL or in ⌘K, to an administrator without arco.manage", async () => {
    // Runs last: it takes arco.manage away from b's administrators.
    await db.query("DELETE FROM public.role_permissions WHERE tenant_id = $1 AND role_id = $2 AND permission_key = 'arco.manage'", [
      b.id,
      b.adminRoleId,
    ]);
    signIn(b, b.admin);
    const ids = (await usableAdminTools(b.admin.userId, b.id)).map((tool) => tool.id);
    expect(ids).toContain("audit-log");
    expect(ids).not.toContain("arco");
    expect(await paletteToolIds()).toEqual(ids);
    expect(await blocked(() => ArcoPage({ searchParams: Promise.resolve({}) }))).toBe("NOT_FOUND");
    expect(await blocked(() => AuditLogPage())).toBe("rendered");
  });
});
