// D68 (Phase 11 PR 6e-2, decisions 14 and 15): HR's one-time link for a
// person with an address of their own, in the «Cuentas de usuario» tool. The
// Server Action (user-accounts/reset-link/actions.ts) checks the write token (limitWrite), zod,
// AAL2 and can() first; this module asks the database, as the session
// (prisma_app with the session's claims):
// 1. reset_link_request(): the key at edit, AAL2, the tenant, the person's
//    population and every refusal of D68 (reset.*, the same checks as the
//    temporary password's), then the request and its USER_PASSWORD_RESET
//    entry in one transaction. The request is the worker's outbox: its relay
//    hands it to account.reset_link, which has Auth make the link and emails
//    it (apps/worker/src/reset-link.ts). No privileged key, no Auth admin API.
// 2. After the commit, a notice to each Owner, enqueued by the web and sent
//    by the worker, with no link (notifyOwnersOfReset, PR 6e-1).
// HR never sees the link or the address: the answer is that it was asked for,
// and reset_links_recent() gives each request's status later (five states in
// the database, three for HR: queued, sent, failed), with nothing of its
// content.
import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { safeError } from "@/lib/errors/safe-error";
import { formatInstant } from "@/lib/format/dates";
import { messages } from "@/lib/i18n/es-MX";
import { requestContext } from "@/lib/log/request-context";
import { auditContext, errorText, sqlState } from "@/lib/rbp/session-write";
import { asSession, type SessionScope } from "@/lib/workflows/engine";
import type { ResetLinkStatus, ResetLinkView } from "@/components/reset-link-form";
import { notifyOwnersOfReset } from "./temporary-password-admin";

const t = messages.resetLink;

/** A session of the tenant that passed AAL2 (the action or the page read it from the claims). */
export type ResetLinkScope = SessionScope & { aal: "aal2" };

export interface ResetLinkRequested {
  personName: string;
  /** false when a notice to an Owner could not be enqueued (or no Owner has an email): HR tells them. */
  ownersNotified: boolean;
}

export type ResetLinkResult = { success: true; data: ResetLinkRequested } | { success: false; error: string };

export type ResetLinkCode = keyof typeof t.errors.codes;

/** The refusal the database's check raised (P0001, the code as the message), or null. */
export function resetLinkCode(error: unknown): ResetLinkCode | null {
  if (sqlState(error) !== "P0001") return null;
  const found = /^(?:ERROR:\s*)?(reset\.[a-z_]+)$/.exec(errorText(error).trim());
  return found && Object.hasOwn(t.errors.codes, found[1]!) ? (found[1] as ResetLinkCode) : null;
}

const RequestRow = z
  .object({
    link_id: z.guid(),
    requested_at: z.date(),
    person_name: z.string().trim().min(1),
    employee_id: z.string().nullable(),
    actor_name: z.string().trim().min(1),
    owner_emails: z.array(z.string()),
  })
  .strict();

/** Steps 1 and 2 above, after the action's checks. */
export async function requestResetLink(scope: ResetLinkScope, personId: string): Promise<ResetLinkResult> {
  let row: z.infer<typeof RequestRow>;
  try {
    // The web request's id goes with the request, so the worker's log lines name it (D27).
    const requestId = (await requestContext()).requestId ?? randomUUID();
    const { ip, userAgent } = await auditContext();
    row = await asSession(scope, async (tx) => {
      const rows = await tx.$queryRaw<unknown[]>`
        SELECT link_id, requested_at, person_name, employee_id, actor_name, owner_emails
        FROM public.reset_link_request(${personId}::uuid, ${requestId}::text, ${ip}::inet, ${userAgent}::text)`;
      if (rows.length !== 1) throw new Error(`reset_link_request answered ${rows.length} rows`);
      return RequestRow.parse(rows[0]);
    });
  } catch (error) {
    if (sqlState(error) === "42501") return { success: false, error: await safeError("reset_link.request.42501", error, t.errors.noPermission) };
    // Two requests at once for the same person: the second meets the first's open row (one open per person).
    if (sqlState(error) === "23505" && errorText(error).includes("account_reset_links_one_open")) {
      return { success: false, error: await safeError("reset_link.request.23505", error, t.errors.codes["reset.link_in_progress"]) };
    }
    const code = resetLinkCode(error);
    if (code) return { success: false, error: await safeError(`reset_link.request.${code}`, error, t.errors.codes[code]) };
    return { success: false, error: await safeError("reset_link.request", error, t.errors.error) };
  }

  const ownersNotified = await notifyOwnersOfReset(scope.tenantId, row.owner_emails, {
    event: "reset_link_requested",
    personName: row.person_name,
    employeeId: row.employee_id,
    actorName: row.actor_name,
  });
  return { success: true, data: { personName: row.person_name, ownersNotified } };
}

/** account_reset_links_status and account_reset_links_failure_code; the integration test holds them to those CHECKs. */
export const RESET_LINK_STATES = ["queued", "sending", "sent", "failed", "unknown"] as const;
export const RESET_LINK_FAILURES = ["expired", "not_eligible", "auth_refused", "auth_unavailable", "no_token", "no_tenant", "send_failed"] as const;

const RecentRow = z
  .object({
    link_id: z.guid(),
    person_id: z.guid(),
    person_name: z.string(),
    employee_id: z.string().nullable(),
    requested_at: z.date(),
    requested_by_name: z.string(),
    status: z.enum(RESET_LINK_STATES),
    failure_code: z.enum(RESET_LINK_FAILURES).nullable(),
    finished_at: z.date().nullable(),
    expires_at: z.date().nullable(),
  })
  .strict();

/**
 * The database's five states, read by HR as three: 'sending' is still on its way; 'unknown' (the link was made but
 * its sending was never confirmed) is a failure for HR, with its own reason: the old password already stopped working.
 */
export function toResetLinkView(row: z.infer<typeof RecentRow>, timeZone: string): ResetLinkView {
  const status: ResetLinkStatus = row.status === "queued" || row.status === "sending" ? "queued" : row.status === "sent" ? "sent" : "failed";
  const failure = row.status === "unknown" ? t.failures.unknown : row.status === "failed" && row.failure_code ? t.failures[row.failure_code] : null;
  return {
    id: row.link_id,
    personName: row.person_name,
    employeeId: row.employee_id,
    requestedAt: formatInstant(row.requested_at, timeZone),
    requestedBy: row.requested_by_name,
    status,
    failure,
    expiresAt: row.status === "sent" && row.expires_at ? formatInstant(row.expires_at, timeZone) : null,
  };
}

/** The tenant's requests of the last 24 hours that HR may see, newest first, in the tenant's time zone. */
export async function loadRecentResetLinks(
  scope: ResetLinkScope,
  timeZone: string,
): Promise<{ links: ResetLinkView[]; error: null } | { links: null; error: string }> {
  try {
    const rows = await asSession(scope, (tx) => tx.$queryRaw<unknown[]>`
      SELECT link_id, person_id, person_name, employee_id, requested_at, requested_by_name, status, failure_code, finished_at, expires_at
      FROM public.reset_links_recent()`);
    return { links: rows.map((row) => toResetLinkView(RecentRow.parse(row), timeZone)), error: null };
  } catch (error) {
    if (sqlState(error) === "42501") return { links: null, error: await safeError("reset_link.recent.42501", error, t.errors.noPermission) };
    return { links: null, error: await safeError("reset_link.recent", error, t.errors.loadError) };
  }
}
