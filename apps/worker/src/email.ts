import { createHash } from "node:crypto";
import { EmailJobSchema, renderEmail, type EmailLogo, type EmailTransport, type TenantBranding } from "@scaliahr/email";
import { parseObjectKey, StorageError, type ObjectStore } from "@scaliahr/storage";
import type { PgBoss } from "pg-boss";
import { JobError, safeCause } from "./job-error.js";
import { errorFields, log } from "./log.js";
import { deliverPasswordReset, type AuthEndpoint, type SqlRunner } from "./password-reset.js";

/** The tenant's branding, or null for a tenant that does not exist or is suspended. `logo: false` skips the logo (a push). */
export type BrandingLookup = (tenantId: string, options?: { logo?: boolean }) => Promise<TenantBranding | null>;

/** PR 7e-2b (D18): a single attempt of at most 3 s to read an email's logo; past it the email leaves with the name in text. */
export const EMAIL_LOGO_TIMEOUT_MS = 3_000;

/** Where the worker reads the logo's copy: a store made with `retries: 0` (handlers.ts). */
export type LogoFiles = Pick<ObjectStore, "getBytes">;

/** Why an email leaves without the tenant's light logo, logged as `email.logo_omitted` (never with the key). */
export type LogoOmitted = "no_copy" | "mismatch" | "missing" | "unavailable";

export interface EmailDeps {
  branding: BrandingLookup;
  transport: EmailTransport;
  from: string;
  appBaseUrl: string;
  /** D68 (PR 6d-2): what a password_reset_request needs besides; without it such a job fails. */
  passwordReset?: { sql: SqlRunner; auth: AuthEndpoint };
}

/**
 * Validates one email.send job, renders it with the tenant's branding and hands
 * it to the transport. A tenant that does not exist or is suspended (D21) gets
 * no email: the job completes as "dropped" instead of retrying. A
 * password_reset_request (D68, PR 6d-2) goes to deliverPasswordReset, which
 * builds the email itself and needs pg-boss's count of the job's failed
 * attempts (`retryCount`). For every other template, a transport that fails
 * throws a JobError, smtp.error, without the server's reply.
 */
export async function deliverEmail(data: unknown, deps: EmailDeps, retryCount = 0): Promise<"sent" | "dropped"> {
  const job = EmailJobSchema.parse(data);
  if (job.template === "password_reset_request") {
    if (!deps.passwordReset) throw new Error("a password reset request needs the worker's reset dependencies");
    return deliverPasswordReset(job, { ...deps, ...deps.passwordReset }, retryCount);
  }
  const tenant = await deps.branding(job.tenantId);
  if (!tenant) return "dropped";
  const email = await renderEmail(job, tenant, { appBaseUrl: deps.appBaseUrl });
  try {
    await deps.transport.send({ from: deps.from, to: job.to, ...email });
  } catch (error) {
    throw new JobError("smtp.error", { cause: safeCause(error) });
  }
  return "sent";
}

interface BrandingRow {
  tenant_name: string;
  primary_color: string | null;
  locale: string | null;
  /** True when the published version has a live light logo (email_logo() gave a row). */
  has_light_logo: boolean | null;
  logo_key: string | null;
  logo_byte_size: number | null;
  logo_width: number | null;
  logo_height: number | null;
  logo_sha256: string | null;
}

/**
 * Reads branding through public.email_branding (D20) and, PR 7e-2b (D18), the published light logo's email copy
 * through public.email_logo: one statement, so the colors and the logo are those of the same published version.
 * worker_app may also run password_reset_prepare and password_reset_token (D68, PR 6d-2). A failed query throws, as
 * before. A storage that fails or does not answer never does: the email shows the company name in text, and the log
 * says why (readLogo). Any other error of the logo is a bug, and throws.
 */
export function brandingFromDb(boss: PgBoss, files: LogoFiles, timeoutMs = EMAIL_LOGO_TIMEOUT_MS): BrandingLookup {
  return async (tenantId, options = {}) => {
    const { rows } = await boss.getDb().executeSql(
      `SELECT b.tenant_name, b.primary_color, b.locale, l.has_light_logo,
              l.key AS logo_key, l.byte_size AS logo_byte_size, l.width AS logo_width, l.height AS logo_height,
              l.sha256 AS logo_sha256
         FROM public.email_branding($1) b
         LEFT JOIN LATERAL (SELECT true AS has_light_logo, e.* FROM public.email_logo($1) e) l ON true`,
      [tenantId],
    );
    const row = rows[0] as BrandingRow | undefined;
    if (!row) return null;
    return {
      tenantName: row.tenant_name,
      primaryColor: row.primary_color,
      locale: row.locale,
      logo: options.logo === false ? null : await readLogo(files, tenantId, row, timeoutMs),
    };
  };
}

/**
 * The copy's bytes when they are the row's (its tenant, its purpose, its size and its SHA-256), else null. A tenant
 * without a light logo gets null silently; every other null logs its reason. A storage failure (no answer within
 * `timeoutMs`, an error status) is not retried: the email leaves now, with the name in text.
 */
async function readLogo(files: LogoFiles, tenantId: string, row: BrandingRow, timeoutMs: number): Promise<EmailLogo | null> {
  if (!row.has_light_logo) return null;
  const omitted = (reason: LogoOmitted, error?: StorageError): null => {
    log("warn", "email.logo_omitted", { tenantId, reason, ...(error && { error: errorFields(error) }) });
    return null;
  };
  // A light logo uploaded before PR 7e-2b has no copy (not backfilled): the code stays until the logo is uploaded again.
  if (row.logo_key === null || row.logo_width === null || row.logo_height === null) return omitted("no_copy");
  const parts = parseObjectKey(row.logo_key);
  if (!parts || parts.tenantId !== tenantId || parts.purpose !== "email_logo" || parts.extension !== "png") {
    return omitted("mismatch");
  }
  let bytes: Uint8Array<ArrayBuffer> | null;
  try {
    bytes = await files.getBytes(row.logo_key, AbortSignal.timeout(timeoutMs));
  } catch (error) {
    if (error instanceof StorageError) return omitted("unavailable", error);
    throw error;
  }
  if (!bytes) return omitted("missing");
  if (bytes.byteLength !== row.logo_byte_size || createHash("sha256").update(bytes).digest("hex") !== row.logo_sha256) {
    return omitted("mismatch");
  }
  return { png: bytes, width: row.logo_width, height: row.logo_height };
}
