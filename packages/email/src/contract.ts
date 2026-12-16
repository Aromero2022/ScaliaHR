import { z } from "zod";

// The job contract between producers (web) and the worker. No React imports
// here, so producers can use it without pulling in the templates.

export const EMAIL_QUEUE = "email.send";

export const LOCALES = ["es", "en"] as const;
export type Locale = (typeof LOCALES)[number];

const HttpUrl = z.url({ protocol: /^https?$/ }).max(2048);
const ShortText = z.string().trim().min(1).max(120);

const Base = {
  tenantId: z.guid(),
  to: z.email().max(254),
  locale: z.enum(LOCALES).optional(),
};

export const InvitationJob = z.object({
  ...Base,
  template: z.literal("invitation"),
  data: z.object({
    acceptUrl: HttpUrl,
    inviteeName: ShortText.optional(),
    inviterName: ShortText.optional(),
    expiresInHours: z.number().int().min(1).max(720).default(72),
  }),
});

/**
 * D68 (Phase 11 PR 6d-2): how long a recovery link lasts, in minutes. Auth's
 * otp_expiry in supabase/config.toml is the same, in seconds (900); a test
 * holds the two together.
 */
export const RESET_LINK_MINUTES = 15;

/**
 * The reset email as the worker renders it, never a job: it carries the live
 * link, which is never written to a queue (D68, PR 6d-2, decision 16 as
 * amended; D20). The worker builds it in memory from password_reset_request.
 */
export const PasswordResetEmailSchema = z.object({
  ...Base,
  template: z.literal("password_reset"),
  data: z.object({
    resetUrl: HttpUrl,
    expiresInMinutes: z.number().int().min(5).max(1440).default(RESET_LINK_MINUTES),
    // D68 (PR 6e-2): who asked for the link. HR's link has its own text: the old password already stopped working.
    requestedBy: z.enum(["self", "hr"]).default("self"),
  }),
});
export type PasswordResetEmail = z.infer<typeof PasswordResetEmailSchema>;

/**
 * D68 (Phase 11 PR 6d-2): «Olvidé mi contraseña». The request only: the
 * account, never the address typed, a link or a token. The worker looks the
 * address up, has Auth make the link and sends it at once. requestId ties the
 * worker's log lines to the web request (D27); requestedAt lets the worker
 * drop a request that waited too long.
 */
export const PasswordResetRequestJobSchema = z
  .object({
    template: z.literal("password_reset_request"),
    tenantId: z.guid(),
    userId: z.guid(),
    requestId: z.string().trim().min(1).max(128),
    requestedAt: z.iso.datetime(),
  })
  .strict();

// D68 (Phase 11, PR 6d-1): the account was locked after failed sign-ins. It
// goes by email only: the login page answers a locked account as a wrong
// password (no enumeration). No link: the self-service reset is a request of
// its own (PasswordResetRequestJob, PR 6d-2).
export const AccountLockedJob = z.object({
  ...Base,
  template: z.literal("account_locked"),
  data: z
    .object({
      // A lockout step lasts 1 to 60 minutes (login_policy_lockout_steps_valid).
      lockedForMinutes: z.number().int().min(1).max(60),
    })
    .strict(),
});

// D68 (Phase 11, PR 6e-1): the notice to the tenant's Owners about a temporary password set by HR for an account
// without a real address, and about the first change after it. No password and no link, ever (decision 15).
// PR 6e-2: also about a one-time link HR asked for an account with a real address.
// PR 6e-3: also about the factors of MFA HR removed (never a factor's secret, name or type).
export const AccountPasswordResetNoticeJob = z.object({
  ...Base,
  template: z.literal("account_password_reset_notice"),
  data: z
    .object({
      event: z.enum(["temporary_password_set", "changed_after_reset", "reset_link_requested", "mfa_reset"]),
      personName: z.string().trim().min(1).max(200),
      employeeId: z.string().trim().min(1).max(64).nullable(),
      // Who set the password or asked for the link; null for the change, which the person makes.
      actorName: z.string().trim().min(1).max(200).nullable(),
    })
    .strict()
    .refine((d) => (d.event === "changed_after_reset") === (d.actorName === null), {
      message: "actorName goes with an act of HR only",
      path: ["actorName"],
    }),
});

// D68 (Phase 11, PR 6e-3): to the person with a real address whose factors of MFA HR removed. No link, no
// secret and nothing of the factors: what happened and what to do at the next sign-in.
export const AccountMfaResetJob = z.object({
  ...Base,
  template: z.literal("account_mfa_reset"),
  data: z.object({}).strict(),
});

export const NotificationJob = z.object({
  ...Base,
  template: z.literal("notification"),
  data: z
    .object({
      title: z.string().trim().min(1).max(150),
      body: z.string().trim().min(1).max(5000),
      actionUrl: HttpUrl.optional(),
      actionLabel: z.string().trim().min(1).max(60).optional(),
      // D59 (PR 4): the footer's links of a notice from the outbox; never for the critical one.
      unsubscribeUrl: HttpUrl.optional(),
      preferencesUrl: HttpUrl.optional(),
    })
    .refine((d) => !d.actionLabel || d.actionUrl, {
      message: "actionLabel needs actionUrl",
      path: ["actionLabel"],
    }),
});

// The jobs of email.send. No member carries a reset link (D68, PR 6d-2).
export const EmailJobSchema = z.discriminatedUnion("template", [
  InvitationJob,
  PasswordResetRequestJobSchema,
  AccountLockedJob,
  AccountPasswordResetNoticeJob,
  AccountMfaResetJob,
  NotificationJob,
]);

export type EmailJob = z.infer<typeof EmailJobSchema>;
export type EmailJobInput = z.input<typeof EmailJobSchema>;
export type EmailTemplate = EmailJob["template"];
export type PasswordResetRequestJob = z.infer<typeof PasswordResetRequestJobSchema>;

/** What renderEmail renders: an email.send job that is an email, or the reset email the worker builds. */
export type RenderableEmail = Exclude<EmailJob, PasswordResetRequestJob> | PasswordResetEmail;
