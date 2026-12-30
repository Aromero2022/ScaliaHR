// Worker logs as JSON lines (D27), like the web app's, with the job id and the
// tenant id when the job has one. Payloads are never logged; error messages go
// through the list of masks shared with the web app, @scaliahr/email/log-masks
// (D53), so an SMTP rejection that quotes the recipient is logged without it.
// log() writes its other fields as given: besides errorFields(), pass ids and
// outcomes, not free text. A failed email.send, tenant export or storage
// sweep logs through failedJob() (job-error.ts): a code, a safe cause and only
// a message the app writes.
import { maskText } from "@scaliahr/email/log-masks";

type Level = "info" | "warn" | "error";

export function mask(text: string): string {
  return maskText(text);
}

export function errorFields(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    return { name: error.name, message: mask(error.message), ...(code !== undefined && { code }) };
  }
  return { message: mask(String(error)) };
}

export function log(level: Level, event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...fields });
  if (level === "info") console.log(line);
  else console.error(line);
}
