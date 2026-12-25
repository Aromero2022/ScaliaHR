import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import { requireAuth } from "@/lib/supabase/claims";
import { redirect, notFound } from "next/navigation";
import { getCurrentUser } from "@/lib/auth/current-user";
import { messages } from "@/lib/i18n/es-MX";
import { StatCard, type StatTone } from "@/components/ui/stat-card";
import { LoadError } from "@/components/ui/load-error";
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
  icon: "shield" | "users" | "key" | "person";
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
    { label: t.stats.roles, value: rolesRes.count ?? 0, icon: "shield", tone: "accent" },
    { label: t.stats.groups, value: groupsRes.count ?? 0, icon: "users", tone: "success" },
    { label: t.stats.permissions, value: permsRes.count ?? 0, icon: "key", tone: "warning" },
    { label: t.stats.users, value: usersRes.count ?? 0, icon: "person", tone: "info" },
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
            <StatCard key={s.label} label={s.label} value={s.value} tone={s.tone} icon={<StatIcon name={s.icon} />} />
          ))}
        </div>
      )}
    </section>
  );
}

function StatIcon({ name }: { name: Stat["icon"] }) {
  if (name === "shield") return <ShieldSvg />;
  if (name === "users") return <OrgSvg />;
  if (name === "key") return <KeySvg />;
  return <PersonSvg />;
}

function ShieldSvg() {
  return (
    <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75m-3-7.036A11.959 11.959 0 013.598 6 11.99 11.99 0 003 9.749c0 5.592 3.824 10.29 9 11.623 5.176-1.332 9-6.03 9-11.622 0-1.31-.21-2.571-.598-3.751h-.152c-3.196 0-6.1-1.248-8.25-3.285z" />
    </svg>
  );
}

function KeySvg() {
  return (
    <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 5.25a3 3 0 013 3m3 0a6 6 0 01-7.029 5.912c-.563-.097-1.159.026-1.563.43L10.5 17.25H8.25v2.25H6v2.25H2.25v-2.818c0-.597.237-1.17.659-1.591l6.499-6.499c.404-.404.527-1 .43-1.563A6 6 0 1121.75 8.25z" />
    </svg>
  );
}

function PersonSvg() {
  return (
    <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z" />
    </svg>
  );
}

function OrgSvg() {
  return (
    <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" d="M18 18.72a9.094 9.094 0 003.741-.479 3 3 0 00-4.682-2.72m.94 3.198l.001.031c0 .225-.012.447-.037.666A11.944 11.944 0 0112 21c-2.17 0-4.207-.576-5.963-1.584A6.062 6.062 0 016 18.719m12 0a5.971 5.971 0 00-.941-3.197m0 0A5.995 5.995 0 0012 12.75a5.995 5.995 0 00-5.058 2.772m0 0a3 3 0 00-4.681 2.72 8.986 8.986 0 003.74.477m.94-3.197a5.971 5.971 0 00-.94 3.197M15 6.75a3 3 0 11-6 0 3 3 0 016 0zm6 3a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0zm-13.5 0a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0z" />
    </svg>
  );
}
