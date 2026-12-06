"use server";

import { currentUserOrError } from "@/lib/auth/current-user";
import { can } from "@/lib/authz/can";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { ViewUserPermissions, viewUserPermissions, type UserPermissionsResult } from "@/lib/rbp/user-permissions";
import { getClaims } from "@/lib/supabase/claims";

// D63 (Phase 11, PR 2b): «Ver permisos de usuario». Each query writes an
// audit entry, so it is rate limited as a write (D28); then zod, a session of
// the tenant with AAL2 and can() for admin.view_user_permissions (view).

const t = messages.userPermissions.errors;

export async function viewUserPermissionsAction(input: unknown): Promise<UserPermissionsResult> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = ViewUserPermissions.safeParse(input);
  if (!parsed.success) return { success: false, error: t.invalidInput };
  const claims = await getClaims();
  if (!claims?.tenantId) return { success: false, error: t.noSession };
  if (claims.aal !== "aal2") return { success: false, error: t.needsMfa };
  const { user, error } = await currentUserOrError();
  if (error) return { success: false, error };
  if (!user) return { success: false, error: t.noSession };
  let allowed: boolean;
  try {
    ({ allowed } = await can(user.id, "admin.view_user_permissions", "view"));
  } catch (error) {
    return { success: false, error: await safeError("user_permissions.authorize", error, t.loadError) };
  }
  if (!allowed) return { success: false, error: t.noPermission };
  return viewUserPermissions({ userId: claims.userId, tenantId: claims.tenantId }, parsed.data.userId);
}
