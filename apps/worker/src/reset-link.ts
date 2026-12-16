// D68 (Phase 11 PR 6e-2, decisions 14 and 15): the one-time link HR asks for
// an account with a real address. The relay hands each queued request of
// public.account_reset_links to account.reset_link, its row id as the job's
// id; the job names the request and the account only. Here, in order (6d-2's
// path, with HR's rule):
// 1. reset_link_prepare (worker_app only): the account's own address and its
//    tenant's slug, Auth's marker for HR (10 s) and hr_recovery_pending_until.
//    No row: the request is closed (expired, not eligible, already handled):
//    dropped. Not ready (a link made, or on its way, in the last 60 s): the
//    job fails with stage "wait" and pg-boss tries it again after 60 s. On
//    the last attempt any error before the token is read, a wait included,
//    closes the request as failed (auth_unavailable).
// 2. Auth's public /recover with the anon key, on a plain fetch (no session,
//    no cookies, no service_role). Auth makes the token and calls
//    send_email_hook, which accepts HR's marker while the request is open and
//    sends nothing. A 4xx other than 429 closes the request as auth_refused.
//    A 429, a 5xx or a network failure is retried by pg-boss.
// 3. reset_link_token (worker_app only): the live token, once; the request is
//    then 'sending'.
// 4. The link on the tenant's subdomain, rendered with the tenant's branding
//    and HR's text, sent to the account's address at once (tried three times
//    in memory).
// 5. reset_link_finish: 'sent' (the database then cuts the old password and
//    sessions); 'unknown' when an attempt to send may have delivered (a cut or
//    a timeout once connected: the email may have left, so it cuts too); or
//    'failed' with a code
//    of a closed list. Once the token is read, the worker records the outcome
//    itself: only a lost answer of reset_link_token sends the job back to
//    pg-boss, whose next attempt finds the row 'sending' and drops it (on the
//    last attempt it closes as failed: the worker never had the token, so no
//    email left). A 'sending' row that is never finished closes as 'unknown',
//    which cuts, when the relay's sweep finds it 15 minutes after the request.
// The link and the address never reach a job, an output or a log line; an
// error leaves with a fixed message.
import {
  RESET_LINK_MINUTES,
  recoveryLink,
  neverDelivered,
  renderEmail,
  type EmailTransport,
  type PasswordResetEmail,
} from "@scaliahr/email";
import { z } from "zod";
import type { BrandingLookup } from "./email.js";
import { log } from "./log.js";
import type { AuthEndpoint, SqlRunner } from "./password-reset.js";

/** account.reset_link's payload: the request and its account (D68, PR 6e-2). */
export const ResetLinkJobSchema = z
  .object({
    linkId: z.guid(),
    tenantId: z.guid(),
    userId: z.guid(),
  })
  .strict();
export type ResetLinkJob = z.infer<typeof ResetLinkJobSchema>;

/**
 * The codes reset_link_finish takes for a failure: account_reset_links_failure_code less the database's own
 * ('expired', 'not_eligible'). The worker's integration test holds it to that CHECK.
 */
export const RESET_LINK_FAILURES = ["auth_refused", "auth_unavailable", "no_token", "no_tenant", "send_failed"] as const;
export type ResetLinkFailure = (typeof RESET_LINK_FAILURES)[number];

/** The waits between the attempts to send one rendered email, and to record its outcome (three attempts each). */
const RETRY_DELAYS_MS = [500, 2_000] as const;

export interface ResetLinkDeps {
  sql: SqlRunner;
  auth: AuthEndpoint;
  branding: BrandingLookup;
  transport: EmailTransport;
  from: string;
  appBaseUrl: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** pg-boss's count of the job's earlier failed attempts, and its limit: the last attempt closes the request. */
export interface ResetLinkAttempt {
  retryCount: number;
  retryLimit: number;
}

/** 'unknown': the email may have left but its outcome is not recorded as sent (the row closes as 'unknown'). */
export type ResetLinkOutcome = "sent" | "unknown" | "failed" | "dropped";

/** Thrown with a fixed message, so pg-boss's output and the log never hold a link or an address. */
export class ResetLinkError extends Error {
  constructor(readonly stage: "prepare" | "wait" | "recover" | "token" | "finish", readonly status?: number) {
    super(`reset link failed at ${stage}${status === undefined ? "" : ` (${status})`}`);
    this.name = "ResetLinkError";
  }
}

const Prepared = z
  .array(
    z.discriminatedUnion("ready", [
      z.object({ ready: z.literal(true), email: z.email(), tenant_slug: z.string().min(1), request_id: z.string().min(1) }).strict(),
      z.object({ ready: z.literal(false), email: z.null(), tenant_slug: z.null(), request_id: z.string().min(1) }).strict(),
    ]),
  )
  .max(1);
const Token = z.array(z.object({ token: z.string().regex(/^[0-9a-f]{56}$/).nullable() }).strict()).max(1);
const Finished = z.array(z.object({ finished: z.boolean() }).strict()).length(1);

async function stage<T>(name: ResetLinkError["stage"], run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ResetLinkError) throw error;
    throw new ResetLinkError(name);
  }
}

interface Context {
  job: ResetLinkJob;
  deps: ResetLinkDeps;
  attempt: ResetLinkAttempt;
  /** The web request's id (D27), once prepare has read it. */
  requestId?: string;
  sleep: (ms: number) => Promise<void>;
}

function fields(ctx: Context): Record<string, unknown> {
  return { tenantId: ctx.job.tenantId, linkId: ctx.job.linkId, requestId: ctx.requestId, retry: ctx.attempt.retryCount };
}

/**
 * Records the outcome, retried in memory: reset_link_finish answers true again for a repeat of 'sent' or 'unknown'.
 * False when the database never took it, or answered that the request was already closed otherwise (the sweep, a
 * late retry): then this outcome is not the row's.
 */
async function finish(ctx: Context, outcome: "sent" | "unknown" | "failed", code: ResetLinkFailure | null): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const { rows } = await ctx.deps.sql("SELECT public.reset_link_finish($1, $2, $3) AS finished", [ctx.job.linkId, outcome, code]);
      const [row] = Finished.parse(rows);
      if (!row?.finished) log("warn", "reset_link.already_closed", { ...fields(ctx), outcome });
      return row?.finished === true;
    } catch {
      const wait = RETRY_DELAYS_MS[attempt];
      if (wait === undefined) {
        // A 'sending' row closes as 'unknown' (which cuts like 'sent') when it outlives the link; a 'queued' one as
        // failed. HR sees it then.
        log("error", "reset_link.finish_failed", { ...fields(ctx), outcome, ...(code === null ? {} : { code }) });
        return false;
      }
      await ctx.sleep(wait);
    }
  }
}

async function failed(ctx: Context, code: ResetLinkFailure, status?: number): Promise<ResetLinkOutcome> {
  await finish(ctx, "failed", code);
  log("warn", "reset_link.failed", { ...fields(ctx), code, ...(status === undefined ? {} : { status }) });
  return "failed";
}

/**
 * One attempt of account.reset_link. Before the token is read, a failure that
 * a later attempt may overcome is thrown (pg-boss retries it), except on the
 * last attempt, which closes the request as failed first.
 */
export async function deliverResetLink(job: ResetLinkJob, deps: ResetLinkDeps, attempt: ResetLinkAttempt): Promise<ResetLinkOutcome> {
  const ctx: Context = {
    job,
    deps,
    attempt,
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))),
  };
  const last = attempt.retryCount >= attempt.retryLimit;
  try {
    return await deliver(ctx);
  } catch (error) {
    const known = error instanceof ResetLinkError ? { stage: error.stage, status: error.status } : {};
    if (last) {
      // Auth or the database never let the link be made: the request fails, and HR may ask again.
      await finish(ctx, "failed", "auth_unavailable");
      log("error", "reset_link.failed", { ...fields(ctx), code: "auth_unavailable", ...known });
      return "failed";
    }
    // The stage and Auth's status, never the error's text. A wait for the account's 60 s is expected: a warning.
    log(error instanceof ResetLinkError && error.stage === "wait" ? "warn" : "error", "reset_link.retry", { ...fields(ctx), ...known });
    throw error;
  }
}

async function deliver(ctx: Context): Promise<ResetLinkOutcome> {
  const { job, deps } = ctx;
  const doFetch = deps.fetch ?? fetch;

  const prepared = await stage("prepare", async () => {
    const { rows } = await deps.sql("SELECT email, tenant_slug, request_id, ready FROM public.reset_link_prepare($1, $2, $3)", [
      job.linkId,
      job.tenantId,
      job.userId,
    ]);
    return Prepared.parse(rows)[0] ?? null;
  });
  if (!prepared) {
    // Closed already (expired, no longer eligible, or handled by an earlier attempt): the row says which.
    log("info", "reset_link.dropped", fields(ctx));
    return "dropped";
  }
  ctx.requestId = prepared.request_id;
  if (!prepared.ready) throw new ResetLinkError("wait");

  const status = await stage("recover", async () => {
    const response = await doFetch(new URL("auth/v1/recover", `${deps.auth.url.replace(/\/$/, "")}/`), {
      method: "POST",
      headers: { apikey: deps.auth.anonKey, "content-type": "application/json" },
      body: JSON.stringify({ email: prepared.email }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    // Only the status is read; a body that will not cancel changes nothing.
    await response.body?.cancel().catch(() => undefined);
    return response.status;
  });
  // A 429 does not refuse this account: Auth asks to wait, so the job fails and pg-boss tries it again.
  if (status >= 400 && status < 500 && status !== 429) return failed(ctx, "auth_refused", status);
  if (status < 200 || status >= 300) throw new ResetLinkError("recover", status);

  const token = await stage("token", async () => {
    const { rows } = await deps.sql("SELECT public.reset_link_token($1) AS token", [job.linkId]);
    return Token.parse(rows)[0]?.token ?? null;
  });
  if (!token) return failed(ctx, "no_token");

  // From here the request is 'sending': the worker records its outcome itself and never throws. Everything that
  // can fail before the email exists (the tenant, the render) stays above the first send: 'failed' cuts nothing
  // only because no message left.
  let rendered: Awaited<ReturnType<typeof renderEmail>>;
  try {
    const tenant = await deps.branding(job.tenantId);
    if (!tenant) return failed(ctx, "no_tenant");
    const email: PasswordResetEmail = {
      template: "password_reset",
      tenantId: job.tenantId,
      to: prepared.email,
      data: {
        resetUrl: recoveryLink(deps.appBaseUrl, prepared.tenant_slug, token),
        expiresInMinutes: RESET_LINK_MINUTES,
        requestedBy: "hr",
      },
    };
    rendered = await renderEmail(email, tenant, { appBaseUrl: deps.appBaseUrl });
  } catch {
    return failed(ctx, "send_failed");
  }

  // 'failed' only when no attempt can have delivered (the server refused it, or no connection was made).
  let uncertain = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await deps.transport.send({ from: deps.from, to: prepared.email, ...rendered });
      break;
    } catch (error) {
      const undelivered = neverDelivered(error);
      uncertain ||= !undelivered;
      // The rejection may quote the recipient or the message: only the attempt and whether it certainly never left.
      log("warn", "reset_link.send_failed", { ...fields(ctx), attempt: attempt + 1, undelivered });
      const wait = RETRY_DELAYS_MS[attempt];
      if (wait === undefined) return uncertain ? unconfirmed(ctx) : failed(ctx, "send_failed");
      await ctx.sleep(wait);
    }
  }

  // The email left. If the database does not take 'sent' (unreachable, or the row closed otherwise), the job says
  // 'unknown': the row is, or becomes when it outlives the link, 'unknown' or closed by the sweep.
  if (!(await finish(ctx, "sent", null))) return "unknown";
  log("info", "reset_link.sent", fields(ctx));
  return "sent";
}

/**
 * A send that may have delivered: the request closes as 'unknown' (it cuts). If the database does not take it
 * (recorded false), the row stays 'sending' and closes as 'unknown' when it outlives the link.
 */
async function unconfirmed(ctx: Context): Promise<ResetLinkOutcome> {
  const recorded = await finish(ctx, "unknown", null);
  log("warn", "reset_link.unknown", { ...fields(ctx), recorded });
  return "unknown";
}
