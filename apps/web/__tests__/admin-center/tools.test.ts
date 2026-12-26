import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * D62 (Phase 11, PR 1): the Admin Center's tool registry. Each tool's route is
 * a page under /admin-center, and that page asks can() for the registry's own
 * permission and action, and refuses without it (D41: the hub only lists; each
 * page is its own guard). usableAdminTools lists a tool only with
 * admin_center.access and the tool's permission with its action.
 */

const state = { perms: new Set<string>(), asked: [] as string[] };
const claims = { userId: "auth-1", tenantId: "tenant-1", appRole: "employee", aal: "aal2" };
const grantKey = (key: string, action: string) => `${key}:${action}`;

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/claims", () => ({
  requireAuth: vi.fn(async () => claims),
  requireAal2: vi.fn(async () => claims),
  getClaims: vi.fn(async () => claims),
}));
vi.mock("@/lib/auth/current-user", () => ({
  getCurrentUser: vi.fn(async () => ({ id: "user-1", tenant_id: "tenant-1", position_id: null })),
}));
vi.mock("@/lib/authz/can", () => ({
  can: vi.fn(async (_user: string, key: string, action: string) => {
    state.asked.push(grantKey(key, action));
    return { allowed: state.perms.has(grantKey(key, action)) };
  }),
  canMany: vi.fn(async (_user: string, keys: string[], action: string) => {
    state.asked.push(...keys.map((key) => grantKey(key, action)));
    return new Map(keys.map((key) => [key, { allowed: state.perms.has(grantKey(key, action)) }]));
  }),
}));
// D64: every module on, so the hub's modules are all active.
vi.mock("@/lib/tenant/get-module-flags", async () => {
  const { MODULE_FLAG_KEYS, toModuleFlags } = await import("@/lib/tenant/module-flags");
  return { getModuleFlags: vi.fn(async () => toModuleFlags(Object.fromEntries(MODULE_FLAG_KEYS.map((k) => [k, true])))) };
});
vi.mock("@/lib/tenant/modules-view", () => ({ loadModulesView: vi.fn(async () => ({ modules: [], error: null })) }));
vi.mock("@/components/module-manager", () => ({ default: () => null }));
vi.mock("@/lib/picklists/admin-view", () => ({ loadPicklistList: vi.fn(async () => ({ picklists: [], error: null })) }));
vi.mock("@/components/picklist-list", () => ({ default: () => null }));
vi.mock("@/lib/mdf/admin-view", () => ({ loadMdfCounts: vi.fn(async () => ({ counts: {}, error: null })) }));
vi.mock("@/lib/mdf/config-read", () => ({ loadConfigOverview: vi.fn(async () => ({ byObject: {}, error: null })) }));
vi.mock("@/lib/rate-limit", () => ({ limitRead: vi.fn(async () => null) }));
// D66 (PR 5g): «Avisos de la empresa» reads the texts' status, the emails' language and the company's defaults.
vi.mock("@/lib/notifications/templates-read", async () => {
  const { NOTIFICATION_EVENTS } = await import("@scaliahr/email/notification-events");
  const none = { published: null, draft: null };
  return {
    loadTemplateOverview: vi.fn(async () => ({
      byEvent: Object.fromEntries(NOTIFICATION_EVENTS.map((event) => [event, { "es-MX": none, "en-US": none }])),
      error: null,
    })),
    loadEmailLocale: vi.fn(async () => "es-MX"),
    loadTemplateEditor: vi.fn(async () => ({ published: null, draft: null, error: null })),
  };
});
vi.mock("@/lib/notifications/preferences", async () => {
  const { NOTIFICATION_EVENTS } = await import("@scaliahr/email/notification-events");
  const company = Object.fromEntries(NOTIFICATION_EVENTS.map((event) => [event, { email: true, push: false }]));
  return { loadPreferences: vi.fn(async () => ({ data: { company, person: {} }, error: null })) };
});
vi.mock("@/components/notifications/preferences-form", () => ({ PreferencesForm: () => "company-defaults-form" }));
vi.mock("@/components/notifications/template-editor", () => ({ default: () => "template-editor" }));
// D68 (PR 6a): «Configuración de la empresa» reads the tenant's zone and language.
vi.mock("@/lib/tenant/company-settings-read", () => ({
  loadCompanySettings: vi.fn(async () => ({ settings: { timeZone: "America/Mexico_City", locale: "es" }, error: null })),
}));
vi.mock("@/components/company-settings-form", () => ({
  CompanySettingsForm: ({ canEdit }: { canEdit: boolean }) => (canEdit ? "company-settings-edit" : "company-settings-read-only"),
}));
// D68 (PR 6b-3): «Contraseña e inicio de sesión» reads the tenant's policy as prisma_app.
vi.mock("@/lib/auth/login-policy-admin", () => ({
  loadLoginPolicy: vi.fn(async () => ({
    settings: {
      minLength: 8,
      requireSymbol: false,
      maxAgeDays: null,
      mfaRequiredFor: "admins",
      loginIdentifier: "email",
      lockoutThreshold: 5,
      lockoutStepsMinutes: [1, 5, 15],
      selfServiceResetEnabled: true,
    },
    error: null,
  })),
  // D68 (PR 6c): the count of active accounts without a number, read only for whoever can edit.
  readLoginPolicyCount: vi.fn(async () => ({ success: true, data: { count: 0 } })),
}));
vi.mock("@/components/login-policy-form", () => ({
  LoginPolicyForm: ({ canEdit }: { canEdit: boolean }) => (canEdit ? "login-policy-edit" : "login-policy-read-only"),
}));
// D68 (PR 6d-1): «Cuentas de usuario» reads the tenant's locked accounts through locked_accounts().
vi.mock("@/lib/auth/user-accounts-admin", () => ({ loadLockedAccounts: vi.fn(async () => ({ accounts: [], error: null })) }));
vi.mock("@/lib/tenant/get-tenant-time-zone", () => ({
  getTenantTimeZone: vi.fn(async () => ({ timeZone: "America/Mexico_City", isFallback: false })),
  getSessionTimeZone: vi.fn(async () => "America/Mexico_City"),
}));
// D18 (PR 7c): «Tema» reads the tenant's theme versions as prisma_app.
vi.mock("@/lib/theme/theme-read", () => ({ loadThemeManager: vi.fn(async () => ({ draft: null, published: null, history: [], error: null })) }));
vi.mock("@/components/theme-manager", () => ({
  ThemeManager: ({ canEdit }: { canEdit: boolean }) => (canEdit ? "theme-edit" : "theme-read-only"),
}));
vi.mock("@/components/user-accounts-list", () => ({
  UserAccountsList: ({ canEdit }: { canEdit: boolean }) => (canEdit ? "user-accounts-edit" : "user-accounts-read-only"),
}));
// Any query resolves to one row: the guards must refuse before the data matters.
const query: unknown = new Proxy(() => query, {
  get: (_t, prop) =>
    prop === "then"
      ? (resolve: (v: unknown) => void) => resolve({ data: { id: "user-1" }, error: null, count: 0 })
      : () => query,
});
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn(async () => ({ from: () => query, rpc: () => query })) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const { ADMIN_SECTIONS, ADMIN_TOOLS, ADMIN_TOOL_IDS, adminToolIdSchema } = await import("@/lib/admin-center/tools");
const { usableAdminTools } = await import("@/lib/admin-center/access");

const PROTECTED = path.resolve(__dirname, "../../src/app/(protected)");
const PAGES: Record<string, () => Promise<{ default: unknown }>> = {
  "rate-limits": () => import("@/app/(protected)/admin-center/rate-limits/page"),
  "company-settings": () => import("@/app/(protected)/admin-center/company-settings/page"),
  modules: () => import("@/app/(protected)/admin-center/modules/page"),
  picklists: () => import("@/app/(protected)/admin-center/picklists/page"),
  "manage-data": () => import("@/app/(protected)/admin-center/manage-data/page"),
  "configure-objects": () => import("@/app/(protected)/admin-center/configure-objects/page"),
  "manage-roles": () => import("@/app/(protected)/admin-center/manage-roles/page"),
  "manage-groups": () => import("@/app/(protected)/admin-center/manage-groups/page"),
  "user-permissions": () => import("@/app/(protected)/admin-center/user-permissions/page"),
  "audit-log": () => import("@/app/(protected)/admin-center/audit-log/page"),
  "login-policy": () => import("@/app/(protected)/admin-center/login-policy/page"),
  "user-accounts": () => import("@/app/(protected)/admin-center/user-accounts/page"),
  arco: () => import("@/app/(protected)/admin-center/arco/page"),
  workflows: () => import("@/app/(protected)/admin-center/workflows/page"),
  "notification-defaults": () => import("@/app/(protected)/admin-center/notifications/page"),
  theme: () => import("@/app/(protected)/admin-center/theme/page"),
};

type Guarded = (props: Record<string, unknown>) => unknown;

/** "blocked: …" when the server refused the page, "rendered" when it would show it. */
async function open(toolId: string): Promise<string> {
  const Page = (await PAGES[toolId]()).default as Guarded;
  try {
    const element = await Page({ searchParams: Promise.resolve({}), params: Promise.resolve({}) });
    const html = renderToStaticMarkup(element as React.ReactElement);
    return html.includes("Acceso denegado") ? "blocked: access denied" : "rendered";
  } catch (error) {
    const message = (error as Error).message;
    if (message.startsWith("REDIRECT") || message === "NOT_FOUND") return `blocked: ${message}`;
    throw error;
  }
}

const everything = () =>
  new Set([grantKey("admin_center.access", "view"), ...ADMIN_TOOLS.map((tool) => grantKey(tool.permission.key, tool.permission.action))]);

beforeEach(() => {
  state.perms = everything();
  state.asked = [];
});

describe("the Admin Center's tool registry (D62)", () => {
  it("keeps each section's tools together, in the hub's order of sections, as the search lists them (PR 7c)", () => {
    const sections = ADMIN_TOOLS.map((tool) => tool.section);
    expect(sections).toEqual([...sections].sort((a, b) => ADMIN_SECTIONS.indexOf(a) - ADMIN_SECTIONS.indexOf(b)));
  });

  it("has one entry per id, each under /admin-center with a page of its own", () => {
    expect(ADMIN_TOOLS.map((tool) => tool.id)).toEqual([...ADMIN_TOOL_IDS]);
    expect(new Set(ADMIN_TOOLS.map((tool) => tool.href)).size).toBe(ADMIN_TOOLS.length);
    expect(Object.keys(PAGES).sort()).toEqual([...ADMIN_TOOL_IDS].sort());
    for (const tool of ADMIN_TOOLS) {
      expect(tool.href).toMatch(/^\/admin-center\/[a-z-]+$/);
      expect(existsSync(path.join(PROTECTED, tool.href, "page.tsx")), tool.href).toBe(true);
      expect(adminToolIdSchema.safeParse(tool.id).success).toBe(true);
      // The favorites' CHECK (20261205010000_d62_admin_tool_favorites.sql) takes every id.
      expect(tool.id).toMatch(/^[a-z][a-z0-9-]{0,62}$/);
    }
  });

  it("keeps the loading boundaries that let a link back to the hub or to the workflows' list, or between «Tema» and its assistant, finish", () => {
    // D62: without them, going back sometimes never committed (the e2e
    // «Volver a Administración», «del editor a la lista» and «de «Tema» al
    // asistente y de vuelta» catch it by chance;
    // this catches their removal every time).
    for (const segment of ["admin-center", "admin-center/workflows", "admin-center/theme"]) {
      expect(existsSync(path.join(PROTECTED, segment, "loading.tsx")), segment).toBe(true);
    }
  });

  /**
   * D62, D18: the segments that need a loading.tsx, from the paths of the pages: those where a link can change what hangs
   * from them, because more than one thing does (the segment's own page counts) or because it is dynamic ([id]).
   */
  function segmentsToLoad(pages: readonly string[]): string[] {
    const below = new Map<string, Set<string>>();
    for (const page of pages) {
      const parts = page.split("/");
      parts.forEach((child, depth) => {
        const segment = parts.slice(0, depth).join("/");
        below.set(segment, (below.get(segment) ?? new Set()).add(child));
      });
    }
    return [...below].filter(([, children]) => children.size > 1 || [...children].some((child) => child.startsWith("["))).map(([segment]) => segment);
  }

  /** No link goes between its two pages: each sends a person to the other by itself. Measured, it never failed (D18). */
  const WITHOUT_LINKS = ["mfa"];

  it("keeps a loading boundary in every protected segment where a page hangs from another, read from the pages themselves", () => {
    const pages = readdirSync(PROTECTED, { recursive: true, encoding: "utf-8" })
      .map((file) => file.split(path.sep).join("/"))
      .filter((file) => path.posix.basename(file) === "page.tsx");
    const segments = segmentsToLoad(pages);
    // The walk reads the app: a list and its detail, a page two levels down and one outside the Admin Center are there.
    expect(segments).toEqual(expect.arrayContaining(["admin-center/picklists", "admin-center/manage-data/[object]", "employees"]));
    expect(segments.filter((segment) => !existsSync(path.join(PROTECTED, segment, "loading.tsx")))).toEqual(WITHOUT_LINKS);
  });

  it("asks for that boundary for a new page that hangs from another or next to it, and not for a page alone", () => {
    expect(segmentsToLoad(["list/page.tsx", "list/[id]/page.tsx"])).toEqual(["list"]);
    expect(segmentsToLoad(["list/page.tsx", "list/new/first/page.tsx"])).toEqual(["list"]);
    expect(segmentsToLoad(["list/page.tsx", "list/[id]/[locale]/page.tsx"])).toEqual(["list", "list/[id]"]);
    expect(segmentsToLoad(["list/(group)/page.tsx", "list/new/page.tsx"])).toEqual(["list"]);
    expect(segmentsToLoad(["steps/one/page.tsx", "steps/two/page.tsx"])).toEqual(["steps"]);
    expect(segmentsToLoad(["alone/page.tsx"])).toEqual([]);
  });

  it("names every tool, with synonyms, in a section the hub shows", () => {
    for (const tool of ADMIN_TOOLS) {
      expect(tool.name.trim()).not.toBe("");
      expect(tool.description.trim()).not.toBe("");
      expect(tool.synonyms.length).toBeGreaterThan(0);
      expect(ADMIN_SECTIONS).toContain(tool.section);
    }
    // Only sections with a tool: no «próximamente».
    expect(new Set(ADMIN_TOOLS.map((tool) => tool.section))).toEqual(new Set(ADMIN_SECTIONS));
  });

  it("refuses unknown ids, as the favorites' action does", () => {
    for (const id of ["", "ARCO", "arco ", "../arco", "admin-center", 7]) {
      expect(adminToolIdSchema.safeParse(id).success).toBe(false);
    }
  });

  for (const tool of ADMIN_TOOLS) {
    it(`${tool.id}: the page asks for ${tool.permission.key} (${tool.permission.action}) and refuses without it`, async () => {
      state.perms.delete(grantKey(tool.permission.key, tool.permission.action));
      expect(await open(tool.id)).toMatch(/^blocked/);
      expect(state.asked).toContain(grantKey(tool.permission.key, tool.permission.action));
    });
  }
});

describe("usableAdminTools (D62)", () => {
  it("lists every tool with every permission, in the registry's order", async () => {
    expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual([...ADMIN_TOOL_IDS]);
  });

  it("lists nothing without admin_center.access, whatever else the person has, but the tools that open without it", async () => {
    state.perms.delete(grantKey("admin_center.access", "view"));
    // D18 (PR 7c): «Tema» is the only one, and it needs its own key.
    expect(ADMIN_TOOLS.filter((tool) => tool.withoutAdminCenter).map((tool) => tool.id)).toEqual(["theme"]);
    expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["theme"]);
    state.perms.delete(grantKey("admin.manage_theme", "view"));
    expect(await usableAdminTools("user-1", "tenant-1")).toEqual([]);
  });

  it("D18 (PR 7c): admin.manage_theme alone, at view or edit, opens «Tema» and the Admin Center for it only; view reads without a control that writes", async () => {
    const { messages } = await import("@/lib/i18n/es-MX");
    const { loadThemeManager } = await import("@/lib/theme/theme-read");
    const Layout = (await import("@/app/(protected)/admin-center/layout")).default as Guarded;
    const enters = async () => {
      try {
        renderToStaticMarkup((await Layout({ children: "inside" })) as React.ReactElement);
        return "rendered";
      } catch (error) {
        return (error as Error).message;
      }
    };
    for (const action of ["view", "edit"] as const) {
      state.perms = new Set([grantKey("admin.manage_theme", action)]);
      expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["theme"]);
      expect(await enters()).toBe("rendered");
      vi.mocked(loadThemeManager).mockClear();
      const Page = (await PAGES.theme()).default as Guarded;
      const html = renderToStaticMarkup((await Page({})) as React.ReactElement);
      // The read carries the session's tenant and user; RLS asks the key again.
      expect(loadThemeManager).toHaveBeenCalledWith({ userId: "auth-1", tenantId: "tenant-1" });
      if (action === "view") {
        expect(html).toContain(messages.themeManager.viewOnly);
        expect(html).toContain("theme-read-only");
        expect(html).not.toContain("theme-edit");
      } else {
        expect(html).not.toContain(messages.themeManager.viewOnly);
        expect(html).toContain("theme-edit");
      }
      // Every other tool's page is still its own guard.
      for (const other of ["rate-limits", "audit-log", "arco", "company-settings", "manage-roles"]) {
        expect(await open(other), other).toMatch(/^blocked/);
      }
    }
    // Neither key: the Admin Center is a 404, as before.
    state.perms = new Set();
    expect(await enters()).toBe("NOT_FOUND");
    expect(await open("theme")).toMatch(/^blocked/);
    // admin_center.access alone still enters, and lists no tool.
    state.perms = new Set([grantKey("admin_center.access", "view")]);
    expect(await enters()).toBe("rendered");
    expect(await usableAdminTools("user-1", "tenant-1")).toEqual([]);
  });

  it("leaves out a tool whose permission is missing, and asks for its action", async () => {
    state.perms.delete(grantKey("admin.manage_roles", "edit"));
    // View is not edit: manage-roles needs edit.
    state.perms.add(grantKey("admin.manage_roles", "view"));
    const ids = (await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id);
    expect(ids).not.toContain("manage-roles");
    expect(ids).toContain("audit-log");
  });

  it("D64: opens «Módulos activos» with the key's edit level alone, which its seeded roles hold", async () => {
    state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("admin.manage_modules", "edit")]);
    expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["modules"]);
    expect(await open("modules")).toBe("rendered");
    state.perms.delete(grantKey("admin.manage_modules", "edit"));
    expect(await usableAdminTools("user-1", "tenant-1")).toEqual([]);
    expect(await open("modules")).toMatch(/^blocked/);
  });

  it("D66 (PR 5c): opens «Gestionar datos» with ec.manage_event_reasons alone, at view or edit, and lists that object only", async () => {
    for (const action of ["view", "edit"]) {
      state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("ec.manage_event_reasons", action)]);
      expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["manage-data"]);
      const Page = (await PAGES["manage-data"]()).default as Guarded;
      const html = renderToStaticMarkup((await Page({})) as React.ReactElement);
      expect(html).toContain('href="/admin-center/manage-data/event_reason"');
      expect(html).not.toContain('href="/admin-center/manage-data/department"');
    }
    // The organization's key alone lists the four organization objects, never the reasons.
    state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("ec.manage_org_structure", "edit")]);
    const Page = (await PAGES["manage-data"]()).default as Guarded;
    const html = renderToStaticMarkup((await Page({})) as React.ReactElement);
    expect(html).toContain('href="/admin-center/manage-data/department"');
    expect(html).not.toContain('href="/admin-center/manage-data/event_reason"');
    // Neither key: no tool and no page.
    state.perms = new Set([grantKey("admin_center.access", "view")]);
    expect(await usableAdminTools("user-1", "tenant-1")).toEqual([]);
    expect(await open("manage-data")).toMatch(/^blocked/);
  });

  it("D66 (PR 5d): opens «Gestionar datos» with ec.manage_job_structure alone, at view or edit, and lists the three job structures only", async () => {
    for (const action of ["view", "edit"]) {
      state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("ec.manage_job_structure", action)]);
      expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["manage-data"]);
      const Page = (await PAGES["manage-data"]()).default as Guarded;
      const html = renderToStaticMarkup((await Page({})) as React.ReactElement);
      for (const object of ["job_family", "job_role", "job_classification"]) {
        expect(html).toContain(`href="/admin-center/manage-data/${object}"`);
      }
      expect(html).not.toContain('href="/admin-center/manage-data/department"');
      expect(html).not.toContain('href="/admin-center/manage-data/event_reason"');
    }
    // The organization's key no longer lists the job structures.
    state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("ec.manage_org_structure", "edit")]);
    const Page = (await PAGES["manage-data"]()).default as Guarded;
    const html = renderToStaticMarkup((await Page({})) as React.ReactElement);
    expect(html).toContain('href="/admin-center/manage-data/department"');
    expect(html).not.toContain('href="/admin-center/manage-data/job_family"');
  });

  it("D66 (PR 5g): opens «Avisos de la empresa» with admin.manage_notifications at view or edit; view reads the texts and the defaults without a control that writes", async () => {
    const { messages } = await import("@/lib/i18n/es-MX");
    const t = messages.notificationTemplates;
    const name = messages.notifications.events["workflow.assigned"].name;
    for (const action of ["view", "edit"] as const) {
      state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("admin.manage_notifications", action)]);
      expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["notification-defaults"]);
      const Page = (await PAGES["notification-defaults"]()).default as Guarded;
      const html = renderToStaticMarkup((await Page({})) as React.ReactElement);
      expect(html).toContain('href="/admin-center/notifications/workflow.assigned/es-MX"');
      expect(html).toContain('href="/admin-center/notifications/workflow.commented/en-US"');
      expect(html).toContain(t.emailLocale(t.localeNames["es-MX"]));
      if (action === "view") {
        expect(html).toContain(t.viewOnly);
        expect(html).toContain(t.view(name, t.localeNames["es-MX"]));
        expect(html).toContain(t.defaultsCaption);
        expect(html).not.toContain("company-defaults-form");
      } else {
        expect(html).not.toContain(t.viewOnly);
        expect(html).toContain(t.edit(name, t.localeNames["es-MX"]));
        expect(html).toContain("company-defaults-form");
      }
    }
    state.perms = new Set([grantKey("admin_center.access", "view")]);
    expect(await usableAdminTools("user-1", "tenant-1")).toEqual([]);
    expect(await open("notification-defaults")).toMatch(/^blocked/);
  });

  it("D66 (PR 5g): a notice's editor opens for a known event and locale with the key at view or edit, and is a 404 otherwise", async () => {
    const { default: EditorPage } = await import("@/app/(protected)/admin-center/notifications/[event]/[locale]/page");
    const openEditor = async (event: string, locale: string) => {
      try {
        const element = await EditorPage({ params: Promise.resolve({ event, locale }) });
        return renderToStaticMarkup(element as React.ReactElement);
      } catch (error) {
        return (error as Error).message;
      }
    };
    for (const action of ["view", "edit"]) {
      state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("admin.manage_notifications", action)]);
      expect(await openEditor("workflow.assigned", "en-US")).toContain("template-editor");
      for (const [event, locale] of [
        ["workflow.unknown", "es-MX"],
        ["workflow.assigned", "fr-FR"],
        ["workflow.assigned", "es"],
        ["../workflow.assigned", "es-MX"],
      ]) {
        expect(await openEditor(event, locale), `${event}/${locale}`).toBe("NOT_FOUND");
      }
    }
    state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("admin.manage_object_config", "edit")]);
    expect(await openEditor("workflow.assigned", "es-MX")).toBe("NOT_FOUND");
  });

  it("D68 (PR 6a): opens «Configuración de la empresa» with admin.manage_company_settings at view or edit; view reads without a control that writes", async () => {
    const { messages } = await import("@/lib/i18n/es-MX");
    for (const action of ["view", "edit"] as const) {
      state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("admin.manage_company_settings", action)]);
      expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["company-settings"]);
      const Page = (await PAGES["company-settings"]()).default as Guarded;
      const html = renderToStaticMarkup((await Page({})) as React.ReactElement);
      if (action === "view") {
        expect(html).toContain(messages.companySettings.viewOnly);
        expect(html).toContain("company-settings-read-only");
        expect(html).not.toContain("company-settings-edit");
      } else {
        expect(html).not.toContain(messages.companySettings.viewOnly);
        expect(html).toContain("company-settings-edit");
      }
    }
    // admin.manage_config (the old «Configuración del sistema») does not open it.
    state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("admin.manage_config", "edit")]);
    expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).not.toContain("company-settings");
    expect(await open("company-settings")).toMatch(/^blocked/);
  });

  it("D68 (PR 6b-3): opens «Contraseña e inicio de sesión» with admin.manage_login_policy at view or edit; view reads without a control that writes", async () => {
    const { messages } = await import("@/lib/i18n/es-MX");
    const { readLoginPolicyCount } = await import("@/lib/auth/login-policy-admin");
    for (const action of ["view", "edit"] as const) {
      vi.mocked(readLoginPolicyCount).mockClear();
      state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("admin.manage_login_policy", action)]);
      expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["login-policy"]);
      const Page = (await PAGES["login-policy"]()).default as Guarded;
      const html = renderToStaticMarkup((await Page({})) as React.ReactElement);
      if (action === "view") {
        expect(html).toContain(messages.loginPolicy.viewOnly);
        expect(html).toContain("login-policy-read-only");
        expect(html).not.toContain("login-policy-edit");
        // PR 6c: whoever only reads never runs the count (it refuses without the edit key).
        expect(readLoginPolicyCount).not.toHaveBeenCalled();
      } else {
        expect(html).not.toContain(messages.loginPolicy.viewOnly);
        expect(html).toContain("login-policy-edit");
        expect(readLoginPolicyCount).toHaveBeenCalledWith(expect.objectContaining({ aal: "aal2" }), "accounts_without_number");
      }
    }
    // Neither the Admin Center's other keys nor admin.manage_config open it.
    state.perms = new Set([
      grantKey("admin_center.access", "view"),
      grantKey("admin.manage_config", "edit"),
      grantKey("admin.manage_company_settings", "edit"),
    ]);
    expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).not.toContain("login-policy");
    expect(await open("login-policy")).toMatch(/^blocked/);
  });

  it("D68 (PR 6d-1): opens «Cuentas de usuario» with admin.manage_user_accounts at view or edit; view lists without a control that unlocks", async () => {
    const { messages } = await import("@/lib/i18n/es-MX");
    const { loadLockedAccounts } = await import("@/lib/auth/user-accounts-admin");
    for (const action of ["view", "edit"] as const) {
      vi.mocked(loadLockedAccounts).mockClear();
      state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("admin.manage_user_accounts", action)]);
      expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["user-accounts"]);
      const Page = (await PAGES["user-accounts"]()).default as Guarded;
      const html = renderToStaticMarkup((await Page({})) as React.ReactElement);
      expect(loadLockedAccounts).toHaveBeenCalledWith({ userId: "auth-1", tenantId: "tenant-1", aal: "aal2" });
      if (action === "view") {
        expect(html).toContain(messages.userAccounts.viewOnly);
        expect(html).toContain("user-accounts-read-only");
        expect(html).not.toContain("user-accounts-edit");
      } else {
        expect(html).not.toContain(messages.userAccounts.viewOnly);
        expect(html).toContain("user-accounts-edit");
      }
    }
    // At AAL1 the page reads nothing and says why (the middleware sends AAL1 to the second factor first).
    vi.mocked(loadLockedAccounts).mockClear();
    claims.aal = "aal1";
    try {
      const Page = (await PAGES["user-accounts"]()).default as Guarded;
      const html = renderToStaticMarkup((await Page({})) as React.ReactElement);
      expect(html).toContain(messages.userAccounts.errors.needsMfa);
      expect(html).not.toContain("user-accounts-edit");
      expect(loadLockedAccounts).not.toHaveBeenCalled();
    } finally {
      claims.aal = "aal2";
    }
    // Neither «Contraseña e inicio de sesión» nor the Admin Center's other keys open it.
    state.perms = new Set([
      grantKey("admin_center.access", "view"),
      grantKey("admin.manage_login_policy", "edit"),
      grantKey("admin.manage_config", "edit"),
      grantKey("admin.manage_roles", "edit"),
    ]);
    expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).not.toContain("user-accounts");
    expect(await open("user-accounts")).toMatch(/^blocked/);
  });

  it("D68 (PR 6b-3): «Configuración del sistema» is retired: no tool, no page, and admin.manage_config opens «Límites de solicitudes» only", async () => {
    expect(ADMIN_TOOL_IDS as readonly string[]).not.toContain("system-configuration");
    expect(adminToolIdSchema.safeParse("system-configuration").success).toBe(false);
    expect(existsSync(path.join(PROTECTED, "admin-center/system-configuration"))).toBe(false);
    state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("admin.manage_config", "edit")]);
    expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["rate-limits"]);
  });

  it("lists only ARCO for a person with only arco.manage", async () => {
    state.perms = new Set([grantKey("admin_center.access", "view"), grantKey("arco.manage", "view")]);
    expect((await usableAdminTools("user-1", "tenant-1")).map((tool) => tool.id)).toEqual(["arco"]);
  });
});
