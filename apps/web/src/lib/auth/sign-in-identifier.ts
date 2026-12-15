// D68 (Phase 11 PR 6c, item 6, decision 12): what the sign-in form's
// identifier may hold, and the address Auth is asked about. An identifier with
// "@" is an email; any other is an employee number, which signs in only with
// the tenant the request names (D21: the subdomain or the company code). The
// two lookups are SECURITY DEFINER functions only prisma_app executes
// (20261226000100); the address they return never leaves the server. Every
// attempt whose lookup answers makes exactly one call to Auth:
// - an email the tenant does not allow (numbers alone) is asked with a fresh
//   random password, so it fails as a wrong password does;
// - a number that matches nobody, or that has no tenant to match in, is asked
//   with an address of the reserved domain, which never holds an account.
// D68 (PR 6d-2): «Olvidé mi contraseña» names its account the same way, with
// password_reset_target (prisma_app only), in this module too.
import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db/tenant-client";

/** RFC 6761: a domain that never resolves, so none of its addresses can receive mail or be registered by a guess. */
export const RESERVED_ACCOUNT_DOMAIN = "accounts.invalid";

/**
 * How soon, at the earliest, a failed attempt that got past the limiters
 * answers, counted from its lookup. Auth answers an address with no account
 * much sooner than it checks a password (bcrypt): without a floor, the time
 * alone would tell an existing number or email from one that is not there, or
 * that the policy refuses. 500 ms is well above both (D68 has the
 * measurements); it is a floor, so an Auth slower than that would show the
 * gap again.
 */
export const FAILED_SIGN_IN_FLOOR_MS = 500;

const Email = z
  .string()
  .toLowerCase()
  .pipe(z.email().max(254))
  .transform((email) => ({ kind: "email" as const, email }));

// users.employee_id's CHECK (20261226000100): 1 to 64 characters, counted as char_length counts them (code
// points, not UTF-16 units), no control character (U+0000-U+001F, U+007F-U+009F), no Unicode space or
// zero-width character and no "@". The trim is the field's: JavaScript's trim takes Unicode spaces off the
// ends, which the database's btrim would not, so none of them may be stored anywhere in a number. A lone
// surrogate (U+D800-U+DFFF) is refused too: no UTF-8 column can hold it.
const EmployeeNumber = z
  .string()
  .regex(/^[^@\u0000-\u001f\u007f-\u009f\u00a0\u1680\u2000-\u200d\u2028\u2029\u202f\u205f\u2060\u3000\ufeff\ud800-\udfff]+$/u)
  .refine((number) => [...number].length <= 64)
  .transform((number) => ({ kind: "employee_id" as const, number }));

const Identifier = z.string().trim().pipe(z.union([Email, EmployeeNumber]));

/** What the sign-in form sends. */
export const SignInCredentials = z
  .object({
    identifier: Identifier,
    password: z.string().min(1).max(256),
  })
  .strict();

/** D68 (PR 6d-2): what «Olvidé mi contraseña» sends: the sign-in's identifier, and nothing else. */
export const PasswordResetRequestInput = z.object({ identifier: Identifier }).strict();
export type SignInIdentifier = z.output<typeof SignInCredentials>["identifier"];
/** The kind of identifier, the only part of it an audit entry or a log line carries. */
export type SignInIdentifierKind = SignInIdentifier["kind"];

/**
 * The parts of the `login` bucket (D28), chosen before any lookup so a refusal
 * never tells whether something matched: an email by itself (unique in the
 * instance, D57), a number by the requested tenant and the number, both in
 * lower case.
 */
export function loginBucket(identifier: SignInIdentifier, requestedTenant: string | null): string[] {
  if (identifier.kind === "email") return [identifier.email];
  return [(requestedTenant ?? "").trim().toLowerCase(), identifier.number.toLowerCase()];
}

/**
 * What the lookup found, for the server's log line of a failed attempt only (never the answer, which says the
 * same for all of them): an email the policy allows or refuses, a number that matched, that matched nobody,
 * or that had no tenant to be looked up in.
 */
export type SignInLookup = "email_allowed" | "email_refused" | "number_matched" | "number_unmatched" | "number_without_tenant";

/** The address and password the one call to Auth uses, and what the lookup found. */
export async function signInTarget(
  identifier: SignInIdentifier,
  password: string,
  requestedTenant: string | null,
): Promise<{ email: string; password: string; lookup: SignInLookup }> {
  if (identifier.kind === "email") {
    const rows = await prisma.$queryRaw<{ allowed: unknown }[]>`
      SELECT public.login_email_allowed(${identifier.email}) AS allowed`;
    const allowed = z.boolean().parse(rows[0]?.allowed);
    return allowed
      ? { email: identifier.email, password, lookup: "email_allowed" }
      : { email: identifier.email, password: randomBytes(32).toString("base64url"), lookup: "email_refused" };
  }
  if (requestedTenant === null) {
    return { email: `${randomUUID()}@${RESERVED_ACCOUNT_DOMAIN}`, password, lookup: "number_without_tenant" };
  }
  const rows = await prisma.$queryRaw<{ email: unknown }[]>`
    SELECT public.login_email_for(${requestedTenant}, ${identifier.number}) AS email`;
  const email = z.string().min(1).nullable().parse(rows[0]?.email ?? null);
  return email === null
    ? { email: `${randomUUID()}@${RESERVED_ACCOUNT_DOMAIN}`, password, lookup: "number_unmatched" }
    : { email, password, lookup: "number_matched" };
}

const ResetTarget = z.array(z.object({ user_id: z.guid(), tenant_id: z.guid() })).max(1);

/**
 * D68 (PR 6d-2): the account a reset request names, found as the sign-in finds
 * it (an email by itself, a number only within the requested tenant), under
 * the tenant's identifier policy, and only when it may get a link
 * (public.password_reset_target, prisma_app only). Null for every other case,
 * which the request answers the same way. Throws when the lookup fails.
 */
export async function passwordResetTarget(
  identifier: SignInIdentifier,
  requestedTenant: string | null,
): Promise<{ tenantId: string; userId: string } | null> {
  const email = identifier.kind === "email" ? identifier.email : null;
  const number = identifier.kind === "employee_id" ? identifier.number : null;
  const rows = await prisma.$queryRaw<{ user_id: unknown; tenant_id: unknown }[]>`
    SELECT user_id::text, tenant_id::text
    FROM public.password_reset_target(${requestedTenant}::text, ${email}::text, ${number}::text)`;
  const row = ResetTarget.parse(rows)[0];
  return row ? { tenantId: row.tenant_id, userId: row.user_id } : null;
}
