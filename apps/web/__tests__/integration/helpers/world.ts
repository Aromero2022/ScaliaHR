import { setModules } from "./modules";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { generateSync } from "otplib";
import type { IntegrationEnv } from "./env";
import { userIdSchema, type UserId } from "@/lib/authz/user-id";
import { unlistTestObjectTypes } from "./workflows";

export interface TestUser {
  authId: string;
  userId: UserId;
  email: string;
  token: string;
  client: SupabaseClient;
}

export interface TestTenant {
  id: string;
  slug: string;
  admin: TestUser;
  manager: TestUser;
  employee: TestUser;
  adminGroupId: string;
  adminRoleId: string;
  employeeGroupId: string;
  employeeRoleId: string;
  managerGroupId: string;
  managerRoleId: string;
}

type Role = "admin" | "manager" | "employee";

/**
 * Builds isolated tenants with real auth users for the integration suites.
 * Nothing here depends on demo data; cleanup() removes everything it created.
 */
export class TestWorld {
  readonly svc: SupabaseClient;
  readonly anon: SupabaseClient;
  private readonly password = `It-${randomUUID()}`;
  private readonly authIds: string[] = [];
  private readonly tenantIds: string[] = [];
  /** D68 (PR 6b-1): the TOTP factor of each account that signIn() enrolled, by email. */
  private readonly factors = new Map<string, { factorId: string; secret: string }>();

  constructor(
    private readonly env: IntegrationEnv,
    private readonly db: pg.Client,
  ) {
    const options = { auth: { persistSession: false, autoRefreshToken: false } };
    this.svc = createClient(env.supabaseUrl, env.serviceKey, options);
    this.anon = createClient(env.supabaseUrl, env.anonKey, options);
  }

  clientFor(token: string): SupabaseClient {
    return createClient(this.env.supabaseUrl, this.env.anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }

  async createAuthUser(): Promise<{ authId: string; email: string }> {
    const email = `it-${randomUUID()}@example.test`;
    const { data, error } = await this.svc.auth.admin.createUser({
      email,
      password: this.password,
      email_confirm: true,
    });
    if (error || !data.user) throw new Error(`createUser failed: ${error?.message}`);
    this.authIds.push(data.user.id);
    return { authId: data.user.id, email };
  }

  /**
   * The person's token, as the app would hold it once signed in.
   *
   * D68 (PR 6b-1, decision 17): a token at AAL1 of someone MFA is required of
   * (rbp_admin, or mfa_all when the tenant requires MFA of everyone) carries no
   * tenant_id, so signIn() takes the MFA step for them: it enrolls a TOTP
   * factor the first time and verifies a code, and returns the AAL2 token.
   * signInAal1() returns the token before that step.
   */
  async signIn(email: string): Promise<string> {
    const { client, token: aal1 } = await this.passwordSignIn(email);
    const claims = claimsOf(aal1);
    const token = claims.rbp_admin === true || claims.mfa_all === true ? await this.totpStep(client, email) : aal1;

    // Mirror production: log the authentication event (silently ignored for
    // users without a tenant, where requesting_tenant_id() is NULL).
    try {
      const authed = this.clientFor(token);
      await authed.rpc("write_audit_log", {
        p_tenant_id: "00000000-0000-0000-0000-000000000000",
        p_actor_id: "00000000-0000-0000-0000-000000000000",
        p_action: "AUTH_LOGIN",
        p_entity: "session",
      });
    } catch { /* tenantless users */ }

    return token;
  }

  /** The password-only token (AAL1), whatever the person's MFA requirement: the MFA step not taken. */
  async signInAal1(email: string): Promise<string> {
    return (await this.passwordSignIn(email)).token;
  }

  // A throwaway client per sign-in: supabase-js keeps the session in memory and
  // would otherwise send every later "anon" request with this user's token.
  private async passwordSignIn(email: string): Promise<{ client: SupabaseClient; token: string }> {
    const client = createClient(this.env.supabaseUrl, this.env.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await client.auth.signInWithPassword({
      email,
      password: this.password,
    });
    if (error || !data.session) {
      throw new Error(`signInWithPassword failed for ${email}: ${error?.message}`);
    }
    return { client, token: data.session.access_token };
  }

  /** Enrolls a TOTP factor on the first call for this account, then verifies a code: the AAL2 token. */
  private async totpStep(client: SupabaseClient, email: string): Promise<string> {
    let factor = this.factors.get(email);
    if (!factor) {
      const { data, error } = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: `it-${randomUUID().slice(0, 8)}` });
      if (error || !data) throw new Error(`mfa.enroll failed for ${email}: ${error?.message}`);
      factor = { factorId: data.id, secret: data.totp.secret };
      this.factors.set(email, factor);
    }
    const { data, error } = await client.auth.mfa.challengeAndVerify({
      factorId: factor.factorId,
      code: generateSync({ secret: factor.secret }),
    });
    if (error || !data) throw new Error(`mfa.verify failed for ${email}: ${error?.message}`);
    return data.access_token;
  }

  /** Access and refresh tokens of a fresh sign-in, for code that needs a full session (cookies). */
  async session(email: string): Promise<{ access_token: string; refresh_token: string }> {
    const client = createClient(this.env.supabaseUrl, this.env.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await client.auth.signInWithPassword({ email, password: this.password });
    if (error || !data.session) throw new Error(`signInWithPassword failed for ${email}: ${error?.message}`);
    return { access_token: data.session.access_token, refresh_token: data.session.refresh_token };
  }

  async userWithoutTenant(): Promise<Omit<TestUser, "userId">> {
    const { authId, email } = await this.createAuthUser();
    const token = await this.signIn(email);
    return { authId, email, token, client: this.clientFor(token) };
  }

  /** A signed-in member of an existing tenant with the given membership app_role. */
  async addMember(tenantId: string, appRole: string): Promise<TestUser> {
    const { authId, email } = await this.createAuthUser();
    const userId = userIdSchema.parse(randomUUID());
    await this.db.query(
      `INSERT INTO public.users (id, tenant_id, auth_uid, email, first_name, last_name, status)
       VALUES ($1, $2, $3, $4, $5, 'Integration', 'ACTIVE')`,
      [userId, tenantId, authId, email, appRole],
    );
    await this.db.query(
      `INSERT INTO public.user_tenant_memberships (user_id, tenant_id, app_role, is_active)
       VALUES ($1, $2, $3, true)`,
      [authId, tenantId, appRole],
    );
    await this.db.query(
      "INSERT INTO public.user_settings (user_id, active_tenant_id) VALUES ($1, $2)",
      [authId, tenantId],
    );
    const token = await this.signIn(email);
    return { authId, userId, email, token, client: this.clientFor(token) };
  }

  /**
   * admin: member of an "Admins" group granted an is_admin_role role (target all)
   * with the keys of the seed's HR Administrator that guard reads (D47), and
   * the edit keys of EC writes (ec.manage_employees, ec.manage_compensation, D63),
   * and admin.manage_tenant, so the admin is the tenant's administrator that
   * D63's safeguard 3 keeps, and admin.view_user_permissions, as the seed's
   * Owner and HR Administrator hold it (D63 PR 2b).
   * manager/employee: members of an "Employees" group granted a non-admin role
   * (target self); employee reports to manager in ec_job_information. The
   * manager is also in a "Managers" group granted the seed's Manager keys over
   * direct_reports.
   * activeTenantSetting=false leaves user_settings empty so the hook must fall
   * back to the first active membership.
   */
  async createTenant(options: { activeTenantSetting?: boolean } = {}): Promise<TestTenant> {
    const activeTenantSetting = options.activeTenantSetting ?? true;
    const id = randomUUID();
    const slug = `it-${id.slice(0, 8)}`;
    this.tenantIds.push(id);
    await this.db.query(
      `INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $3)`,
      [id, `Integration ${slug}`, slug],
    );
    // D64: EC comes with the tenant; the platform licenses the rest.
    await setModules(this.db, id, { pmgm: true, tih: true });
    // D68 (PR 6b-1): the login policy row, as createTenant and the backfill write it.
    await this.db.query("INSERT INTO public.tenant_login_policies (tenant_id) VALUES ($1)", [id]);
    // D65 (PR 4b): the system picklists, as createTenant seeds them.
    await this.db.query(`SELECT public.picklists_seed_system($1)`, [id]);
    // D66 (PR 5c): the system event reasons, as createTenant seeds them.
    await this.db.query(`SELECT public.event_reasons_seed_system($1)`, [id]);

    const users = {} as Record<Role, Omit<TestUser, "token" | "client">>;
    for (const role of ["admin", "manager", "employee"] as const) {
      const { authId, email } = await this.createAuthUser();
      const userId = userIdSchema.parse(randomUUID());
      await this.db.query(
        `INSERT INTO public.users (id, tenant_id, auth_uid, email, first_name, last_name, status)
         VALUES ($1, $2, $3, $4, $5, 'Integration', 'ACTIVE')`,
        [userId, id, authId, email, role],
      );
      await this.db.query(
        `INSERT INTO public.user_tenant_memberships (user_id, tenant_id, app_role, is_active)
         VALUES ($1, $2, $3, true)`,
        [authId, id, role === "admin" ? "owner" : "employee"],
      );
      if (activeTenantSetting) {
        await this.db.query(
          "INSERT INTO public.user_settings (user_id, active_tenant_id) VALUES ($1, $2)",
          [authId, id],
        );
      }
      users[role] = { authId, userId, email };
    }

    // The admin gets no job row: rls-isolation's generic fixtures attach their
    // effective-dated rows to the admin, and the EXCLUDE constraints forbid overlaps.
    for (const [role, title, managerId] of [
      ["manager", "Team Manager", null],
      ["employee", "Analyst", users.manager.userId],
    ] as const) {
      await this.db.query(
        `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, manager_id)
         VALUES ($1, $2, DATE '2026-01-01', $3, $4)`,
        [id, users[role].userId, title, managerId],
      );
    }

    const adminGroupId = randomUUID();
    const employeeGroupId = randomUUID();
    const managerGroupId = randomUUID();
    const adminRoleId = randomUUID();
    const employeeRoleId = randomUUID();
    const managerRoleId = randomUUID();
    await this.db.query(
      `INSERT INTO public.permission_groups (id, tenant_id, name)
       VALUES ($1, $4, 'Admins'), ($2, $4, 'Employees'), ($3, $4, 'Managers')`,
      [adminGroupId, employeeGroupId, managerGroupId, id],
    );
    await this.db.query(
      `INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role)
       VALUES ($1, $4, 'Tenant Admin', true), ($2, $4, 'Employee Self Service', false), ($3, $4, 'Manager', false)`,
      [adminRoleId, employeeRoleId, managerRoleId, id],
    );
    await this.db.query(
      `INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action)
       VALUES ($1, $2, 'ec.view_own_profile', 'view'), ($1, $3, 'ec.view_own_profile', 'view'),
              ($1, $2, 'admin_center.access', 'view'),
              ($1, $2, 'admin.view_audit_logs', 'view'),
              ($1, $2, 'arco.manage', 'view'),
              ($1, $2, 'admin.manage_roles', 'edit'),
              ($1, $2, 'admin.manage_permission_groups', 'edit'),
              ($1, $2, 'admin.view_user_permissions', 'view'),
              ($1, $2, 'admin.manage_tenant', 'edit'),
              ($1, $2, 'admin.manage_modules', 'edit'),
              ($1, $2, 'admin.manage_picklists', 'edit'),
              ($1, $2, 'ec.manage_event_reasons', 'edit'),
              ($1, $2, 'ec.manage_job_structure', 'edit'),
              ($1, $2, 'admin.manage_object_config', 'edit'),
              ($1, $2, 'ec.manage_employees', 'view'),
              ($1, $2, 'ec.manage_employees', 'edit'),
              ($1, $2, 'ec.view_compensation', 'view'),
              ($1, $2, 'ec.manage_compensation', 'edit'),
              ($1, $2, 'pmgm.manage_goal_plans', 'edit'),
              ($1, $2, 'tih.employee_skills', 'view'),
              ($1, $4, 'ec.view_team_profiles', 'view'),
              ($1, $4, 'ec.view_compensation', 'view'),
              ($1, $4, 'pmgm.manage_team_goals', 'edit'),
              ($1, $4, 'pmgm.view_team_feedback', 'view'),
              ($1, $4, 'tih.employee_skills', 'view')`,
      [id, adminRoleId, employeeRoleId, managerRoleId],
    );
    await this.db.query(
      `INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population)
       VALUES ($1, $2, $3, 'all'), ($1, $4, $5, 'self'), ($1, $6, $7, 'direct_reports')`,
      [id, adminRoleId, adminGroupId, employeeRoleId, employeeGroupId, managerRoleId, managerGroupId],
    );
    await this.db.query(
      `INSERT INTO public.group_members (tenant_id, group_id, user_id)
       VALUES ($1, $2, $3), ($1, $4, $5), ($1, $4, $6), ($1, $7, $5)`,
      [id, adminGroupId, users.admin.userId, employeeGroupId, users.manager.userId, users.employee.userId, managerGroupId],
    );

    const signedIn = {} as Record<Role, TestUser>;
    for (const role of ["admin", "manager", "employee"] as const) {
      const token = await this.signIn(users[role].email);
      signedIn[role] = { ...users[role], token, client: this.clientFor(token) };
    }

    return {
      id,
      slug,
      ...signedIn,
      adminGroupId,
      adminRoleId,
      employeeGroupId,
      employeeRoleId,
      managerGroupId,
      managerRoleId,
    };
  }

  /**
   * D63: a custom role (not an administrator role) holding exactly `permissions`,
   * granted with `population` to a group of its own. Add people with grantRoleTo.
   */
  async createCustomRole(
    tenantId: string,
    permissions: ReadonlyArray<readonly [string, "view" | "edit"]>,
    population: "all" | "self" | "direct_reports" | "all_reports" | "same_department",
  ): Promise<{ roleId: string; groupId: string }> {
    const roleId = randomUUID();
    const groupId = randomUUID();
    const suffix = roleId.slice(0, 8);
    await this.db.query(
      "INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, $3, false)",
      [roleId, tenantId, `Custom ${suffix}`],
    );
    await this.db.query(
      "INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, $3)",
      [groupId, tenantId, `Custom group ${suffix}`],
    );
    for (const [key, action] of permissions) {
      await this.db.query(
        "INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, $3, $4)",
        [tenantId, roleId, key, action],
      );
    }
    await this.db.query(
      `INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population)
       VALUES ($1, $2, $3, $4)`,
      [tenantId, roleId, groupId, population],
    );
    return { roleId, groupId };
  }

  /** Puts a person in the group a custom role is granted to. */
  async grantRoleTo(tenantId: string, role: { groupId: string }, userId: string): Promise<void> {
    await this.db.query(
      "INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)",
      [tenantId, role.groupId, userId],
    );
  }

  async cleanup(): Promise<void> {
    await this.cleanupForeignRows();
    await unlistTestObjectTypes(this.db);
    if (this.tenantIds.length > 0) {
      const { rows } = await this.db.query<{ table_name: string }>(`
        SELECT c.relname::text AS table_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relispartition
          AND a.attname = 'tenant_id' AND NOT a.attisdropped`);
      await this.db.query("BEGIN");
      try {
        await this.db.query("SET LOCAL session_replication_role = replica");
        for (const { table_name } of rows) {
          await this.db.query(`DELETE FROM public."${table_name}" WHERE tenant_id = ANY($1::uuid[])`, [
            this.tenantIds,
          ]);
        }
        await this.db.query("DELETE FROM public.tenants WHERE id = ANY($1::uuid[])", [this.tenantIds]);
        await this.db.query("COMMIT");
      } catch (error) {
        await this.db.query("ROLLBACK");
        throw error;
      }
    }
    for (const authId of this.authIds) {
      await this.svc.auth.admin.deleteUser(authId);
    }
  }

  /**
   * D59 (Phase 10, PR 7): the rows this world's Auth users got in tenants it
   * did not create (link-owner, can-rbp-chain and can-real-function link
   * «Test Owner» employees into the demo tenant). Deleting the Auth users
   * left those employees behind on a local database, with long it-…
   * addresses that widened /employees and moved its pages for the e2e.
   */
  private async cleanupForeignRows(): Promise<void> {
    if (this.authIds.length === 0) return;
    const { rows } = await this.db.query<{ id: string; tenant_id: string }>(
      "SELECT id, tenant_id FROM public.users WHERE auth_uid = ANY($1::uuid[]) AND NOT (tenant_id = ANY($2::uuid[]))",
      [this.authIds, this.tenantIds],
    );
    await this.db.query("BEGIN");
    try {
      if (rows.length > 0) {
        const ids = rows.map((r) => r.id);
        for (const table of ["group_members", "ec_personal_information", "ec_job_information", "account_login_failures", "account_security_states"]) {
          await this.db.query(`DELETE FROM public."${table}" WHERE user_id = ANY($1::uuid[])`, [ids]);
        }
        await this.db.query("DELETE FROM public.users WHERE id = ANY($1::uuid[])", [ids]);
      }
      // Memberships and settings hang from the Auth user, in any tenant.
      await this.db.query("DELETE FROM public.user_tenant_memberships WHERE user_id = ANY($1::uuid[]) AND NOT (tenant_id = ANY($2::uuid[]))", [
        this.authIds,
        this.tenantIds,
      ]);
      await this.db.query("COMMIT");
    } catch (error) {
      await this.db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }
}

export function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
}
