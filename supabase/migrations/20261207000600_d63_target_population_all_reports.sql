-- D63, Phase 11 PR 2a: the target population «Todos los reportes».
--
-- SuccessFactors' «All Reports»: the whole line below the granted person, not
-- only the direct reports. A new enum value cannot be used in the transaction
-- that adds it, so this file only adds it; the functions and the index that
-- use it come in 20261207000700.
ALTER TYPE public.target_population_type ADD VALUE IF NOT EXISTS 'all_reports';
