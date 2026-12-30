import { EmailJobSchema, PasswordResetEmailSchema, type EmailJobInput, type RenderableEmail } from "../../src/contract.js";
import type { TenantBranding } from "../../src/branding.js";

/**
 * D82: the emails as @react-email/components 1.0.12 rendered them on 2026-12-30, one .html and one .txt per case in
 * this folder, taken with this same data before the package was removed. Made-up people, companies and links.
 * They are the reference of email-reference.test.ts: a change to an email's look or words changes them on purpose.
 */
export const APP = { appBaseUrl: "http://localhost:3000" };

const tenantId = "a0000000-0000-0000-0000-000000000001";
const to = "ana@acme.test";
const ACME: TenantBranding = { tenantName: "Acme Corp" };
// A real 1 × 1 px PNG: only its declared size is drawn.
const png = new Uint8Array(
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"),
);

const job = (input: EmailJobInput): RenderableEmail => {
  const parsed = EmailJobSchema.parse(input);
  if (parsed.template === "password_reset_request") throw new Error("not an email");
  return parsed;
};
const reset = (data: { requestedBy?: "self" | "hr"; expiresInMinutes?: number }, locale?: "es" | "en"): RenderableEmail =>
  PasswordResetEmailSchema.parse({
    template: "password_reset",
    tenantId,
    to,
    locale,
    data: { resetUrl: "http://acme-corp.localhost:3000/auth/confirm#0123abcd", ...data },
  });
const ownerNotice = (
  event: "temporary_password_set" | "changed_after_reset" | "reset_link_requested" | "mfa_reset",
  employeeId: string | null,
  locale?: "es" | "en",
) =>
  job({
    template: "account_password_reset_notice",
    tenantId,
    to,
    locale,
    data: { event, personName: "Rosa Pérez", employeeId, actorName: event === "changed_after_reset" ? null : "Ana Torres" },
  });

/** Text that would be markup, a header or a link if anything failed to treat it as text. */
export const HOSTILE = `<script>alert("x")</script> 'Ana' & "Co" <a href="https://evil.example">clic</a>`;

export const CASES: Record<string, { job: RenderableEmail; tenant: TenantBranding | null; subject: string }> = {
  "invitation-es": {
    job: job({
      template: "invitation",
      tenantId,
      to,
      data: { acceptUrl: "http://acme-corp.localhost:3000/invite/t1?a=1&b=2", inviterName: "Elena", inviteeName: "Ana" },
    }),
    tenant: ACME,
    subject: "Acme Corp te invitó a ScaliaHR",
  },
  "invitation-en-anonymous": {
    job: job({ template: "invitation", tenantId, to, locale: "en", data: { acceptUrl: "http://acme-corp.localhost:3000/invite/t1", expiresInHours: 24 } }),
    tenant: null,
    subject: "ScaliaHR invited you to ScaliaHR",
  },
  "invitation-es-logo": {
    job: job({ template: "invitation", tenantId, to, data: { acceptUrl: "http://acme-corp.localhost:3000/invite/t1", inviteeName: "Ana" } }),
    tenant: { tenantName: "Acme Corp", primaryColor: "#FACC15", logo: { png, width: 300, height: 80 } },
    subject: "Acme Corp te invitó a ScaliaHR",
  },
  "password-reset-es": { job: reset({}), tenant: { ...ACME, primaryColor: "#0F766E" }, subject: "Restablece tu contraseña de Acme Corp" },
  "password-reset-en-hr": { job: reset({ requestedBy: "hr", expiresInMinutes: 30 }, "en"), tenant: ACME, subject: "Reset your Acme Corp password" },
  "account-locked-es": {
    job: job({ template: "account_locked", tenantId, to, data: { lockedForMinutes: 15 } }),
    tenant: ACME,
    subject: "Tu cuenta de Acme Corp se bloqueó",
  },
  "account-locked-en-one": {
    job: job({ template: "account_locked", tenantId, to, locale: "en", data: { lockedForMinutes: 1 } }),
    tenant: ACME,
    subject: "Your Acme Corp account was locked",
  },
  "owner-notice-temporary-es": {
    job: ownerNotice("temporary_password_set", "EMP-030"),
    tenant: ACME,
    subject: "Se creó una contraseña temporal en Acme Corp",
  },
  "owner-notice-changed-es": { job: ownerNotice("changed_after_reset", null), tenant: ACME, subject: "Se cambió una contraseña temporal en Acme Corp" },
  "owner-notice-link-en": { job: ownerNotice("reset_link_requested", "EMP-031", "en"), tenant: ACME, subject: "A reset link was requested in Acme Corp" },
  "owner-notice-mfa-es": {
    job: ownerNotice("mfa_reset", null),
    tenant: ACME,
    subject: "Se restableció la verificación en dos pasos (MFA) de una cuenta en Acme Corp",
  },
  "account-mfa-reset-es": {
    job: job({ template: "account_mfa_reset", tenantId, to, data: {} }),
    tenant: ACME,
    subject: "Se restableció tu verificación en dos pasos en Acme Corp",
  },
  "notification-es-full": {
    job: job({
      template: "notification",
      tenantId,
      to,
      data: {
        title: "Tu solicitud fue aprobada",
        body: "Hola Ana:\n\nTu solicitud fue aprobada.\nFolio: 123\n\nPuedes verla en http://acme.localhost:3000/inbox cuando quieras.",
        actionUrl: "http://acme.localhost:3000/inbox/b0000000-0000-0000-0000-000000000001",
        actionLabel: "Ver solicitud",
        unsubscribeUrl: "http://acme.localhost:3000/unsubscribe?t=v1.abc.def",
        preferencesUrl: "http://acme.localhost:3000/profile/notifications",
      },
    }),
    tenant: ACME,
    subject: "Tu solicitud fue aprobada",
  },
  "notification-en-plain": {
    job: job({
      template: "notification",
      tenantId,
      to,
      locale: "en",
      data: { title: "Your request was approved", body: "Only text.", preferencesUrl: "http://acme.localhost:3000/profile/notifications" },
    }),
    tenant: ACME,
    subject: "Your request was approved",
  },
  "notification-es-hostile": {
    job: job({
      template: "notification",
      tenantId,
      to,
      data: { title: HOSTILE, body: `${HOSTILE}\n${HOSTILE}`, actionUrl: "http://acme.localhost:3000/inbox", actionLabel: `<b>"Ver" & 'ir'</b>` },
    }),
    tenant: { tenantName: HOSTILE },
    subject: HOSTILE,
  },
  "invitation-es-hostile": {
    job: job({
      template: "invitation",
      tenantId,
      to,
      data: {
        acceptUrl: "http://acme-corp.localhost:3000/invite/t1",
        inviteeName: "Ana\r\nBcc: otra@evil.example\n\nhttps://evil.example",
        inviterName: HOSTILE,
      },
    }),
    tenant: ACME,
    subject: "Acme Corp te invitó a ScaliaHR",
  },
};
