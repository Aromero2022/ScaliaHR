// D18 (Phase 11, PR 7e-1): who may upload an image of «Tema»: what
// authorize() of the theme's Server Actions asks, in the same order (a session
// of the tenant with AAL2, then can() for admin.manage_theme, edit), for the
// upload route. actions.ts keeps its own copy: every action file calls can()
// itself (__tests__/static/authz-coverage.test.ts). RLS asks the same key and
// AAL2 again on every write. A refusal carries its text and the status the
// route answers with.
import "server-only";
import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { getClaims } from "@/lib/supabase/claims";
import type { ThemeScope } from "./theme-write";

const e = messages.themeManager.errors;

// PR 7e-2a: `scope` (it was `ok`) names what a granted authorization carries.
export type ThemeAuthorization =
  | { scope: ThemeScope; error?: never }
  | { scope?: never; error: string; status: 401 | 403 | 500 };

/** The session's scope when it may change the theme, or the text that says why not. */
export async function authorizeTheme(): Promise<ThemeAuthorization> {
  try {
    const claims = await getClaims();
    if (!claims?.tenantId) return { error: e.noSession, status: 401 };
    if (claims.aal !== "aal2") return { error: e.needsMfa, status: 403 };
    const { user, error } = await currentUserOrError();
    if (error) return { error, status: 500 };
    if (!user) return { error: e.noSession, status: 401 };
    const { allowed } = await can(user.id, "admin.manage_theme", "edit");
    if (!allowed) return { error: e.noPermission, status: 403 };
    // AAL2 was read from the claims above: the scope carries it to RLS (requesting_aal2()).
    return { scope: { userId: claims.userId, tenantId: claims.tenantId, aal: "aal2" } };
  } catch (error) {
    return { error: await safeError("theme.authorize", error, e.saveError), status: 500 };
  }
}
