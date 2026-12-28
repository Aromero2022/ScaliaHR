import { cache } from "react";
import { prisma } from "@/lib/db/tenant-client";
import { getClaims } from "@/lib/supabase/claims";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { DEFAULT_DISPLAY_PREFERENCES, type DisplayPreferences } from "@/lib/preferences/display";
import { DisplayPreferencesSchema } from "@/lib/preferences/display-preferences";

export type CurrentUser = { id: string; tenant_id: string; position_id: string | null };

/**
 * D45: the employee row could not be read. Not the same as having none (null):
 * the caller shows an error with the request id instead of sending the person
 * to the login as if they had no session. `userMessage` comes from safeError().
 */
export class CurrentUserUnavailable extends Error {
  constructor(readonly userMessage: string) {
    super("the current user's employee row could not be read");
    this.name = "CurrentUserUnavailable";
  }
}

type SessionPerson = { user: CurrentUser; preferences: DisplayPreferences | null };
type SessionPersonRow = CurrentUser & { [K in keyof DisplayPreferences]: string | null };

/**
 * D35: the signed-in person's employee row, read once per request (the
 * layouts, the page and its server components share it), and with it their
 * display preferences (D18, PR 7h-1): one statement, so a page reads them
 * without a query of their own. Read as prisma_app, in a transaction with the
 * session's claims, so RLS decides both rows. Null when the account has no
 * employee row (a valid case, D45) or the token has no tenant (before the MFA
 * step or a required change of password), where RLS would show none; throws
 * CurrentUserUnavailable when the query fails, for either table.
 */
const getSessionPerson = cache(async (): Promise<SessionPerson | null> => {
  const session = await getClaims();
  if (!session?.tenantId) return null;
  const claims = JSON.stringify({ sub: session.userId, tenant_id: session.tenantId, role: "authenticated" });
  let row: SessionPersonRow | undefined;
  try {
    const [, rows] = await prisma.$transaction([
      prisma.$executeRaw`SELECT set_config('request.jwt.claims', ${claims}, true)`,
      prisma.$queryRaw<SessionPersonRow[]>`
        SELECT u.id::text, u.tenant_id::text, u.position_id::text,
               p.theme_mode AS theme, p.contrast_mode AS contrast, p.motion_mode AS motion, p.transparency_mode AS transparency,
               p.font_size AS "fontSize", p.density
        FROM public.users u
        LEFT JOIN public.user_display_preferences p ON p.tenant_id = u.tenant_id AND p.user_id = u.id
        WHERE u.auth_uid = ${session.userId}::uuid`,
    ]);
    row = rows[0];
  } catch (error) {
    throw new CurrentUserUnavailable(await safeError("auth.current_user", error, messages.common.pageLoadError));
  }
  if (!row) return null;
  const { id, tenant_id, position_id, ...stored } = row;
  return { user: { id, tenant_id, position_id }, preferences: await storedPreferences(stored) };
});

/** The row's values; every one is null without a row. Null, and reported, when one is outside its list (a newer version's). */
async function storedPreferences(stored: Omit<SessionPersonRow, keyof CurrentUser>): Promise<DisplayPreferences | null> {
  if (Object.values(stored).every((value) => value === null)) return DEFAULT_DISPLAY_PREFERENCES;
  const parsed = DisplayPreferencesSchema.safeParse(stored);
  if (parsed.success) return parsed.data;
  await safeError("preferences.display_unreadable", parsed.error);
  return null;
}

/** The signed-in person's employee row (getSessionPerson). */
export async function getCurrentUser(): Promise<CurrentUser | null> {
  return (await getSessionPerson())?.user ?? null;
}

/**
 * D18, D40 (PR 7h-1): how the signed-in person chose to see the app; the
 * defaults without a session, without a tenant or without a choice. Null when
 * they could not be read, which is already in the logs: <html> then has the
 * defaults, and «Apariencia» shows an error instead of a form that would save
 * over what it did not read (the shell's own error, D45, when the query failed;
 * the page's, when only the stored values could not be used).
 */
export async function getDisplayPreferences(): Promise<DisplayPreferences | null> {
  try {
    const person = await getSessionPerson();
    return person ? person.preferences : DEFAULT_DISPLAY_PREFERENCES;
  } catch (error) {
    if (error instanceof CurrentUserUnavailable) return null;
    throw error;
  }
}

/**
 * D45: getCurrentUser for a Server Action or a route handler, which answer with
 * a message instead of an error page. `error` is safeError()'s message (generic
 * text and request id) when the employee row could not be read; the detail is
 * already in the logs.
 */
export async function currentUserOrError(): Promise<{ user: CurrentUser | null; error: string | null }> {
  try {
    return { user: await getCurrentUser(), error: null };
  } catch (error) {
    if (error instanceof CurrentUserUnavailable) return { user: null, error: error.userMessage };
    throw error;
  }
}
