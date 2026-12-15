import { EmailJobSchema, renderEmail, type EmailTransport, type TenantBranding } from "@scaliahr/email";
import type { PgBoss } from "pg-boss";
import { deliverPasswordReset, type AuthEndpoint, type SqlRunner } from "./password-reset.js";

export type BrandingLookup = (tenantId: string) => Promise<TenantBranding | null>;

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
 * attempts (`retryCount`).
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
  await deps.transport.send({ from: deps.from, to: job.to, ...email });
  return "sent";
}

/** Reads branding through public.email_branding (D20). worker_app may also run password_reset_prepare and password_reset_token (D68, PR 6d-2). */
export function brandingFromDb(boss: PgBoss): BrandingLookup {
  return async (tenantId) => {
    const { rows } = await boss.getDb().executeSql(
      "SELECT tenant_name, logo_url, primary_color, locale FROM public.email_branding($1)",
      [tenantId],
    );
    const row = rows[0] as
      | { tenant_name: string; logo_url: string | null; primary_color: string | null; locale: string | null }
      | undefined;
    if (!row) return null;
    return {
      tenantName: row.tenant_name,
      logoUrl: row.logo_url,
      primaryColor: row.primary_color,
      locale: row.locale,
    };
  };
}
