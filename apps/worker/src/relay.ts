import type { PgBoss } from "pg-boss";
import { z } from "zod";
import { errorFields, log } from "./log.js";
import { QUEUES } from "./queues.js";

/**
 * D59: the outbox relay. pg-boss scheduling stays off (D17), so a timer in
 * the worker claims pending notification_outbox rows (FOR UPDATE SKIP LOCKED,
 * with a 15-minute lease) and hands each to notification.deliver with the
 * row's id as the job's id: pg-boss inserts jobs with ON CONFLICT DO NOTHING,
 * so a row handed twice is still one job (send returns null). A failed send
 * does not stop the batch. Ticks never overlap.
 */
export interface RelayOptions {
  intervalMs?: number;
  batchSize?: number;
}

export interface Relay {
  /** Runs one claim-and-send pass now; resolves with the number of new jobs. */
  tick(): Promise<number>;
  /** Stops the timer and waits for a pass in progress. */
  stop(): Promise<void>;
}

// D64 (PR 3c): job_id is the row's id until a frozen row is released; then a new one (notification_outbox_freeze).
const ClaimedRows = z.array(z.object({ id: z.guid(), expired: z.boolean(), job_id: z.guid() }));

export function startOutboxRelay(boss: PgBoss, { intervalMs = 5_000, batchSize = 50 }: RelayOptions = {}): Relay {
  let running: Promise<number> | null = null;
  let stopped = false;

  const pass = async (): Promise<number> => {
    const { rows } = await boss.getDb().executeSql("SELECT id, expired, job_id FROM public.notification_outbox_claim($1)", [batchSize]);
    const claimed = ClaimedRows.parse(rows);
    const expired = claimed.filter((row) => row.expired).length;
    if (expired > 0) log("warn", "outbox.expired", { count: expired });

    let sent = 0;
    let existing = 0;
    let failed = 0;
    for (const { id, job_id: jobIdOfRow } of claimed.filter((row) => !row.expired)) {
      // A row left unsent here keeps its lease and is claimed again after it.
      if (stopped) break;
      try {
        const jobId = await boss.send(QUEUES.notification, { outboxId: id }, { id: jobIdOfRow });
        if (jobId === null) existing += 1;
        else sent += 1;
      } catch (error) {
        failed += 1;
        log("error", "outbox.send_failed", { outboxId: id, error: errorFields(error) });
      }
    }
    // existing: the row's job is still in the queue (retrying, or done but not marked).
    if (sent + existing + failed > 0) log("info", "outbox.relayed", { count: sent, existing, failed });
    return sent;
  };

  const tick = (): Promise<number> => {
    if (stopped) return Promise.resolve(0);
    if (running) return running;
    running = pass()
      .catch((error: unknown) => {
        log("error", "outbox.relay_failed", { error: errorFields(error) });
        return 0;
      })
      .finally(() => {
        running = null;
      });
    return running;
  };

  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  boss.on("stopped", () => clearInterval(timer));
  return {
    tick,
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (running) await running;
    },
  };
}
