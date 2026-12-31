import { renderToString } from "react-dom/server";
import { resolveBranding, type TenantBranding } from "./branding.js";
import type { Locale, RenderableEmail } from "./contract.js";
import type { EmailContent } from "./templates/content.js";
import type { InlineAttachment } from "./transport.js";
import {
  accountLocked,
  accountLockedSubject,
  accountMfaReset,
  accountMfaResetSubject,
  accountPasswordResetNotice,
  accountPasswordResetNoticeSubject,
  invitation,
  invitationSubject,
  notification,
  passwordReset,
  passwordResetSubject,
} from "./templates/index.js";
import { Layout } from "./templates/Layout.js";
import { plainText } from "./templates/plain-text.js";
import { assertAppUrl } from "./urls.js";

// XHTML 1.0 Transitional: what the clients that render with Word or in quirks mode expect.
const DOCTYPE =
  '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">';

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
  let content: EmailContent;
  let subject: string;

  switch (job.template) {
    case "invitation": {
      const safe = { ...job, data: { ...job.data, acceptUrl: assertAppUrl(job.data.acceptUrl, options.appBaseUrl) } };
      content = invitation({ job: safe, locale, branding });
      subject = invitationSubject(locale, branding);
      break;
    }
    case "password_reset": {
      const safe = { ...job, data: { ...job.data, resetUrl: assertAppUrl(job.data.resetUrl, options.appBaseUrl) } };
      content = passwordReset({ job: safe, locale, branding });
      subject = passwordResetSubject(locale, branding);
      break;
    }
    case "account_locked": {
      content = accountLocked({ job, locale, branding });
      subject = accountLockedSubject(locale, branding);
      break;
    }
    case "account_password_reset_notice": {
      content = accountPasswordResetNotice({ job, locale, branding });
      subject = accountPasswordResetNoticeSubject(job, locale, branding);
      break;
    }
    case "account_mfa_reset": {
      content = accountMfaReset({ job, locale, branding });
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
      content = notification({ job: safe, locale, branding });
      subject = job.data.title;
      break;
    }
  }

  // Not renderToStaticMarkup: it joins neighboring texts into one, which a browser spaces by a pixel or so otherwise (seen in Chromium).
  const html = DOCTYPE + renderToString(<Layout locale={locale} branding={branding} content={content} />);
  const { logo } = branding;
  return {
    subject,
    html,
    text: plainText(content, locale, branding),
    ...(logo && { attachments: [{ filename: "logo.png", content: logo.png, contentType: "image/png" as const, cid: logo.cid }] }),
  };
}
