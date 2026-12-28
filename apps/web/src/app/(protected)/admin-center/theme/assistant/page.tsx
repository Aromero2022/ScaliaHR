import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ThemeAssistant } from "@/components/theme-assistant";
import { LoadError, PageLoadError } from "@/components/ui/load-error";
import { BackIcon } from "@/components/ui/icons";
import { getCurrentUser } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { loadPreviewTenant } from "@/lib/notifications/templates-read";
import { limitRead } from "@/lib/rate-limit";
import { requireAuth } from "@/lib/supabase/claims";
import { PRESETS } from "@/lib/theme/presets";
import { formOf } from "@/lib/theme/theme-form";
import { signedThemeImages } from "@/lib/theme/theme-image-links";
import { loadThemeManager } from "@/lib/theme/theme-read";
import { PRESET_IDS } from "@/lib/theme/tokens";
import { discardThemeDraftAction, publishThemeAction, removeThemeImageAction, saveThemeDraftAction } from "../actions";

// D18, D40 (Phase 11, PR 7g-3): the assistant of «Tema». Its own guard (D41),
// as «Tema»'s: the Admin Center's layout asks for AAL2, and this page for
// admin.manage_theme at edit: whoever only reads the theme gets the 404 of any
// route without permission (the user's answer 1). It reads the theme's
// versions with their files and the company's name, nothing of any employee.
// The writes are «Tema»'s own actions, handed over as props (D40).
const t = messages.themeManager;
const a = t.assistant;

export const metadata: Metadata = { title: `${a.title} · ${messages.app.name}` };

export default async function ThemeAssistantPage() {
  const claims = await requireAuth();
  if (!claims.tenantId) redirect("/login");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const { allowed } = await can(user.id, "admin.manage_theme", "edit");
  if (!allowed) notFound();
  const limited = await limitRead();
  if (limited) return <PageLoadError title={a.title} message={limited} />;

  const session = { tenantId: claims.tenantId, authUid: claims.userId };
  const [read, shown] = await Promise.all([
    loadThemeManager({ userId: claims.userId, tenantId: claims.tenantId }),
    loadPreviewTenant().then(
      (company) => ({ company: company.name, error: null }),
      async (error: unknown) => ({ company: null, error: await safeError("theme.assistant_company", error, t.errors.loadError) }),
    ),
  ]);
  let images: ReturnType<typeof signedThemeImages> | null = null;
  let error = read.error ?? shown.error;
  try {
    images = signedThemeImages(read.draft ?? read.published, session);
  } catch (failure) {
    // FileLinkUnavailable: a deployment without the link secret cannot show the images, and says so with the request id.
    error ??= await safeError("theme.image_links", failure, t.errors.loadError);
  }

  return (
    <div className="mx-auto max-w-4xl space-y-section">
      <Link href="/admin-center/theme" data-glass-strip className="inline-flex min-h-11 items-center text-sm font-medium text-accent-fg underline-offset-4 hover:underline">
        <BackIcon className="mr-1 h-3.5 w-3.5" />
        {a.back}
      </Link>
      <h1 data-glass-strip className="text-2xl font-bold text-fg">
        {a.title}
      </h1>
      {error !== null || images === null || shown.company === null ? (
        <LoadError message={error ?? t.errors.loadError} />
      ) : (
        <ThemeAssistant
          actions={{ save: saveThemeDraftAction, publish: publishThemeAction, discard: discardThemeDraftAction, removeImage: removeThemeImageAction }}
          presets={PRESET_IDS.map((id) => PRESETS[id])}
          company={shown.company}
          published={read.published && { ...formOf(read.published), id: read.published.id, images: read.published.images }}
          draft={read.draft && { ...formOf(read.draft), id: read.draft.id, updatedAt: read.draft.updatedAt, version: read.draft.version }}
          images={images}
          everPublished={read.history.length > 0}
        />
      )}
    </div>
  );
}
