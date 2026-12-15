import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6e-1, decision 15) against the local database: the
 * functions of 20261229000200 that HR's temporary password runs through.
 *
 * - temporary_password_prepare(): the key admin.reset_user_access at edit, AAL2
 *   and a person of the caller's tenant, or 42501 alike (another tenant's
 *   person reads as a missing key); then, in order, reset.self,
 *   reset.outside_population, reset.person_inactive, reset.no_account,
 *   reset.owner_only, reset.sensitive_key (save the five exempt keys of the
 *   user's decision of 2026-12-15), reset.real_email and
 *   reset.number_sign_in_off. It leaves this actor's pending mark.
 * - temporary_password_set(): the same checks, and proof that Auth changed the
 *   password after this actor's recent mark; then USER_PASSWORD_RESET (no
 *   password), the required change for 24 hours, the unlock, and the Owners'
 *   real addresses.
 * - temporary_password_abandon(): clears this actor's mark and records the
 *   outcome; nothing to clear, nothing written.
 * - account_password_change_recorded() after it: PASSWORD_CHANGED_AFTER_RESET,
 *   which names HR's entry, and the state cleared.
 * - account_temporary_password_notice(): the session's own expiry, while it holds.
 *
 * Each call runs as postgres with the claims the server sets from a verified
 * token, in a transaction rolled back at the end (the functions are SECURITY
 * DEFINER, owned by postgres, as prisma_app's call runs them). The last block
 * reads who may execute what.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);

let a: TestTenant;
let b: TestTenant;
/** admin.reset_user_access (edit) over everyone in a, with ec.view_compensation (view) over everyone. */
let hr: TestUser;
/** The same key, over direct reports only, and nothing sensitive. */
let teamHr: TestUser;
/** The key at view only. */
let viewer: TestUser;
/** The key (edit) in b. */
let hrB: TestUser;
/** A person of a with no email of their own (the address is made reserved in each transaction). */
let person: TestUser;
/** A tenant of its own for the test with two connections, whose steps commit: the key's holder and the person. */
let c: TestTenant;
let actorC: TestUser;
let targetC: TestUser;

type Claims = Record<string, unknown> | null;
type Result<T> = { rows: T[]; error: string | null; message: string | null };

interface Tx {
  /** `sql` with these claims, in a savepoint: its rows, or its SQLSTATE and message. */
  as<T extends pg.QueryResultRow = pg.QueryResultRow>(claims: Claims, sql: string, params?: unknown[]): Promise<Result<T>>;
  /** `sql` as postgres with no claims (setup and reading back). */
  raw<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** Runs `fn` in one transaction that is rolled back at the end. */
async function tx<T>(fn: (t: Tx) => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  const t: Tx = {
    async as(claims, sql, params = []) {
      // No claims at all reads as a session with none ({}): the server always sets them from a verified token.
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims ?? {})]);
      await db.query("SAVEPOINT call");
      try {
        const rows = (await db.query(sql, params)).rows;
        await db.query("RELEASE SAVEPOINT call");
        return { rows, error: null, message: null };
      } catch (e) {
        await db.query("ROLLBACK TO SAVEPOINT call");
        const err = e as { code?: string; message?: string };
        return { rows: [], error: err.code ?? "unknown", message: err.message ?? null };
      } finally {
        await db.query("SELECT set_config('request.jwt.claims', '{}', true)");
      }
    },
    async raw(sql, params = []) {
      return (await db.query(sql, params)).rows;
    },
  };
  try {
    return await fn(t);
  } finally {
    await db.query("ROLLBACK");
  }
}

const claimsOf = (tenant: TestTenant, user: TestUser, aal: "aal1" | "aal2" = "aal2"): Claims => ({
  sub: user.authId,
  tenant_id: tenant.id,
  role: "authenticated",
  aal,
});

/** The reserved address of a person who signs in by number, and a tenant that allows it (6c). */
async function numberOnly(t: Tx, tenant: TestTenant, user: TestUser, identifier: "employee_id" | "both" = "employee_id"): Promise<string> {
  const reserved = `${randomUUID()}@accounts.invalid`;
  await t.raw("UPDATE auth.users SET email = $2 WHERE id = $1", [user.authId, reserved]);
  await t.raw("UPDATE public.users SET employee_id = $2 WHERE id = $1", [user.userId, `T-${randomUUID().slice(0, 8)}`]);
  await t.raw("UPDATE public.tenant_login_policies SET login_identifier = $2 WHERE tenant_id = $1", [tenant.id, identifier]);
  return reserved;
}

const prepare = (t: Tx, claims: Claims, target: string) =>
  t.as<{ auth_uid: string }>(claims, "SELECT public.temporary_password_prepare($1)::text AS auth_uid", [target]);
const set = (t: Tx, claims: Claims, target: string) =>
  t.as(claims, "SELECT * FROM public.temporary_password_set($1, $2::inet, $3)", [target, "203.0.113.80", "vitest-temporary"]);
const abandon = (t: Tx, claims: Claims, target: string, outcome: string) =>
  t.as<{ abandoned: boolean }>(claims, "SELECT public.temporary_password_abandon($1, $2, $3::inet, $4) AS abandoned", [
    target,
    outcome,
    "203.0.113.80",
    "vitest-temporary",
  ]);
/** What Auth's trigger does when the admin API sets the password: password_changed_at moves (record_password_change). */
const authChanged = (t: Tx, user: TestUser) =>
  t.raw("UPDATE public.account_security_states SET password_changed_at = clock_timestamp() WHERE user_id = $1", [user.userId]);

const refusal = (r: Result<unknown>) => (r.error === "P0001" ? r.message : r.error);

beforeAll(async () => {
  a = await world.createTenant();
  b = await world.createTenant();
  const withKey = async (tenant: TestTenant, keys: ReadonlyArray<readonly [string, "view" | "edit"]>, population: "all" | "direct_reports") => {
    const member = await world.addMember(tenant.id, "employee");
    await world.grantRoleTo(tenant.id, await world.createCustomRole(tenant.id, [["admin_center.access", "view"], ...keys], population), member.userId);
    return member;
  };
  hr = await withKey(a, [["admin.reset_user_access", "edit"], ["ec.view_compensation", "view"]], "all");
  teamHr = await withKey(a, [["admin.reset_user_access", "edit"]], "direct_reports");
  viewer = await withKey(a, [["admin.reset_user_access", "view"]], "all");
  hrB = await withKey(b, [["admin.reset_user_access", "edit"]], "all");
  person = await world.addMember(a.id, "employee");
  c = await world.createTenant();
  actorC = await withKey(c, [["admin.reset_user_access", "edit"]], "all");
  targetC = await world.addMember(c.id, "employee");
  // teamHr manages person.
  await db.query(
    `INSERT INTO public.ec_job_information (tenant_id, user_id, start_date, job_title, manager_id) VALUES ($1, $2, DATE '2026-01-01', 'Técnico', $3)`,
    [a.id, person.userId, teamHr.userId],
  );
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
  }
});

describe("temporary_password_prepare(): who may, over whom (42501 alike)", () => {
  it("leaves this actor's mark and answers the person's Auth id when every check passes", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      const r = await prepare(t, claimsOf(a, hr), person.userId);
      expect(r.error).toBeNull();
      expect(r.rows).toEqual([{ auth_uid: person.authId }]);
      const [mark] = await t.raw<{ by: string; recent: boolean }>(
        `SELECT temporary_password_pending_by::text AS by, temporary_password_pending_at > now() - interval '1 minute' AS recent
           FROM public.account_security_states WHERE user_id = $1`,
        [person.userId],
      );
      expect(mark).toEqual({ by: hr.userId, recent: true });
    });
  });

  it("refuses a missing key, the key at view, AAL1, no tenant, a suspended tenant, another tenant's person and no person alike", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      expect(refusal(await prepare(t, claimsOf(a, a.employee), person.userId))).toBe("42501");
      expect(refusal(await prepare(t, claimsOf(a, viewer), person.userId))).toBe("42501");
      expect(refusal(await prepare(t, claimsOf(a, hr, "aal1"), person.userId))).toBe("42501");
      expect(refusal(await prepare(t, { sub: hr.authId, role: "authenticated", aal: "aal2" }, person.userId))).toBe("42501");
      expect(refusal(await prepare(t, null, person.userId))).toBe("42501");
      expect(refusal(await prepare(t, claimsOf(b, hrB), person.userId))).toBe("42501");
      // Claims that name another tenant for hr (forged or stale): hr is no member of b, so it reads as no key.
      expect(refusal(await prepare(t, claimsOf(b, hr), person.userId))).toBe("42501");
      expect(refusal(await prepare(t, claimsOf(a, hr), randomUUID()))).toBe("42501");
      await t.raw("UPDATE public.tenants SET suspended_at = now() WHERE id = $1", [a.id]);
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBe("42501");
      // Nothing was marked by any refusal.
      expect(await t.raw("SELECT 1 FROM public.account_security_states WHERE temporary_password_pending_at IS NOT NULL AND user_id = $1", [person.userId])).toEqual([]);
    });
  });

  it("refuses the actor's own account", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, hr);
      expect(refusal(await prepare(t, claimsOf(a, hr), hr.userId))).toBe("reset.self");
    });
  });

  it("refuses a person outside the population of the actor's grant, and allows one inside it", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      expect(refusal(await prepare(t, claimsOf(a, teamHr), a.employee.userId))).toBe("reset.outside_population");
      expect(refusal(await prepare(t, claimsOf(a, teamHr), person.userId))).toBeNull();
    });
  });

  it("refuses an inactive person, and an account with no password of its own", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      await t.raw("UPDATE public.users SET status = 'TERMINATED' WHERE id = $1", [person.userId]);
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBe("reset.person_inactive");
    });
    await tx(async (t) => {
      await numberOnly(t, a, person);
      await t.raw("UPDATE public.user_tenant_memberships SET is_active = false WHERE user_id = $1 AND tenant_id = $2", [person.authId, a.id]);
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBe("reset.person_inactive");
    });
    await tx(async (t) => {
      await numberOnly(t, a, person);
      await t.raw("UPDATE auth.users SET is_sso_user = true WHERE id = $1", [person.authId]);
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBe("reset.no_account");
    });
    await tx(async (t) => {
      const id = randomUUID();
      await t.raw(`INSERT INTO public.users (id, tenant_id, email, first_name, last_name, status) VALUES ($1, $2, $3, 'Sin', 'Cuenta', 'ACTIVE')`, [
        id,
        a.id,
        `${randomUUID()}@accounts.invalid`,
      ]);
      // No account at all: the person is inactive (no membership) before anything is said about an account.
      expect(refusal(await prepare(t, claimsOf(a, hr), id))).toBe("reset.person_inactive");
    });
  });

  it("leaves an administrator to an Owner (reset.owner_only), and lets an Owner who holds the key do it", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, teamHr);
      // teamHr holds admin.reset_user_access, an Admin Center key: only an Owner resets it.
      expect(refusal(await prepare(t, claimsOf(a, hr), teamHr.userId))).toBe("reset.owner_only");
      const ownerRole = randomUUID();
      const ownerGroup = randomUUID();
      await t.raw("INSERT INTO public.permission_roles (id, tenant_id, name, is_admin_role) VALUES ($1, $2, 'Owner reset', false)", [ownerRole, a.id]);
      await t.raw("INSERT INTO public.permission_groups (id, tenant_id, name) VALUES ($1, $2, 'Owner reset')", [ownerGroup, a.id]);
      await t.raw("INSERT INTO public.role_permissions (tenant_id, role_id, permission_key, action) VALUES ($1, $2, 'admin.reset_user_access', 'edit')", [a.id, ownerRole]);
      await t.raw("INSERT INTO public.role_grants (tenant_id, role_id, granted_group_id, target_population) VALUES ($1, $2, $3, 'all')", [a.id, ownerRole, ownerGroup]);
      await t.raw("INSERT INTO public.group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [a.id, ownerGroup, a.admin.userId]);
      expect(refusal(await prepare(t, claimsOf(a, a.admin), teamHr.userId))).toBeNull();
    });
    await tx(async (t) => {
      // The tenant's Owner as the person: an administrator too, so HR is refused alike.
      await numberOnly(t, a, a.admin);
      expect(refusal(await prepare(t, claimsOf(a, hr), a.admin.userId))).toBe("reset.owner_only");
    });
  });

  it("refuses a person with a sensitive key the actor lacks for that population, save the five exempt keys", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, a.manager);
      // The manager's role: ec.view_compensation (view, direct reports) is sensitive and not exempt; hr holds it over everyone.
      expect(refusal(await prepare(t, claimsOf(a, hr), a.manager.userId))).toBeNull();
      // That attempt ends here, so the next ones are not refused as one in progress (reset.in_progress).
      expect((await abandon(t, claimsOf(a, hr), a.manager.userId, "refused")).rows).toEqual([{ abandoned: true }]);
      const [{ role_id }] = await t.raw<{ role_id: string }>(
        `SELECT rg.role_id::text FROM public.group_members gm JOIN public.role_grants rg ON rg.granted_group_id = gm.group_id
          JOIN public.role_permissions rp ON rp.role_id = rg.role_id AND rp.permission_key = 'admin.reset_user_access'
          WHERE gm.user_id = $1`,
        [hr.userId],
      );
      await t.raw("UPDATE public.role_permissions SET deleted_at = now() WHERE role_id = $1 AND permission_key = 'ec.view_compensation'", [role_id]);
      expect(refusal(await prepare(t, claimsOf(a, hr), a.manager.userId))).toBe("reset.sensitive_key");
      // Without ec.view_compensation the manager holds only exempt keys among the sensitive ones: allowed again.
      await t.raw(
        "UPDATE public.role_permissions SET deleted_at = now() WHERE role_id = $1 AND permission_key = 'ec.view_compensation'",
        [a.managerRoleId],
      );
      expect(refusal(await prepare(t, claimsOf(a, hr), a.manager.userId))).toBeNull();
    });
  });

  it("exempts exactly the five keys of the user's decision of 2026-12-15", async () => {
    await tx(async (t) => {
      const [{ keys }] = await t.raw<{ keys: string[] }>(
        "SELECT ARRAY(SELECT k FROM unnest(public.temporary_password_exempt_keys()) k ORDER BY k) AS keys",
      );
      expect(keys).toEqual([
        "ec.view_team_profiles",
        "pmgm.manage_team_goals",
        "pmgm.view_team_feedback",
        "sdm.nominate_successors",
        "tih.manager_assessment",
      ]);
    });
  });

  it("refuses a second attempt while one is in progress, this actor's own included (reset.in_progress), and never overwrites its mark", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      const markBy = async () =>
        (await t.raw<{ by: string | null }>("SELECT temporary_password_pending_by::text AS by FROM public.account_security_states WHERE user_id = $1", [person.userId]))[0]?.by;
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBeNull();
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBe("reset.in_progress");
      expect(refusal(await prepare(t, claimsOf(a, teamHr), person.userId))).toBe("reset.in_progress");
      expect(await markBy()).toBe(hr.userId);
      // Once the attempt ends, abandoned or recorded, the next one may start.
      expect((await abandon(t, claimsOf(a, hr), person.userId, "refused")).rows).toEqual([{ abandoned: true }]);
      expect(refusal(await prepare(t, claimsOf(a, teamHr), person.userId))).toBeNull();
      await authChanged(t, person);
      expect((await set(t, claimsOf(a, teamHr), person.userId)).error).toBeNull();
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBeNull();
      // A mark over two minutes old is no attempt in progress (step 3 refuses it): the next one takes its place.
      await t.raw("UPDATE public.account_security_states SET temporary_password_pending_at = now() - interval '3 minutes' WHERE user_id = $1", [
        person.userId,
      ]);
      expect(refusal(await prepare(t, claimsOf(a, teamHr), person.userId))).toBeNull();
      expect(await markBy()).toBe(teamHr.userId);
    });
  });

  it("refuses a person with a real address (6e-2's link) and a tenant that signs in by email only", async () => {
    await tx(async (t) => {
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBe("reset.real_email");
    });
    await tx(async (t) => {
      await numberOnly(t, a, person);
      await t.raw("UPDATE public.tenant_login_policies SET login_identifier = 'email' WHERE tenant_id = $1", [a.id]);
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBe("reset.number_sign_in_off");
    });
    await tx(async (t) => {
      await numberOnly(t, a, person, "both");
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBeNull();
    });
  });
});

describe("temporary_password_set(): only after Auth changed the password, after this actor's recent mark", () => {
  it("refuses with reset.not_set when there is no mark, another actor's, an old one, or Auth changed nothing", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      expect(refusal(await set(t, claimsOf(a, hr), person.userId))).toBe("reset.not_set");
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBeNull();
      expect(refusal(await set(t, claimsOf(a, hr), person.userId))).toBe("reset.not_set");
      await authChanged(t, person);
      expect(refusal(await set(t, claimsOf(a, teamHr), person.userId))).toBe("reset.not_set");
      await t.raw(
        "UPDATE public.account_security_states SET temporary_password_pending_at = now() - interval '3 minutes', password_changed_at = now() - interval '2 minutes' WHERE user_id = $1",
        [person.userId],
      );
      expect(refusal(await set(t, claimsOf(a, hr), person.userId))).toBe("reset.not_set");
      expect(await t.raw("SELECT 1 FROM public.audit_logs WHERE entity_id = $1 AND action = 'USER_PASSWORD_RESET'", [person.userId])).toEqual([]);
    });
  });

  it("checks again: a key lost between the two steps refuses the record", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBeNull();
      await authChanged(t, person);
      await t.raw("UPDATE public.role_permissions SET deleted_at = now() WHERE permission_key = 'admin.reset_user_access' AND tenant_id = $1", [a.id]);
      expect(refusal(await set(t, claimsOf(a, hr), person.userId))).toBe("42501");
    });
  });

  it("records USER_PASSWORD_RESET, the required change for 24 hours, the unlock and the Owners' real addresses", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      await t.raw(
        `INSERT INTO public.account_security_states (user_id, tenant_id, locked_until, login_failures, login_failures_since)
         VALUES ($1, $2, now() + interval '15 minutes', 2, now())
         ON CONFLICT (user_id) DO UPDATE SET locked_until = EXCLUDED.locked_until, login_failures = 2, login_failures_since = now()`,
        [person.userId, a.id],
      );
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBeNull();
      await authChanged(t, person);
      const r = await set(t, claimsOf(a, hr), person.userId);
      expect(r.error).toBeNull();
      const [row] = r.rows as {
        audit_id: string;
        expires_at: Date;
        unlocked: boolean;
        person_name: string;
        employee_id: string | null;
        actor_name: string;
        owner_emails: string[];
      }[];
      expect(row!.unlocked).toBe(true);
      expect(row!.person_name).toBe("employee Integration");
      expect(row!.employee_id).toMatch(/^T-/);
      expect(row!.actor_name).toBe("employee Integration");
      // a's Owner (safeguard 3's keys) with their real address; hr is no Owner.
      expect(row!.owner_emails).toEqual([a.admin.email]);
      const hours = (row!.expires_at.getTime() - Date.now()) / 3_600_000;
      expect(hours).toBeGreaterThan(23.9);
      expect(hours).toBeLessThanOrEqual(24.01);

      const [state] = await t.raw(
        `SELECT must_change_password, must_change_reason, temporary_password_audit_id::text AS audit,
                temporary_password_pending_at, temporary_password_pending_by, locked_until, login_failures,
                abs(extract(epoch FROM temporary_password_expires_at - $2::timestamptz)) < 0.001 AS same_expiry
           FROM public.account_security_states WHERE user_id = $1`,
        [person.userId, row!.expires_at],
      );
      expect(state).toEqual({
        must_change_password: true,
        must_change_reason: "reset",
        audit: row!.audit_id,
        temporary_password_pending_at: null,
        temporary_password_pending_by: null,
        locked_until: null,
        login_failures: 0,
        same_expiry: true,
      });
      const audit = await t.raw(
        `SELECT action, actor_kind, user_id::text, entity, entity_id, diff, host(ip) AS ip, user_agent
           FROM public.audit_logs WHERE id = $1`,
        [row!.audit_id],
      );
      expect(audit).toEqual([
        {
          action: "USER_PASSWORD_RESET",
          actor_kind: "user",
          user_id: hr.userId,
          entity: "user",
          entity_id: person.userId,
          diff: { method: "temporary_password", outcome: "set", expires_at: expect.any(String), unlocked: true },
          ip: "203.0.113.80",
          user_agent: "vitest-temporary",
        },
      ]);
    });
  });
});

describe("temporary_password_abandon(): the outcome of an attempt that ended in no temporary password", () => {
  it("clears this actor's mark and records the outcome; with nothing to clear it writes nothing", async () => {
    await tx(async (t) => {
      await numberOnly(t, a, person);
      expect((await abandon(t, claimsOf(a, hr), person.userId, "refused")).rows).toEqual([{ abandoned: false }]);
      expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBeNull();
      // Another actor's abandon leaves hr's mark alone.
      expect((await abandon(t, claimsOf(a, teamHr), person.userId, "unknown")).rows).toEqual([{ abandoned: false }]);
      expect((await abandon(t, claimsOf(a, hr), person.userId, "not_recorded")).rows).toEqual([{ abandoned: true }]);
      const audit = await t.raw(
        `SELECT action, user_id::text, entity_id, diff FROM public.audit_logs WHERE entity_id = $1 AND action = 'USER_PASSWORD_RESET'`,
        [person.userId],
      );
      expect(audit).toEqual([{ action: "USER_PASSWORD_RESET", user_id: hr.userId, entity_id: person.userId, diff: { method: "temporary_password", outcome: "not_recorded" } }]);
      expect(await t.raw("SELECT temporary_password_pending_at FROM public.account_security_states WHERE user_id = $1", [person.userId])).toEqual([
        { temporary_password_pending_at: null },
      ]);
    });
  });

  it("refuses an unknown outcome (22023) and a caller with no tenant (42501)", async () => {
    await tx(async (t) => {
      expect(refusal(await abandon(t, claimsOf(a, hr), person.userId, "set"))).toBe("22023");
      expect(refusal(await abandon(t, null, person.userId, "refused"))).toBe("42501");
    });
  });
});

describe("after the temporary password: the person's own change and the change screen's notice", () => {
  /** A temporary password set by hr, as the action leaves it. */
  async function temporary(t: Tx): Promise<{ audit_id: string }> {
    await numberOnly(t, a, person);
    expect(refusal(await prepare(t, claimsOf(a, hr), person.userId))).toBeNull();
    await authChanged(t, person);
    const r = await set(t, claimsOf(a, hr), person.userId);
    expect(r.error).toBeNull();
    return r.rows[0] as { audit_id: string };
  }
  // The required change's token carries no tenant (6b-2): the server reads the account from the sub and sets its
  // tenant for the transaction, as inAccountScope does; the notice reads the account from the sub alone.
  const own = { sub: "", role: "authenticated", aal: "aal1" };
  const scoped = (user: TestUser) => ({ ...own, sub: user.authId, tenant_id: a.id });

  it("tells the person's own session when the temporary password expires, and nobody else", async () => {
    await tx(async (t) => {
      await temporary(t);
      const mine = await t.as<{ expires_at: Date | null }>({ ...own, sub: person.authId }, "SELECT public.account_temporary_password_notice() AS expires_at");
      expect(mine.rows[0]!.expires_at).toBeInstanceOf(Date);
      const theirs = await t.as<{ expires_at: Date | null }>({ ...own, sub: hr.authId }, "SELECT public.account_temporary_password_notice() AS expires_at");
      expect(theirs.rows).toEqual([{ expires_at: null }]);
      await t.raw("UPDATE public.account_security_states SET temporary_password_expires_at = now() - interval '1 second' WHERE user_id = $1", [person.userId]);
      expect((await t.as({ ...own, sub: person.authId }, "SELECT public.account_temporary_password_notice() AS expires_at")).rows).toEqual([{ expires_at: null }]);
    });
  });

  it("records PASSWORD_CHANGED_AFTER_RESET with HR's entry, clears the state and names the Owners", async () => {
    await tx(async (t) => {
      const { audit_id } = await temporary(t);
      const r = await t.as(scoped(person), "SELECT * FROM public.account_password_change_recorded($1::inet, $2)", [
        "198.51.100.9",
        "vitest-person",
      ]);
      expect(r.error).toBeNull();
      expect(r.rows).toEqual([
        { recorded: true, reset_entry: audit_id, person_name: "employee Integration", employee_id: expect.stringMatching(/^T-/), owner_emails: [a.admin.email] },
      ]);
      expect(
        await t.raw(
          `SELECT must_change_password, must_change_reason, temporary_password_expires_at, temporary_password_audit_id
             FROM public.account_security_states WHERE user_id = $1`,
          [person.userId],
        ),
      ).toEqual([{ must_change_password: false, must_change_reason: null, temporary_password_expires_at: null, temporary_password_audit_id: null }]);
      expect(
        await t.raw(`SELECT action, user_id::text, entity, entity_id, diff FROM public.audit_logs WHERE action = 'PASSWORD_CHANGED_AFTER_RESET' AND entity_id = $1`, [
          person.userId,
        ]),
      ).toEqual([{ action: "PASSWORD_CHANGED_AFTER_RESET", user_id: person.userId, entity: "user", entity_id: person.userId, diff: { reset_entry: audit_id } }]);
    });
  });

  it("names no reset after an ordinary change", async () => {
    await tx(async (t) => {
      const r = await t.as(scoped(person), "SELECT * FROM public.account_password_change_recorded(NULL, NULL)");
      expect(r.rows).toEqual([{ recorded: true, reset_entry: null, person_name: null, employee_id: null, owner_emails: null }]);
      expect(await t.raw("SELECT 1 FROM public.audit_logs WHERE action = 'PASSWORD_CHANGED_AFTER_RESET' AND entity_id = $1", [person.userId])).toEqual([]);
    });
  });
});

describe("temporary_password_set() and a failed sign-in at the same moment (D68, PR 6e-1)", () => {
  /**
   * record_login_failure() takes the address's row of account_login_failures, then the person's
   * account_security_states. temporary_password_set() takes them in the same order, so a sign-in that
   * failed during HR's step waits for it, or it for the sign-in, and neither deadlocks. The sign-in is
   * played by hand on a second connection: it holds the address's row, step 3 starts and waits on it, and
   * then the sign-in asks for the state row with NOWAIT, which the old order (state row first) refused.
   */
  it("takes account_login_failures before account_security_states, as a failed sign-in does", async () => {
    const [actor, target] = [actorC, targetC];
    await db.query("UPDATE auth.users SET email = $2 WHERE id = $1", [target.authId, `${randomUUID()}@accounts.invalid`]);
    await db.query("UPDATE public.tenant_login_policies SET login_identifier = 'employee_id' WHERE tenant_id = $1", [c.id]);
    const ipHash = randomBytes(32).toString("base64url");
    await db.query(
      "INSERT INTO public.account_login_failures (user_id, tenant_id, ip_hash, failures, window_started_at) VALUES ($1, $2, $3, 2, now())",
      [target.userId, c.id, ipHash],
    );
    const claims = JSON.stringify(claimsOf(c, actor));
    // Steps 1 and 2, committed as the web commits them.
    await db.query("BEGIN");
    await db.query("SELECT set_config('request.jwt.claims', $1, true)", [claims]);
    await db.query("SELECT public.temporary_password_prepare($1)", [target.userId]);
    await db.query("COMMIT");
    await db.query("UPDATE public.account_security_states SET password_changed_at = clock_timestamp() WHERE user_id = $1", [target.userId]);
    const [{ pid }] = (await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows;

    const signIn = new pg.Client({ connectionString: env.dbUrl });
    await signIn.connect();
    try {
      await signIn.query("BEGIN");
      await signIn.query("SELECT 1 FROM public.account_login_failures WHERE user_id = $1 AND ip_hash = $2 FOR UPDATE", [target.userId, ipHash]);
      await db.query("BEGIN");
      await db.query("SELECT set_config('request.jwt.claims', $1, true)", [claims]);
      const step3 = db
        .query("SELECT unlocked FROM public.temporary_password_set($1, $2::inet, $3)", [target.userId, "203.0.113.81", "vitest-lock-order"])
        .then(
          (r) => ({ rows: r.rows, error: null as string | null }),
          (e: { code?: string }) => ({ rows: [], error: e.code ?? "unknown" }),
        );
      // Step 3 waits on the address's row.
      const deadline = Date.now() + 4_000;
      for (;;) {
        const { rows } = await signIn.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND NOT granted", [pid]);
        if (rows[0]!.n > 0) break;
        if (Date.now() > deadline) throw new Error("step 3 never waited on the failed sign-in's row");
        await new Promise((r) => setTimeout(r, 25));
      }
      // The sign-in goes on to the state row: free, because step 3 has not taken it yet.
      const state = await signIn.query("SELECT 1 FROM public.account_security_states WHERE user_id = $1 FOR UPDATE NOWAIT", [target.userId]);
      expect(state.rowCount).toBe(1);
      await signIn.query("COMMIT");
      const result = await step3;
      // Recorded (the address was not locked, so nothing was unlocked), and the address's count cleared.
      expect(result).toEqual({ rows: [{ unlocked: false }], error: null });
      const { rows: failures } = await db.query("SELECT failures FROM public.account_login_failures WHERE user_id = $1 AND ip_hash = $2", [
        target.userId,
        ipHash,
      ]);
      expect(failures).toEqual([{ failures: 0 }]);
    } finally {
      await signIn.query("ROLLBACK").catch(() => undefined);
      await signIn.end();
      await db.query("ROLLBACK").catch(() => undefined);
    }
  });
});

describe("who may execute what (D68, PR 6e-1)", () => {
  const callable = ["temporary_password_prepare", "temporary_password_set", "temporary_password_abandon", "account_password_change_recorded", "account_temporary_password_notice"];
  const internal = ["temporary_password_check", "temporary_password_owner_emails", "temporary_password_exempt_keys"];

  it("lets prisma_app run the five entry points and no other role; the helpers run for nobody", async () => {
    const { rows } = await db.query<{ proname: string; role: string; can: boolean }>(
      `SELECT p.proname::text, r.role, has_function_privilege(r.role, p.oid, 'EXECUTE') AS can
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         CROSS JOIN unnest(ARRAY['prisma_app', 'authenticated', 'anon', 'service_role', 'worker_app', 'email_enqueuer']) AS r(role)
        WHERE n.nspname = 'public' AND p.proname = ANY($1::text[])
        ORDER BY 1, 2`,
      [[...callable, ...internal]],
    );
    const allowed = rows.filter((row) => row.can).map((row) => `${row.proname}:${row.role}`);
    expect(allowed).toEqual(callable.toSorted().map((name) => `${name}:prisma_app`));
    expect(new Set(rows.map((row) => row.proname))).toEqual(new Set([...callable, ...internal]));
  });
});
