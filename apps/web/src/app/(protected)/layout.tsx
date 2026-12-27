import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { requireAuth, tokenSecondsLeft } from "@/lib/supabase/claims";
import { getModuleFlags } from "@/lib/tenant/get-module-flags";
import type { ModuleFlags } from "@/lib/tenant/module-flags";
import { canMany } from "@/lib/authz/can";
import { NAV_ITEMS, filterNavByFlags } from "@/lib/navigation/nav-config";
import { SIDEBAR_COOKIE, isSidebarCollapsed } from "@/lib/navigation/shell";
import { SignOutButton, type ShellNavItem } from "@/components/navigation/app-navigation";
import type { PaletteTool } from "@/components/navigation/command-palette";
import { ProtectedShell } from "@/components/navigation/protected-shell";
import { getBarBrand } from "@/lib/theme/bar-brand";
import { getGlassBackground } from "@/lib/theme/glass-background";
import { usableAdminTools } from "@/lib/admin-center/access";
import { ReloadNotice } from "@/components/navigation/reload-notice";
import { SessionKeeper } from "@/components/navigation/session-keeper";
import { CurrentUserUnavailable, getCurrentUser, getDisplayPreferences, type CurrentUser } from "@/lib/auth/current-user";
import { stepTenantRefused } from "@/lib/auth/session-tenant";
import { MotionProvider } from "@/components/ui/motion";
import { ToastProvider } from "@/components/ui/toast";
import { LoadError } from "@/components/ui/load-error";

const SIDEBAR_PERMISSION_KEYS = [
  ...new Set(
    NAV_ITEMS.map((i) => i.permissionKey).filter(Boolean) as string[],
  ),
];

// D41: one shell for every protected page. The menu only hides what the user
// cannot open; each page still enforces its own module flag and can() on the
// server, whatever the menu shows.
export default async function ProtectedLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const claims = await requireAuth();
  // D68 (item 4's amendment of D21): the middleware lets a token that must take the MFA step reach
  // it without the tenant lookup. Here, outside the pages' loading boundary (a 404 status), the step
  // refuses a suspended tenant, looked up through users.auth_uid.
  if (await stepTenantRefused(claims)) notFound();

  let moduleFlags: ModuleFlags | null = null;
  if (claims.tenantId) {
    moduleFlags = await getModuleFlags(claims.tenantId);
  }

  const grantedPermissions: string[] = [];
  // D62: the Admin Center's tools in ⌘K, the same list and permissions as the hub.
  let adminTools: PaletteTool[] = [];

  if (claims.tenantId) {
    let bizUser: CurrentUser | null;
    try {
      bizUser = await getCurrentUser();
    } catch (error) {
      // D45: without the employee row there is no menu to build and no page to
      // show; the person sees the error with its request id, not the login.
      if (error instanceof CurrentUserUnavailable) return <UnavailableShell message={error.userMessage} />;
      throw error;
    }

    if (bizUser) {
      const results = await canMany(bizUser.id, SIDEBAR_PERMISSION_KEYS, "view");
      for (const [key, result] of results) {
        if (result.allowed) grantedPermissions.push(key);
      }
      adminTools = (await usableAdminTools(bizUser.id, claims.tenantId)).map(({ id, name, synonyms, section, href }) => ({
        id,
        name,
        synonyms,
        section,
        href,
      }));
    }
  }

  // D18 (PR 7c): «Administración» also shows to whoever may use a tool that opens without admin_center.access («Tema»).
  if (adminTools.length > 0) grantedPermissions.push("admin_center.access");
  const items: ShellNavItem[] = filterNavByFlags(NAV_ITEMS, moduleFlags, new Set(grantedPermissions)).map(
    ({ href, label, shortLabel }) => ({ href, label, shortLabel }),
  );
  const collapsed = isSidebarCollapsed((await cookies()).get(SIDEBAR_COOKIE)?.value);
  // D18 (PR 7e-2a): the tenant's logo in the bar, for every session of it; none keeps Scalia's mark.
  const brand = claims.tenantId ? await getBarBrand(claims.tenantId) : null;
  // D18, D40 (PR 7f-2): the image behind Glass's layer, only while the published preset is Glass; none keeps the gradient.
  const glassImage = claims.tenantId ? await getGlassBackground(claims.tenantId) : null;

  // D18, D51 (PR 7h-1): the person's own «Reducir siempre»; the CSS motion follows <html data-motion> (globals.css).
  const alwaysReduce = (await getDisplayPreferences())?.motion === "reduce";

  return (
    <MotionProvider alwaysReduce={alwaysReduce}>
    <ToastProvider>
    {/* D59 (PR 7): what a saved change that reloaded the page did, said once it has loaded. */}
    <ReloadNotice />
    {/* D67 (PR 5i): renews the session before its token expires while the person uses the page. */}
    <SessionKeeper expiresIn={tokenSecondsLeft(claims)} />
    {/* One client element with plain data: see ProtectedShell on why the shell is not markup here. */}
    <ProtectedShell
      items={items}
      tools={adminTools}
      people={items.some((item) => item.href === "/employees")}
      initialCollapsed={collapsed}
      brand={brand}
      glassImage={glassImage}
    >
      {children}
    </ProtectedShell>
    </ToastProvider>
    </MotionProvider>
  );
}

/** D45: the shell without menu or page, when the signed-in person's employee row could not be read. */
function UnavailableShell({ message }: { message: string }) {
  return (
    <div className="min-h-dvh bg-canvas">
      <header data-app-header className="sticky top-0 z-(--z-app-header) flex h-(--app-header-height) items-center gap-3 border-b border-line bg-header px-4 md:px-6">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-sm font-bold text-on-accent" aria-hidden="true">
          S
        </div>
        <span className="text-lg font-bold text-on-header">Scalia HR</span>
        <div className="ml-auto">
          <SignOutButton />
        </div>
      </header>
      <main id="contenido" tabIndex={-1} className="mx-auto max-w-md px-4 pt-12 focus:outline-none">
        <h1 className="mb-4 text-center text-lg font-semibold text-fg">Algo salió mal</h1>
        <LoadError message={message} />
      </main>
    </div>
  );
}
