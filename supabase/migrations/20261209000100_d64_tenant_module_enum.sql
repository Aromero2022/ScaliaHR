-- D64, Phase 11 PR 3a: the tenant's modules, one value per `is_*_active`
-- column of `tenants` (D12). A new type, so its values are usable in the
-- migrations that follow.
CREATE TYPE public.tenant_module AS ENUM (
  'ec', 'pmgm', 'sdm', 'rcm', 'lms', 'onb', 'comp', 'wfa', 'wfp', 'tme', 'tih', 'pos_mgmt'
);

COMMENT ON TYPE public.tenant_module IS
  'D64: a licensable module; each value names the column is_<value>_active of tenants.';
