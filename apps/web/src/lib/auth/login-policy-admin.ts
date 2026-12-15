// D68 (Phase 11 PR 6b-3, 6c, 6d-1 and 6d-2, items 4 to 7c): the reads and writes of «Contraseña e
// inicio de sesión». Each runs through prisma_app with the session's claims
// (asSession), so the database decides who may do what
// (20261225000200):
// - the policy's row is read with admin.manage_login_policy (view or edit);
// - it is updated with the key (edit) and AAL2, nine columns only (login_identifier
//   since 20261226000100, the lockout's two since 20261227000300,
//   self_service_reset_enabled since 20261228000200), and updated_by is the
//   caller's (the policy's WITH CHECK); the CHECKs of 20261223000100 check the
//   bounds again;
// - request_password_change_all() (20261224000100) and the three counts ask the
//   key (edit) and AAL2 themselves.
// The change to «Solo con su número de empleado» is refused if, at that moment,
// login_policy_accounts_without_number() (in the same transaction) counts an
// account with no number that signs in with a password: not SSO, with an
// active membership, not deleted or anonymized, and neither INACTIVE nor
// TERMINATED (a suspended tenant counts none). Those people could no longer
// sign in. It is checked on the change only; an account left without a number
// later is PR 10's (D68).
// Every write and its audit entry share one transaction: a refused write leaves
// neither. Nothing is inserted or deleted: every tenant has its row (the
// backfill of 20261223000100 and createTenant).
import "server-only";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { auditContext, sqlState, type Tx } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import {
  LOGIN_IDENTIFIERS,
  LOGIN_POLICY_COLUMNS,
  LOGIN_POLICY_LOCKOUT_THRESHOLD,
  LOGIN_POLICY_MAX_AGE_DAYS,
  LOGIN_POLICY_MIN_LENGTH,
  lockoutStepsValid,
  MFA_REQUIRED_FOR,
  type LoginPolicyCount,
  type LoginPolicySettings,
  type UpdateLoginPolicyInput,
} from "./login-policy-settings";

const t = messages.loginPolicy.errors;

/** A session of the tenant that passed AAL2 (the action read it from the claims). */
export type LoginPolicyScope = SessionScope & { aal: "aal2" };

export type LoginPolicyResult<T> = { success: true; data: T } | { success: false; error: string };

/** A refusal the app itself decides, with the text the person reads. */
class LoginPolicyRefusal extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
    this.name = "LoginPolicyRefusal";
  }
}

/** What the person reads for a failed write; every failure is logged with the request id (D27) and its SQLSTATE. */
async function loginPolicyError(event: string, error: unknown, fallback: string): Promise<string> {
  if (error instanceof LoginPolicyRefusal) return safeError(event, error, error.userMessage);
  const state = sqlState(error);
  // The policy or a function refused: the key or AAL2, lost since the action checked them.
  if (state === "42501") return safeError(`${event}.${state}`, error, t.noPermission);
  // A CHECK of the table refused a bound zod already checked: a forged call or a drift between the two.
  if (state === "23514") return safeError(`${event}.${state}`, error, t.invalidInput);
  return safeError(event, error, fallback);
}

// tenant_login_policies' CHECKs keep these bounds; anything else is a bug, never a guess.
const PolicyRow = z
  .object({
    password_min_length: z.number().int().min(LOGIN_POLICY_MIN_LENGTH.min).max(LOGIN_POLICY_MIN_LENGTH.max),
    password_require_symbol: z.boolean(),
    password_max_age_days: z.number().int().min(LOGIN_POLICY_MAX_AGE_DAYS.min).max(LOGIN_POLICY_MAX_AGE_DAYS.max).nullable(),
    mfa_required_for: z.enum(MFA_REQUIRED_FOR),
    login_identifier: z.enum(LOGIN_IDENTIFIERS),
    lockout_threshold: z.number().int().min(LOGIN_POLICY_LOCKOUT_THRESHOLD.min).max(LOGIN_POLICY_LOCKOUT_THRESHOLD.max).nullable(),
    lockout_steps_minutes: z.array(z.number()).refine(lockoutStepsValid),
    self_service_reset_enabled: z.boolean(),
  })
  .strict();

function toSettings(row: unknown): LoginPolicySettings {
  const parsed = PolicyRow.parse(row);
  return {
    minLength: parsed.password_min_length,
    requireSymbol: parsed.password_require_symbol,
    maxAgeDays: parsed.password_max_age_days,
    mfaRequiredFor: parsed.mfa_required_for,
    loginIdentifier: parsed.login_identifier,
    lockoutThreshold: parsed.lockout_threshold,
    lockoutStepsMinutes: parsed.lockout_steps_minutes,
    selfServiceResetEnabled: parsed.self_service_reset_enabled,
  };
}

/** Whether a setting holds the same value: the lockout's steps are a list, compared item by item. */
function sameValue(a: LoginPolicySettings[keyof LoginPolicySettings], b: LoginPolicySettings[keyof LoginPolicySettings]): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, i) => value === b[i]);
  return a === b;
}

async function readRow(tx: Tx, tenantId: string, lock: boolean): Promise<LoginPolicySettings | null> {
  // FOR UPDATE reads only the row the UPDATE policy lets this session change: none without the key (edit) or AAL2.
  const rows = lock
    ? await tx.$queryRaw<unknown[]>`
        SELECT password_min_length, password_require_symbol, password_max_age_days, mfa_required_for, login_identifier,
               lockout_threshold, lockout_steps_minutes, self_service_reset_enabled
        FROM public.tenant_login_policies WHERE tenant_id = ${tenantId}::uuid FOR UPDATE`
    : await tx.$queryRaw<unknown[]>`
        SELECT password_min_length, password_require_symbol, password_max_age_days, mfa_required_for, login_identifier,
               lockout_threshold, lockout_steps_minutes, self_service_reset_enabled
        FROM public.tenant_login_policies WHERE tenant_id = ${tenantId}::uuid`;
  if (rows.length > 1) throw new Error(`login policy: ${rows.length} rows for tenant ${tenantId}`);
  return rows.length === 1 ? toSettings(rows[0]) : null;
}

async function audit(tx: Tx, action: string, tenantId: string, details: Record<string, unknown>): Promise<void> {
  const { ip, userAgent } = await auditContext();
  // The tenant and the actor are NULL: write_audit_log takes both from the session's claims, never from its caller.
  await tx.$queryRaw`
    SELECT public.write_audit_log(NULL::uuid, NULL::uuid, ${action}, 'login_policy', ${tenantId},
      ${JSON.stringify(details)}::jsonb, ${ip}::inet, ${userAgent}::text)::text AS id`;
}

export type LoginPolicyRead = { settings: LoginPolicySettings; error: null } | { settings: null; error: string };

/**
 * The tenant's policy, for the screen. A session without the key reads no row,
 * which is said, never shown as the defaults it would then save.
 */
export async function loadLoginPolicy(scope: SessionScope): Promise<LoginPolicyRead> {
  try {
    const settings = await asSession(scope, (tx) => readRow(tx, scope.tenantId, false));
    if (!settings) throw new Error(`login policy: no readable row for tenant ${scope.tenantId}`);
    return { settings, error: null };
  } catch (error) {
    return {
      settings: null,
      error: await safeError("login_policy.load", error, t.loadError),
    };
  }
}

/** One of the counts of the screen (20261225000200, 20261226000100), read in the caller's transaction. */
async function count(tx: Tx, which: LoginPolicyCount): Promise<number> {
  let rows: { n: number }[];
  switch (which) {
    case "password_change_reach":
      rows = await tx.$queryRaw`SELECT public.login_policy_password_change_reach() AS n`;
      break;
    case "accounts_without_mfa":
      rows = await tx.$queryRaw`SELECT public.login_policy_accounts_without_mfa() AS n`;
      break;
    case "accounts_without_number":
      rows = await tx.$queryRaw`SELECT public.login_policy_accounts_without_number() AS n`;
      break;
  }
  return z.number().int().min(0).parse(rows[0]?.n);
}

/**
 * Saves the eight settings. Nothing is written, and nothing is audited, when
 * all already are as asked; otherwise LOGIN_POLICY_UPDATED records the old and
 * the new value of each changed column.
 */
export async function updateLoginPolicy(
  scope: LoginPolicyScope,
  input: UpdateLoginPolicyInput,
): Promise<LoginPolicyResult<{ changed: boolean }>> {
  try {
    const data = await asSession(scope, async (tx) => {
      const before = await readRow(tx, scope.tenantId, true);
      if (!before) throw new LoginPolicyRefusal(t.noPermission);
      const changes = (Object.keys(LOGIN_POLICY_COLUMNS) as (keyof LoginPolicySettings)[])
        .filter((field) => !sameValue(before[field], input[field]))
        .map((field) => [LOGIN_POLICY_COLUMNS[field], { before: before[field], after: input[field] }] as const);
      if (changes.length === 0) return { changed: false };
      if (input.loginIdentifier === "employee_id" && before.loginIdentifier !== "employee_id") {
        const without = await count(tx, "accounts_without_number");
        if (without > 0) throw new LoginPolicyRefusal(t.accountsWithoutNumber(without));
      }

      // updated_at and, when expiry turns on, policy_started_at are the trigger's (20261223000100).
      const updated = await tx.$executeRaw`
        UPDATE public.tenant_login_policies
           SET password_min_length = ${input.minLength}::smallint,
               password_require_symbol = ${input.requireSymbol},
               password_max_age_days = ${input.maxAgeDays}::smallint,
               mfa_required_for = ${input.mfaRequiredFor},
               login_identifier = ${input.loginIdentifier},
               lockout_threshold = ${input.lockoutThreshold}::smallint,
               lockout_steps_minutes = ${input.lockoutStepsMinutes}::smallint[],
               self_service_reset_enabled = ${input.selfServiceResetEnabled},
               updated_by = public.current_app_user_id()
         WHERE tenant_id = ${scope.tenantId}::uuid`;
      // Zero rows means the policy hid the row (the key or AAL2 lost): an error, never a silent no-op.
      if (updated !== 1) throw new LoginPolicyRefusal(t.noPermission);
      await audit(tx, "LOGIN_POLICY_UPDATED", scope.tenantId, Object.fromEntries(changes));
      return { changed: true };
    });
    return { success: true, data };
  } catch (error) {
    return {
      success: false,
      error: await loginPolicyError("login_policy.update", error, t.saveError),
    };
  }
}

/**
 * «Pedir a todos cambiar de contraseña»: request_password_change_all() marks
 * every active account of the tenant but the caller's and those whose change
 * is already pending (their reason stays), and PASSWORD_CHANGE_REQUESTED_ALL
 * records how many it marked, in the same transaction. Each marked person
 * changes the password at the next token.
 */
export async function requestPasswordChangeAll(scope: LoginPolicyScope): Promise<LoginPolicyResult<{ marked: number }>> {
  try {
    const marked = await asSession(scope, async (tx) => {
      const rows = await tx.$queryRaw<{ marked: number }[]>`SELECT public.request_password_change_all() AS marked`;
      const count = z.number().int().min(0).parse(rows[0]?.marked);
      await audit(tx, "PASSWORD_CHANGE_REQUESTED_ALL", scope.tenantId, {
        marked: count,
      });
      return count;
    });
    return { success: true, data: { marked } };
  } catch (error) {
    return {
      success: false,
      error: await loginPolicyError("login_policy.request_change_all", error, t.requestError),
    };
  }
}

/** A count the screen shows (a confirmation's when it opens, the accounts without a number with the page): nothing is written. */
export async function readLoginPolicyCount(
  scope: LoginPolicyScope,
  which: LoginPolicyCount,
): Promise<LoginPolicyResult<{ count: number }>> {
  try {
    const value = await asSession(scope, (tx) => count(tx, which));
    return { success: true, data: { count: value } };
  } catch (error) {
    return {
      success: false,
      error: await loginPolicyError(`login_policy.count.${which}`, error, t.countError),
    };
  }
}
