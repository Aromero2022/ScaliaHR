-- D66 (Phase 11, PR 5f): the administrator's reassignment of a stalled step is
-- an action of the request's history. A value added to an enum cannot be used
-- in the transaction that adds it, so it has a migration of its own;
-- 20261219000500 uses it.
ALTER TYPE public.workflow_action_type ADD VALUE 'reassign';
