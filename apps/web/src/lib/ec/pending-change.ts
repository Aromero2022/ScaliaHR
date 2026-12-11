// D66 (Phase 11 PR 5h, decision 12): an EC change whose event reason has a
// workflow is not written; it is sent to ec_pending_change_submit(), which
// checks it as the write would, starts the request and keeps the change, with
// its audit entry, in one transaction (20261221000100_d66_ec_pending_changes).
// The final approval writes it, in the database. Only prisma_app executes the
// function, so it runs here in a Prisma transaction that carries the session's
// claims (asSession), AAL2 included: the database asks it too.
import "server-only";
import { z } from "zod";
import { asSession } from "@/lib/workflows/engine";
import { WORKFLOW_ERROR_MESSAGES, workflowErrorCode } from "@/lib/workflows/errors";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { getClaims } from "@/lib/supabase/claims";
import type { EcTable } from "./effective-record";

/**
 * The codes ec_pending_change_submit() and insert_effective_record() raise (SQLSTATE P0001 or
 * 42501, the code as the message) and the text each one shows. ec_pending.dry_run is the submit's
 * own sentinel, caught inside it: it never leaves the database.
 */
export const EC_PENDING_ERROR_MESSAGES = {
  "ec_pending.aal2_required": messages.ecPending.aal2Required,
  "ec_pending.no_workflow": messages.ecPending.noWorkflow,
  "ec_pending.workflow_mismatch": messages.ecPending.workflowMismatch,
  "ec_pending.approval_required": messages.ecPending.approvalRequired,
} as const;

export type EcPendingErrorCode = keyof typeof EC_PENDING_ERROR_MESSAGES;

function isEcPendingErrorCode(value: string): value is EcPendingErrorCode {
  return Object.hasOwn(EC_PENDING_ERROR_MESSAGES, value);
}

/** The code in an error Prisma threw for a raw query (P2010, the database's message in meta), or null. */
export function ecPendingErrorCode(error: unknown): EcPendingErrorCode | null {
  if (typeof error !== "object" || error === null) return null;
  const meta = (error as { code?: unknown; meta?: unknown }).meta;
  if ((error as { code?: unknown }).code !== "P2010" || typeof meta !== "object" || meta === null) return null;
  const { message } = meta as { message?: unknown };
  if (typeof message !== "string") return null;
  const found = /^(?:ERROR:\s*)?(ec_pending\.[a-z_0-9]+)$/.exec(message.trim());
  return found && isEcPendingErrorCode(found[1]) ? found[1] : null;
}

/** A refusal of the write's own checks, as the immediate path's PostgREST error carries it (Prisma drops DETAIL). */
const refusalSchema = z
  .object({ code: z.string(), message: z.string(), details: z.string().nullable(), hint: z.string().nullable() })
  .strict();
export type DbRefusal = z.infer<typeof refusalSchema>;

const submittedSchema = z.union([
  z.object({ request_id: z.guid(), pending_id: z.guid() }).strict(),
  z.object({ refused: refusalSchema }).strict(),
]);

export type PendingSubmit =
  | { kind: "sent"; requestId: string }
  /** The write would refuse it: the caller explains it as it explains the immediate path's error. */
  | { kind: "refused"; refusal: DbRefusal }
  /** Our own text for the person (an engine's or this module's code, or safeError's with its request id). */
  | { kind: "failed"; userMessage: string };

/**
 * Sends a change for approval. The caller has spent the write token, checked zod, AAL2 and can(),
 * and built the record (the change on top of the record in force); the database checks it all again.
 * `event` names the log entry of an error.
 */
export async function submitPendingChange(input: {
  table: EcTable;
  userId: string;
  data: Record<string, unknown>;
  startDate: string;
  event: string;
}): Promise<PendingSubmit> {
  const claims = await getClaims();
  if (!claims?.tenantId) return { kind: "failed", userMessage: messages.workflowErrors.noSession };
  const scope = { userId: claims.userId, tenantId: claims.tenantId, ...(claims.aal === "aal2" ? { aal: "aal2" as const } : {}) };
  const payload = JSON.stringify(input.data);
  try {
    const rows = await asSession(scope, (tx) =>
      tx.$queryRaw<{ r: unknown }[]>`
        SELECT public.ec_pending_change_submit(${input.table}, ${input.userId}::uuid, ${payload}::jsonb, ${input.startDate}::date) AS r`,
    );
    const parsed = submittedSchema.safeParse(rows[0]?.r);
    if (!parsed.success) return { kind: "failed", userMessage: await safeError(`${input.event}.pending_shape`, parsed.error) };
    if ("refused" in parsed.data) return { kind: "refused", refusal: parsed.data.refused };
    return { kind: "sent", requestId: parsed.data.request_id };
  } catch (error) {
    const workflow = workflowErrorCode(error);
    const own = ecPendingErrorCode(error);
    const known = workflow ? WORKFLOW_ERROR_MESSAGES[workflow] : own ? EC_PENDING_ERROR_MESSAGES[own] : undefined;
    return { kind: "failed", userMessage: await safeError(`${input.event}.pending`, error, known) };
  }
}
