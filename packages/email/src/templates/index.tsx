import { Text } from "@react-email/components";
import { Fragment } from "react";
import type { ResolvedBranding } from "../branding.js";
import type { Locale, RenderableEmail } from "../contract.js";
import { messagesFor } from "../messages.js";
import { Layout, paragraph } from "./Layout.js";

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

export function Invitation({ job, locale, branding }: Props<"invitation">) {
  const { m, t } = messagesFor(locale);
  const { data } = job;
  const tenant = branding.tenantName;
  return (
    <Layout
      locale={locale}
      branding={branding}
      preview={invitationSubject(locale, branding)}
      heading={t(m.invitation.heading, { tenant })}
      action={{ url: data.acceptUrl, label: m.invitation.cta }}
    >
      <Text style={paragraph}>
        {data.inviteeName ? t(m.invitation.greeting, { name: data.inviteeName }) : m.invitation.greetingAnonymous}
      </Text>
      <Text style={paragraph}>
        {data.inviterName ? t(m.invitation.bodyWithInviter, { inviter: data.inviterName, tenant }) : t(m.invitation.body, { tenant })}
      </Text>
      <Text style={paragraph}>{t(m.invitation.expiry, { hours: data.expiresInHours })}</Text>
    </Layout>
  );
}

export function passwordResetSubject(locale: Locale, branding: ResolvedBranding): string {
  const { m, t } = messagesFor(locale);
  return t(m.password_reset.subject, { tenant: branding.tenantName });
}

export function PasswordReset({ job, locale, branding }: Props<"password_reset">) {
  const { m, t } = messagesFor(locale);
  // D68 (PR 6e-2): a link HR asked for; the old password already stopped working.
  const hr = job.data.requestedBy === "hr";
  return (
    <Layout
      locale={locale}
      branding={branding}
      preview={passwordResetSubject(locale, branding)}
      heading={m.password_reset.heading}
      action={{ url: job.data.resetUrl, label: m.password_reset.cta }}
    >
      <Text style={paragraph}>{t(hr ? m.password_reset.bodyHr : m.password_reset.body, { tenant: branding.tenantName })}</Text>
      <Text style={paragraph}>{t(m.password_reset.expiry, { minutes: job.data.expiresInMinutes })}</Text>
      <Text style={paragraph}>{hr ? m.password_reset.noteHr : m.password_reset.notYou}</Text>
    </Layout>
  );
}

export function accountLockedSubject(locale: Locale, branding: ResolvedBranding): string {
  const { m, t } = messagesFor(locale);
  return t(m.account_locked.subject, { tenant: branding.tenantName });
}

export function AccountLocked({ job, locale, branding }: Props<"account_locked">) {
  const { m, t } = messagesFor(locale);
  return (
    <Layout locale={locale} branding={branding} preview={accountLockedSubject(locale, branding)} heading={m.account_locked.heading}>
      <Text style={paragraph}>{t(m.account_locked.body, { tenant: branding.tenantName })}</Text>
      <Text style={paragraph}>
        {job.data.lockedForMinutes === 1
          ? m.account_locked.durationOne
          : t(m.account_locked.duration, { minutes: job.data.lockedForMinutes })}
      </Text>
      <Text style={paragraph}>{m.account_locked.notYou}</Text>
    </Layout>
  );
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

export function AccountPasswordResetNotice({ job, locale, branding }: Props<"account_password_reset_notice">) {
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
  return (
    <Layout
      locale={locale}
      branding={branding}
      preview={accountPasswordResetNoticeSubject(job, locale, branding)}
      heading={text.heading}
    >
      <Text style={paragraph}>{t(data.employeeId ? text.bodyNumber : text.body, values)}</Text>
      {text.detail && <Text style={paragraph}>{text.detail}</Text>}
      <Text style={paragraph}>{t(n.why, values)}</Text>
    </Layout>
  );
}

export function accountMfaResetSubject(locale: Locale, branding: ResolvedBranding): string {
  const { m, t } = messagesFor(locale);
  return t(m.account_mfa_reset.subject, { tenant: branding.tenantName });
}

export function AccountMfaReset({ locale, branding }: Props<"account_mfa_reset">) {
  const { m, t } = messagesFor(locale);
  return (
    <Layout locale={locale} branding={branding} preview={accountMfaResetSubject(locale, branding)} heading={m.account_mfa_reset.heading}>
      <Text style={paragraph}>{t(m.account_mfa_reset.body, { tenant: branding.tenantName })}</Text>
      <Text style={paragraph}>{m.account_mfa_reset.next}</Text>
      <Text style={paragraph}>{m.account_mfa_reset.notYou}</Text>
    </Layout>
  );
}

export function Notification({ job, locale, branding }: Props<"notification">) {
  const { m } = messagesFor(locale);
  const { data } = job;
  const paragraphs = data.body.split(/\n{2,}/);
  return (
    <Layout
      locale={locale}
      branding={branding}
      preview={data.title}
      heading={data.title}
      action={data.actionUrl ? { url: data.actionUrl, label: data.actionLabel ?? m.notification.cta } : undefined}
      footerLinks={{ unsubscribeUrl: data.unsubscribeUrl, preferencesUrl: data.preferencesUrl }}
    >
      {/* A blank line starts a paragraph; a single line break stays one (D66, PR 5g: the tenant's plain text). */}
      {paragraphs.map((p, i) => (
        <Text key={i} style={paragraph}>
          {p.split("\n").map((line, j) => (
            <Fragment key={j}>
              {j > 0 && <br />}
              {line}
            </Fragment>
          ))}
        </Text>
      ))}
    </Layout>
  );
}
