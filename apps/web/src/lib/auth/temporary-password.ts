// D68 (Phase 11 PR 6e-1, item 7d, «How», step 1): the temporary password HR
// reads to the person, from a cryptographic random source and meeting the
// tenant's policy. HR reads it aloud or copies it by hand, so it leaves out the
// characters that look alike (0 O o, 1 l I i) and keeps symbols to a few that
// are on every Spanish keyboard. At least 16 characters, more when the policy
// asks for more; always within Auth's 72 bytes (ASCII only).
import "server-only";
import { randomInt } from "node:crypto";
import { failedPasswordRules, PASSWORD_MAX_BYTES, type PasswordPolicy } from "./password-policy";

const LOWER = "abcdefghjkmnpqrstuvwxyz";
const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";
const SYMBOLS = "#$%*+-=?";
export const TEMPORARY_PASSWORD_MIN_LENGTH = 16;

function pick(alphabet: string): string {
  return alphabet[randomInt(alphabet.length)]!;
}

export function temporaryPassword(policy: PasswordPolicy): string {
  const length = Math.min(PASSWORD_MAX_BYTES, Math.max(policy.minLength, TEMPORARY_PASSWORD_MIN_LENGTH));
  const all = LOWER + UPPER + DIGITS + (policy.requireSymbol ? SYMBOLS : "");
  const chars = [pick(LOWER), pick(UPPER), pick(DIGITS), ...(policy.requireSymbol ? [pick(SYMBOLS)] : [])];
  while (chars.length < length) chars.push(pick(all));
  // Fisher-Yates, so the required classes are not always first.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  const password = chars.join("");
  // Cannot fail by construction; a change to the policy's rules must not pass by unnoticed.
  if (failedPasswordRules(password, policy).length > 0) throw new Error("the temporary password does not meet the policy");
  return password;
}
