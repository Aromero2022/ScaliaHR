import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6b-3): two of its migrations run again against every tenant
 * of the local database, inside a transaction that is rolled back, and the
 * proof of the third (20261225000200, whose contract login-policy-contract.test.ts
 * pins) fails on what it must find.
 *
 * - 20261225000100: every live Owner and HR Administrator role gets
 *   admin.manage_login_policy (edit); no other role gets anything, a role
 *   that manages the configuration included; the proof fails when one misses it.
 * - 20261225000300 (decision 6, «Configuración del sistema» retired): from the
 *   state before it (6a's SELECT policy, the rows nothing reads, live
 *   favorites), it sets deleted_at on the favorites, removes the rows, leaves
 *   the SELECT policy with the key's part only (the two platform rows and
 *   company.branding) and gives the company settings key (view) to every role
 *   that managed the configuration without it. Whoever could open the raw
 *   list still reads, through RLS, every row of it that stays; company.branding
 *   keeps email_branding() as its reader and gets its screen in PR 7's Theme
 *   Manager (D68 item 8). The tenant admins' reading of every key through
 *   is_tenant_admin() ends: the user's decision («su policy SELECT queda solo
 *   con la llave»).
 * - 20270107000100 (D18, PR 7e-2b): company.branding is retired. From 6b-3's
 *   state it removes the rows without copying them and leaves the policy with
 *   the two platform rows; a row that comes back is read by nobody of the app
 *   and ignored by email_branding(); its proof fails on each of the three.
 *
 * D68 (Phase 11 PR 6c, decision 12): 20261226000100's check of the employee
 * numbers already stored passes on clean data and fails on a number outside
 * the format or repeated in its tenant, with counts per tenant and no value;
 * its proof holds as the migrations leave the database and fails on what it
 * pins. 20261225000200's proof runs on the state it was written for, with the
 * 6c grant of login_identifier revoked.
 *
 * D68 (Phase 11 PR 6d-1): 20261227000300 grants prisma_app the UPDATE of the
 * lockout's two columns; 6b-3's and 6c's proofs run with it revoked, and each
 * refuses it as the migrations leave the database.
 *
 * D68 (Phase 11 PR 6d-2): 20261228000200 grants prisma_app the UPDATE of
 * self_service_reset_enabled; 6b-3's and 6c's proofs (here) and 6d-1's
 * (login-lockout-migrations.test.ts) run with it revoked too, and each refuses
 * it. Its own proof holds as the migrations leave the database and fails on a
 * column more or less, or another role that writes.
 */

const env = integrationEnv();
const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");
const read = (file: string) => readFileSync(path.join(MIGRATIONS, file), "utf-8");

function backfillOf(sql: string, file: string): string {
  const match = /-- backfill:begin\n([\s\S]*?)-- backfill:end/.exec(sql);
  if (!match) throw new Error(`${file}: the backfill markers are gone`);
  return match[1]!;
}

function from(sql: string, marker: string, file: string): string {
  const start = sql.indexOf(marker);
  if (start < 0) throw new Error(`${file}: «${marker}» is gone`);
  return sql.slice(start);
}

const KEY_FILE = "20261225000100_d68_login_policy_key.sql";
const CONTRACT_FILE = "20261225000200_d68_login_policy_contract.sql";
const RETIRE_FILE = "20261225000300_d68_retire_system_configuration.sql";
const KEY = { backfill: backfillOf(read(KEY_FILE), KEY_FILE), proof: from(read(KEY_FILE), "-- ─── The proof", KEY_FILE) };
const RETIRE = { all: read(RETIRE_FILE), proof: from(read(RETIRE_FILE), "-- ─── 5. The proof", RETIRE_FILE) };
const CONTRACT_PROOF = from(read(CONTRACT_FILE), "-- ─── 3. The proof", CONTRACT_FILE);
const NUMBER_FILE = "20261226000100_d68_employee_number_sign_in.sql";
const NUMBER = {
  check: (() => {
    const match = /-- check:begin\n([\s\S]*?)-- check:end/.exec(read(NUMBER_FILE));
    if (!match) throw new Error(`${NUMBER_FILE}: the check markers are gone`);
    return match[1]!;
  })(),
  proof: from(read(NUMBER_FILE), "-- ─── 4. The proof", NUMBER_FILE),
};
/** 6c's grant (20261226000100), revoked to run 6b-3's proof on the state it was written for. */
const REVOKE_6C_GRANT = "REVOKE UPDATE (login_identifier) ON public.tenant_login_policies FROM prisma_app";
/** 6d-1's grant (20261227000300), revoked to run 6b-3's and 6c's proofs on the state each was written for. */
const REVOKE_6D1_GRANT = "REVOKE UPDATE (lockout_threshold, lockout_steps_minutes) ON public.tenant_login_policies FROM prisma_app";
/** 6d-2's grant (20261228000200), revoked to run 6b-3's and 6c's proofs on the state each was written for. */
const REVOKE_6D2_GRANT = "REVOKE UPDATE (self_service_reset_enabled) ON public.tenant_login_policies FROM prisma_app";
const RESET_SETTING_FILE = "20261228000200_d68_self_service_reset_setting.sql";
const RESET_SETTING_PROOF = from(read(RESET_SETTING_FILE), "-- ─── The proof", RESET_SETTING_FILE);
/** 6a's SELECT policy (20261222000200): the state 20261225000300 starts from. */
const POLICY_6A = (() => {
  const file = "20261222000200_d68_company_settings_contract.sql";
  const match = /ALTER POLICY system_configurations_select ON public\.system_configurations\n[\s\S]*?\n {2}\);\n/.exec(read(file));
  if (!match) throw new Error(`${file}: 6a's ALTER POLICY is gone`);
  return match[0];
})();
const RETIRED_KEYS = ["security.password_policy", "security.session_timeout_minutes", "modules.active"];
/** PR 7e-2b (D18): the retirement of company.branding (section 6 of 20270107000100) and the migration's proof. */
const BRAND_FILE = "20270107000100_d18_email_brand.sql";
const BRAND = (() => {
  const sql = read(BRAND_FILE);
  const start = sql.indexOf("-- ─── 6. company.branding is retired");
  const end = sql.indexOf("-- ─── 7. The proof");
  if (start < 0 || end < start) throw new Error(`${BRAND_FILE}: the retirement's markers are gone`);
  return { retire: sql.slice(start, end), proof: from(sql, "-- ─── 7. The proof", BRAND_FILE) };
})();
const COMEBACK = "INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES ($1, 'company.branding', '{\"primaryColor\": \"#123456\", \"logoUrl\": \"https://cdn.example.test/l.png\"}')";

const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
/** An administrator role (is_admin_role) that managed the configuration and was edited since 6a: no company settings key. */
let ownerRole: { roleId: string; groupId: string };
let owner: TestUser;
/** A custom role with admin.manage_config (edit) and no company settings key. */
let configRole: { roleId: string; groupId: string };
let configUser: TestUser;
/** A custom role with admin.manage_config (edit) and the company settings key (edit), as 6a left it. */
let configWithKeyRoleId: string;
/** A deleted role that held admin.manage_config (edit). */
let deletedRoleId: string;
/** admin.manage_company_settings (view) alone. */
let viewer: TestUser;

/** A connection of its own per transaction: what it changes is rolled back with it. */
async function inRolledBack(fn: (tx: pg.Client) => Promise<void>): Promise<void> {
  const tx = new pg.Client({ connectionString: env.dbUrl });
  await tx.connect();
  await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  try {
    await fn(tx);
  } finally {
    await tx.query("ROLLBACK");
    await tx.end();
  }
}

async function failure(tx: pg.Client, sql: string): Promise<string | null> {
  await tx.query("SAVEPOINT s");
  try {
    await tx.query(sql);
    await tx.query("RELEASE SAVEPOINT s");
    return null;
  } catch (error) {
    await tx.query("ROLLBACK TO SAVEPOINT s");
    return (error as Error).message;
  }
}

/** The keys of a's rows the person reads, as the Data API reads them (authenticated, RLS, the person's claims). */
async function readsAs(tx: pg.Client, user: TestUser): Promise<string[]> {
  await tx.query("SELECT set_config('request.jwt.claims', $1, true)", [
    JSON.stringify({ sub: user.authId, tenant_id: a.id, role: "authenticated", aal: "aal2" }),
  ]);
  await tx.query("SET LOCAL ROLE authenticated");
  try {
    const { rows } = await tx.query<{ key: string }>("SELECT key FROM public.system_configurations WHERE tenant_id = $1 ORDER BY key", [
      a.id,
    ]);
    return rows.map((r) => r.key);
  } finally {
    await tx.query("RESET ROLE");
  }
}

async function levelsOf(tx: pg.Client, roleId: string, key: string): Promise<string[] | null> {
  const { rows } = await tx.query<{ levels: string[] | null }>(
    `SELECT array_agg(action::text ORDER BY action::text) AS levels FROM public.role_permissions
      WHERE role_id = $1 AND permission_key = $2 AND deleted_at IS NULL`,
    [roleId, key],
  );
  return rows[0]!.levels;
}

beforeAll(async () => {
  a = await world.createTenant();
  // The tenant admin role of the test world, named as the platform names it.
  await db.query("UPDATE public.permission_roles SET name = 'HR Administrator' WHERE id = $1", [a.adminRoleId]);

  ownerRole = await world.createCustomRole(
    a.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_config", "edit"],
    ],
    "all",
  );
  await db.query("UPDATE public.permission_roles SET is_admin_role = true WHERE id = $1", [ownerRole.roleId]);
  owner = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, ownerRole, owner.userId);

  configRole = await world.createCustomRole(
    a.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_config", "edit"],
    ],
    "self",
  );
  configUser = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, configRole, configUser.userId);

  configWithKeyRoleId = (
    await world.createCustomRole(
      a.id,
      [
        ["admin_center.access", "view"],
        ["admin.manage_config", "edit"],
        ["admin.manage_company_settings", "edit"],
      ],
      "self",
    )
  ).roleId;
  deletedRoleId = (
    await world.createCustomRole(
      a.id,
      [
        ["admin_center.access", "view"],
        ["admin.manage_config", "edit"],
      ],
      "self",
    )
  ).roleId;
  await db.query("UPDATE public.permission_roles SET deleted_at = now() WHERE id = $1", [deletedRoleId]);

  const viewerRole = await world.createCustomRole(
    a.id,
    [
      ["admin_center.access", "view"],
      ["admin.manage_company_settings", "view"],
    ],
    "self",
  );
  viewer = await world.addMember(a.id, "employee");
  await world.grantRoleTo(a.id, viewerRole, viewer.userId);

  // As create-tenant.ts writes them for a new tenant, and company.branding as 6b-3 found it (PR 7e-2b retired it: here
  // it is a row that comes back).
  await db.query(
    `INSERT INTO public.system_configurations (tenant_id, key, value_json)
     VALUES ($1, 'platform.timezone', '"America/Mexico_City"'), ($1, 'platform.locale', '"es"'),
            ($1, 'company.branding', '{"primaryColor": "#123456"}')`,
    [a.id],
  );
}, 120_000);

afterAll(async () => {
  await world.cleanup();
  await db.end();
});

describe("20261225000100: the key and its backfill (D68, PR 6b-3)", () => {
  it("is in the catalog with view and edit, module platform, category admin, requires_admin_center and not sensitive", async () => {
    const { rows } = await db.query(
      `SELECT action::text AS action, module::text AS module, category, requires_admin_center, sensitive
         FROM public.rbp_permission_catalog WHERE key = 'admin.manage_login_policy' ORDER BY 1`,
    );
    const row = { module: "platform", category: "admin", requires_admin_center: true, sensitive: false };
    expect(rows).toEqual([
      { action: "edit", ...row },
      { action: "view", ...row },
    ]);
  });

  it("before → after: every live Owner and HR Administrator gets edit, and nobody else gets anything (it does not follow admin.manage_config)", async () => {
    await inRolledBack(async (tx) => {
      // The state before the migration: no row of the key anywhere.
      await tx.query("DELETE FROM public.role_permissions WHERE permission_key = 'admin.manage_login_policy'");
      await tx.query(KEY.backfill);
      await tx.query(KEY.proof);

      const { rows } = await tx.query<{ role_id: string; name: string; deleted: boolean; levels: string[] | null }>(
        `SELECT pr.id AS role_id, pr.name, pr.deleted_at IS NOT NULL AS deleted,
                (SELECT array_agg(rp.action::text ORDER BY rp.action::text) FROM public.role_permissions rp
                  WHERE rp.role_id = pr.id AND rp.permission_key = 'admin.manage_login_policy' AND rp.deleted_at IS NULL) AS levels
           FROM public.permission_roles pr`,
      );
      expect(rows.filter((r) => r.name === "Owner" && !r.deleted).length).toBeGreaterThan(0);
      expect(rows.filter((r) => r.name === "HR Administrator" && !r.deleted).length).toBeGreaterThan(1);
      for (const role of rows) {
        const expected = !role.deleted && ["Owner", "HR Administrator"].includes(role.name) ? ["edit"] : null;
        expect(role.levels, `${role.name} ${role.role_id}`).toEqual(expected);
      }
      expect(await levelsOf(tx, a.adminRoleId, "admin.manage_login_policy")).toEqual(["edit"]);
      for (const roleId of [ownerRole.roleId, configRole.roleId, configWithKeyRoleId, deletedRoleId, a.employeeRoleId]) {
        expect(await levelsOf(tx, roleId, "admin.manage_login_policy"), roleId).toBeNull();
      }
      // Run twice, it adds nothing.
      expect((await tx.query(KEY.backfill)).rowCount).toBe(0);
    });
  });

  it("the proof fails when an HR Administrator misses the key", async () => {
    await inRolledBack(async (tx) => {
      await tx.query(KEY.backfill);
      await tx.query("DELETE FROM public.role_permissions WHERE role_id = $1 AND permission_key = 'admin.manage_login_policy'", [
        a.adminRoleId,
      ]);
      expect(await failure(tx, KEY.proof)).toMatch(/^D68: roles without admin\.manage_login_policy \(edit\): .*HR Administrator/);
    });
  });

  it("the proof fails when the catalog lacks a level of the key", async () => {
    await inRolledBack(async (tx) => {
      await tx.query("DELETE FROM public.role_permissions WHERE permission_key = 'admin.manage_login_policy' AND action = 'view'");
      await tx.query("DELETE FROM public.rbp_permission_catalog WHERE key = 'admin.manage_login_policy' AND action = 'view'");
      expect(await failure(tx, KEY.proof)).toBe("D68: admin.manage_login_policy in the catalog with edit, not view and edit");
    });
  });
});

describe("20261225000200: its proof (D68, PR 6b-3)", () => {
  it("holds on the database as 6b-3 left it (6c's, 6d-1's and 6d-2's grants revoked), and refuses each grant", async () => {
    await inRolledBack(async (tx) => {
      // As the migrations leave it, 6b-3's proof sees the columns 6c, 6d-1 and 6d-2 granted: what it was written to refuse.
      expect(await failure(tx, CONTRACT_PROOF)).toMatch(/^D68: privileges on tenant_login_policies that no app role may hold: .*prisma_app UPDATE/);
      await tx.query(REVOKE_6C_GRANT);
      expect(await failure(tx, CONTRACT_PROOF)).toMatch(/^D68: privileges on tenant_login_policies that no app role may hold: .*prisma_app UPDATE/);
      await tx.query(REVOKE_6D1_GRANT);
      expect(await failure(tx, CONTRACT_PROOF)).toBe(
        "D68: privileges on tenant_login_policies that no app role may hold: prisma_app UPDATE (self_service_reset_enabled)",
      );
      await tx.query(REVOKE_6D2_GRANT);
      expect(await failure(tx, CONTRACT_PROOF)).toBeNull();
    });
    // Each grant alone, with the other two revoked.
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D1_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      expect(await failure(tx, CONTRACT_PROOF)).toBe(
        "D68: privileges on tenant_login_policies that no app role may hold: prisma_app UPDATE (login_identifier)",
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6C_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      expect(await failure(tx, CONTRACT_PROOF)).toMatch(
        /^D68: privileges on tenant_login_policies that no app role may hold: prisma_app UPDATE \(lockout_(threshold|steps_minutes)\), prisma_app UPDATE \(lockout_(threshold|steps_minutes)\)$/,
      );
    });
  });

  it("fails when a count is missing, or prisma_app lacks its SELECT or the UPDATE of one of its five columns", async () => {
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6C_GRANT);
      await tx.query(REVOKE_6D1_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("DROP FUNCTION public.login_policy_accounts_without_mfa()");
      expect(await failure(tx, CONTRACT_PROOF)).toBe("D68: 1 functions named as the counts of the login policy, not 2");
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6C_GRANT);
      await tx.query(REVOKE_6D1_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("REVOKE UPDATE (updated_by) ON public.tenant_login_policies FROM prisma_app");
      expect(await failure(tx, CONTRACT_PROOF)).toBe("D68: prisma_app lacks on tenant_login_policies: UPDATE (updated_by)");
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6C_GRANT);
      await tx.query(REVOKE_6D1_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("REVOKE SELECT ON public.tenant_login_policies FROM prisma_app");
      expect(await failure(tx, CONTRACT_PROOF)).toBe("D68: prisma_app lacks on tenant_login_policies: SELECT");
    });
  });
});

describe("20261226000100: the employee numbers already stored, and its proof (D68, PR 6c, decision 12)", () => {
  /** The error the check raises, with its detail, or null. */
  async function checked(tx: pg.Client): Promise<{ message: string; detail?: string; hint?: string } | null> {
    await tx.query("SAVEPOINT s");
    try {
      await tx.query(NUMBER.check);
      await tx.query("RELEASE SAVEPOINT s");
      return null;
    } catch (error) {
      await tx.query("ROLLBACK TO SAVEPOINT s");
      const { message, detail, hint } = error as pg.DatabaseError;
      return { message, detail, hint };
    }
  }

  /** The state before the migration, in the transaction: neither the CHECK nor the index. */
  async function beforeIt(tx: pg.Client): Promise<void> {
    await tx.query("DROP INDEX public.d68_users_employee_id_per_tenant");
    await tx.query("ALTER TABLE public.users DROP CONSTRAINT users_employee_id_format");
  }

  async function number(tx: pg.Client, userId: string, value: string | null, deleted = false): Promise<void> {
    await tx.query("UPDATE public.users SET employee_id = $2, deleted_at = CASE WHEN $3 THEN now() END WHERE id = $1", [
      userId,
      value,
      deleted,
    ]);
  }

  it("passes on every tenant of the local database, and on numbers that differ, or repeat only across tenants or with a deleted row", async () => {
    await inRolledBack(async (tx) => {
      expect(await checked(tx)).toBeNull();
      await beforeIt(tx);
      await number(tx, a.admin.userId, "MIG-1");
      await number(tx, a.manager.userId, "MIG-2");
      await number(tx, a.employee.userId, "mig-1", true);
      await number(tx, owner.userId, "Ñúñez 01");
      expect(await checked(tx)).toBeNull();
    });
  });

  it("fails on numbers repeated in a tenant without regard to case, or outside the format, counted per tenant and never shown", async () => {
    await inRolledBack(async (tx) => {
      await beforeIt(tx);
      await number(tx, a.admin.userId, "SECRET-7");
      await number(tx, a.manager.userId, "secret-7");
      await number(tx, a.employee.userId, " SECRET-8");
      await number(tx, owner.userId, "SECRET@9");
      await number(tx, viewer.userId, "SECRET\u00859");
      expect(await checked(tx)).toEqual({
        message: "D68 (6c): employee numbers to fix before sign-in by number; nothing was changed",
        detail: `Rows outside the format, per tenant: ${a.id}: 3. Rows repeating a number of their tenant, per tenant: ${a.id}: 2.`,
        hint:
          "The format is 1 to 64 characters, no surrounding spaces, no control characters, no Unicode space or " +
          'zero-width character, no "@"; a number is unique per tenant without regard to case among rows not deleted.',
      });
    });
    await inRolledBack(async (tx) => {
      await beforeIt(tx);
      await number(tx, a.admin.userId, "X".repeat(65));
      await number(tx, a.manager.userId, "");
      // A Unicode space at an end (JavaScript's trim takes it off, btrim does not) or a zero-width one inside.
      await number(tx, a.employee.userId, "\u00a0MIG-3");
      await number(tx, owner.userId, "MIG\u200b4");
      await number(tx, viewer.userId, "MIG-5\ufeff");
      expect((await checked(tx))?.detail).toBe(
        `Rows outside the format, per tenant: ${a.id}: 5. Rows repeating a number of their tenant, per tenant: none.`,
      );
    });
  });

  it("holds its proof as the migrations leave it, and fails without the CHECK, without the index, with a function run by another role or a column more", async () => {
    await inRolledBack(async (tx) => {
      // As the migrations leave it, 6c's proof sees the columns 6d-1 and 6d-2 granted: what it was written to refuse.
      expect(await failure(tx, NUMBER.proof)).toBe(
        "D68 (6c): prisma_app updates these columns of tenant_login_policies: lockout_steps_minutes, lockout_threshold, " +
          "login_identifier, mfa_required_for, password_max_age_days, password_min_length, password_require_symbol, " +
          "self_service_reset_enabled, updated_by",
      );
      await tx.query(REVOKE_6D1_GRANT);
      expect(await failure(tx, NUMBER.proof)).toBe(
        "D68 (6c): prisma_app updates these columns of tenant_login_policies: login_identifier, mfa_required_for, " +
          "password_max_age_days, password_min_length, password_require_symbol, self_service_reset_enabled, updated_by",
      );
      await tx.query(REVOKE_6D2_GRANT);
      expect(await failure(tx, NUMBER.proof)).toBeNull();
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D1_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("ALTER TABLE public.users DROP CONSTRAINT users_employee_id_format");
      expect(await failure(tx, NUMBER.proof)).toBe("D68 (6c): users.employee_id has no validated format CHECK, or it differs");
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D1_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("ALTER TABLE public.users DROP CONSTRAINT users_employee_id_format");
      await tx.query(
        "ALTER TABLE public.users ADD CONSTRAINT users_employee_id_format CHECK (employee_id IS NULL OR char_length(employee_id) BETWEEN 1 AND 64)",
      );
      expect(await failure(tx, NUMBER.proof)).toBe("D68 (6c): users.employee_id has no validated format CHECK, or it differs");
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D1_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("DROP INDEX public.d68_users_employee_id_per_tenant");
      await tx.query("CREATE UNIQUE INDEX d68_users_employee_id_per_tenant ON public.users (tenant_id, employee_id) WHERE employee_id IS NOT NULL");
      expect(await failure(tx, NUMBER.proof)).toBe("D68 (6c): the unique index of employee numbers per tenant is missing or differs");
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D1_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("GRANT EXECUTE ON FUNCTION public.login_email_for(text, text) TO authenticated");
      expect(await failure(tx, NUMBER.proof)).toBe(
        "D68 (6c): the functions of sign-in by number break their contract: login_email_for: executable beyond prisma_app",
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D1_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("ALTER FUNCTION public.login_email_allowed(text) RESET search_path");
      expect(await failure(tx, NUMBER.proof)).toBe(
        "D68 (6c): the functions of sign-in by number break their contract: login_email_allowed: search_path is not empty",
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D1_GRANT);
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("GRANT UPDATE (lockout_threshold) ON public.tenant_login_policies TO prisma_app");
      expect(await failure(tx, NUMBER.proof)).toBe(
        "D68 (6c): prisma_app updates these columns of tenant_login_policies: " +
          "lockout_threshold, login_identifier, mfa_required_for, password_max_age_days, password_min_length, password_require_symbol, updated_by",
      );
    });
  });
});

describe("20261228000200: the switch of «¿Olvidaste tu contraseña?» (D68, PR 6d-2, decision 16)", () => {
  it("holds its proof as the migrations leave the database, and fails on a column more or less, or another role that writes", async () => {
    await inRolledBack(async (tx) => {
      expect(await failure(tx, RESET_SETTING_PROOF)).toBeNull();
    });
    await inRolledBack(async (tx) => {
      await tx.query("GRANT UPDATE (policy_started_at) ON public.tenant_login_policies TO prisma_app");
      expect(await failure(tx, RESET_SETTING_PROOF)).toBe(
        "D68 (6d-2): prisma_app updates these columns of tenant_login_policies: lockout_steps_minutes, lockout_threshold, " +
          "login_identifier, mfa_required_for, password_max_age_days, password_min_length, password_require_symbol, " +
          "policy_started_at, self_service_reset_enabled, updated_by",
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D2_GRANT);
      expect(await failure(tx, RESET_SETTING_PROOF)).toBe(
        "D68 (6d-2): prisma_app updates these columns of tenant_login_policies: lockout_steps_minutes, lockout_threshold, " +
          "login_identifier, mfa_required_for, password_max_age_days, password_min_length, password_require_symbol, updated_by",
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query("GRANT UPDATE (self_service_reset_enabled) ON public.tenant_login_policies TO authenticated");
      expect(await failure(tx, RESET_SETTING_PROOF)).toBe(
        "D68 (6d-2): roles other than prisma_app write tenant_login_policies: authenticated UPDATE",
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query("GRANT UPDATE (self_service_reset_enabled) ON public.tenant_login_policies TO worker_app");
      expect(await failure(tx, RESET_SETTING_PROOF)).toBe("D68 (6d-2): roles other than prisma_app write tenant_login_policies: worker_app UPDATE");
    });
  });
});

describe("20261225000300: «Configuración del sistema» retired (D68, PR 6b-3, decision 6)", () => {
  /** The state before the migration, in the transaction: 6a's policy, the rows nothing reads, live favorites. */
  async function before(tx: pg.Client): Promise<void> {
    await tx.query(POLICY_6A);
    for (const key of RETIRED_KEYS) {
      await tx.query("INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES ($1, $2, '{}'::jsonb)", [a.id, key]);
    }
    for (const [user, tool] of [
      [owner, "system-configuration"],
      [configUser, "system-configuration"],
      [owner, "company-settings"],
    ] as const) {
      await tx.query("INSERT INTO public.admin_tool_favorites (tenant_id, user_id, tool_id) VALUES ($1, $2, $3)", [
        a.id,
        user.userId,
        tool,
      ]);
    }
  }

  async function favorites(tx: pg.Client): Promise<{ user_id: string; tool_id: string; live: boolean }[]> {
    const { rows } = await tx.query(
      `SELECT user_id::text, tool_id, deleted_at IS NULL AS live FROM public.admin_tool_favorites WHERE tenant_id = $1 ORDER BY tool_id, user_id`,
      [a.id],
    );
    return rows;
  }

  it("before → after: sets deleted_at on the tool's favorites, removes the rows nothing reads, and gives the readers of the raw list the key (view)", async () => {
    await inRolledBack(async (tx) => {
      await before(tx);
      await tx.query(RETIRE.all);

      const byUser = (rows: { user_id: string; tool_id: string; live: boolean }[]) =>
        rows.map((r) => `${r.tool_id} ${r.user_id === owner.userId ? "owner" : "config"} ${r.live ? "live" : "deleted"}`).sort();
      expect(byUser(await favorites(tx))).toEqual(
        ["company-settings owner live", "system-configuration config deleted", "system-configuration owner deleted"].sort(),
      );
      const { rows } = await tx.query<{ key: string }>("SELECT key FROM public.system_configurations WHERE tenant_id = $1 ORDER BY key", [
        a.id,
      ]);
      expect(rows.map((r) => r.key)).toEqual(["company.branding", "platform.locale", "platform.timezone"]);
      const { rows: anywhere } = await tx.query("SELECT 1 FROM public.system_configurations WHERE key = ANY($1::text[])", [RETIRED_KEYS]);
      expect(anywhere).toEqual([]);

      // View, not edit: the list was read-only. A role that had the key keeps what it had; a deleted role gets nothing.
      expect(await levelsOf(tx, ownerRole.roleId, "admin.manage_company_settings")).toEqual(["view"]);
      expect(await levelsOf(tx, configRole.roleId, "admin.manage_company_settings")).toEqual(["view"]);
      expect(await levelsOf(tx, configWithKeyRoleId, "admin.manage_company_settings")).toEqual(["edit"]);
      expect(await levelsOf(tx, deletedRoleId, "admin.manage_company_settings")).toBeNull();
      // The retired tool's key stays: it opens «Límites de solicitudes».
      expect(await levelsOf(tx, configRole.roleId, "admin.manage_config")).toEqual(["edit"]);

      // Run twice, it changes nothing more.
      const again = await tx.query(backfillOf(RETIRE.all, RETIRE_FILE));
      expect(again.rowCount).toBe(0);
    });
  });

  it("no role loses a row that still exists: whoever could open the raw list reads every row of it that stays, company.branding included", async () => {
    await inRolledBack(async (tx) => {
      await before(tx);
      const platform = ["platform.locale", "platform.timezone"];
      const stays = ["company.branding", ...platform];
      // Who opens which screen: the raw list asked admin.manage_config (edit) and showed what the policy let the
      // person read; «Configuración de la empresa» asks admin.manage_company_settings and shows the platform rows.
      const people: { who: string; user: TestUser; rawList: boolean; companyBefore: boolean; companyAfter: boolean }[] = [
        {
          who: "an administrator role that managed the configuration",
          user: owner,
          rawList: true,
          companyBefore: false,
          companyAfter: true,
        },
        { who: "a custom role that managed the configuration", user: configUser, rawList: true, companyBefore: false, companyAfter: true },
        { who: "the company settings key (view)", user: viewer, rawList: false, companyBefore: true, companyAfter: true },
        { who: "an employee", user: a.employee, rawList: false, companyBefore: false, companyAfter: false },
        { who: "the world's tenant admin without either key", user: a.admin, rawList: false, companyBefore: false, companyAfter: false },
      ];
      const was = new Map<string, string[]>();
      for (const { who, user } of people) was.set(who, await readsAs(tx, user));
      // 6a: the administrator roles read every key; the key's holders the two platform rows; nobody else any.
      const every = ["company.branding", ...platform, ...RETIRED_KEYS].sort();
      expect([...was.values()]).toEqual([every, [], platform, [], every]);

      await tx.query(RETIRE.all);

      const now = new Map<string, string[]>();
      for (const { who, user } of people) now.set(who, await readsAs(tx, user));
      // Every role that managed the configuration, and the key's holders, read the rows that stay; the tenant admins'
      // reading of every key through is_tenant_admin() ends (decision 6: the policy keeps the key's part only).
      expect([...now.values()]).toEqual([stays, stays, stays, [], []]);

      const { rows } = await tx.query<{ key: string }>("SELECT key FROM public.system_configurations WHERE tenant_id = $1", [a.id]);
      const remaining = new Set(rows.map((r) => r.key));
      expect([...remaining].sort()).toEqual(stays);
      // What a screen showed each person before, and still exists, against what RLS lets that person read now.
      const lost = people.map(({ who, rawList, companyBefore }) => {
        const shownBefore = rawList ? was.get(who)! : companyBefore ? was.get(who)!.filter((key) => platform.includes(key)) : [];
        return shownBefore.filter((key) => remaining.has(key) && !now.get(who)!.includes(key));
      });
      expect(lost).toEqual([[], [], [], [], []]);
      // «Configuración de la empresa» shows the platform rows to whoever has the key now, the raw list's readers included.
      for (const { who, companyAfter } of people) {
        expect(
          platform.every((key) => now.get(who)!.includes(key)),
          who,
        ).toBe(companyAfter);
      }
      // 6b-3 kept company.branding for email_branding(); PR 7e-2b retired it (20270107000100, below), so the
      // email_branding() of today ignores the row 6b-3 kept: the tenant has no published theme, so no color.
      const { rows: branding } = await tx.query("SELECT primary_color FROM public.email_branding($1)", [a.id]);
      expect(branding).toEqual([{ primary_color: null }]);
    });
  });

  it("the proof fails on a live favorite, a retired row, the admins' part of the policy, a SELECT policy without the rows that stay, or a role that managed the configuration without the key", async () => {
    await inRolledBack(async (tx) => {
      await tx.query(RETIRE.all);
      await tx.query("INSERT INTO public.admin_tool_favorites (tenant_id, user_id, tool_id) VALUES ($1, $2, 'system-configuration')", [
        a.id,
        owner.userId,
      ]);
      expect(await failure(tx, RETIRE.proof)).toBe("D68: 1 live favorites of «Configuración del sistema»");
    });
    await inRolledBack(async (tx) => {
      await tx.query(RETIRE.all);
      await tx.query("INSERT INTO public.system_configurations (tenant_id, key, value_json) VALUES ($1, 'modules.active', '{}')", [a.id]);
      expect(await failure(tx, RETIRE.proof)).toBe("D68: retired rows of system_configurations left: modules.active");
    });
    await inRolledBack(async (tx) => {
      await tx.query(RETIRE.all);
      await tx.query(POLICY_6A);
      expect(await failure(tx, RETIRE.proof)).toMatch(
        /^D68: the tenant admins still read every key of system_configurations: system_configurations_select SELECT /,
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query(RETIRE.all);
      // The key's part without company.branding: a role that read it in the raw list would lose it.
      await tx.query(
        `ALTER POLICY system_configurations_select ON public.system_configurations
           USING (tenant_id = (SELECT public.requesting_tenant_id()) AND key IN ('platform.timezone', 'platform.locale')
                  AND ((SELECT public.rbp_has_permission('admin.manage_company_settings', 'view'))
                       OR (SELECT public.rbp_has_permission('admin.manage_company_settings', 'edit'))))`,
      );
      expect(await failure(tx, RETIRE.proof)).toMatch(
        /^D68: system_configurations_select does not ask admin\.manage_company_settings for the rows that stay: /,
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query(RETIRE.all);
      await tx.query("DROP POLICY system_configurations_select ON public.system_configurations");
      expect(await failure(tx, RETIRE.proof)).toBe(
        "D68: system_configurations_select does not ask admin.manage_company_settings for the rows that stay: no policy",
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query(RETIRE.all);
      await tx.query("DELETE FROM public.role_permissions WHERE role_id = $1 AND permission_key = 'admin.manage_company_settings'", [
        configRole.roleId,
      ]);
      expect(await failure(tx, RETIRE.proof)).toMatch(
        /^D68: roles that managed the configuration and cannot read the rows that stay: .*Custom /,
      );
    });
  });
});

describe("20270107000100: company.branding retired (D18, PR 7e-2b)", () => {
  const selectPolicy = async (tx: pg.Client) =>
    (
      await tx.query<{ qual: string }>(
        "SELECT qual FROM pg_policies WHERE schemaname = 'public' AND tablename = 'system_configurations' AND policyname = 'system_configurations_select'",
      )
    ).rows.map((r) => r.qual);

  it("before → after: from 6b-3's state, removes every company.branding row without copying it, and the policy no longer names it", async () => {
    await inRolledBack(async (tx) => {
      // 6b-3's state: its policy names company.branding, and the key's holders read the row (the fixture's).
      await tx.query(RETIRE.all);
      expect(await readsAs(tx, viewer)).toEqual(["company.branding", "platform.locale", "platform.timezone"]);
      expect((await selectPolicy(tx))[0]).toContain("'company.branding'::text");

      await tx.query(BRAND.retire);

      const { rows } = await tx.query("SELECT tenant_id FROM public.system_configurations WHERE key = 'company.branding'");
      expect(rows).toEqual([]);
      expect(await readsAs(tx, viewer)).toEqual(["platform.locale", "platform.timezone"]);
      const [qual] = await selectPolicy(tx);
      expect(qual).not.toContain("company.branding");
      expect(qual).toContain("ARRAY['platform.timezone'::text, 'platform.locale'::text])");
      // Without copying values: no theme version comes from the row.
      const { rows: versions } = await tx.query("SELECT count(*)::int AS n FROM public.theme_versions WHERE tenant_id = $1", [a.id]);
      expect(versions).toEqual([{ n: 0 }]);
      expect(await failure(tx, BRAND.proof)).toBeNull();
    });
  });

  it("a row that comes back is read by nobody of the app, and email_branding ignores it", async () => {
    await inRolledBack(async (tx) => {
      await tx.query("DELETE FROM public.system_configurations WHERE tenant_id = $1 AND key = 'company.branding'", [a.id]);
      await tx.query(COMEBACK, [a.id]);
      for (const user of [viewer, owner, configUser, a.admin, a.employee]) {
        expect((await readsAs(tx, user)).includes("company.branding"), user.email).toBe(false);
      }
      const { rows } = await tx.query("SELECT logo_url, primary_color FROM public.email_branding($1)", [a.id]);
      expect(rows).toEqual([{ logo_url: null, primary_color: null }]);
    });
  });

  it("its proof holds as the migrations leave it, and fails on a company.branding row, a policy that names it, or an email_branding that reads it", async () => {
    const clean = (tx: pg.Client) => tx.query("DELETE FROM public.system_configurations WHERE key = 'company.branding'");
    await inRolledBack(async (tx) => {
      await clean(tx);
      expect(await failure(tx, BRAND.proof)).toBeNull();
      await tx.query(COMEBACK, [a.id]);
      expect(await failure(tx, BRAND.proof)).toBe("D18: company.branding rows are left");
    });
    await inRolledBack(async (tx) => {
      // 6b-3's policy, which names it.
      await tx.query(RETIRE.all);
      await clean(tx);
      expect(await failure(tx, BRAND.proof)).toBe("D18: a policy of system_configurations still names company.branding");
    });
    await inRolledBack(async (tx) => {
      await clean(tx);
      await tx.query(`CREATE OR REPLACE FUNCTION public.email_branding(p_tenant_id uuid)
        RETURNS TABLE (tenant_name text, logo_url text, primary_color text, locale text)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
        AS $fn$
          SELECT t.name, c.value_json ->> 'logoUrl', c.value_json ->> 'primaryColor', NULL::text
          FROM public.tenants t
          LEFT JOIN public.system_configurations c ON c.tenant_id = t.id AND c.key = 'company.branding'
          WHERE t.id = p_tenant_id AND t.suspended_at IS NULL
        $fn$`);
      expect(await failure(tx, BRAND.proof)).toBe("D18: email_branding still reads company.branding");
    });
  });

  it("its proof fails on a SELECT policy that lost the tenant's condition, and on a brand function without its empty search_path", async () => {
    const clean = (tx: pg.Client) => tx.query("DELETE FROM public.system_configurations WHERE key = 'company.branding'");
    await inRolledBack(async (tx) => {
      await clean(tx);
      await tx.query(
        `ALTER POLICY system_configurations_select ON public.system_configurations
           USING (key IN ('platform.timezone', 'platform.locale')
                  AND ((SELECT public.rbp_has_permission('admin.manage_company_settings', 'view'))
                       OR (SELECT public.rbp_has_permission('admin.manage_company_settings', 'edit'))))`,
      );
      expect(await failure(tx, BRAND.proof)).toMatch(
        /^D18: system_configurations_select must ask admin\.manage_company_settings for the two platform rows of the session's tenant: /,
      );
    });
    for (const fn of ["email_logo(uuid)", "email_branding(uuid)", "stored_file_guard()", "stored_file_copy_follows()"]) {
      await inRolledBack(async (tx) => {
        await clean(tx);
        await tx.query(`ALTER FUNCTION public.${fn} RESET search_path`);
        expect(await failure(tx, BRAND.proof), fn).toBe(
          "D18: the email brand functions are SECURITY DEFINER, with an empty search_path and an owner that bypasses RLS",
        );
      });
    }
  });
});
