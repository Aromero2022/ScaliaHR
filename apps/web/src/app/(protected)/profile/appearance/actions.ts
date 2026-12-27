"use server";

import { currentUserOrError } from "@/lib/auth/current-user";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { DisplayPreferencesSchema, saveDisplayPreferences } from "@/lib/preferences/display-preferences";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";

const t = messages.appearance;

/**
 * D18 (PR 7h-1): a person saves how they see the app. The chain of «Mis
 * avisos» (D59): only their own row, under RLS with their session's claims,
 * and no can(), since it is the person's own setting. «Restablecer» sends the
 * defaults here too; there is no DELETE. No audit log (the user's decision of
 * 2026-12-27). It revalidates nothing: the form loads the page in full.
 */
export async function saveMyDisplayPreferences(input: unknown): Promise<{ error?: string }> {
  const limited = await limitWrite();
  if (limited) return { error: limited };
  const parsed = DisplayPreferencesSchema.safeParse(input);
  if (!parsed.success) return { error: t.invalidInput };

  const claims = await getClaims();
  if (!claims?.tenantId) return { error: messages.workflowErrors.noSession };
  const { user, error: userError } = await currentUserOrError();
  if (userError) return { error: userError };
  if (!user) return { error: messages.workflowErrors.noSession };

  try {
    await saveDisplayPreferences({ authUserId: claims.userId, tenantId: claims.tenantId }, parsed.data);
  } catch (error) {
    return { error: await safeError("preferences.save_display", error, t.saveError) };
  }
  return {};
}
