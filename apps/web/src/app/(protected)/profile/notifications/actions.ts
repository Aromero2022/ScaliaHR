"use server";

import { writeAuditLog } from "@/lib/audit/log";
import { currentUserOrError } from "@/lib/auth/current-user";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { PersonChoices, savePreferences } from "@/lib/notifications/preferences";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

const t = messages.notifications;

/**
 * D59 (PR 4): a person saves which notices they get. Only their own rows,
 * under RLS with their session's claims; the critical notice is not among the
 * choices (zod) and the database refuses it too. No can(): it is the person's
 * own setting, like their profile.
 *
 * PR 7: it revalidates no path. The form already shows what was chosen (its
 * own state), and the page is dynamic, so the next visit reads fresh; a
 * revalidation would make Next render the page again in the action's
 * response, the render its router now and then never finished (D59).
 */
export async function saveMyNotificationPreferences(input: unknown): Promise<{ error?: string }> {
  const limited = await limitWrite();
  if (limited) return { error: limited };
  const parsed = PersonChoices.safeParse(input);
  if (!parsed.success) return { error: t.invalidInput };

  const claims = await getClaims();
  if (!claims?.tenantId) return { error: messages.workflowErrors.noSession };
  const { user, error: userError } = await currentUserOrError();
  if (userError) return { error: userError };
  if (!user) return { error: messages.workflowErrors.noSession };

  try {
    await savePreferences({ authUserId: claims.userId, tenantId: claims.tenantId }, { target: "person", items: parsed.data });
  } catch (error) {
    return { error: await safeError("notifications.save_person", error, t.saveError) };
  }

  await writeAuditLog({
    tenantId: claims.tenantId,
    actorId: user.id,
    action: "NOTIFICATION_PREFERENCES_UPDATED",
    entity: "notification_preferences",
    diff: { choices: parsed.data },
  });
  return {};
}
