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
 * Whether a failed send certainly never delivered its message: the mail server
 * answered with an error code (nodemailer's responseCode), or no connection was
 * ever made (the connect or the address lookup failed: syscall "connect" or
 * "getaddrinfo", e.g. a server that is down). Anything else (a connection cut
 * or a timeout once connected) leaves it uncertain: the message may have been
 * delivered. Measured with nodemailer 10.6 against local SMTP servers; a
 * timeout before the greeting and a cut before DATA look the same as after it,
 * so they stay uncertain. D68 (PR 6e-2) closes HR's link as 'unknown', which
 * cuts, unless no attempt was delivered. Resend's adapter (Phase 23) keeps this
 * meaning.
 */
export function neverDelivered(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("responseCode" in error && typeof error.responseCode === "number") return true;
  return "syscall" in error && (error.syscall === "connect" || error.syscall === "getaddrinfo");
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
