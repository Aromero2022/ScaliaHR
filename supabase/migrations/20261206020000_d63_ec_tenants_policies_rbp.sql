-- D63, Phase 11 PR 2c: the direct-write policies follow the same keys as
-- insert_effective_record (20261206010000), so the function and a direct
-- write through the Data API agree («Dual Admin Truth» closed for EC writes).
--
-- The three pairs of RESTRICTIVE policies asked is_tenant_admin() (an
-- is_admin_role grant, whatever its keys). Now each asks the table's key with
-- the subject in the caller's population, and refuses the writer's own row on
-- ec_compensation and ec_job_information unless they pass is_tenant_admin().
-- UPDATE gets the same WITH CHECK as its USING, so an update cannot move a row
-- to a subject outside the population; its USING reaches only current rows, so
-- a closed record cannot be edited or reopened directly. INSERT and UPDATE refuse a closed row
-- (end_date set): only insert_effective_record closes a record, and it inserts
-- the successor in the same call; a direct write cannot close one or invent a
-- closed one in the past. The PERMISSIVE tenant policies and the
-- SELECT policies of D47 are unchanged.
--
-- A writer scoped to direct reports writes only through the function: a
-- direct UPDATE cannot close the current job record, and without closing it
-- no new record fits (the EXCLUDE constraints forbid overlaps).
--
-- tenants_owner_update asked has_app_role('owner') (the JWT); now it asks
-- admin.manage_tenant (edit), seeded to Owner only. The column grants of
-- 20261027050000 (name, domain, module flags, updated_at) are unchanged.

ALTER POLICY "ec_job_info_admin_insert" ON public.ec_job_information
  WITH CHECK (
    end_date IS NULL
    AND user_id IN (SELECT public.rbp_visible_user_ids('ec.manage_employees', 'edit'))
    AND (user_id <> (SELECT public.current_app_user_id()) OR (SELECT public.is_tenant_admin()))
  );

ALTER POLICY "ec_job_info_admin_update" ON public.ec_job_information
  USING (
    end_date IS NULL
    AND user_id IN (SELECT public.rbp_visible_user_ids('ec.manage_employees', 'edit'))
    AND (user_id <> (SELECT public.current_app_user_id()) OR (SELECT public.is_tenant_admin()))
  )
  WITH CHECK (
    end_date IS NULL
    AND user_id IN (SELECT public.rbp_visible_user_ids('ec.manage_employees', 'edit'))
    AND (user_id <> (SELECT public.current_app_user_id()) OR (SELECT public.is_tenant_admin()))
  );

ALTER POLICY "ec_comp_admin_write" ON public.ec_compensation
  WITH CHECK (
    end_date IS NULL
    AND user_id IN (SELECT public.rbp_visible_user_ids('ec.manage_compensation', 'edit'))
    AND (user_id <> (SELECT public.current_app_user_id()) OR (SELECT public.is_tenant_admin()))
  );

ALTER POLICY "ec_comp_admin_update" ON public.ec_compensation
  USING (
    end_date IS NULL
    AND user_id IN (SELECT public.rbp_visible_user_ids('ec.manage_compensation', 'edit'))
    AND (user_id <> (SELECT public.current_app_user_id()) OR (SELECT public.is_tenant_admin()))
  )
  WITH CHECK (
    end_date IS NULL
    AND user_id IN (SELECT public.rbp_visible_user_ids('ec.manage_compensation', 'edit'))
    AND (user_id <> (SELECT public.current_app_user_id()) OR (SELECT public.is_tenant_admin()))
  );

-- Personal information: the key, and no self rule (it does not change what
-- anyone reaches), as in insert_effective_record.
ALTER POLICY "ec_personal_admin_write" ON public.ec_personal_information
  WITH CHECK (
    end_date IS NULL
    AND user_id IN (SELECT public.rbp_visible_user_ids('ec.manage_employees', 'edit'))
  );

ALTER POLICY "ec_personal_admin_update" ON public.ec_personal_information
  USING (
    end_date IS NULL
    AND user_id IN (SELECT public.rbp_visible_user_ids('ec.manage_employees', 'edit'))
  )
  WITH CHECK (
    end_date IS NULL
    AND user_id IN (SELECT public.rbp_visible_user_ids('ec.manage_employees', 'edit'))
  );

ALTER POLICY "tenants_owner_update" ON public.tenants
  USING (
    id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_tenant', 'edit'))
  )
  WITH CHECK (
    id = (SELECT public.requesting_tenant_id())
    AND (SELECT public.rbp_has_permission('admin.manage_tenant', 'edit'))
  );
