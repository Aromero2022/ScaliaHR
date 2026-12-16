import type { PgBoss } from "pg-boss";
import { z } from "zod";
import { errorFields, log } from "./log.js";
import { QUEUES } from "./queues.js";
import type { ResetLinkJob } from "./reset-link.js";

/**
 * D59: the outbox relay. pg-boss scheduling stays off (D17), so a timer in
 * the worker claims pending notification_outbox rows (FOR UPDATE SKIP LOCKED,
 * with a 15-minute lease) and hands each to notification.deliver with the
 * row's id as the job's id: pg-boss inserts jobs with ON CONFLICT DO NOTHING,
 * so a row handed twice is still one job (send returns null). A failed send
 * does not stop the batch. Ticks never overlap.
 *
 * D68 (PR 6e-2): the same timer relays HR's reset link requests
 * (account_reset_links, a 2-minute lease) to account.reset_link, in a pass of
 * their own: a failure of one pass does not stop the other.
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
const ClaimedLinks = z.array(z.object({ id: z.guid(), tenant_id: z.guid(), user_id: z.guid() }).strict());

export function startOutboxRelay(boss: PgBoss, { intervalMs = 5_000, batchSize = 50 }: RelayOptions = {}): Relay {
  let running: Promise<number> | null = null;
  let stopped = false;

  const outboxPass = async (): Promise<number> => {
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

  // Claiming also closes requests that outlived the link (reset_link_claim).
  const resetLinkPass = async (): Promise<number> => {
    const { rows } = await boss.getDb().executeSql("SELECT id, tenant_id, user_id FROM public.reset_link_claim($1)", [batchSize]);
    let sent = 0;
    let existing = 0;
    let failed = 0;
    for (const { id, tenant_id: tenantId, user_id: userId } of ClaimedLinks.parse(rows)) {
      // A request left unsent here keeps its lease and is claimed again after it.
      if (stopped) break;
      try {
        const job = { linkId: id, tenantId, userId } satisfies ResetLinkJob;
        const jobId = await boss.send(QUEUES.resetLink, job, { id });
        if (jobId === null) existing += 1;
        else sent += 1;
      } catch (error) {
        failed += 1;
        log("error", "reset_link.relay_send_failed", { linkId: id, error: errorFields(error) });
      }
    }
    if (sent + existing + failed > 0) log("info", "reset_link.relayed", { count: sent, existing, failed });
    return sent;
  };

  const pass = async (): Promise<number> => {
    const [outbox, links] = await Promise.allSettled([outboxPass(), resetLinkPass()]);
    if (links.status === "rejected") log("error", "reset_link.relay_failed", { error: errorFields(links.reason) });
    if (outbox.status === "rejected") throw outbox.reason;
    return outbox.value + (links.status === "fulfilled" ? links.value : 0);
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
