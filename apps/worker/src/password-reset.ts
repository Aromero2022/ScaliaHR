// D68 (Phase 11 PR 6d-2, decision 16 as amended; D20): «Olvidé mi contraseña»
// in the worker. The job names the account only. Here, in order:
// 1. A request older than RESET_REQUEST_MAX_AGE_MS is dropped: a link that
//    arrives long after the person asked is worse than none.
// 2. password_reset_prepare (worker_app only): the account's own address and
//    its tenant's slug, and Auth's marker (10 s). No row: the account may not
//    get a link, dropped. Not ready (a link made, or on its way, in the last
//    60 s): a first attempt is a repeat whose link stands, dropped; a retry
//    follows a failure of this job after Auth may have made a link it never
//    delivered, so it fails with stage "wait" and pg-boss tries it again after
//    its backoff (30 to 60 s, then 60 to 120 s), once the window has passed.
// 3. Auth's public /recover with the anon key, on a plain fetch (no session,
//    no cookies, no service_role). Auth makes the token and calls
//    send_email_hook, which accepts while the marker is set and sends nothing.
//    A 4xx other than 429 is dropped with its status (a refusal). A 429
//    (Auth's per-address frequency, when another /recover came first, or a
//    limit on the worker's address), a 5xx or a network failure is retried
//    by pg-boss while the request is fresh; the retry waits for the 60 s.
// 4. password_reset_token (worker_app only): the live token, once.
// 5. The link on the tenant's own subdomain, rendered with the tenant's
//    branding and sent to the account's address at once. A failed send is
//    tried again here, in memory; the link is never written to a job, an
//    output or a log line, and an error leaves with a fixed message.
import {
  RESET_LINK_MINUTES,
  recoveryLink,
  renderEmail,
  type EmailTransport,
  type PasswordResetEmail,
  type PasswordResetRequestJob,
} from "@scaliahr/email";
import { z } from "zod";
import type { BrandingLookup } from "./email.js";
import { log } from "./log.js";

/** How long a request may wait in the queue before it is dropped. */
export const RESET_REQUEST_MAX_AGE_MS = 5 * 60_000;

/** The waits between the attempts to send one rendered email (three attempts). */
const SEND_RETRY_DELAYS_MS = [500, 2_000] as const;

export type SqlRunner = (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;

export interface AuthEndpoint {
  /** Auth's base URL, without /auth/v1 (Kong on the Supabase network). */
  url: string;
  /** The public anon key, the one the browser already has. */
  anonKey: string;
}

export interface PasswordResetDeps {
  sql: SqlRunner;
  auth: AuthEndpoint;
  branding: BrandingLookup;
  transport: EmailTransport;
  from: string;
  appBaseUrl: string;
  now?: () => number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export type PasswordResetDropReason = "stale" | "not_prepared" | "recent" | "auth_refused" | "no_token" | "no_tenant";

/** Thrown with a fixed message, so pg-boss's output and the log never hold a link or an address. */
export class PasswordResetError extends Error {
  constructor(readonly stage: "prepare" | "wait" | "recover" | "token" | "render" | "send", readonly status?: number) {
    super(`password reset failed at ${stage}${status === undefined ? "" : ` (${status})`}`);
    this.name = "PasswordResetError";
  }
}

const Prepared = z
  .array(
    z.union([
      z.object({ ready: z.literal(true), email: z.email(), tenant_slug: z.string().min(1) }),
      z.object({ ready: z.literal(false), email: z.null(), tenant_slug: z.null() }),
    ]),
  )
  .max(1);
const Token = z.array(z.object({ token: z.string().regex(/^[0-9a-f]{56}$/).nullable() })).max(1);

async function stage<T>(name: PasswordResetError["stage"], run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PasswordResetError) throw error;
    throw new PasswordResetError(name);
  }
}

/** The reasons that are the policy working; the others mean Auth or the database did not do what this flow expects. */
const POLICY_DROPS: readonly PasswordResetDropReason[] = ["stale", "not_prepared", "recent"];

function dropped(job: PasswordResetRequestJob, retryCount: number, reason: PasswordResetDropReason, status?: number): "dropped" {
  // A drop on a retry means an attempt failed before and the person gets no link: a warning, as is any drop that is
  // not the policy (Auth's refusal with its status, a token or a tenant missing after Auth accepted).
  const level = retryCount > 0 || !POLICY_DROPS.includes(reason) ? "warn" : "info";
  log(level, "password_reset.dropped", {
    tenantId: job.tenantId,
    requestId: job.requestId,
    reason,
    retry: retryCount,
    ...(status === undefined ? {} : { status }),
  });
  return "dropped";
}

/** `retryCount` is pg-boss's count of this job's earlier failed attempts (0 on the first). */
export async function deliverPasswordReset(
  job: PasswordResetRequestJob,
  deps: PasswordResetDeps,
  retryCount = 0,
): Promise<"sent" | "dropped"> {
  try {
    return await deliver(job, deps, retryCount);
  } catch (error) {
    // The handler's job.failed has the job, the request id and the code: this line ties the failure (Auth's hook or Auth failing at
    // /recover included) to the web's request id (D27; the user's condition 4). The stage and Auth's status, never
    // the error's text. A retry that waits for the account's 60 s is expected to pass on the next one: a warning.
    const fields = error instanceof PasswordResetError ? { stage: error.stage, status: error.status } : {};
    const level = error instanceof PasswordResetError && error.stage === "wait" ? "warn" : "error";
    log(level, "password_reset.failed", { tenantId: job.tenantId, requestId: job.requestId, retry: retryCount, ...fields });
    throw error;
  }
}

async function deliver(job: PasswordResetRequestJob, deps: PasswordResetDeps, retryCount: number): Promise<"sent" | "dropped"> {
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  if (now() - Date.parse(job.requestedAt) > RESET_REQUEST_MAX_AGE_MS) return dropped(job, retryCount, "stale");

  const prepared = await stage("prepare", async () => {
    const { rows } = await deps.sql("SELECT email, tenant_slug, ready FROM public.password_reset_prepare($1, $2)", [
      job.tenantId,
      job.userId,
    ]);
    return Prepared.parse(rows)[0] ?? null;
  });
  if (!prepared) return dropped(job, retryCount, "not_prepared");
  if (!prepared.ready) {
    if (retryCount === 0) return dropped(job, retryCount, "recent");
    throw new PasswordResetError("wait");
  }

  const status = await stage("recover", async () => {
    const response = await doFetch(new URL("auth/v1/recover", `${deps.auth.url.replace(/\/$/, "")}/`), {
      method: "POST",
      headers: { apikey: deps.auth.anonKey, "content-type": "application/json" },
      body: JSON.stringify({ email: prepared.email }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    return response.status;
  });
  // A 429 does not refuse this account: Auth asks to wait, so the job fails and pg-boss tries it again.
  if (status >= 400 && status < 500 && status !== 429) return dropped(job, retryCount, "auth_refused", status);
  if (status < 200 || status >= 300) throw new PasswordResetError("recover", status);

  const token = await stage("token", async () => {
    const { rows } = await deps.sql("SELECT public.password_reset_token($1, $2) AS token", [job.tenantId, job.userId]);
    return Token.parse(rows)[0]?.token ?? null;
  });
  if (!token) return dropped(job, retryCount, "no_token");

  const tenant = await stage("render", () => deps.branding(job.tenantId));
  if (!tenant) return dropped(job, retryCount, "no_tenant");
  const rendered = await stage("render", () => {
    const email: PasswordResetEmail = {
      template: "password_reset",
      tenantId: job.tenantId,
      to: prepared.email,
      data: {
        resetUrl: recoveryLink(deps.appBaseUrl, prepared.tenant_slug, token),
        expiresInMinutes: RESET_LINK_MINUTES,
        requestedBy: "self",
      },
    };
    return renderEmail(email, tenant, { appBaseUrl: deps.appBaseUrl });
  });

  for (let attempt = 0; ; attempt += 1) {
    try {
      await deps.transport.send({ from: deps.from, to: prepared.email, ...rendered });
      log("info", "password_reset.sent", { tenantId: job.tenantId, requestId: job.requestId, attempts: attempt + 1 });
      return "sent";
    } catch {
      // The rejection may quote the recipient or the message: only the attempt is logged.
      log("warn", "password_reset.send_failed", { tenantId: job.tenantId, requestId: job.requestId, attempt: attempt + 1 });
      const wait = SEND_RETRY_DELAYS_MS[attempt];
      if (wait === undefined) throw new PasswordResetError("send");
      await sleep(wait);
    }
  }
}
