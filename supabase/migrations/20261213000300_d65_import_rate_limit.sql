-- D65 (Phase 11, PR 4c, decision 8): the Picklist Center's CSV import spends
-- tokens of its own bucket, «import» (lib/rate-limit.ts: per signed-in user,
-- fail closed), so an import does not use up the person's ordinary writes and
-- a burst of imports is stopped sooner than writes are. Like «write» and
-- «api», a tenant can change its limit from Admin Center, within the same
-- bounds; rate_limits itself has no CHECK on the action.
ALTER TABLE public.tenant_rate_limits DROP CONSTRAINT tenant_rate_limits_action_check;
ALTER TABLE public.tenant_rate_limits
  ADD CONSTRAINT tenant_rate_limits_action_check CHECK (action IN ('write', 'api', 'import'));
