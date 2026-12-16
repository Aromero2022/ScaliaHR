import nodemailer from "nodemailer";

export interface OutgoingEmail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: Record<string, string>;
  /** The Message-ID, angle brackets included; without it the transport makes one up. */
  messageId?: string;
}

/**
 * The adapter every provider implements. Locally it is SMTP into the Mailpit
 * of Supabase local; Resend plugs into this same interface in Phase 23.
 */
export interface EmailTransport {
  send(email: OutgoingEmail): Promise<{ messageId: string }>;
  close(): Promise<void>;
}

/**
 * Whether a failed send was refused by the mail server: it answered with an
 * error code (nodemailer's responseCode), so that attempt's message certainly
 * did not leave. Anything else (no answer, a connection cut, a timeout) leaves
 * it uncertain: the message may have been delivered. D68 (PR 6e-2) closes HR's
 * link as 'unknown', which cuts, unless every attempt was refused. Resend's
 * adapter (Phase 23) keeps this meaning.
 */
export function refusedByServer(error: unknown): boolean {
  return typeof error === "object" && error !== null && "responseCode" in error && typeof error.responseCode === "number";
}

export interface SmtpOptions {
  host: string;
  port: number;
}

/** Plain SMTP, no auth and no TLS: meant for Mailpit on the local Docker network only. */
export function createSmtpTransport(options: SmtpOptions): EmailTransport {
  const transporter = nodemailer.createTransport({
    host: options.host,
    port: options.port,
    secure: false,
    ignoreTLS: true,
  });
  return {
    async send(email) {
      const info = await transporter.sendMail(email);
      return { messageId: info.messageId };
    },
    async close() {
      transporter.close();
    },
  };
}
