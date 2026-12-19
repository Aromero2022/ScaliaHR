import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ToolPageHeader } from "@/components/admin-center/tool-page-header";
import { ThemeManager, type ThemeVersionView } from "@/components/theme-manager";
import { LoadError, PageLoadError } from "@/components/ui/load-error";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { formatInstant } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";
import { getSessionTimeZone } from "@/lib/tenant/get-tenant-time-zone";
import { PRESETS } from "@/lib/theme/presets";
import { loadThemeManager, type ThemeVersionRow } from "@/lib/theme/theme-read";
import { PRESET_IDS } from "@/lib/theme/tokens";

// D18 (Phase 11, PR 7c): «Tema», the tenant's theme versions. The Admin
// Center's layout asks for AAL2 and lets in whoever holds admin.manage_theme
// without admin_center.access (the user's answer 5); this page is its own
// guard (D41): the key at view reads the versions, edit saves the draft,
// publishes, restores and goes back to Clean. Every read spends a read token
// (limitRead, D28). The preset names and the dates are made here: the browser
// takes plain text (D40, D42).
const tool = messages.adminCenter.tools.theme;
const t = messages.themeManager;

export const metadata: Metadata = { title: `${tool.name} · ${messages.app.name}` };

export default async function ThemePage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const [view, edit] = await Promise.all([can(user.id, "admin.manage_theme", "view"), can(user.id, "admin.manage_theme", "edit")]);
  if (!view.allowed && !edit.allowed) notFound();
  const limited = await limitRead();
  if (limited) return <PageLoadError title={tool.name} message={limited} />;

  const [read, timeZone] = await Promise.all([
    loadThemeManager({ userId: claims.userId, tenantId: claims.tenantId }),
    getSessionTimeZone(),
  ]);
  // theme-read.ts keeps drafts out of the history and gives the published version as published.
  const toView = (row: ThemeVersionRow): ThemeVersionView => ({
    id: row.id,
    version: row.version,
    status: row.status === "published" ? "published" : "retired",
    presetLabel: PRESETS[row.presetId].label,
    loginBrand: row.loginBrand,
    files: t.files(row.hasLogo, row.hasBackground),
    restoredFrom: row.restoredFrom,
    when: formatInstant(row.publishedAt, timeZone),
  });
  const published = read.published && { ...toView(read.published), presetId: read.published.presetId };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <ToolPageHeader tool={tool} />
      {!edit.allowed && <p className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{t.viewOnly}</p>}
      {read.error !== null ? (
        <LoadError message={read.error} />
      ) : (
        // Its form starts from the versions it is given: a new draft or a new published version starts it afresh.
        <ThemeManager
          key={`${read.draft?.id ?? "none"}:${read.draft?.updatedAt ?? ""}:${read.published?.id ?? "none"}`}
          presets={PRESET_IDS.map((id) => ({ id, label: PRESETS[id].label }))}
          published={published}
          draft={
            read.draft && {
              id: read.draft.id,
              version: read.draft.version,
              updatedAt: read.draft.updatedAt,
              presetId: read.draft.presetId,
              loginBrand: read.draft.loginBrand,
            }
          }
          history={read.history.map(toView)}
          canEdit={edit.allowed}
        />
      )}
    </div>
  );
}
