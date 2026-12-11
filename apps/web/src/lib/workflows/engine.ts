// D59: the web side of the workflow engine. The engine itself is the database
// functions of 20261130020000_d59_workflow_engine.sql, which only prisma_app
// may execute; this module is their only caller. Every call validates its
// input with zod (D31) and runs the function in a Prisma transaction that
// carries the session's claims, so the function reads the tenant and the
// actor itself. One write token per call (D28): startWorkflow() spends it;
// actOnWorkflow() leaves it to its caller, the inbox's Server Action (PR 3),
// and a static test keeps it callable from Server Actions only. The change
// flows that start workflows will call startWorkflow().
import "server-only";
import { z } from "zod";
import { prisma, Prisma } from "@/lib/db/tenant-client";
import { safeError } from "@/lib/errors/safe-error";
import { messages } from "@/lib/i18n/es-MX";
import { limitWrite } from "@/lib/rate-limit";
import { getClaims } from "@/lib/supabase/claims";
import { WORKFLOW_ERROR_MESSAGES, workflowErrorCode } from "./errors";

export type WorkflowResult<T> = { success: true; data: T } | { success: false; error: string };

export const WORKFLOW_ACTIONS = ["approve", "reject", "send_back", "comment", "delegate", "resubmit", "cancel"] as const;
export type WorkflowAction = (typeof WORKFLOW_ACTIONS)[number];
const requestStatus = z.enum(["pending", "sent_back", "approved", "rejected", "cancelled"]);
export type WorkflowRequestStatus = z.infer<typeof requestStatus>;

// D46: ids with z.guid(); the comment's bound is the column's CHECK.
const id = z.guid();
const comment = z.string().trim().min(1).max(4000);

export const startWorkflowSchema = z
  .object({
    code: z.string().regex(/^[a-z][a-z0-9_-]{1,62}$/),
    objectId: id,
    subjectUserId: id,
    comment: comment.optional(),
  })
  .strict();

const actionSchemas = {
  approve: z.object({ requestId: id, comment: comment.optional() }).strict(),
  reject: z.object({ requestId: id, comment: comment.optional() }).strict(),
  send_back: z.object({ requestId: id, comment: comment.optional() }).strict(),
  comment: z.object({ requestId: id, comment }).strict(),
  delegate: z.object({ requestId: id, toUserId: id, comment: comment.optional() }).strict(),
  resubmit: z.object({ requestId: id, comment: comment.optional() }).strict(),
  cancel: z.object({ requestId: id, comment: comment.optional() }).strict(),
} satisfies Record<WorkflowAction, z.ZodType>;

const actionName = z.enum(WORKFLOW_ACTIONS);

export type SessionScope = {
  userId: string;
  tenantId: string;
  /** D65: the session's assurance level as getClaims() verified it, for the policies that ask AAL2 (requesting_aal2()). */
  aal?: "aal2";
};

/**
 * Runs fn in one transaction whose claims are the session's: the engine's
 * functions read them, and so do the policies of the configuration's drafts
 * (config.ts, PR 6). `options` lets a long write (D65 PR 4c: a CSV import of
 * up to 5,000 rows) raise Prisma's transaction timeout; the others keep its
 * defaults.
 */
export async function asSession<T>(
  scope: SessionScope,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: { timeout?: number; maxWait?: number },
): Promise<T> {
  const claims = JSON.stringify({
    sub: scope.userId,
    tenant_id: scope.tenantId,
    role: "authenticated",
    ...(scope.aal ? { aal: scope.aal } : {}),
  });
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${claims}, true)`;
    return fn(tx);
  }, options);
}

async function sessionScope(): Promise<SessionScope | null> {
  const claims = await getClaims();
  return claims?.tenantId ? { userId: claims.userId, tenantId: claims.tenantId } : null;
}

/** The engine's own message for its codes, the generic one for anything else; both with the request id. */
async function engineError(event: string, error: unknown): Promise<string> {
  const code = workflowErrorCode(error);
  return safeError(event, error, code ? WORKFLOW_ERROR_MESSAGES[code] : undefined);
}

/**
 * Starts a request on the published version of a workflow, for one change
 * about one person. The engine checks the tenant, the definition and the
 * subject; the caller must first authorize the actor over the subject and the
 * object with can() (D47) and check that the object exists.
 */
export async function startWorkflow(input: unknown): Promise<WorkflowResult<{ requestId: string }>> {
  const limited = await limitWrite();
  if (limited) return { success: false, error: limited };
  const parsed = startWorkflowSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: messages.workflowErrors.invalidInput };
  const scope = await sessionScope();
  if (!scope) return { success: false, error: messages.workflowErrors.noSession };

  const { code, objectId, subjectUserId } = parsed.data;
  const note = parsed.data.comment ?? null;
  try {
    const rows = await asSession(scope, (tx) =>
      tx.$queryRaw<{ id: unknown }[]>`
        SELECT public.workflow_start(${code}, ${objectId}::uuid, ${subjectUserId}::uuid, ${note}::text)::text AS id`,
    );
    return { success: true, data: { requestId: id.parse(rows[0]?.id) } };
  } catch (error) {
    return { success: false, error: await engineError("workflows.start", error) };
  }
}

function runAction(tx: Prisma.TransactionClient, action: WorkflowAction, input: Record<string, string | undefined>) {
  const requestId = input.requestId;
  const note = input.comment ?? null;
  switch (action) {
    case "approve":
      return tx.$queryRaw<{ status: unknown }[]>`SELECT public.workflow_approve(${requestId}::uuid, ${note}::text)::text AS status`;
    case "reject":
      return tx.$queryRaw<{ status: unknown }[]>`SELECT public.workflow_reject(${requestId}::uuid, ${note}::text)::text AS status`;
    case "send_back":
      return tx.$queryRaw<{ status: unknown }[]>`SELECT public.workflow_send_back(${requestId}::uuid, ${note}::text)::text AS status`;
    case "comment":
      return tx.$queryRaw<{ status: unknown }[]>`SELECT public.workflow_comment(${requestId}::uuid, ${note}::text)::text AS status`;
    case "delegate":
      return tx.$queryRaw<{ status: unknown }[]>`SELECT public.workflow_delegate(${requestId}::uuid, ${input.toUserId}::uuid, ${note}::text)::text AS status`;
    case "resubmit":
      return tx.$queryRaw<{ status: unknown }[]>`SELECT public.workflow_resubmit(${requestId}::uuid, ${note}::text)::text AS status`;
    case "cancel":
      return tx.$queryRaw<{ status: unknown }[]>`SELECT public.workflow_cancel(${requestId}::uuid, ${note}::text)::text AS status`;
  }
}

/**
 * What an action left: the request's status and, for a final approval whose change (D66, PR 5h)
 * the database did not apply, that it was not; why is on the request's page.
 */
export type WorkflowActed = { status: WorkflowRequestStatus; changeNotApplied?: true };

/**
 * One action on a request: approve, reject, send back, comment, delegate, or
 * the initiator's resubmit and cancel. The caller has spent the write token
 * (D28): only Server Actions call it.
 */
export async function actOnWorkflow(
  action: WorkflowAction,
  input: unknown,
): Promise<WorkflowResult<WorkflowActed>> {
  const which = actionName.safeParse(action);
  if (!which.success) return { success: false, error: messages.workflowErrors.invalidInput };
  const parsed = actionSchemas[which.data].safeParse(input);
  if (!parsed.success) return { success: false, error: messages.workflowErrors.invalidInput };
  const scope = await sessionScope();
  if (!scope) return { success: false, error: messages.workflowErrors.noSession };

  try {
    const { rows, notApplied } = await asSession(scope, async (tx) => {
      const acted = await runAction(tx, which.data, parsed.data);
      // D66 (PR 5h): the final approval of a change that waited, read in its own transaction
      // (the participant's RLS), so every screen can say the change was not applied.
      if (which.data !== "approve" || acted[0]?.status !== "approved") return { rows: acted, notApplied: false };
      const [found] = await tx.$queryRaw<{ not_applied: unknown }[]>`
        SELECT EXISTS (
          SELECT 1 FROM public.ec_pending_changes c
          WHERE c.workflow_request_id = ${parsed.data.requestId}::uuid AND c.status = 'not_applied'
        ) AS not_applied`;
      return { rows: acted, notApplied: found?.not_applied === true };
    });
    const status = requestStatus.parse(rows[0]?.status);
    return { success: true, data: notApplied ? { status, changeNotApplied: true } : { status } };
  } catch (error) {
    return { success: false, error: await engineError(`workflows.${which.data}`, error) };
  }
}
