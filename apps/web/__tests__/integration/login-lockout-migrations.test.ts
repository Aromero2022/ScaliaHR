import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6d-1): the three migrations of the lockout, their proofs
 * against the local database, and D64's guard amended for ACCOUNT_LOCKED.
 *
 * - 20261227000100: admin.manage_user_accounts in the catalog (view and edit,
 *   sensitive), its backfill to every live Owner and HR Administrator role
 *   (idempotent), and its proof, which fails on a role without the key or a
 *   level missing.
 * - 20261227000200: its proof holds as the migrations leave the database and
 *   fails on each thing it pins: RLS forced, the one closed policy, no
 *   privilege but service_role's SELECT, no grant to PUBLIC, seven functions,
 *   each SECURITY DEFINER, owned by postgres, with an empty search_path and
 *   executable by prisma_app alone (the helpers by nobody).
 * - 20261227000300: its proof holds and fails on a column more or less. It runs
 *   with 6d-2's grant of self_service_reset_enabled (20261228000200) revoked,
 *   the state it was written for, and refuses that grant as the migrations
 *   leave the database.
 * - audit_logs_actor_guard: a function owned by postgres may write
 *   ACCOUNT_LOCKED as the platform; any other action, and any app role on its
 *   own, is still refused.
 */

const env = integrationEnv();
const MIGRATIONS = path.resolve(__dirname, "../../../../supabase/migrations");
const read = (file: string) => readFileSync(path.join(MIGRATIONS, file), "utf-8");

function from(sql: string, marker: string, file: string): string {
  const start = sql.indexOf(marker);
  if (start < 0) throw new Error(`${file}: «${marker}» is gone`);
  return sql.slice(start);
}

function backfillOf(sql: string, file: string): string {
  const match = /-- backfill:begin\n([\s\S]*?)-- backfill:end/.exec(sql);
  if (!match) throw new Error(`${file}: the backfill markers are gone`);
  return match[1]!;
}

const KEY_FILE = "20261227000100_d68_user_accounts_key.sql";
const LOCKOUT_FILE = "20261227000200_d68_account_lockout.sql";
const SETTINGS_FILE = "20261227000300_d68_lockout_settings_contract.sql";
const KEY = { backfill: backfillOf(read(KEY_FILE), KEY_FILE), proof: from(read(KEY_FILE), "-- ─── The proof", KEY_FILE) };
const LOCKOUT_PROOF = from(read(LOCKOUT_FILE), "-- ─── 7. The proof", LOCKOUT_FILE);
const SETTINGS_PROOF = from(read(SETTINGS_FILE), "-- ─── The proof", SETTINGS_FILE);
/** 6d-2's grant (20261228000200), revoked to run 6d-1's proof on the state it was written for. */
const REVOKE_6D2_GRANT = "REVOKE UPDATE (self_service_reset_enabled) ON public.tenant_login_policies FROM prisma_app";

const db = new pg.Client({ connectionString: env.dbUrl });
const app = new pg.Client({ connectionString: env.prismaAppDbUrl });
await db.connect();
await app.connect();
const world = new TestWorld(env, db);
let a: TestTenant;

/** A connection of its own per transaction: what it changes is rolled back with it. */
async function inRolledBack(fn: (tx: pg.Client) => Promise<void>): Promise<void> {
  const tx = new pg.Client({ connectionString: env.dbUrl });
  await tx.connect();
  await tx.query("BEGIN");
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

beforeAll(async () => {
  a = await world.createTenant();
}, 120_000);

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await Promise.all([db.end(), app.end()]);
  }
});

describe("20261227000100: admin.manage_user_accounts (D68, PR 6d-1)", () => {
  it("is in the catalog with view and edit, sensitive, of the Admin Center; its proof holds as the migrations leave it", async () => {
    const { rows } = await db.query(
      `SELECT action::text, module, category, requires_admin_center, sensitive FROM public.rbp_permission_catalog
        WHERE key = 'admin.manage_user_accounts' ORDER BY action::text`,
    );
    expect(rows).toEqual([
      { action: "edit", module: "platform", category: "admin", requires_admin_center: true, sensitive: true },
      { action: "view", module: "platform", category: "admin", requires_admin_center: true, sensitive: true },
    ]);
    await inRolledBack(async (tx) => {
      expect(await failure(tx, KEY.proof)).toBeNull();
    });
  });

  it("backfills edit to a live Owner or HR Administrator role without it, once, and its proof fails on a role it missed", async () => {
    await inRolledBack(async (tx) => {
      const roles: string[] = [];
      for (const name of ["Owner", "HR Administrator", "Reclutamiento"]) {
        const id = randomUUID();
        await tx.query("INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, $3, false)", [id, a.id, name]);
        roles.push(id);
      }
      expect(await failure(tx, KEY.proof)).toMatch(/^D68: roles without admin\.manage_user_accounts \(edit\): .*(Owner|HR Administrator)/);
      const first = await tx.query(KEY.backfill);
      expect(first.rowCount).toBe(2);
      const { rows } = await tx.query(
        `SELECT pr.name FROM public.role_permissions rp JOIN public.permission_roles pr ON pr.id = rp.role_id
          WHERE rp.role_id = ANY($1) AND rp.permission_key = 'admin.manage_user_accounts' AND rp.action = 'edit' ORDER BY 1`,
        [roles],
      );
      expect(rows).toEqual([{ name: "HR Administrator" }, { name: "Owner" }]);
      expect((await tx.query(KEY.backfill)).rowCount).toBe(0);
      // The backfilled roles hold an Admin Center key without admin_center.access: safeguard 4's part of the proof.
      expect(await failure(tx, KEY.proof)).toMatch(/^D68: roles with an Admin Center key and no admin_center\.access: /);
    });
  });

  it("its proof fails when the catalog lacks a level of the key", async () => {
    await inRolledBack(async (tx) => {
      await tx.query("DELETE FROM public.role_permissions WHERE permission_key = 'admin.manage_user_accounts' AND action = 'view'");
      await tx.query("DELETE FROM public.rbp_permission_catalog WHERE key = 'admin.manage_user_accounts' AND action = 'view'");
      expect(await failure(tx, KEY.proof)).toBe("D68: admin.manage_user_accounts in the catalog with edit, not view and edit, both sensitive");
    });
  });
});

describe("20261227000200: the lockout's proof (D68, PR 6d-1)", () => {
  it("holds as the migrations leave the database", async () => {
    await inRolledBack(async (tx) => {
      expect(await failure(tx, LOCKOUT_PROOF)).toBeNull();
    });
  });

  it.each([
    ["ALTER TABLE public.account_login_failures NO FORCE ROW LEVEL SECURITY", /^D68 \(6d-1\): account_login_failures without ENABLE and FORCE ROW LEVEL SECURITY$/],
    [
      "CREATE POLICY probe ON public.account_login_failures FOR SELECT TO authenticated USING (true)",
      /^D68 \(6d-1\): unexpected policies on account_login_failures: probe \(permissive\)$/,
    ],
    ["GRANT SELECT ON public.account_login_failures TO prisma_app", /^D68 \(6d-1\): unexpected privileges on the lockout tables: prisma_app SELECT public\.account_login_failures$/],
    [
      "GRANT UPDATE (locked_until) ON public.account_security_states TO authenticated",
      // prisma_app is a member of authenticated, so it holds the grant too.
      /^D68 \(6d-1\): unexpected privileges on the lockout tables: authenticated UPDATE public\.account_security_states; prisma_app UPDATE/,
    ],
    ["GRANT DELETE ON public.account_login_failures TO authenticated", /^D68 \(6d-1\): unexpected privileges on the lockout tables: authenticated DELETE/],
    ["GRANT SELECT ON public.account_login_failures TO PUBLIC", /^D68 \(6d-1\): unexpected privileges on the lockout tables: /],
    ["DROP FUNCTION public.unlock_account(uuid, inet, text)", /^D68 \(6d-1\): 6 functions named as those of the lockout, not 7$/],
    ["GRANT EXECUTE ON FUNCTION public.login_locked(text, text) TO authenticated", /^D68 \(6d-1\): lockout functions: login_locked: executable by another role$/],
    [
      "GRANT EXECUTE ON FUNCTION public.login_lockout_account(text) TO prisma_app",
      /^D68 \(6d-1\): lockout functions: login_lockout_account: a helper executable by prisma_app$/,
    ],
    [
      "REVOKE EXECUTE ON FUNCTION public.record_login_success(text, text) FROM prisma_app",
      /^D68 \(6d-1\): lockout functions: record_login_success: not executable by prisma_app$/,
    ],
    ["ALTER FUNCTION public.locked_accounts() RESET search_path", /^D68 \(6d-1\): lockout functions: locked_accounts: search_path is not empty$/],
    ["ALTER FUNCTION public.record_login_failure(text, text) SECURITY INVOKER", /^D68 \(6d-1\): lockout functions: record_login_failure: not SECURITY DEFINER$/],
  ])("fails after «%s»", async (change, message) => {
    await inRolledBack(async (tx) => {
      await tx.query(change);
      expect(await failure(tx, LOCKOUT_PROOF)).toMatch(message);
    });
  });
});

describe("20261227000300: the lockout's settings (D68, PR 6d-1)", () => {
  it("holds as 6d-1 left the database (6d-2's grant revoked), and fails on a column more or less, or another role that writes", async () => {
    await inRolledBack(async (tx) => {
      // As the migrations leave it, 6d-1's proof sees the column 6d-2 granted: a column more, what it was written to refuse.
      expect(await failure(tx, SETTINGS_PROOF)).toBe(
        "D68 (6d-1): prisma_app updates these columns of tenant_login_policies: lockout_steps_minutes, lockout_threshold, " +
          "login_identifier, mfa_required_for, password_max_age_days, password_min_length, password_require_symbol, " +
          "self_service_reset_enabled, updated_by",
      );
      await tx.query(REVOKE_6D2_GRANT);
      expect(await failure(tx, SETTINGS_PROOF)).toBeNull();
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("GRANT UPDATE (policy_started_at) ON public.tenant_login_policies TO prisma_app");
      expect(await failure(tx, SETTINGS_PROOF)).toBe(
        "D68 (6d-1): prisma_app updates these columns of tenant_login_policies: lockout_steps_minutes, lockout_threshold, " +
          "login_identifier, mfa_required_for, password_max_age_days, password_min_length, password_require_symbol, " +
          "policy_started_at, updated_by",
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("REVOKE UPDATE (lockout_steps_minutes) ON public.tenant_login_policies FROM prisma_app");
      expect(await failure(tx, SETTINGS_PROOF)).toBe(
        "D68 (6d-1): prisma_app updates these columns of tenant_login_policies: lockout_threshold, login_identifier, " +
          "mfa_required_for, password_max_age_days, password_min_length, password_require_symbol, updated_by",
      );
    });
    await inRolledBack(async (tx) => {
      await tx.query(REVOKE_6D2_GRANT);
      await tx.query("GRANT UPDATE (lockout_threshold) ON public.tenant_login_policies TO authenticated");
      expect(await failure(tx, SETTINGS_PROOF)).toBe("D68 (6d-1): roles other than prisma_app write tenant_login_policies: authenticated UPDATE");
    });
  });
});

describe("audit_logs_actor_guard: ACCOUNT_LOCKED as the platform (D64, amended by D68 PR 6d-1)", () => {
  const PROBE = "public.d68_probe_platform_audit(text, text)";

  beforeAll(async () => {
    // A function owned by postgres, as record_login_failure is, that prisma_app may call.
    await db.query(`
      CREATE FUNCTION ${PROBE.replace("(text, text)", "(p_action text, p_entity text DEFAULT 'user')")}
      RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
        INSERT INTO public.audit_logs (tenant_id, user_id, actor_kind, action, entity, entity_id, diff)
        VALUES ('${a.id}', NULL, 'platform', p_action, p_entity, 'probe', '{}'::jsonb);
      $$`);
    await db.query(`REVOKE ALL ON FUNCTION ${PROBE} FROM PUBLIC`);
    await db.query(`GRANT EXECUTE ON FUNCTION ${PROBE} TO prisma_app`);
  });

  afterAll(async () => {
    await db.query(`DROP FUNCTION IF EXISTS ${PROBE}`);
  });

  it("lets a function owned by postgres write ACCOUNT_LOCKED on a user as the platform, and refuses it any other action or entity", async () => {
    await app.query("BEGIN");
    try {
      await app.query("SELECT public.d68_probe_platform_audit('ACCOUNT_LOCKED')");
    } finally {
      await app.query("ROLLBACK");
    }
    for (const [action, entity] of [
      ["ACCOUNT_UNLOCKED", "user"],
      ["ACCOUNT_LOCKED", "tenant"],
    ]) {
      await expect(app.query("SELECT public.d68_probe_platform_audit($1, $2)", [action, entity]), `${action} on ${entity}`).rejects.toMatchObject({
        code: "42501",
        message: "audit.platform_actor_only",
      });
    }
  });

  it("refuses an app role writing ACCOUNT_LOCKED as the platform by itself, or through the platform's writer", async () => {
    for (const sql of [
      `INSERT INTO public.audit_logs (tenant_id, user_id, actor_kind, action, entity, entity_id) VALUES ('${a.id}', NULL, 'platform', 'ACCOUNT_LOCKED', 'user', 'x')`,
      `SELECT public.platform_write_audit_log('${a.id}', 'ACCOUNT_LOCKED', 'user', 'x', NULL)`,
    ]) {
      await expect(app.query(sql), sql).rejects.toMatchObject({ code: "42501" });
    }
  });
});
