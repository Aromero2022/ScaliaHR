-- D63, Phase 11 PR 2b: the target population «Un grupo» (group).
--
-- A new enum value cannot be used in the transaction that adds it, so it gets
-- this file of its own; role_grants.target_group_id, its CHECK and the
-- evaluation that reads it come in 20261208000200 and later.

ALTER TYPE public.target_population_type ADD VALUE IF NOT EXISTS 'group';
