"use server";

import { createClient } from "@/lib/supabase/server";
import { adminPrisma, Prisma } from "@/lib/db/admin-client";
import { createTenantSchema, type CreateTenantInput } from "@/lib/validations/tenant";
import { revalidatePath } from "next/cache";
import { safeError } from "@/lib/errors/safe-error";
import { consumeRateLimit, rateLimitMessage } from "@/lib/rate-limit";
import { DEFAULT_TENANT_LOCALE, DEFAULT_TENANT_TIME_ZONE } from "@/lib/tenant/platform-defaults";

export async function createTenant(input: CreateTenantInput) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) return { error: "No autenticado" };

  // D28: fixed platform limit per account, fail-closed.
  const limited = await consumeRateLimit("tenant_create", [user.id]);
  if (!limited.allowed) return { error: rateLimitMessage(limited) };

  const parsed = createTenantSchema.safeParse(input);
  if (!parsed.success) {
    return { error: parsed.error.issues[0].message };
  }

  const { name, slug, rfc, modules } = parsed.data;

  try {
    const result = await adminPrisma.$transaction(async (tx) => {
      const existing = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM public.users WHERE auth_uid = ${user.id}::uuid LIMIT 1`
      );
      if (existing.length > 0) {
        throw new Error("__USER_ALREADY_IN_TENANT__");
      }

      // D64: is_*_active is derived from tenant_modules. Creating the tenant
      // licenses EC (the base module); the platform licenses the rest here,
      // each module enabled, with LICENSE_CHANGED as the platform's entry.
      const tenant = await tx.tenant.create({
        data: { name, slug, domain: rfc || null },
      });

      const licensed: string[] = [
        ...(modules.recruiting ? ["rcm"] : []),
        ...(modules.performance ? ["pmgm"] : []),
        ...(modules.lms ? ["lms"] : []),
      ];
      if (licensed.length > 0) {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO public.tenant_modules (tenant_id, module)
          SELECT ${tenant.id}::uuid, m::public.tenant_module
          FROM unnest(${licensed}::text[]) AS m
        `);
      }
      for (const mod of ["ec", ...licensed]) {
        await tx.$queryRaw(Prisma.sql`
          SELECT public.platform_write_audit_log(
            ${tenant.id}::uuid, 'LICENSE_CHANGED', 'tenant_module', ${mod},
            ${JSON.stringify({ module: mod, before: { licensed: false }, after: { licensed: true, enabled: true }, cause: "tenant_created" })}::jsonb
          )
        `);
      }

      await tx.$executeRaw(
        Prisma.sql`
          INSERT INTO public.user_tenant_memberships (user_id, tenant_id, app_role, is_active)
          VALUES (${user.id}::uuid, ${tenant.id}::uuid, 'owner', true)
        `
      );

      await tx.$executeRaw(
        Prisma.sql`
          INSERT INTO public.user_settings (user_id, active_tenant_id)
          VALUES (${user.id}::uuid, ${tenant.id}::uuid)
          ON CONFLICT (user_id) DO UPDATE SET active_tenant_id = EXCLUDED.active_tenant_id
        `
      );

      const tid = tenant.id;

      // D42: the tenant's time zone and locale, read by getTenantTimeZone() and the email branding.
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.system_configurations (tenant_id, key, value_json)
        VALUES (${tid}::uuid, 'platform.timezone', ${JSON.stringify(DEFAULT_TENANT_TIME_ZONE)}::jsonb),
               (${tid}::uuid, 'platform.locale', ${JSON.stringify(DEFAULT_TENANT_LOCALE)}::jsonb)
      `);

      // D68 (PR 6b-1): the tenant's login policy, with the defaults (MFA for administrators). Without
      // the row the access token hook fails closed: MFA for everyone.
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.tenant_login_policies (tenant_id) VALUES (${tid}::uuid)
      `);

      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.permission_roles (tenant_id, name, description, is_admin_role)
        VALUES
          (${tid}::uuid, 'Owner',                   'Tenant owner with full control',                        true),
          (${tid}::uuid, 'HR Administrator',        'Full access to all HR modules and configuration',      true),
          (${tid}::uuid, 'Employee (Self-Service)', 'View own profile, goals, feedback and skills',          false),
          (${tid}::uuid, 'Manager',                 'View and manage direct reports',                        false)
      `);

      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.permission_groups (tenant_id, name, description, is_system, kind)
        VALUES
          (${tid}::uuid, 'All Administrators', 'Users with HR admin access',          false, 'static'),
          -- D63: the tenant's system group (dynamic, no criteria: every active
          -- person), protected by safeguard 2; the database's refresh writes its members.
          (${tid}::uuid, 'All Employees',      'Every active employee in the tenant', true,  'dynamic'),
          (${tid}::uuid, 'All Managers',       'Employees with direct reports',       false, 'dynamic')
      `);

      // D63 (G7): «All Managers» is dynamic with «Tiene reportes directos».
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.permission_group_criteria (tenant_id, group_id, has_direct_reports)
        SELECT ${tid}::uuid, pg.id, true
        FROM public.permission_groups pg
        WHERE pg.tenant_id = ${tid}::uuid AND pg.name = 'All Managers'
      `);

      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
        SELECT ${tid}::uuid, pr.id, p.key, p.act::public.rbp_action
        FROM public.permission_roles pr
        CROSS JOIN (VALUES
          ('admin_center.access',    'view'),
          ('arco.manage',            'view'),
          ('admin.manage_roles',     'edit'),
          ('admin.manage_config',    'edit'),
          ('admin.manage_workflows',     'edit'),
          ('admin.manage_notifications', 'edit'),
          ('admin.view_audit_logs',  'view'),
          ('ec.manage_employees',    'view'),
          ('ec.manage_employees',    'edit'),
          ('ec.view_compensation',   'view'),
          ('ec.manage_compensation', 'edit'),
          ('admin.view_user_permissions',    'view'),
          ('admin.manage_permission_groups', 'edit'),
          ('admin.manage_modules',           'edit'),
          ('admin.manage_picklists',         'edit'),
          ('ec.manage_event_reasons',        'edit'),
          ('ec.manage_positions',    'edit'),
          ('ec.manage_org_structure','edit'),
          ('ec.manage_job_structure','edit'),
          ('admin.manage_object_config', 'edit'),
          ('admin.manage_company_settings', 'edit'),
          ('admin.manage_login_policy', 'edit'),
          ('admin.manage_user_accounts', 'edit'),
          ('admin.reset_user_access', 'edit'),
          ('admin.manage_theme', 'edit'),
          ('pmgm.manage_goal_plans', 'edit'),
          ('sdm.manage_succession',  'edit'),
          ('tih.ontology',           'view'),
          ('tih.ontology',           'edit'),
          ('tih.job_requirements',   'view'),
          ('tih.job_requirements',   'edit'),
          ('tih.employee_skills',    'view'),
          ('tih.employee_skills',    'edit')
        ) AS p(key, act)
        WHERE pr.tenant_id = ${tid}::uuid AND pr.name IN ('Owner', 'HR Administrator')
      `);

      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
        SELECT ${tid}::uuid, pr.id, p.key, p.act::public.rbp_action
        FROM public.permission_roles pr
        CROSS JOIN (VALUES
          ('admin.manage_tenant',  'edit'),
          ('admin.manage_billing', 'edit')
        ) AS p(key, act)
        WHERE pr.tenant_id = ${tid}::uuid AND pr.name = 'Owner'
      `);

      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
        SELECT ${tid}::uuid, pr.id, p.key, p.act::public.rbp_action
        FROM public.permission_roles pr
        CROSS JOIN (VALUES
          ('ec.view_own_profile',  'view'),
          ('ec.view_org_chart',    'view'),
          ('pmgm.view_own_goals',  'view'),
          ('pmgm.view_own_goals',  'edit'),
          ('pmgm.give_feedback',   'edit'),
          ('lms.access',           'view'),
          ('tih.ontology',         'view'),
          ('tih.employee_skills',  'view'),
          ('tih.employee_skills',  'edit')
        ) AS p(key, act)
        WHERE pr.tenant_id = ${tid}::uuid AND pr.name = 'Employee (Self-Service)'
      `);

      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
        SELECT ${tid}::uuid, pr.id, p.key, p.act::public.rbp_action
        FROM public.permission_roles pr
        CROSS JOIN (VALUES
          ('ec.view_team_profiles',    'view'),
          ('ec.view_compensation',     'view'),
          ('pmgm.manage_team_goals',   'edit'),
          ('pmgm.view_team_feedback',  'view'),
          ('sdm.nominate_successors',  'edit'),
          ('tih.ontology',             'view'),
          ('tih.job_requirements',     'view'),
          ('tih.employee_skills',      'view'),
          ('tih.employee_skills',      'edit'),
          ('tih.manager_assessment',   'edit')
        ) AS p(key, act)
        WHERE pr.tenant_id = ${tid}::uuid AND pr.name = 'Manager'
      `);

      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population)
        SELECT ${tid}::uuid, pr.id, pg.id, 'all'::public.target_population_type
        FROM public.permission_roles pr, public.permission_groups pg
        WHERE pr.tenant_id = ${tid}::uuid AND pr.name IN ('Owner', 'HR Administrator')
          AND pg.tenant_id = ${tid}::uuid AND pg.name = 'All Administrators'
      `);

      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population)
        SELECT ${tid}::uuid, pr.id, pg.id, 'self'::public.target_population_type
        FROM public.permission_roles pr, public.permission_groups pg
        WHERE pr.tenant_id = ${tid}::uuid AND pr.name = 'Employee (Self-Service)'
          AND pg.tenant_id = ${tid}::uuid AND pg.name = 'All Employees'
      `);

      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population)
        SELECT ${tid}::uuid, pr.id, pg.id, 'direct_reports'::public.target_population_type
        FROM public.permission_roles pr, public.permission_groups pg
        WHERE pr.tenant_id = ${tid}::uuid AND pr.name = 'Manager'
          AND pg.tenant_id = ${tid}::uuid AND pg.name = 'All Managers'
      `);

      // D65 (PR 4b): the system picklists (gender, country, currency, the events of the reasons…), in this same transaction so their
      // es-MX labels are there at COMMIT. The superuser connection is the platform, the only writer of system lists.
      await tx.$executeRaw(Prisma.sql`SELECT public.picklists_seed_system(${tid}::uuid)`);
      // D66 (PR 5c): the system reasons of the events («Contratación», «Promoción»…), each with its event.
      await tx.$executeRaw(Prisma.sql`SELECT public.event_reasons_seed_system(${tid}::uuid)`);

      const ownerEmail = user.email ?? `${user.id}@placeholder.local`;
      // D57: stored as lower(btrim(email)), the same expression as the CHECK users_email_normalized.
      const newUser = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        INSERT INTO public.users (tenant_id, auth_uid, email, first_name, last_name, status)
        VALUES (${tid}::uuid, ${user.id}::uuid, lower(btrim(${ownerEmail})), '', '', 'ACTIVE')
        RETURNING id
      `);

      await tx.$executeRaw(Prisma.sql`
        INSERT INTO public.group_members (tenant_id, group_id, user_id)
        SELECT ${tid}::uuid, pg.id, ${newUser[0].id}::uuid
        FROM public.permission_groups pg
        WHERE pg.tenant_id = ${tid}::uuid AND pg.name = 'All Administrators'
      `);

      return tenant;
    });

    await supabase.auth.refreshSession();
    revalidatePath("/", "layout");

    return { success: true, tenantId: result.id };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Error al crear el tenant";

    if (message === "__USER_ALREADY_IN_TENANT__") {
      return { error: "El usuario ya pertenece a otra empresa" };
    }

    if (message.includes("unique") || message.includes("duplicate")) {
      return { error: "Ya existe una organización con ese slug" };
    }

    return { error: await safeError("tenant.create", err) };
  }
}
