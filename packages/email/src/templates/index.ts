import type { ResolvedBranding } from "../branding.js";
import type { Locale, RenderableEmail } from "../contract.js";
import { messagesFor } from "../messages.js";
import type { EmailContent } from "./content.js";

type Job<T extends RenderableEmail["template"]> = Extract<RenderableEmail, { template: T }>;

interface Props<T extends RenderableEmail["template"]> {
  job: Job<T>;
  locale: Locale;
  branding: ResolvedBranding;
}

export function invitationSubject(locale: Locale, branding: ResolvedBranding): string {
  const { m, t } = messagesFor(locale);
  return t(m.invitation.subject, { tenant: branding.tenantName });
}

export function invitation({ job, locale, branding }: Props<"invitation">): EmailContent {
  const { m, t } = messagesFor(locale);
  const { data } = job;
  const tenant = branding.tenantName;
  return {
    preview: invitationSubject(locale, branding),
    heading: t(m.invitation.heading, { tenant }),
    paragraphs: [
      [data.inviteeName ? t(m.invitation.greeting, { name: data.inviteeName }) : m.invitation.greetingAnonymous],
      [data.inviterName ? t(m.invitation.bodyWithInviter, { inviter: data.inviterName, tenant }) : t(m.invitation.body, { tenant })],
      [t(m.invitation.expiry, { hours: data.expiresInHours })],
    ],
    action: { url: data.acceptUrl, label: m.invitation.cta },
  };
}

export function passwordResetSubject(locale: Locale, branding: ResolvedBranding): string {
  const { m, t } = messagesFor(locale);
  return t(m.password_reset.subject, { tenant: branding.tenantName });
}

export function passwordReset({ job, locale, branding }: Props<"password_reset">): EmailContent {
  const { m, t } = messagesFor(locale);
  // D68 (PR 6e-2): a link HR asked for; the old password already stopped working.
  const hr = job.data.requestedBy === "hr";
  return {
    preview: passwordResetSubject(locale, branding),
    heading: m.password_reset.heading,
    paragraphs: [
      [t(hr ? m.password_reset.bodyHr : m.password_reset.body, { tenant: branding.tenantName })],
      [t(m.password_reset.expiry, { minutes: job.data.expiresInMinutes })],
      [hr ? m.password_reset.noteHr : m.password_reset.notYou],
    ],
    action: { url: job.data.resetUrl, label: m.password_reset.cta },
  };
}

export function accountLockedSubject(locale: Locale, branding: ResolvedBranding): string {
  const { m, t } = messagesFor(locale);
  return t(m.account_locked.subject, { tenant: branding.tenantName });
}

export function accountLocked({ job, locale, branding }: Props<"account_locked">): EmailContent {
  const { m, t } = messagesFor(locale);
  return {
    preview: accountLockedSubject(locale, branding),
    heading: m.account_locked.heading,
    paragraphs: [
      [t(m.account_locked.body, { tenant: branding.tenantName })],
      [
        job.data.lockedForMinutes === 1
          ? m.account_locked.durationOne
          : t(m.account_locked.duration, { minutes: job.data.lockedForMinutes }),
      ],
      [m.account_locked.notYou],
    ],
  };
}

export function accountPasswordResetNoticeSubject(job: Job<"account_password_reset_notice">, locale: Locale, branding: ResolvedBranding): string {
  const { m, t } = messagesFor(locale);
  const n = m.account_password_reset_notice;
  const subject = {
    temporary_password_set: n.subjectSet,
    changed_after_reset: n.subjectChanged,
    reset_link_requested: n.subjectLink,
    mfa_reset: n.subjectMfa,
  };
  return t(subject[job.data.event], { tenant: branding.tenantName });
}

export function accountPasswordResetNotice({ job, locale, branding }: Props<"account_password_reset_notice">): EmailContent {
  const { m, t } = messagesFor(locale);
  const n = m.account_password_reset_notice;
  const { data } = job;
  const values = { tenant: branding.tenantName, person: data.personName, number: data.employeeId ?? "", actor: data.actorName ?? "" };
  const text = {
    temporary_password_set: { heading: n.headingSet, body: n.bodySet, bodyNumber: n.bodySetNumber, detail: n.detailSet },
    changed_after_reset: { heading: n.headingChanged, body: n.bodyChanged, bodyNumber: n.bodyChangedNumber, detail: null },
    reset_link_requested: { heading: n.headingLink, body: n.bodyLink, bodyNumber: n.bodyLinkNumber, detail: n.detailLink },
    mfa_reset: { heading: n.headingMfa, body: n.bodyMfa, bodyNumber: n.bodyMfaNumber, detail: n.detailMfa },
  }[data.event];
  return {
    preview: accountPasswordResetNoticeSubject(job, locale, branding),
    heading: text.heading,
    paragraphs: [[t(data.employeeId ? text.bodyNumber : text.body, values)], ...(text.detail ? [[text.detail]] : []), [t(n.why, values)]],
  };
}

export function accountMfaResetSubject(locale: Locale, branding: ResolvedBranding): string {
  const { m, t } = messagesFor(locale);
  return t(m.account_mfa_reset.subject, { tenant: branding.tenantName });
}

export function accountMfaReset({ locale, branding }: Props<"account_mfa_reset">): EmailContent {
  const { m, t } = messagesFor(locale);
  return {
    preview: accountMfaResetSubject(locale, branding),
    heading: m.account_mfa_reset.heading,
    paragraphs: [[t(m.account_mfa_reset.body, { tenant: branding.tenantName })], [m.account_mfa_reset.next], [m.account_mfa_reset.notYou]],
  };
}

export function notification({ job, locale }: Props<"notification">): EmailContent {
  const { m } = messagesFor(locale);
  const { data } = job;
  return {
    preview: data.title,
    heading: data.title,
    // A blank line starts a paragraph; a single line break stays one (D66, PR 5g: the tenant's plain text).
    paragraphs: data.body.split(/\n{2,}/).map((paragraph) => paragraph.split("\n")),
    action: data.actionUrl ? { url: data.actionUrl, label: data.actionLabel ?? m.notification.cta } : undefined,
    footerLinks: { unsubscribeUrl: data.unsubscribeUrl, preferencesUrl: data.preferencesUrl },
  };
}
