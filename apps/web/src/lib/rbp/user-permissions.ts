// D63, Phase 11 PR 2b: «Ver permisos de usuario», as SuccessFactors' View
// User Permission. One transaction through prisma_app with the session's
// claims: public.rbp_user_permissions() reads what the person holds (the
// tenant from the claims; the same 42501 for any refusal) and the
// USER_PERMISSIONS_VIEWED audit entry is written in the same transaction, so
// no answer leaves without its entry. It never uses the platform client.
//
// The caller (user-permissions/actions.ts) leaves here the write token (D28),
// zod, AAL2 and can() for admin.view_user_permissions (view).
import "server-only";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import type { RbpAction } from "./catalog";
import { auditContext } from "./session-write";

const t = messages.userPermissions.errors;

export const ViewUserPermissions = z.object({ userId: z.guid() }).strict();

export interface UserPermissionRow {
  permissionKey: string;
  action: RbpAction;
  fieldKey: string | null;
  roleId: string;
  roleName: string;
  groupId: string;
  groupName: string;
  population: string;
  targetGroupName: string | null;
  moduleActive: boolean;
}

interface Row {
  permission_key: string;
  action: RbpAction;
  field_key: string | null;
  role_id: string;
  role_name: string;
  group_id: string;
  group_name: string;
  target_population: string;
  target_group_name: string | null;
  module_active: boolean;
}

export type UserPermissionsResult = { success: true; data: UserPermissionRow[] } | { success: false; error: string };

export async function viewUserPermissions(scope: SessionScope, userId: string): Promise<UserPermissionsResult> {
  try {
    const { ip, userAgent } = await auditContext();
    const rows = await asSession(scope, async (tx) => {
      const found = await tx.$queryRaw<Row[]>`
        SELECT permission_key, action::text AS action, field_key, role_id::text AS role_id, role_name,
          group_id::text AS group_id, group_name, target_population, target_group_name, module_active
        FROM public.rbp_user_permissions(${userId}::uuid)
        ORDER BY permission_key, action, role_name, group_name`;
      await tx.$queryRaw`
        SELECT public.write_audit_log(NULL::uuid, NULL::uuid, 'USER_PERMISSIONS_VIEWED', 'user', ${userId},
          ${JSON.stringify({ permissions: found.length })}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
      return found;
    });
    return {
      success: true,
      data: rows.map((r) => ({
        permissionKey: r.permission_key,
        action: r.action,
        fieldKey: r.field_key,
        roleId: r.role_id,
        roleName: r.role_name,
        groupId: r.group_id,
        groupName: r.group_name,
        population: r.target_population,
        targetGroupName: r.target_group_name,
        moduleActive: r.module_active,
      })),
    };
  } catch (error) {
    // One text for every refusal and failure: the function answers the same 42501 whatever the reason.
    return { success: false, error: await safeError("user_permissions.view", error, t.loadError) };
  }
}
