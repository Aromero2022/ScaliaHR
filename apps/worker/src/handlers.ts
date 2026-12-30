import { createSmtpTransport, EmailJobSchema } from "@scaliahr/email";
import { createObjectStore } from "@scaliahr/storage";
import type { PgBoss } from "pg-boss";
import type { WorkerConfig } from "./config.js";
import { exportTenant, TenantExportJob } from "./backup.js";
import { brandingFromDb, deliverEmail } from "./email.js";
import { failedJob } from "./job-error.js";
import { log } from "./log.js";
import { handleNotificationJob, localPushAdapter, type PushAdapter } from "./notifications.js";
import { QUEUES } from "./queues.js";
import { deliverResetLink, ResetLinkJobSchema } from "./reset-link.js";
import { sweepStorage } from "./storage-sweep.js";

export async function registerHandlers(boss: PgBoss, config: WorkerConfig, push: PushAdapter = localPushAdapter): Promise<void> {
  await boss.work(QUEUES.ping, async (jobs) => {
    for (const job of jobs) {
      log("info", "job.completed", { queue: QUEUES.ping, jobId: job.id });
    }
  });

  const transport = createSmtpTransport(config.email.smtp);
  boss.on("stopped", () => void transport.close());
  // PR 7e-2b (D18): the emails' logo is read once, without retries: a storage that does not answer delays no email.
  const logoFiles = createObjectStore(config.storage, { retries: 0 });
  const deps = {
    branding: brandingFromDb(boss, logoFiles),
    transport,
    from: config.email.from,
    appBaseUrl: config.email.appBaseUrl,
  };
  // D68 (PR 6d-2): only the email.send handler and HR's reset link (PR 6e-2, below) get what a password reset needs.
  const db = boss.getDb();
  const emailDeps = { ...deps, passwordReset: { sql: (sql: string, params: unknown[]) => db.executeSql(sql, params), auth: config.auth } };
  // The metadata carries the attempt: a password reset's retry waits for the account's 60 s instead of dropping (D68).
  await boss.work(QUEUES.email, { includeMetadata: true }, async (jobs) => {
    for (const job of jobs) {
      // Log the outcome only: the payload carries addresses and links.
      const parsed = EmailJobSchema.safeParse(job.data).data;
      const tenantId = parsed?.tenantId;
      try {
        const outcome = await deliverEmail(job.data, emailDeps, job.retryCount);
        log("info", "job.completed", { queue: QUEUES.email, jobId: job.id, tenantId, outcome });
      } catch (error) {
        // Never the error itself: a mail server's reply quotes the address, and pg-boss stores what is thrown.
        const requestId = parsed?.template === "password_reset_request" ? parsed.requestId : job.id;
        throw failedJob(error, { queue: QUEUES.email, jobId: job.id, tenantId, requestId });
      }
    }
  });

  // D68 (PR 6e-2): HR's reset link. The metadata carries the attempt and the limit: the last attempt closes the request.
  const resetLinkDeps = { ...deps, ...emailDeps.passwordReset };
  await boss.work(QUEUES.resetLink, { includeMetadata: true }, async (jobs) => {
    for (const job of jobs) {
      const parsed = ResetLinkJobSchema.safeParse(job.data);
      if (!parsed.success) {
        // Only the relay writes this queue: a malformed job is a bug. It fails on every attempt and then stays in the
        // dead letter queue; its request closes as failed when it outlives the link.
        log("error", "job.failed", { queue: QUEUES.resetLink, jobId: job.id, reason: "invalid_job" });
        throw new Error("invalid account.reset_link job");
      }
      const outcome = await deliverResetLink(parsed.data, resetLinkDeps, { retryCount: job.retryCount, retryLimit: job.retryLimit });
      log("info", "job.completed", { queue: QUEUES.resetLink, jobId: job.id, tenantId: parsed.data.tenantId, outcome });
    }
  });

  // D59: the outbox's notifications; the metadata carries the attempt, so the last one closes the row.
  const notificationDeps = { ...deps, db: boss.getDb(), push, linkSecret: config.email.linkSecret };
  await boss.work(QUEUES.notification, { includeMetadata: true }, async (jobs) => {
    for (const job of jobs) {
      await handleNotificationJob(job, notificationDeps, QUEUES.notification);
    }
  });

  // One job per call (default batch size), so the export becomes the job's output. It carries the tenant's files (D75).
  const store = createObjectStore(config.storage);
  await boss.work(QUEUES.tenantExport, async ([job]) => {
    const tenantId = TenantExportJob.safeParse(job.data).data?.tenantId;
    try {
      const { tenantId } = TenantExportJob.parse(job.data);
      const result = await exportTenant(boss.getDb(), store, tenantId, config.backupDir);
      log("info", "job.completed", { queue: QUEUES.tenantExport, jobId: job.id, tenantId, rows: result.rows, files: result.files });
      return result;
    } catch (error) {
      throw failedJob(error, { queue: QUEUES.tenantExport, jobId: job.id, tenantId });
    }
  });

  // D75 (PR 7a): one sweep at a time (the queue's «exclusive» policy, and the bucket's lock across processes).
  await boss.work(QUEUES.storageSweep, async ([job]) => {
    try {
      const result = await sweepStorage(config.databaseUrl, store);
      if (result.skipped) {
        // Another process (a restore, a full backup) holds the bucket's lock: nothing was swept this hour.
        log("warn", "storage.sweep_skipped", { queue: QUEUES.storageSweep, jobId: job.id, reason: "lock_held" });
      } else {
        log("info", "job.completed", { queue: QUEUES.storageSweep, jobId: job.id, ...result });
      }
      return result;
    } catch (error) {
      throw failedJob(error, { queue: QUEUES.storageSweep, jobId: job.id });
    }
  });
}
