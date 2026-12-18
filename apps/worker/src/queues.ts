import { EMAIL_QUEUE } from "@scaliahr/email/contract";

// Queue names only. Queues and their retry/dead-letter options are declared in
// supabase/migrations (D17, D20, D23, D59); the worker never creates or alters them.
export const QUEUES = {
  ping: "system.ping",
  deadLetter: "system.dead_letter",
  email: EMAIL_QUEUE,
  tenantExport: "backup.tenant_export",
  // D59: one job per notification_outbox row, its id as the job's id.
  notification: "notification.deliver",
  // D68 (PR 6e-2): one job per account_reset_links request, its id as the job's id.
  resetLink: "account.reset_link",
  // D75 (PR 7a): purges soft-deleted files after 30 days and orphans after 24 h; «exclusive», one at a time.
  storageSweep: "storage.sweep",
} as const;
