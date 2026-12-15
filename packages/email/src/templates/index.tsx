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
  return (
    <Layout
      locale={locale}
      branding={branding}
      preview={passwordResetSubject(locale, branding)}
      heading={m.password_reset.heading}
      action={{ url: job.data.resetUrl, label: m.password_reset.cta }}
    >
      <Text style={paragraph}>{t(m.password_reset.body, { tenant: branding.tenantName })}</Text>
      <Text style={paragraph}>{t(m.password_reset.expiry, { minutes: job.data.expiresInMinutes })}</Text>
      <Text style={paragraph}>{m.password_reset.notYou}</Text>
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
  return t(job.data.event === "temporary_password_set" ? n.subjectSet : n.subjectChanged, { tenant: branding.tenantName });
}

export function AccountPasswordResetNotice({ job, locale, branding }: Props<"account_password_reset_notice">) {
  const { m, t } = messagesFor(locale);
  const n = m.account_password_reset_notice;
  const { data } = job;
  const values = { tenant: branding.tenantName, person: data.personName, number: data.employeeId ?? "", actor: data.actorName ?? "" };
  const set = data.event === "temporary_password_set";
  const body = set
    ? t(data.employeeId ? n.bodySetNumber : n.bodySet, values)
    : t(data.employeeId ? n.bodyChangedNumber : n.bodyChanged, values);
  return (
    <Layout
      locale={locale}
      branding={branding}
      preview={accountPasswordResetNoticeSubject(job, locale, branding)}
      heading={set ? n.headingSet : n.headingChanged}
    >
      <Text style={paragraph}>{body}</Text>
      {set && <Text style={paragraph}>{n.detailSet}</Text>}
      <Text style={paragraph}>{t(n.why, values)}</Text>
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
