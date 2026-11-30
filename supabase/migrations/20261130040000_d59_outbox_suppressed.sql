-- D59 (Phase 10, PR 4): a notice that is not sent on purpose closes as
-- 'suppressed', with its reason in error_code: the recipient turned it off
-- (preference.off) or the request it announces already closed
-- (request.closed). It is neither sent nor failed.
--
-- A value added to an enum cannot be used in the transaction that adds it, so
-- this migration only adds the value; 20261130050000 uses it.
ALTER TYPE public.notification_outbox_status ADD VALUE IF NOT EXISTS 'suppressed';
