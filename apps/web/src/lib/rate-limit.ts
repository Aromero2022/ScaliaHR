import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { prisma } from "@/lib/db/tenant-client";
import { getClaims, type SessionClaims } from "@/lib/supabase/claims";
import { callerTenantId } from "@/lib/auth/session-tenant";
import { log } from "@/lib/log/logger";
import { reportError } from "@/lib/log/report";
import { requestContext } from "@/lib/log/request-context";
import { tooManyRequestsText, waitText } from "@/lib/rate-limit-message";

/**
 * D28 — every attempt spends a token of public.rate_limit_consume(), called
 * through prisma_app so it works before a session exists and no Data API
 * client can touch the buckets. Login, MFA, tenant creation, the
 * unsubscribe link (D59, PR 4), the change of password (D68, PR 6b-2) and
 * the password reset's request and link (D68, PR 6d-2) fail closed:
 * if the limiter cannot answer, the attempt is refused. The rest fail open,
 * so a database hiccup does not stop ordinary work.
 */

type Policy = { maxTokens: number; windowSeconds: number; failClosed: boolean };

export const RATE_LIMITS = {
  // Before a session: per client IP, and per account (requested tenant + email).
  login_ip: { maxTokens: 20, windowSeconds: 60, failClosed: true },
  login: { maxTokens: 5, windowSeconds: 60, failClosed: true },
  mfa_verify: { maxTokens: 5, windowSeconds: 60, failClosed: true },
  tenant_create: { maxTokens: 3, windowSeconds: 3600, failClosed: true },
  // D59 (PR 4): an email's unsubscribe link, without a session: per client IP.
  unsubscribe: { maxTokens: 10, windowSeconds: 60, failClosed: true },
  // Per signed-in user; each tenant can change these from Admin Center.
  write: { maxTokens: 30, windowSeconds: 60, failClosed: false },
  api: { maxTokens: 30, windowSeconds: 60, failClosed: false },
  // D65 (PR 4c, decision 8): the Picklist Center's CSV import, per signed-in user. Its own bucket, so an
  // import does not spend the person's writes; fail closed, as one import writes up to 5,000 rows.
  import: { maxTokens: 10, windowSeconds: 3600, failClosed: true },
  // D68 (PR 6b-2): «Cambiar contraseña» and the required change, per signed-in person. Its own bucket:
  // each attempt has Auth check the current password, so it fails closed and refills slowly.
  password_change: { maxTokens: 5, windowSeconds: 300, failClosed: true },
  // D68 (PR 6d-2): «Olvidé mi contraseña», before a session: per client IP, and per account as the sign-in's
  // `login` bucket names it (loginBucket). Each request may email a link, so both fail closed and refill
  // slowly; the database adds its own 60 s between two links of one account (password_reset_prepare).
  password_reset_ip: { maxTokens: 10, windowSeconds: 900, failClosed: true },
  password_reset: { maxTokens: 3, windowSeconds: 900, failClosed: true },
  // D68 (PR 6d-2): opening a reset link (/auth/confirm), per client IP. Each attempt asks Auth to verify a token.
  password_reset_confirm: { maxTokens: 10, windowSeconds: 300, failClosed: true },
  // D18 (PR 7c): the logo and background of a subdomain's login (/login/brand), before a session: per client
  // IP, its own bucket, so a login page (two logos and a background) behind a company's NAT does not spend
  // the api bucket of the people signed in there.
  login_brand: { maxTokens: 120, windowSeconds: 60, failClosed: true },
  // D18 (PR 7e-1, the user's answer 9): an image uploaded to «Tema», per signed-in person. Its own bucket, so the
  // uploads do not spend the person's writes; each one decodes and re-encodes an image of up to 4 MB, so it fails
  // closed and refills slowly.
  theme_upload: { maxTokens: 10, windowSeconds: 300, failClosed: true },
  // D75 (PR 7e-1, the user's answer 11): a stored file read through /api/files, per signed-in person. Its own
  // bucket, so the images of «Tema» (up to three, again after each upload) do not spend the person's api tokens.
  // PR 7f-2: up to five since the favicon (PR 7e-2a) and Glass's background, which the preview reads once more.
  file_read: { maxTokens: 120, windowSeconds: 60, failClosed: false },
  // D18 (PR 7e-2a, the user's answer 3): the tenant's logo and favicon through /api/brand, per signed-in person,
  // on every page of the app. Its own bucket, so the bar does not spend the person's api tokens; it lets the
  // request through when the limiter cannot answer: a logo is not worth a page without it.
  brand_read: { maxTokens: 120, windowSeconds: 60, failClosed: false },
} as const satisfies Record<string, Policy>;

export type RateLimitAction = keyof typeof RATE_LIMITS;
export type Refused = { allowed: false; retryAfter: number; reason: "limited" | "unavailable" };
export type RateLimitResult = { allowed: true } | Refused;

/** Retry-After when a fail-closed check could not reach the limiter. */
const UNAVAILABLE_RETRY_SECONDS = 30;

/** Bucket key: a hash, so no email or IP is stored in rate_limits. */
export function rateLimitKey(action: RateLimitAction, parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([action, ...parts])).digest("base64url");
}

/** Spends one token. With tenantId, that tenant's own limit (if any) applies. */
export async function consumeRateLimit(
  action: RateLimitAction,
  parts: readonly string[],
  tenantId: string | null = null,
): Promise<RateLimitResult> {
  const policy: Policy = RATE_LIMITS[action];
  const ctx = await requestContext();
  try {
    const rows = await prisma.$queryRaw<{ retry_after: number }[]>`
      SELECT public.rate_limit_consume(
        ${rateLimitKey(action, parts)}, ${action}, ${policy.maxTokens}::int,
        ${policy.windowSeconds}::int, ${tenantId}::uuid
      ) AS retry_after`;
    const retryAfter = Number(rows[0]?.retry_after ?? 0);
    if (retryAfter <= 0) return { allowed: true };
    log("warn", "rate_limit.blocked", { action, retryAfter }, ctx);
    return { allowed: false, retryAfter, reason: "limited" };
  } catch (error) {
    reportError("rate_limit.check_failed", error, ctx, { action, failClosed: policy.failClosed });
    if (!policy.failClosed) return { allowed: true };
    return { allowed: false, retryAfter: UNAVAILABLE_RETRY_SECONDS, reason: "unavailable" };
  }
}

/**
 * The client address: the last X-Forwarded-For hop, which the proxy in front
 * of the app writes (Phase 23). With no proxy a client can send its own header,
 * so the per-IP bucket is only a first barrier; account and user buckets do not
 * depend on the IP.
 */
export async function clientIp(): Promise<string> {
  const h = await headers();
  const hops = (h.get("x-forwarded-for") ?? "").split(",").map((hop) => hop.trim()).filter(Boolean);
  return hops.at(-1) ?? h.get("x-real-ip") ?? "unknown";
}

/** What a form shows when an attempt is refused. */
export function rateLimitMessage(result: Refused): string {
  if (result.reason === "unavailable") {
    return `No se pudo procesar la solicitud. Intenta de nuevo en ${waitText(result.retryAfter)}.`;
  }
  return tooManyRequestsText(result.retryAfter);
}

/** The HTTP answer for a refused request: 429 with Retry-After. */
export function tooManyRequests(result: Refused): Response {
  return Response.json(
    { error: "too_many_requests" },
    { status: 429, headers: { "Retry-After": String(result.retryAfter), "Cache-Control": "no-store" } },
  );
}

/**
 * The caller's bucket: the signed-in user in their tenant, or the client IP.
 * D68 (PR 6b-1): a step token carries an empty tenant_id (decision 17), which
 * no longer reaches the ::uuid cast; its tenant comes from users.auth_uid.
 */
async function consumeForCaller(action: "write" | "api" | "import" | "theme_upload" | "file_read" | "brand_read"): Promise<RateLimitResult> {
  const claims: SessionClaims | null = await getClaims();
  if (!claims) return consumeRateLimit(action, ["ip", await clientIp()]);
  const tenantId = await callerTenantId(claims);
  return consumeRateLimit(action, [tenantId ?? "", claims.userId], tenantId);
}

/** First line of every write Server Action: the message to return, or null to go on. */
export async function limitWrite(): Promise<string | null> {
  const result = await consumeForCaller("write");
  return result.allowed ? null : rateLimitMessage(result);
}

/**
 * First line of a Server Action that only reads (D45: the lists of "Tomar
 * Acción"): it spends a token of the api bucket, like an HTTP route, so reads
 * do not use up the person's writes. The message to return, or null to go on.
 */
export async function limitRead(): Promise<string | null> {
  const result = await consumeForCaller("api");
  return result.allowed ? null : rateLimitMessage(result);
}

/**
 * D65 (PR 4c): first line of the CSV import's Server Action: a token of the
 * import bucket (the tenant's own limit when it set one). The message to
 * return, or null to go on.
 */
export async function limitImport(): Promise<string | null> {
  const result = await consumeForCaller("import");
  return result.allowed ? null : rateLimitMessage(result);
}

/**
 * D59 (PR 4): first line of the unsubscribe page's action and of its
 * one-click route, which have no session: one token from the client IP, and
 * refused if the limiter cannot answer.
 */
export async function limitUnsubscribe(): Promise<RateLimitResult> {
  return consumeRateLimit("unsubscribe", ["ip", await clientIp()]);
}

/** D18 (PR 7c): first line of /login/brand, which has no session: one token from the client IP; the 429, or null. */
export async function limitLoginBrand(): Promise<Response | null> {
  const result = await consumeRateLimit("login_brand", ["ip", await clientIp()]);
  return result.allowed ? null : tooManyRequests(result);
}

/** D18 (PR 7e-1): first line of PUT /api/theme/images/<espacio>: a token of the person's theme_upload bucket; the 429 with Retry-After (also when the limiter cannot answer: it fails closed), or null. */
export async function limitThemeUpload(): Promise<Response | null> {
  const result = await consumeForCaller("theme_upload");
  return result.allowed ? null : tooManyRequests(result);
}

/** D75 (PR 7e-1): first line of GET /api/files/<id>: a token of the person's file_read bucket; the 429, or null. */
export async function limitFileRead(): Promise<Response | null> {
  const result = await consumeForCaller("file_read");
  return result.allowed ? null : tooManyRequests(result);
}

/** D18 (PR 7e-2a): first line of GET /api/brand/<id>/<sha256>: a token of the person's brand_read bucket; the 429, or null. */
export async function limitBrandRead(): Promise<Response | null> {
  const result = await consumeForCaller("brand_read");
  return result.allowed ? null : tooManyRequests(result);
}

/** First line of every HTTP route: the 429 to return, or null to go on. */
export async function limitApi(): Promise<Response | null> {
  const result = await consumeForCaller("api");
  return result.allowed ? null : tooManyRequests(result);
}
