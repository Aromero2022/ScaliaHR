import { redact } from "./redact";

// Structured logs (D27): one JSON object per line on stdout, with the request
// id and tenant id of the request when there is one. Runs on the Node and Edge
// runtimes (middleware), so it uses console only.

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogContext {
  requestId?: string;
  tenantId?: string;
}

/**
 * The web process that writes the line (D36): runtime/cluster.cjs sets WEB_PROCESS_ID
 * in each worker process before it loads Next. Read from the environment because the
 * middleware's Edge sandbox copies process.env but has no process.pid.
 */
function processId(): number | undefined {
  const id = Number(process.env.WEB_PROCESS_ID);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

export function log(level: LogLevel, event: string, fields: Record<string, unknown> = {}, ctx: LogContext = {}): void {
  const pid = processId();
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    event,
    ...(pid !== undefined && { pid }),
    ...(ctx.requestId && { requestId: ctx.requestId }),
    ...(ctx.tenantId && { tenantId: ctx.tenantId }),
    ...(redact(fields) as Record<string, unknown>),
  });
  if (level === "error" || level === "warn") console.error(line);
  else console.log(line);
}
