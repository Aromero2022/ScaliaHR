import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { ToolPageHeader } from "@/components/admin-center/tool-page-header";
import { ThemeManager, type ThemeVersionView } from "@/components/theme-manager";
import { ButtonLink } from "@/components/ui/button";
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
import { safeError } from "@/lib/errors/safe-error";
import { signedThemeImages } from "@/lib/theme/theme-image-links";
import {
  discardThemeDraftAction,
  publishThemeAction,
  removeThemeImageAction,
  resetThemeAction,
  restoreThemeVersionAction,
  saveThemeDraftAction,
} from "./actions";

// D18 (Phase 11, PR 7c): «Tema», the tenant's theme versions. The Admin
// Center's layout asks for AAL2 and lets in whoever holds admin.manage_theme
// without admin_center.access (the user's answer 5); this page is its own
// guard (D41): the key at view reads the versions, edit saves the draft,
// publishes, restores and goes back to Clean. Every read spends a read token
// (limitRead, D28). The preset names and the dates are made here: the browser
// takes plain text (D40, D42).
//
// PR 7d: the editor gets the six presets as data (their colors and fonts),
// so it can check a color and draw the preview as the server will; the
// browser still imports no preset module (D40). The Server Actions go to it as
// props too: it imports nothing of actions.ts, whose brand check reads the
// presets.
//
// PR 7g-3: the assistant (theme/assistant) is a page of its own, linked from
// here for whoever can edit.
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
    // PR 7f-3: a Glass version says its variant too («Glass · Tarjetas»).
    presetLabel:
      row.presetId === "glass"
        ? t.presetWithVariant(PRESETS.glass.label, t.glassVariants[row.glassVariant].name)
        : PRESETS[row.presetId].label,
    loginBrand: row.loginBrand,
    files: t.files(row.hasLogo, row.hasBackground, row.hasGlassBackground),
    brand:
      row.primary === null && row.secondary === null && row.font === null
        ? null
        : t.brandSummary(row.primary, row.secondary, row.font && t.fontNames[row.font]),
    restoredFrom: row.restoredFrom,
    when: formatInstant(row.publishedAt, timeZone),
  });
  const published = read.published && {
    ...toView(read.published),
    presetId: read.published.presetId,
    primary: read.published.primary,
    secondary: read.published.secondary,
    font: read.published.font,
    glassVariant: read.published.glassVariant,
  };

  // PR 7e-1: the images the editor shows (the draft's, or the published version's), with links signed for this session.
  let images: ReturnType<typeof signedThemeImages> | null = null;
  let imagesError: string | null = null;
  try {
    images = signedThemeImages(read.draft ?? read.published, { tenantId: claims.tenantId, authUid: claims.userId });
  } catch (error) {
    // FileLinkUnavailable: a deployment without the link secret cannot show the images, and says so with the request id.
    imagesError = await safeError("theme.image_links", error, t.errors.loadError);
  }

  return (
    <div className="mx-auto max-w-4xl space-y-section">
      <ToolPageHeader tool={tool} />
      {!edit.allowed && <p data-glass-card className="rounded-lg border border-line bg-surface px-4 py-2 text-sm text-fg-muted">{t.viewOnly}</p>}
      {read.error !== null || images === null ? (
        <LoadError message={read.error ?? imagesError ?? t.errors.loadError} />
      ) : (
        <>
          {edit.allowed && <AssistantLink invite={read.history.length === 0} />}
          {/* Its form starts from the versions it is given: a new draft or a new published version starts it afresh. */}
          <ThemeManager
            actions={{
              save: saveThemeDraftAction,
              publish: publishThemeAction,
              discard: discardThemeDraftAction,
              restore: restoreThemeVersionAction,
              reset: resetThemeAction,
              removeImage: removeThemeImageAction,
            }}
            images={images}
            key={`${read.draft?.id ?? "none"}:${read.draft?.updatedAt ?? ""}:${read.published?.id ?? "none"}`}
            presets={PRESET_IDS.map((id) => PRESETS[id])}
            published={published}
            draft={
              read.draft && {
                id: read.draft.id,
                version: read.draft.version,
                updatedAt: read.draft.updatedAt,
                presetId: read.draft.presetId,
                loginBrand: read.draft.loginBrand,
                primary: read.draft.primary,
                secondary: read.draft.secondary,
                font: read.draft.font,
                glassVariant: read.draft.glassVariant,
              }
            }
            history={read.history.map(toView)}
            canEdit={edit.allowed}
          />
        </>
      )}
    </div>
  );
}

/** PR 7g-3: the way to the assistant, always there for who can edit; an invitation until the company publishes a theme. */
function AssistantLink({ invite }: { invite: boolean }) {
  const link = (
    <ButtonLink variant="secondary" href="/admin-center/theme/assistant">
      {t.assistant.open}
    </ButtonLink>
  );
  if (!invite) {
    return (
      <div data-glass-strip className="w-fit">
        {link}
      </div>
    );
  }
  return (
    <section aria-labelledby="theme-invite" data-glass-card className="space-y-3 rounded-xl border border-accent-fg bg-surface p-card ring-1 ring-accent-fg">
      <h2 id="theme-invite" className="text-base font-semibold text-fg">
        {t.assistant.invite.heading}
      </h2>
      <p className="text-sm text-fg">{t.assistant.invite.body}</p>
      {link}
    </section>
  );
}
