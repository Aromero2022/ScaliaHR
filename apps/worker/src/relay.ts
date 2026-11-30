import type { PgBoss } from "pg-boss";
import { errorFields, log } from "./log.js";
import { QUEUES } from "./queues.js";

/**
 * D59: the outbox relay. pg-boss scheduling stays off (D17), so a timer in
 * the worker claims pending notification_outbox rows (FOR UPDATE SKIP LOCKED,
 * with a lease) and hands each to notification.deliver with the row's id as
 * the job's id: pg-boss inserts jobs with ON CONFLICT DO NOTHING, so a row
 * handed twice is still one job. Ticks never overlap.
 */
export interface RelayOptions {
  intervalMs?: number;
  batchSize?: number;
}

export interface Relay {
  /** Runs one claim-and-send pass now; resolves with the number of rows handed over. */
  tick(): Promise<number>;
  stop(): void;
}

export function startOutboxRelay(boss: PgBoss, { intervalMs = 5_000, batchSize = 50 }: RelayOptions = {}): Relay {
  let running: Promise<number> | null = null;
  let stopped = false;

  const pass = async (): Promise<number> => {
    const { rows } = await boss.getDb().executeSql("SELECT id FROM public.notification_outbox_claim($1) AS id", [batchSize]);
    const ids = (rows as { id: string }[]).map((row) => row.id);
    for (const id of ids) {
      await boss.send(QUEUES.notification, { outboxId: id }, { id });
    }
    if (ids.length > 0) log("info", "outbox.relayed", { count: ids.length });
    return ids.length;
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
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
