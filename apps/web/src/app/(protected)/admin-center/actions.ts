"use server";

import { z } from "zod";
import { can } from "@/lib/authz/can";
import { writeAuditLog } from "@/lib/audit/log";
import { safeError } from "@/lib/errors/safe-error";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";
import { createClient } from "@/lib/supabase/server";
import { currentUserOrError } from "@/lib/auth/current-user";
import { messages } from "@/lib/i18n/es-MX";
import { CompanyChoices, savePreferences } from "@/lib/notifications/preferences";
import { usableAdminTools } from "@/lib/admin-center/access";
import { setFavorite } from "@/lib/admin-center/favorites";
import { adminToolIdSchema } from "@/lib/admin-center/tools";

// Same bounds as the CHECK constraints of public.tenant_rate_limits (D28).
const TenantRateLimit = z.object({
  action: z.enum(["write", "api", "import"], "Límite desconocido"),
  maxTokens: z.coerce.number().int("Usa un número entero").min(1, "Mínimo 1 solicitud").max(600, "Máximo 600 solicitudes"),
  windowSeconds: z.coerce
    .number()
    .int("Usa un número entero")
    .min(10, "La ventana mínima es de 10 segundos")
    .max(3600, "La ventana máxima es de 3600 segundos"),
});

/** D28: a tenant admin changes the write, API or CSV import (D65, PR 4c) limit of their own tenant. */
export async function updateTenantRateLimit(input: unknown): Promise<{ error?: string }> {
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = TenantRateLimit.safeParse(input);
  if (!parsed.success) return { error: parsed.error.issues[0].message };

  const claims = await getClaims();
  if (!claims?.tenantId) return { error: "No autenticado" };
  if (claims.aal !== "aal2") return { error: "Verifica tu identidad con MFA para cambiar la configuración" };

  const supabase = await createClient();
  // D45: a failed read of the employee row returns its safe error, not "No autenticado".
  const { user: bizUser, error: userError } = await currentUserOrError();
  if (userError) return { error: userError };
  if (!bizUser) return { error: "No autenticado" };

  const { allowed } = await can(bizUser.id, "admin.manage_config", "edit");
  if (!allowed) return { error: "Sin permiso para cambiar la configuración" };

  const { action, maxTokens, windowSeconds } = parsed.data;
  const { error } = await supabase.from("tenant_rate_limits").upsert(
    {
      tenant_id: claims.tenantId,
      action,
      max_tokens: maxTokens,
      window_seconds: windowSeconds,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "tenant_id,action" },
  );
  if (error) return { error: await safeError("admin.rate_limit_update", error, "No se pudo guardar el límite.") };

  await writeAuditLog({
    tenantId: claims.tenantId,
    actorId: bizUser.id,
    action: "RATE_LIMIT_UPDATED",
    entity: "tenant_rate_limits",
    diff: { action, max_tokens: maxTokens, window_seconds: windowSeconds },
  });

  // PR 7: no revalidation; the form shows what was saved (rate-limit-settings.tsx), the page reads fresh next time.
  return {};
}

/**
 * D59 (PR 4): the company's default for each notice and channel, what a
 * person gets until they choose. AAL2 and admin.manage_notifications (edit;
 * admin.manage_config until D66's PR 5f split it); the database's policy asks
 * for the same permission, and refuses turning off the critical notice.
 */
export async function saveNotificationDefaults(input: unknown): Promise<{ error?: string }> {
  const t = messages.notifications;
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = CompanyChoices.safeParse(input);
  if (!parsed.success) return { error: t.invalidInput };

  const claims = await getClaims();
  if (!claims?.tenantId) return { error: messages.workflowErrors.noSession };
  if (claims.aal !== "aal2") return { error: t.needsMfa };

  const { user: bizUser, error: userError } = await currentUserOrError();
  if (userError) return { error: userError };
  if (!bizUser) return { error: messages.workflowErrors.noSession };

  const { allowed } = await can(bizUser.id, "admin.manage_notifications", "edit");
  if (!allowed) return { error: t.noPermission };

  try {
    await savePreferences({ authUserId: claims.userId, tenantId: claims.tenantId }, { target: "company", items: parsed.data });
  } catch (error) {
    return { error: await safeError("notifications.save_company", error, t.saveError) };
  }

  await writeAuditLog({
    tenantId: claims.tenantId,
    actorId: bizUser.id,
    action: "NOTIFICATION_DEFAULTS_UPDATED",
    entity: "notification_preferences",
    diff: { defaults: parsed.data },
  });
  // PR 7: no revalidation; the form already shows what was chosen, as the person's own (saveMyNotificationPreferences).
  return {};
}

const FavoriteInput = z.object({ toolId: adminToolIdSchema, favorite: z.boolean() });

/**
 * D62: marks or unmarks one of the person's favorite tools, «My
 * Favorites» in SuccessFactors. Only a tool the person may use
 * (usableAdminTools, the same list the hub shows); the row is the person's
 * own under RLS. A favorite is a personal preference, not a change to the
 * tenant's configuration, so it writes no audit entry.
 */
export async function setAdminToolFavorite(input: unknown): Promise<{ favorite?: boolean; error?: string }> {
  const t = messages.adminCenter.hub;
  const limited = await limitWrite();
  if (limited) return { error: limited };

  const parsed = FavoriteInput.safeParse(input);
  if (!parsed.success) return { error: t.favoriteError };

  const claims = await getClaims();
  if (!claims?.tenantId) return { error: messages.workflowErrors.noSession };
  // As every action under /admin-center: an action can be posted from any path, so it asks for AAL2 itself.
  if (claims.aal !== "aal2") return { error: t.favoriteNeedsMfa };

  const { user: bizUser, error: userError } = await currentUserOrError();
  if (userError) return { error: userError };
  if (!bizUser) return { error: messages.workflowErrors.noSession };

  try {
    const usable = await usableAdminTools(bizUser.id, claims.tenantId);
    if (!usable.some((tool) => tool.id === parsed.data.toolId)) return { error: t.favoriteError };
    const supabase = await createClient();
    await setFavorite(supabase, { tenantId: claims.tenantId, userId: bizUser.id }, parsed.data.toolId, parsed.data.favorite);
  } catch (error) {
    return { error: await safeError("admin_center.favorite", error, t.favoriteError) };
  }
  // PR 7: no revalidation; the hub already shows what was chosen.
  return { favorite: parsed.data.favorite };
}
