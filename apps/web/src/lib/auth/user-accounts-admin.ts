// D68 (Phase 11 PR 6d-1, item 7b): «Cuentas de usuario», the locked accounts
// of the tenant and their unlock. Both run through prisma_app with the
// session's claims (asSession), and the database decides
// (20261227000200): locked_accounts() asks admin.manage_user_accounts (view or
// edit) and AAL2; unlock_account() asks the key (edit), AAL2 and an account of
// the caller's tenant, clears its locks and counts, and writes
// ACCOUNT_UNLOCKED (who and when, with the caller's IP and user agent) in the
// same transaction. An account of another tenant, or of none, is refused as a
// missing key is, so the answer tells nothing about it.
import "server-only";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { auditContext, sqlState } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";

const t = messages.userAccounts.errors;

/** A session of the tenant that passed AAL2 (the action read it from the claims). */
export type UserAccountsScope = SessionScope & { aal: "aal2" };

export type UserAccountsResult<T> = { success: true; data: T } | { success: false; error: string };

/** A locked account as the screen lists it. */
export interface LockedAccount {
  userId: string;
  firstName: string;
  lastName: string;
  employeeId: string | null;
  /** Until when every address is locked out; null when only some addresses are. */
  accountLockedUntil: Date | null;
  /** The last of this account's address locks, and how many addresses are locked. */
  addressLockedUntil: Date | null;
  lockedAddresses: number;
}

const LockedRow = z
  .object({
    user_id: z.guid(),
    first_name: z.string(),
    last_name: z.string(),
    employee_id: z.string().nullable(),
    account_locked_until: z.date().nullable(),
    ip_locked_until: z.date().nullable(),
    ip_locks: z.number().int().min(0),
  })
  .strict()
  .refine((row) => row.account_locked_until !== null || row.ip_locks > 0, "a listed account holds a lock")
  .transform(
    (row): LockedAccount => ({
      userId: row.user_id,
      firstName: row.first_name,
      lastName: row.last_name,
      employeeId: row.employee_id,
      accountLockedUntil: row.account_locked_until,
      addressLockedUntil: row.ip_locked_until,
      lockedAddresses: row.ip_locks,
    }),
  );

export type LockedAccountsRead = { accounts: LockedAccount[]; error: null } | { accounts: null; error: string };

/** The tenant's locked accounts, for the screen. */
export async function loadLockedAccounts(scope: UserAccountsScope): Promise<LockedAccountsRead> {
  try {
    const rows = await asSession(
      scope,
      (tx) => tx.$queryRaw<unknown[]>`
        SELECT user_id, first_name, last_name, employee_id, account_locked_until, ip_locked_until, ip_locks
        FROM public.locked_accounts()`,
    );
    return { accounts: rows.map((row) => LockedRow.parse(row)), error: null };
  } catch (error) {
    const state = sqlState(error);
    return {
      accounts: null,
      error: await safeError(state === "42501" ? "user_accounts.load.42501" : "user_accounts.load", error, state === "42501" ? t.noPermissionView : t.loadError),
    };
  }
}

/**
 * Clears every lock and count of an account of the tenant. `unlocked` is false
 * when it held none any more (a lock that ended meanwhile): nothing is audited.
 */
export async function unlockAccount(scope: UserAccountsScope, userId: string): Promise<UserAccountsResult<{ unlocked: boolean }>> {
  try {
    const { ip, userAgent } = await auditContext();
    const unlocked = await asSession(scope, async (tx) => {
      const rows = await tx.$queryRaw<{ unlocked: unknown }[]>`
        SELECT public.unlock_account(${userId}::uuid, ${ip}::inet, ${userAgent}::text) AS unlocked`;
      return z.boolean().parse(rows[0]?.unlocked);
    });
    return { success: true, data: { unlocked } };
  } catch (error) {
    const state = sqlState(error);
    // The key, AAL2 or the account's tenant: refused alike, so another tenant's account reads as no permission.
    if (state === "42501") return { success: false, error: await safeError("user_accounts.unlock.42501", error, t.noPermission) };
    return { success: false, error: await safeError("user_accounts.unlock", error, t.unlockError) };
  }
}
