// D68 (Phase 11 PR 6d-1, item 7a): the sign-in's side of the lockout. The
// counts and locks live in the database (20261227000200), kept per account,
// not per typed identifier: the functions find the account by the address the
// one call to Auth uses (signInTarget), so an email and an employee number of
// one person count together, and an address of no account writes nothing.
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db/tenant-client";

/**
 * The client IP as the lockout keeps it: base64url SHA-256 (43 characters,
 * the CHECK of account_login_failures.ip_hash), never the address. Unkeyed,
 * as D28's rate-limit keys.
 */
export function lockoutIpHash(ip: string): string {
  return createHash("sha256").update(JSON.stringify(["account_lockout", ip])).digest("base64url");
}

/** Whether this attempt meets a lock: this IP's on the account, or the account's (never an Owner's). */
export async function loginLocked(email: string, ipHash: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ locked: unknown }[]>`
    SELECT public.login_locked(${email}, ${ipHash}) AS locked`;
  return z.boolean().parse(rows[0]?.locked);
}

/** The person to warn by email that their account was locked, and for how long. */
export interface LockNotice {
  tenantId: string;
  minutes: number;
}

const LockNoticeRow = z
  .object({
    notify_tenant_id: z.guid(),
    locked_minutes: z.number().int().min(1).max(60),
  })
  .strict()
  .transform((row): LockNotice => ({ tenantId: row.notify_tenant_id, minutes: row.locked_minutes }));

/**
 * Counts one failed attempt. When it starts a lock whose person was not
 * warned in the last 24 hours, returns who to warn; otherwise null.
 */
export async function recordLoginFailure(email: string, ipHash: string): Promise<LockNotice | null> {
  const rows = await prisma.$queryRaw<unknown[]>`
    SELECT notify_tenant_id, locked_minutes FROM public.record_login_failure(${email}, ${ipHash})`;
  return rows.length === 0 ? null : LockNoticeRow.parse(rows[0]);
}

/** A successful sign-in resets this IP's count and lock step, and the account-wide count. */
export async function recordLoginSuccess(email: string, ipHash: string): Promise<void> {
  await prisma.$queryRaw`SELECT public.record_login_success(${email}, ${ipHash})::text AS done`;
}

/**
 * The credentials of an attempt that meets a lock: the account's address with
 * a fresh random password, so the one call to Auth fails as a wrong password
 * does, in the same time, even when the password typed is right.
 */
export function lockedCredentials(email: string): { email: string; password: string } {
  return { email, password: randomBytes(32).toString("base64url") };
}
