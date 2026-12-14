import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createClient } from "@supabase/supabase-js";
import { generateSync } from "otplib";
import { integrationEnv } from "./helpers/env";
import { TestWorld, type TestTenant, type TestUser } from "./helpers/world";

/**
 * D68 (Phase 11 PR 6b-1, decision 10) against the local Auth (GoTrue v2.199.0):
 * a sign-in does not rewrite the stored hash, so the trigger on auth.users
 * records a change of the hash as a change of the password, whatever path made
 * it. It never fails Auth's update and never clears a required change. Also the
 * platform's floor in supabase/config.toml (item 2): 8 characters with lower
 * case, upper case and digits, on every path that sets a password. And, from
 * PR 6b-2, require_current_password: the person's own change through Auth
 * carries the current password, and AAL2 when the account has a verified
 * factor; the admin API needs neither.
 */

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();
const world = new TestWorld(env, db);
const password = (world as unknown as { password: string }).password;
let tenant: TestTenant;

const options = { auth: { persistSession: false, autoRefreshToken: false } };

async function hashOf(authId: string): Promise<string> {
  const { rows } = await db.query<{ hash: string }>("SELECT encrypted_password AS hash FROM auth.users WHERE id = $1", [authId]);
  return rows[0].hash;
}

async function stateOf(userId: string) {
  const { rows } = await db.query<{ changed: Date | null; must: boolean; reason: string | null }>(
    `SELECT password_changed_at AS changed, must_change_password AS must, must_change_reason AS reason
       FROM public.account_security_states WHERE user_id = $1`,
    [userId],
  );
  return rows[0] ?? null;
}

async function signInWith(email: string, secret: string) {
  const client = createClient(env.supabaseUrl, env.anonKey, options);
  const { data, error } = await client.auth.signInWithPassword({ email, password: secret });
  return { client, session: data.session, error };
}

beforeAll(async () => {
  tenant = await world.createTenant();
});

afterAll(async () => {
  try {
    await world.cleanup();
  } finally {
    await db.end();
  }
});

describe("a sign-in does not rewrite the stored hash (decision 10)", () => {
  it("keeps the hash Auth wrote ($2a$10$) and records nothing", async () => {
    const member = await world.addMember(tenant.id, "employee");
    const before = await hashOf(member.authId);
    expect(before.startsWith("$2a$10$")).toBe(true);
    const { error } = await signInWith(member.email, password);
    expect(error).toBeNull();
    expect(await hashOf(member.authId)).toBe(before);
    expect(await stateOf(member.userId)).toBeNull();
  });

  it("keeps a cheaper hash, as seed.sql writes them ($2a$06$), and records nothing", async () => {
    const member = await world.addMember(tenant.id, "employee");
    await db.query("UPDATE auth.users SET encrypted_password = extensions.crypt($1, extensions.gen_salt('bf', 6)) WHERE id = $2", [
      password,
      member.authId,
    ]);
    // That UPDATE is a change of the hash: the trigger recorded it. Start from no row.
    await db.query("DELETE FROM public.account_security_states WHERE user_id = $1", [member.userId]);
    const before = await hashOf(member.authId);
    expect(before.startsWith("$2a$06$")).toBe(true);
    const { error } = await signInWith(member.email, password);
    expect(error).toBeNull();
    expect(await hashOf(member.authId)).toBe(before);
    expect(await stateOf(member.userId)).toBeNull();
  });
});

describe("the trigger on auth.users records every change of the password", () => {
  let member: TestUser;

  beforeAll(async () => {
    member = await world.addMember(tenant.id, "employee");
  });

  it("records the person's own change through Auth", async () => {
    const { client, error } = await signInWith(member.email, password);
    expect(error).toBeNull();
    const started = Date.now();
    const next = `Own-${randomUUID()}`;
    // require_current_password (6b-2): the person's own change carries the current password.
    const { error: changeError } = await client.auth.updateUser({ password: next, current_password: password });
    expect(changeError).toBeNull();
    const state = await stateOf(member.userId);
    expect(state?.changed?.getTime()).toBeGreaterThanOrEqual(started - 5_000);
    expect(state).toMatchObject({ must: false, reason: null });
    expect((await signInWith(member.email, next)).error).toBeNull();
  });

  it("records a change through the admin API and never clears a required change", async () => {
    await db.query(
      "UPDATE public.account_security_states SET must_change_password = true, must_change_reason = 'reset', password_changed_at = '2020-01-01' WHERE user_id = $1",
      [member.userId],
    );
    const svc = createClient(env.supabaseUrl, env.serviceKey, options);
    const { error } = await svc.auth.admin.updateUserById(member.authId, { password: `Adm-${randomUUID()}` });
    expect(error).toBeNull();
    const state = await stateOf(member.userId);
    expect(state?.changed?.getFullYear()).toBeGreaterThan(2020);
    expect(state).toMatchObject({ must: true, reason: "reset" });
  });

  it("does nothing when the hash stays the same or for an account without a person", async () => {
    const before = await stateOf(member.userId);
    await db.query("UPDATE auth.users SET encrypted_password = encrypted_password, email_change = '' WHERE id = $1", [member.authId]);
    expect(await stateOf(member.userId)).toEqual(before);

    const { authId } = await world.createAuthUser();
    const svc = createClient(env.supabaseUrl, env.serviceKey, options);
    expect((await svc.auth.admin.updateUserById(authId, { password: `Np-${randomUUID()}` })).error).toBeNull();
    const { rows } = await db.query(
      "SELECT 1 FROM public.account_security_states s JOIN public.users u ON u.id = s.user_id WHERE u.auth_uid = $1",
      [authId],
    );
    expect(rows).toEqual([]);
  });

  it("never fails Auth's update: a failure is a warning and the new hash is kept", async () => {
    const notices: string[] = [];
    const onNotice = (msg: { severity?: string; message?: string }) => notices.push(`${msg.severity}: ${msg.message}`);
    db.on("notice", onNotice);
    const before = await stateOf(member.userId);
    await db.query("BEGIN");
    try {
      // Any write to the state table now fails.
      await db.query("ALTER TABLE public.account_security_states ADD CONSTRAINT d68_forced_failure CHECK (false) NOT VALID");
      const result = await db.query(
        "UPDATE auth.users SET encrypted_password = extensions.crypt('Forced-Failure-1', extensions.gen_salt('bf', 4)) WHERE id = $1 RETURNING id",
        [member.authId],
      );
      expect(result.rowCount).toBe(1);
      const warning = notices.find((n) => n.startsWith("WARNING") && n.includes(member.authId));
      // The warning names the account, the SQLSTATE and the error, never the hash.
      expect(warning).toMatch(/not recorded \(SQLSTATE 23514: .*"d68_forced_failure"\)/);
      expect(notices.join("\n")).not.toMatch(/\$2a\$/);
      // Nothing was recorded: the state row is as it was, not half written.
      expect(await stateOf(member.userId)).toEqual(before);
    } finally {
      await db.query("ROLLBACK");
      db.off("notice", onNotice);
    }
  });

  it("is an AFTER UPDATE OF encrypted_password trigger, only when the hash changed, with a SECURITY DEFINER function", async () => {
    const { rows } = await db.query<{ def: string }>(
      "SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'auth.users'::regclass AND tgname = 'record_password_change'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].def).toMatch(/AFTER UPDATE OF encrypted_password ON auth\.users FOR EACH ROW/);
    expect(rows[0].def).toMatch(/WHEN \(+old\.encrypted_password\)?(::text)? IS DISTINCT FROM \(?new\.encrypted_password\)?(::text)?\)+ EXECUTE/);
    const { rows: fn } = await db.query(
      "SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = 'public.record_password_change()'::regprocedure",
    );
    expect(fn).toEqual([{ definer: true, config: ['search_path=""'] }]);
  });
});

describe("the platform's floor (item 2, supabase/config.toml)", () => {
  it.each([
    ["seven characters", "Abcde12"],
    ["no upper case", "abcdefg123"],
    ["no lower case", "ABCDEFG123"],
    ["no digit", "Abcdefghij"],
  ])("Auth refuses a password with %s, through the admin API and the person's own change", async (_case, weak) => {
    const svc = createClient(env.supabaseUrl, env.serviceKey, options);
    const created = await svc.auth.admin.createUser({ email: `weak-${randomUUID()}@example.test`, password: weak, email_confirm: true });
    expect(created.error?.code).toBe("weak_password");

    const member = await world.addMember(tenant.id, "employee");
    const { client } = await signInWith(member.email, password);
    const { error } = await client.auth.updateUser({ password: weak, current_password: password });
    expect(error?.code).toBe("weak_password");
  });

  it("accepts eight characters with the three classes", async () => {
    const { authId } = await world.createAuthUser();
    const svc = createClient(env.supabaseUrl, env.serviceKey, options);
    expect((await svc.auth.admin.updateUserById(authId, { password: "Abcdef12" })).error).toBeNull();
  });
});

describe("the person's own change needs the current password (6b-2, require_current_password)", () => {
  let member: TestUser;

  beforeAll(async () => {
    member = await world.addMember(tenant.id, "employee");
  });

  it.each([
    ["without the current password", undefined, "current_password_required"],
    ["with a wrong current password", "Wrong-Password-1", "current_password_invalid"],
  ])("Auth refuses the change %s, and nothing is recorded", async (_case, current, code) => {
    const { client } = await signInWith(member.email, password);
    const { error } = await client.auth.updateUser({ password: `Next-${randomUUID()}`, ...(current ? { current_password: current } : {}) });
    expect(error?.code).toBe(code);
    expect(await stateOf(member.userId)).toBeNull();
    expect((await signInWith(member.email, password)).error).toBeNull();
  });

  it("Auth refuses the same password, and a password over 72 bytes (bcrypt's limit) counted in bytes", async () => {
    const { client } = await signInWith(member.email, password);
    expect((await client.auth.updateUser({ password, current_password: password })).error?.code).toBe("same_password");
    // 40 characters, 80 bytes in UTF-8.
    const multibyte = `Aa1${"é".repeat(37)}`;
    expect((await client.auth.updateUser({ password: multibyte, current_password: password })).error?.code).toBe("validation_failed");
    expect((await client.auth.updateUser({ password: `Aa1${"x".repeat(70)}`, current_password: password })).error?.code).toBe("validation_failed");
    expect(await stateOf(member.userId)).toBeNull();
  });

  it("Auth refuses the change below AAL2 for an account with a verified factor, in a direct call too", async () => {
    const withFactor = await world.addMember(tenant.id, "employee");
    const first = await signInWith(withFactor.email, password);
    const { data: enrolled, error: enrollError } = await first.client.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: `it-${randomUUID().slice(0, 8)}`,
    });
    if (enrollError || !enrolled) throw new Error(`mfa.enroll failed: ${enrollError?.message}`);
    const verified = await first.client.auth.mfa.challengeAndVerify({ factorId: enrolled.id, code: generateSync({ secret: enrolled.totp.secret }) });
    expect(verified.error).toBeNull();

    // A new sign-in with the password alone: AAL1, with the current password right.
    const { client } = await signInWith(withFactor.email, password);
    const { error } = await client.auth.updateUser({ password: `Next-${randomUUID()}`, current_password: password });
    expect(error?.code).toBe("insufficient_aal");
    expect(await stateOf(withFactor.userId)).toBeNull();
    expect((await signInWith(withFactor.email, password)).error).toBeNull();
  });

  it("the admin API needs no current password (HR's paths, PR 6d)", async () => {
    const svc = createClient(env.supabaseUrl, env.serviceKey, options);
    const { authId } = await world.createAuthUser();
    expect((await svc.auth.admin.updateUserById(authId, { password: `Adm-${randomUUID()}` })).error).toBeNull();
  });
});
