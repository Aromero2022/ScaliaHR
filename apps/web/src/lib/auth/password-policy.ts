// D68 (Phase 11 PR 6b-2, decision 7): the rules a password must meet, from the
// platform's floor and the tenant's policy. Every path of the app that sets a
// password («Cambiar contraseña», the required change, «Olvidé mi contraseña»
// in PR 6d) and the check at sign-in (decision 8) build their zod rules here;
// a static test holds every call that sets a password through Auth to this
// module. Pure: no I/O, so the tenant's values come from sessionPasswordPolicy()
// (lib/auth/login-policy.ts) and never travel in a Server Action's answer.
import { z } from "zod";

/** The values of tenant_login_policies that a password depends on. */
export type PasswordPolicy = { readonly minLength: number; readonly requireSymbol: boolean };

/**
 * The platform's floor: supabase/config.toml's minimum_password_length and
 * password_requirements ("lower_upper_letters_digits"), which Auth enforces on
 * every path (a unit test pins both). A tenant's policy can only raise it.
 */
export const PLATFORM_PASSWORD_FLOOR: PasswordPolicy = Object.freeze({ minLength: 8, requireSymbol: false });

/** bcrypt reads 72 bytes; Auth refuses a longer password (validation_failed), counted in bytes, not characters. */
export const PASSWORD_MAX_BYTES = 72;

/**
 * One code per rule. The page lists the rules that apply; the action answers
 * the codes of the rules a password failed, which the form shows as fixed
 * texts, never the policy's numbers.
 */
export const PASSWORD_RULES = ["min_length", "lower", "upper", "digit", "symbol", "max_bytes"] as const;
export type PasswordRule = (typeof PASSWORD_RULES)[number];

/** The floor raised by the tenant's policy, never lowered (null: the floor alone). */
export function effectivePasswordPolicy(tenant: PasswordPolicy | null): PasswordPolicy {
  return {
    minLength: Math.max(PLATFORM_PASSWORD_FLOOR.minLength, tenant?.minLength ?? 0),
    requireSymbol: PLATFORM_PASSWORD_FLOOR.requireSymbol || tenant?.requireSymbol === true,
  };
}

/** The rules a password must meet under the policy, in the order the page lists them. */
export function passwordRulesFor(policy: PasswordPolicy): PasswordRule[] {
  return PASSWORD_RULES.filter((rule) => rule !== "symbol" || policy.requireSymbol);
}

/**
 * The rules the password fails, in PASSWORD_RULES' order. Auth's classes are
 * ASCII (lower_upper_letters_digits: «Ñ» is not upper case), so these are too; a
 * symbol is any character outside A-Z, a-z and 0-9. The length counts
 * characters (code points), at least as strict as Auth's count in bytes.
 */
export function failedPasswordRules(password: string, policy: PasswordPolicy): PasswordRule[] {
  const failed: PasswordRule[] = [];
  if ([...password].length < policy.minLength) failed.push("min_length");
  if (!/[a-z]/.test(password)) failed.push("lower");
  if (!/[A-Z]/.test(password)) failed.push("upper");
  if (!/[0-9]/.test(password)) failed.push("digit");
  if (policy.requireSymbol && !/[^A-Za-z0-9]/.test(password)) failed.push("symbol");
  if (new TextEncoder().encode(password).length > PASSWORD_MAX_BYTES) failed.push("max_bytes");
  return failed;
}

/** A new password under the policy: one issue per failed rule, whose message is the rule's code. */
export function newPasswordSchema(policy: PasswordPolicy): z.ZodType<string> {
  return z.string().superRefine((value, ctx) => {
    for (const rule of failedPasswordRules(value, policy)) ctx.addIssue({ code: "custom", message: rule });
  });
}

/** The codes of a failed newPasswordSchema(), in PASSWORD_RULES' order, without repeats. */
export function passwordRuleCodes(error: z.ZodError): PasswordRule[] {
  const messages = new Set(error.issues.map((issue) => issue.message));
  return PASSWORD_RULES.filter((rule) => messages.has(rule));
}
