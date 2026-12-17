// D68 (Phase 11, PR 6a): the demo tenant's time zone in the e2e. The web
// formats an instant with formatInstant() (lib/format/dates.ts), e.g. «16 ene
// 2026, 12:30 a.m.»; the runner's ICU may spell the month or the spaces unlike
// the web's, so instantIn() pins the day, the year, the hour, the minute and
// a.m. or p.m., and lets the month and the spaces be.
//
// The web runs as 2 processes (D36), each with the tenant's zone cached for
// 50 s (TENANT_TIME_ZONE_REVALIDATE_SECONDS): the old zone lasts up to 50 s,
// and at most 60 s (D68 decision 4). A request on its own connection may
// reach either. On the stacks CI's e2e jobs (D72) start
// (SCALIA_TEST_WEB_PROCESS_HEADER=1), each response says which one answered
// (lib/log/process-header.ts).
import { expect, type APIRequestContext } from "@playwright/test";
import { withDb } from "./local-stack";

export const DEMO_TENANT = "a0000000-0000-0000-0000-000000000001";
/** The demo tenant's zone (seed.sql); scripts/e2e-accounts.mjs puts it back after the run. */
export const DEMO_TIME_ZONE = "America/Mexico_City";
const PROCESS_HEADER = "x-scalia-web-process";

/** An instant as formatInstant() shows it in `timeZone`. */
export function instantIn(at: Date, timeZone: string): RegExp {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes): string => {
    const value = parts.find((p) => p.type === type)?.value;
    if (value === undefined) throw new Error(`no ${type} in ${at.toISOString()} at ${timeZone}`);
    return value;
  };
  const hour = Number(part("hour"));
  return new RegExp(`(?<!\\d)${part("day")}\\s\\S+\\s${part("year")},?\\s${hour % 12 || 12}:${part("minute")}\\s?${hour < 12 ? "a" : "p"}\\.\\s?m\\.`);
}

/** The newest audit entry of the demo tenant: /admin-center/audit-log shows it first, in the tenant's zone. */
export async function newestAuditInstant(action?: string): Promise<Date> {
  const { rows } = await withDb((db) =>
    db.query<{ created_at: Date }>(
      `SELECT created_at FROM public.audit_logs WHERE tenant_id = $1 AND ($2::text IS NULL OR action = $2) ORDER BY created_at DESC LIMIT 1`,
      [DEMO_TENANT, action ?? null],
    ),
  );
  const at = rows[0]?.created_at;
  if (!at) throw new Error(`the demo tenant has no audit entry${action ? ` ${action}` : ""}`);
  return at;
}

/** The zone stored for the demo tenant (platform.timezone). */
export async function storedTimeZone(): Promise<string> {
  const { rows } = await withDb((db) =>
    db.query<{ zone: string }>(`SELECT value_json #>> '{}' AS zone FROM public.system_configurations WHERE tenant_id = $1 AND key = 'platform.timezone'`, [
      DEMO_TENANT,
    ]),
  );
  const zone = rows[0]?.zone;
  if (!zone) throw new Error("the demo tenant has no platform.timezone row");
  return zone;
}

/**
 * The zone written in the database, as the platform would: the guard of D68
 * checks it, and no web process revalidates its cached zone.
 */
export async function writeTimeZone(zone: string): Promise<void> {
  const { rowCount } = await withDb((db) =>
    db.query(`UPDATE public.system_configurations SET value_json = to_jsonb($2::text) WHERE tenant_id = $1 AND key = 'platform.timezone'`, [DEMO_TENANT, zone]),
  );
  if (rowCount !== 1) throw new Error(`writeTimeZone(${zone}) changed ${rowCount ?? 0} rows, not 1`);
}

/**
 * Requests `path` until each of the 2 web processes has answered with a body
 * that `shows`; fails after `timeoutMs`. Returns, for each process, how many
 * milliseconds after `since` its first such answer came.
 */
export async function untilBothShow(
  request: APIRequestContext,
  path: string,
  shows: RegExp,
  { since, timeoutMs }: { since: number; timeoutMs: number },
): Promise<Map<string, number>> {
  const seen = new Set<string>();
  const shown = new Map<string, number>();
  while (shown.size < 2) {
    expect(
      Date.now() - since,
      `${path}: ${shown.size} of 2 processes showed ${shows} in ${timeoutMs} ms (answered: ${[...seen].join(", ") || "none"})`,
    ).toBeLessThan(timeoutMs);
    const response = await request.get(path, { maxRedirects: 0, headers: { connection: "close" } });
    const pid = response.headers()[PROCESS_HEADER];
    expect(pid, `the web did not say which process answered: start the stack with SCALIA_TEST_WEB_PROCESS_HEADER=1`).toMatch(/^[1-9][0-9]*$/);
    expect(response.status(), `${path} from process ${pid}`).toBe(200);
    const answered = pid ?? "";
    seen.add(answered);
    if (!shown.has(answered) && shows.test(await response.text())) shown.set(answered, Date.now() - since);
    if (shown.size < 2) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return shown;
}
