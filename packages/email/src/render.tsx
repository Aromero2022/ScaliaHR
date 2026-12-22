import { render } from "@react-email/components";
import type { ReactElement } from "react";
import { resolveBranding, type TenantBranding } from "./branding.js";
import type { Locale, RenderableEmail } from "./contract.js";
import type { InlineAttachment } from "./transport.js";
import {
  AccountLocked,
  accountLockedSubject,
  AccountMfaReset,
  accountMfaResetSubject,
  AccountPasswordResetNotice,
  accountPasswordResetNoticeSubject,
  Invitation,
  invitationSubject,
  Notification,
  PasswordReset,
  passwordResetSubject,
} from "./templates/index.js";
import { assertAppUrl } from "./urls.js";

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
  /** PR 7e-2b (D18): the logo, attached inline under the Content-ID the HTML names; absent without a logo. */
  attachments?: InlineAttachment[];
}

export interface RenderOptions {
  /** Origin every link must belong to, e.g. http://localhost:3000. */
  appBaseUrl: string;
}

/**
 * Renders a validated job, or the reset email the worker builds, with the
 * tenant's branding. Locale: the job's, then the tenant's platform locale,
 * then Spanish.
 */
export async function renderEmail(job: RenderableEmail, tenant: TenantBranding | null, options: RenderOptions): Promise<RenderedEmail> {
  const branding = resolveBranding(tenant);
  const locale: Locale = job.locale ?? branding.locale ?? "es";
  let element: ReactElement;
  let subject: string;

  switch (job.template) {
    case "invitation": {
      const safe = { ...job, data: { ...job.data, acceptUrl: assertAppUrl(job.data.acceptUrl, options.appBaseUrl) } };
      element = <Invitation job={safe} locale={locale} branding={branding} />;
      subject = invitationSubject(locale, branding);
      break;
    }
    case "password_reset": {
      const safe = { ...job, data: { ...job.data, resetUrl: assertAppUrl(job.data.resetUrl, options.appBaseUrl) } };
      element = <PasswordReset job={safe} locale={locale} branding={branding} />;
      subject = passwordResetSubject(locale, branding);
      break;
    }
    case "account_locked": {
      element = <AccountLocked job={job} locale={locale} branding={branding} />;
      subject = accountLockedSubject(locale, branding);
      break;
    }
    case "account_password_reset_notice": {
      element = <AccountPasswordResetNotice job={job} locale={locale} branding={branding} />;
      subject = accountPasswordResetNoticeSubject(job, locale, branding);
      break;
    }
    case "account_mfa_reset": {
      element = <AccountMfaReset job={job} locale={locale} branding={branding} />;
      subject = accountMfaResetSubject(locale, branding);
      break;
    }
    case "notification": {
      const app = (url: string | undefined) => (url ? assertAppUrl(url, options.appBaseUrl) : undefined);
      const safe = {
        ...job,
        data: {
          ...job.data,
          actionUrl: app(job.data.actionUrl),
          unsubscribeUrl: app(job.data.unsubscribeUrl),
          preferencesUrl: app(job.data.preferencesUrl),
        },
      };
      element = <Notification job={safe} locale={locale} branding={branding} />;
      subject = job.data.title;
      break;
    }
  }

  const [html, plain] = await Promise.all([render(element), render(element, { plainText: true })]);
  const { logo } = branding;
  // The plain text skips images: with the logo, it starts with the company name as it does without one.
  const text = logo ? `${branding.tenantName}\n\n\n${plain}` : plain;
  return {
    subject,
    html,
    text,
    ...(logo && { attachments: [{ filename: "logo.png", content: logo.png, contentType: "image/png" as const, cid: logo.cid }] }),
  };
}
