import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";
import { redirect, notFound } from "next/navigation";
import { getCurrentUser } from "@/lib/auth/current-user";
import { messages } from "@/lib/i18n/es-MX";
import { StatCard, type StatTone } from "@/components/ui/stat-card";
import { LoadError } from "@/components/ui/load-error";
import { GroupsIcon, PermissionsIcon, PersonIcon, RolesIcon, type IconComponent } from "@/components/ui/icons";
import { firstError, queryErrorMessage } from "@/lib/errors/query-error";
import { AdminHub } from "@/components/admin-center/admin-hub";
import { usableAdminTools } from "@/lib/admin-center/access";
import { loadFavoriteToolIds } from "@/lib/admin-center/favorites";
import { toToolView, type AdminToolView } from "@/lib/admin-center/tools";
import { setAdminToolFavorite } from "./actions";

// D62 (Phase 11, PR 1): the Admin Center as a hub, as in SuccessFactors: the
// tool search, the person's favorites and the tools they may use, by section.
// The layout asks for AAL2 and admin_center.access; this page lists the
// tools of usableAdminTools and answers 404 when there is none, as it did
// when the person had none of its permissions. The blocks this page showed
// before (system configuration, rate limits, recent audit entries) are tools
// of their own now; the summary stays for whoever may use a tool besides ARCO,
// the permissions that showed it before (admin.manage_config,
// admin.view_audit_logs or admin.manage_roles). D18 (PR 7c): nor «Tema», which
// opens without admin_center.access: its holder sees only the tool.
const t = messages.adminCenter;

export const metadata: Metadata = { title: `${t.heading} · ${messages.app.name}` };

interface Stat {
  label: string;
  value: number | string;
  icon: IconComponent;
  tone: StatTone;
}

export default async function AdminCenterPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const bizUser = await getCurrentUser();
  if (!bizUser) redirect("/login");

  const tools = await usableAdminTools(bizUser.id, claims.tenantId);
  if (tools.length === 0) notFound();
  const showSummary = tools.some((tool) => tool.id !== "arco" && tool.id !== "theme");

  return (
    <div className="space-y-8">
      <div data-glass-strip>
        <h1 className="text-2xl font-bold text-fg">{t.heading}</h1>
        <p className="mt-1 text-sm text-fg-muted">{t.subheading}</p>
      </div>
      <Hub tools={tools.map(toToolView)} />
      {showSummary && <Summary />}
    </div>
  );
}

async function Hub({ tools }: { tools: readonly AdminToolView[] }) {
  const favorites = await loadFavoriteToolIds();
  return (
    <AdminHub
      tools={tools}
      favorites={favorites.data ?? []}
      favoritesError={favorites.error}
      setFavorite={setAdminToolFavorite}
    />
  );
}

async function Summary() {
  const supabase = await createClient();
  const [rolesRes, groupsRes, permsRes, usersRes] = await Promise.all([
    // D63: deactivated roles, groups and permissions are not counted.
    supabase.from("permission_roles").select("id, name, is_admin_role", { count: "exact", head: true }).is("deleted_at", null),
    supabase.from("permission_groups").select("id", { count: "exact", head: true }).is("deleted_at", null),
    supabase.from("role_permissions").select("id", { count: "exact", head: true }).is("deleted_at", null),
    supabase.from("users").select("id", { count: "exact", head: true }),
  ]);
  // D45: the summary shows its own error.
  const statsError = await queryErrorMessage(
    "admin_center.stats",
    firstError(rolesRes.error, groupsRes.error, permsRes.error, usersRes.error),
  );
  const stats: Stat[] = [
    { label: t.stats.roles, value: rolesRes.count ?? 0, icon: RolesIcon, tone: "accent" },
    { label: t.stats.groups, value: groupsRes.count ?? 0, icon: GroupsIcon, tone: "success" },
    { label: t.stats.permissions, value: permsRes.count ?? 0, icon: PermissionsIcon, tone: "warning" },
    { label: t.stats.users, value: usersRes.count ?? 0, icon: PersonIcon, tone: "info" },
  ];

  return (
    <section aria-labelledby="admin-summary" className="space-y-4">
      <h2 id="admin-summary" data-glass-strip className="text-lg font-semibold text-fg">
        {t.hub.summaryHeading}
      </h2>
      {statsError ? (
        <LoadError message={statsError} />
      ) : (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-4">
          {stats.map((s) => (
            <StatCard key={s.label} label={s.label} value={s.value} tone={s.tone} icon={<s.icon className="h-5 w-5" />} />
          ))}
        </div>
      )}
    </section>
  );
}
