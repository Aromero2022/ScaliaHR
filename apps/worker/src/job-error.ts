// What a failed job may leave in the database and in the log (D20, D27). pg-boss stores every own property of the
// error a handler throws, its message, stack and cause included, in the job's output and in its dead letter copy. A
// mail server's reply can quote the address, the name, the subject or the body, and the masks of log.ts know no names
// or subjects. So the handler throws a JobError: a stable code, the request id and a cause built from closed lists.
import { StorageError } from "@scaliahr/storage";
import { log } from "./log.js";
import { PasswordResetError } from "./password-reset.js";

export type JobErrorCode =
  | "smtp.error"
  | "db.error"
  | "storage.error"
  | "data.invalid"
  | "password_reset.error"
  | "export.failed"
  | "sweep.failed"
  | "job.error";

/** The original error without its text: values from closed lists or fixed shapes, and where it was thrown. */
export interface SafeCause {
  /** The error's class, or "Error" when its name does not look like one. */
  name: string;
  /** nodemailer's, Node's, PostgreSQL's or storage's code; absent when it is none of those. */
  code?: string;
  /** The system's code that nodemailer replaced with its own (ECONNREFUSED under ESOCKET). */
  originalCode?: string;
  /** The mail server's reply code, and its enhanced status (RFC 3463): never the reply's text. */
  responseCode?: number;
  enhancedStatus?: string;
  /** The SMTP step that failed, without its argument. */
  command?: string;
  /** The paths a zod error names, never the values. */
  fields?: string[];
  /** The system call that failed (Node), or the database's object and routine (PostgreSQL): names, never values. */
  syscall?: string;
  table?: string;
  constraint?: string;
  routine?: string;
  /** Up to five positions (file and line) in this repository's code or node_modules. */
  at?: string[];
}

const CLASS_NAME = /^(?:[A-Z][A-Za-z]{0,40})?Error$|^error$/;
const SYSTEM_CODE = /^(?:E[A-Z]{2,20}|E2BIG|ERR_[A-Z_]{2,60})$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const STORAGE_CODES: readonly unknown[] = ["invalid_key", "invalid_type", "invalid_config", "request_failed", "too_large"];
const SMTP_COMMANDS: readonly unknown[] = ["CONN", "API", "EHLO", "HELO", "LHLO", "STARTTLS", "MAIL FROM", "RCPT TO", "DATA", "RSET"];
const SYSCALLS: readonly unknown[] = ["connect", "getaddrinfo", "read", "write", "open", "mkdir", "rename", "unlink"];
const POSITION = /\/((?:apps|packages|node_modules\/(?:@[\w-]+\/)?[\w.-]+)\/[\w./+-]+:\d+):\d+\)?$/;
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/i;
const FIELD = /^[\w.]{1,80}$/;

function isSqlState(code: string): boolean {
  return SQLSTATE.test(code) && !SYSTEM_CODE.test(code);
}

function safeCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return SYSTEM_CODE.test(value) || SQLSTATE.test(value) || STORAGE_CODES.includes(value) ? value : undefined;
}

/**
 * The stack starts with the message, and a mail server's reply of several lines can pose as positions there: only
 * what follows the whole message counts, and nothing does unless all of it is positions.
 */
function positions({ message, stack }: Error): string[] {
  if (typeof stack !== "string" || !message) return [];
  const start = stack.indexOf(message);
  if (start < 0) return [];
  const [rest, ...lines] = stack.slice(start + message.length).split("\n");
  if (rest !== "" || !lines.every((line) => line.startsWith("    at "))) return [];
  return lines.flatMap((line) => POSITION.exec(line)?.[1] ?? []).slice(0, 5);
}

export function safeCause(error: unknown): SafeCause {
  if (!(error instanceof Error)) return { name: "NonError" };
  const raw = error as Error & Record<string, unknown>;
  const code = safeCode(raw.code);
  const originalCode = safeCode(raw.originalCode);
  const enhancedStatus = typeof raw.response === "string" ? /^\d{3}[ -](\d\.\d{1,3}\.\d{1,3})\b/.exec(raw.response)?.[1] : undefined;
  const fields =
    raw.name === "ZodError" && Array.isArray(raw.issues)
      ? raw.issues.map((issue: { path?: unknown[] }) => (issue.path ?? []).join(".")).filter((field) => FIELD.test(field))
      : [];
  const at = positions(error);
  const named = (key: "table" | "constraint" | "routine") => {
    const value = raw[key];
    return code && isSqlState(code) && typeof value === "string" && IDENTIFIER.test(value) ? { [key]: value } : {};
  };
  return {
    name: CLASS_NAME.test(error.name) ? error.name : "Error",
    ...(code && { code }),
    ...(originalCode && { originalCode }),
    ...(typeof raw.responseCode === "number" && raw.responseCode >= 200 && raw.responseCode <= 599 && { responseCode: raw.responseCode }),
    ...(enhancedStatus && { enhancedStatus }),
    ...(SMTP_COMMANDS.includes(raw.command) && { command: raw.command as string }),
    ...(fields.length > 0 && { fields }),
    ...(SYSCALLS.includes(raw.syscall) && { syscall: raw.syscall as string }),
    ...named("table"),
    ...named("constraint"),
    ...named("routine"),
    ...(at.length > 0 && { at }),
  };
}

export class JobError extends Error {
  readonly requestId?: string;
  override readonly cause?: SafeCause;

  /** `message` is written here, with ids at most: it reaches the database as it is. The raw cause is not kept. */
  constructor(
    readonly code: JobErrorCode,
    options: { message?: string; cause?: SafeCause; requestId?: string } = {},
  ) {
    const { message, cause, requestId } = options;
    super(message ?? (cause ? `${code} (${[cause.name, cause.code].filter(Boolean).join(" ")})` : code));
    this.name = "JobError";
    if (cause) this.cause = cause;
    if (requestId) this.requestId = requestId;
  }
}

/** Any error as a JobError with the request id. Only the messages this app writes without personal data are kept. */
export function toJobError(error: unknown, requestId: string): JobError {
  if (error instanceof JobError) return new JobError(error.code, { message: error.message, cause: error.cause, requestId });
  const cause = safeCause(error);
  if (error instanceof PasswordResetError) return new JobError("password_reset.error", { message: error.message, cause, requestId });
  if (error instanceof StorageError) return new JobError("storage.error", { message: error.message, cause, requestId });
  if (cause.name === "ZodError") return new JobError("data.invalid", { cause, requestId });
  if (cause.code && isSqlState(cause.code)) return new JobError("db.error", { cause, requestId });
  return new JobError("job.error", { cause, requestId });
}

/** Logs a failed attempt and returns what the handler throws, so pg-boss retries it as before and stores only this. */
export function failedJob(error: unknown, job: { queue: string; jobId: string; tenantId?: string; requestId?: string }): JobError {
  const requestId = job.requestId ?? job.jobId;
  const safe = toJobError(error, requestId);
  log("error", "job.failed", { ...job, requestId, code: safe.code, message: safe.message, error: safe.cause });
  return safe;
}
