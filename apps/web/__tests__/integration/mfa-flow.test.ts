import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createClient } from "@supabase/supabase-js";
import { generateSync } from "otplib";
import { integrationEnv } from "./helpers/env";
import { TestWorld, claimsOf, type TestTenant } from "./helpers/world";
import {
  aalFromClaims,
  appRoleFromClaims,
  mfaStepFor,
  rbpAdminFromClaims,
  requiresAal2,
} from "@/lib/auth/mfa-policy";

const env = integrationEnv();
const db = new pg.Client({ connectionString: env.dbUrl });
await db.connect();

const world = new TestWorld(env, db);

afterAll(async () => {
  await world.cleanup();
  await db.end();
});

function freshClient(token?: string) {
  const opts = {
    auth: { persistSession: false, autoRefreshToken: false },
    ...(token
      ? { global: { headers: { Authorization: `Bearer ${token}` } } }
      : {}),
  };
  return createClient(env.supabaseUrl, env.anonKey, opts);
}

/**
 * D68 (PR 6b-1): an administrator with no factor yet. The world's own admin
 * already took the MFA step in world.signIn() (decision 17), so the tests that
 * walk the first enrollment use a member put in the Admins group afterwards.
 */
async function adminWithoutFactor(tenant: TestTenant): Promise<string> {
  const admin = await world.addMember(tenant.id, "employee");
  await db.query("INSERT INTO group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)", [
    tenant.id,
    tenant.adminGroupId,
    admin.userId,
  ]);
  return admin.email;
}

describe("MFA integration flow", () => {
  it("enrolls TOTP, verifies with valid code, and reaches AAL2", async () => {
    const tenant = await world.createTenant();
    const email = await adminWithoutFactor(tenant);

    const client = createClient(env.supabaseUrl, env.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // Sign in — session starts at AAL1
    const { data: signIn, error: signInErr } =
      await client.auth.signInWithPassword({
        email,
        password: (world as unknown as { password: string }).password,
      });
    expect(signInErr).toBeNull();
    expect(signIn.session).toBeTruthy();

    const aal1Claims = claimsOf(signIn.session!.access_token);
    expect(aalFromClaims(aal1Claims)).toBe("aal1");
    expect(appRoleFromClaims(aal1Claims)).toBeTruthy();
    // D68 (decision 17): an administrator's AAL1 token carries no tenant, only the step's claims.
    expect(aal1Claims.tenant_id).toBe("");
    expect(aal1Claims.rbp_admin).toBe(true);
    expect(aal1Claims.mfa_all).toBe(false);

    // Enroll TOTP factor
    const { data: enroll, error: enrollErr } = await client.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: "integration-test",
    });
    expect(enrollErr).toBeNull();
    expect(enroll).toBeTruthy();

    const factorId = enroll!.id;
    const secret = enroll!.totp.secret;

    // Generate valid TOTP code
    const validCode = generateSync({ secret });

    // Challenge
    const { data: challenge, error: challengeErr } =
      await client.auth.mfa.challenge({ factorId });
    expect(challengeErr).toBeNull();
    expect(challenge).toBeTruthy();

    // Verify with valid code
    const { data: verify, error: verifyErr } = await client.auth.mfa.verify({
      factorId,
      challengeId: challenge!.id,
      code: validCode,
    });
    expect(verifyErr).toBeNull();
    expect(verify).toBeTruthy();

    // Session should now be AAL2
    const aal2Token = verify!.access_token;
    const aal2Claims = claimsOf(aal2Token);
    expect(aalFromClaims(aal2Claims)).toBe("aal2");

    // JWT should still carry tenant_id and app_role
    expect(aal2Claims.tenant_id).toBe(tenant.id);
    expect(appRoleFromClaims(aal2Claims)).toBeTruthy();

    // Assurance level API confirms AAL2
    const { data: assurance, error: assuranceErr } =
      await client.auth.mfa.getAuthenticatorAssuranceLevel();
    expect(assuranceErr).toBeNull();
    expect(assurance!.currentLevel).toBe("aal2");
  });

  it("policy guards: AAL1 session is redirected, AAL2 is accepted", async () => {
    const tenant = await world.createTenant();
    // D63 (G4): an employee by app_role who holds the world's administrator
    // role through the Admins group; the hook writes rbp_admin true for them.
    const owner = await world.addMember(tenant.id, "employee");
    await db.query(
      "INSERT INTO group_members (tenant_id, group_id, user_id) VALUES ($1, $2, $3)",
      [tenant.id, tenant.adminGroupId, owner.userId],
    );

    const client = createClient(env.supabaseUrl, env.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: signIn } = await client.auth.signInWithPassword({
      email: owner.email,
      password: (world as unknown as { password: string }).password,
    });
    const aal1Claims = claimsOf(signIn.session!.access_token);
    const rbpAdmin = rbpAdminFromClaims(aal1Claims);

    // An administrator permission at AAL1 requires AAL2 on any path (D63, G4)
    expect(appRoleFromClaims(aal1Claims)).toBe("employee");
    expect(aal1Claims.rbp_admin).toBe(true);
    expect(requiresAal2("/dashboard", rbpAdmin)).toBe(true);
    expect(requiresAal2("/admin-center", rbpAdmin)).toBe(true);

    // MFA step for AAL1 (no factor enrolled yet) → enroll
    const { data: assurance1 } =
      await client.auth.mfa.getAuthenticatorAssuranceLevel();
    expect(mfaStepFor(assurance1!.nextLevel)).toBe("/mfa/enroll");

    // Enroll + verify
    const { data: enroll } = await client.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: "guard-test",
    });
    const code = generateSync({ secret: enroll!.totp.secret });
    const { data: ch } = await client.auth.mfa.challenge({
      factorId: enroll!.id,
    });
    const { data: v } = await client.auth.mfa.verify({
      factorId: enroll!.id,
      challengeId: ch!.id,
      code,
    });

    const aal2Claims = claimsOf(v!.access_token);
    // After AAL2 the policy accepts the session
    expect(aalFromClaims(aal2Claims)).toBe("aal2");
    expect(requiresAal2("/dashboard", rbpAdminFromClaims(aal2Claims))).toBe(true);
  });

  it("rejects an invalid TOTP code and session stays AAL1", async () => {
    const tenant = await world.createTenant();
    const email = await adminWithoutFactor(tenant);

    const client = createClient(env.supabaseUrl, env.anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: signIn } = await client.auth.signInWithPassword({
      email,
      password: (world as unknown as { password: string }).password,
    });
    expect(signIn.session).toBeTruthy();

    // Enroll
    const { data: enroll } = await client.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: "bad-code-test",
    });

    // Challenge
    const { data: challenge } = await client.auth.mfa.challenge({
      factorId: enroll!.id,
    });

    // Verify with an invalid code
    const { error: verifyErr } = await client.auth.mfa.verify({
      factorId: enroll!.id,
      challengeId: challenge!.id,
      code: "000000",
    });
    expect(verifyErr).toBeTruthy();

    // Session should still be AAL1
    const { data: assurance } =
      await client.auth.mfa.getAuthenticatorAssuranceLevel();
    expect(assurance!.currentLevel).toBe("aal1");
  });

  it("after verified factor, new session mfaStepFor directs to /mfa/verify", async () => {
    const tenant = await world.createTenant();
    const email = await adminWithoutFactor(tenant);
    const pw = (world as unknown as { password: string }).password;

    // Session 1: enroll + verify so the factor is marked verified
    const client1 = freshClient();
    const { data: s1 } = await client1.auth.signInWithPassword({
      email,
      password: pw,
    });
    expect(s1.session).toBeTruthy();

    const { data: enroll } = await client1.auth.mfa.enroll({
      factorType: "totp",
      friendlyName: "step-test",
    });
    expect(enroll).toBeTruthy();
    const code = generateSync({ secret: enroll!.totp.secret });
    const { data: ch } = await client1.auth.mfa.challenge({
      factorId: enroll!.id,
    });
    const { error: vErr } = await client1.auth.mfa.verify({
      factorId: enroll!.id,
      challengeId: ch!.id,
      code,
    });
    expect(vErr).toBeNull();

    // Session 2: fresh sign-in starts at AAL1 but factor is verified
    const client2 = freshClient();
    const { data: s2 } = await client2.auth.signInWithPassword({
      email,
      password: pw,
    });
    expect(s2.session).toBeTruthy();

    const { data: assurance } =
      await client2.auth.mfa.getAuthenticatorAssuranceLevel();
    expect(assurance!.currentLevel).toBe("aal1");
    expect(assurance!.nextLevel).toBe("aal2");
    expect(mfaStepFor(assurance!.nextLevel)).toBe("/mfa/verify");
    // D68 (decision 17): with a verified factor, the new session's AAL1 token still carries no tenant.
    expect(claimsOf(s2.session!.access_token).tenant_id).toBe("");
  });

  it("non-admin employee at AAL1 is accepted on /dashboard but rejected on /admin-center", () => {
    // Pure policy test: without an administrator permission, AAL2 only on /admin-center
    expect(requiresAal2("/dashboard", false)).toBe(false);
    expect(requiresAal2("/admin-center", false)).toBe(true);
    expect(requiresAal2("/mfa/enroll", true)).toBe(false);
  });

  it("rbp_admin follows RBP, not app_role, and drops at the next token after a revocation (D63, G4)", async () => {
    const tenant = await world.createTenant();
    const signInClaims = async (email: string) => {
      const c = createClient(env.supabaseUrl, env.anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { data, error } = await c.auth.signInWithPassword({
        email,
        password: (world as unknown as { password: string }).password,
      });
      expect(error).toBeNull();
      return claimsOf(data.session!.access_token);
    };

    // app_role owner without any RBP grant: no administrator permission.
    const ownerByRole = await world.addMember(tenant.id, "owner");
    const ownerClaims = await signInClaims(ownerByRole.email);
    expect(ownerClaims.app_role).toBe("owner");
    expect(ownerClaims.rbp_admin).toBe(false);
    expect(requiresAal2("/dashboard", rbpAdminFromClaims(ownerClaims))).toBe(false);
    // D68: without an administrator permission (and MFA for administrators only), AAL1 keeps the tenant.
    expect(ownerClaims.tenant_id).toBe(tenant.id);

    // A membership with no person row in the tenant holds no RBP permission
    // either (group_members points at users): false, as G4 decides, not app_role.
    const noPerson = await world.createAuthUser();
    await db.query(
      "INSERT INTO public.user_tenant_memberships (user_id, tenant_id, app_role, is_active) VALUES ($1, $2, 'owner', true)",
      [noPerson.authId, tenant.id],
    );
    await db.query("INSERT INTO public.user_settings (user_id, active_tenant_id) VALUES ($1, $2)", [noPerson.authId, tenant.id]);
    const noPersonClaims = await signInClaims(noPerson.email);
    expect(noPersonClaims.tenant_id).toBe(tenant.id);
    expect(noPersonClaims.app_role).toBe("owner");
    expect(noPersonClaims.rbp_admin).toBe(false);

    // The world's administrator holds administrator keys through the Admins group.
    // D68 (decision 17): its AAL1 token carries no tenant.
    const adminClaims = await signInClaims(tenant.admin.email);
    expect(adminClaims.rbp_admin).toBe(true);
    expect(adminClaims.tenant_id).toBe("");

    // A role whose only administrator-category key is ec.manage_compensation counts too.
    const payroll = await world.addMember(tenant.id, "employee");
    const role = await world.createCustomRole(tenant.id, [["ec.manage_compensation", "edit"]], "all");
    await world.grantRoleTo(tenant.id, role, payroll.userId);
    const payrollClaims = await signInClaims(payroll.email);
    expect(payrollClaims.rbp_admin).toBe(true);
    expect(payrollClaims.tenant_id).toBe("");

    // Out of the group: the next token no longer carries it.
    await db.query("DELETE FROM group_members WHERE tenant_id = $1 AND user_id = $2", [tenant.id, payroll.userId]);
    const revokedClaims = await signInClaims(payroll.email);
    expect(revokedClaims.rbp_admin).toBe(false);
    expect(revokedClaims.tenant_id).toBe(tenant.id);
  });
});
