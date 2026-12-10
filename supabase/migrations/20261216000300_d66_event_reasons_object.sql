-- D66 (Phase 11 PR 5c, decisions 8, 9 and 10 of section (c)): the
-- foundation object «Motivo del evento» (event_reason), on 5b's contract.
--
-- A reason has an immutable code, a name per locale (event_reason_labels,
-- es-MX required and mirrored in name), the event it belongs to (a value of
-- the system picklist ec_event, 20261216000200), a status and a validity
-- window. An active reason names its event (event_reasons_event_required); an
-- inactive one may have none: the legacy and tenant reasons come over that
-- way (20261216000500), and the tenant gives them an event before turning
-- them on.
--
-- The code keeps the rule a picklist value's code had (1 to 128 characters,
-- not blank, no control characters), not 5b's 1 to 64, because the codes the
-- EC records already store came from the event_reason picklist and none of
-- them changes.
--
-- As every foundation object: ENABLE + FORCE RLS on both tables; every member
-- of the tenant reads them; writes by column, only for prisma_app, with the
-- object's key ec.manage_event_reasons (edit) and AAL2; no DELETE for anyone
-- (soft delete is the status). workflow_code is not here: it arrives with the
-- workflows of reasons (5f, decision 11).

-- ─── 1. The registry ─────────────────────────────────────────────────────────

INSERT INTO public.mdf_objects
  (code, kind, table_name, labels_table, code_column, name_column, module, rbp_key, rbp_action,
   effective_dating, transportable, label_key, sort_order)
VALUES
  ('event_reason', 'foundation', 'event_reasons', 'event_reason_labels', 'code', 'name', 'ec',
   'ec.manage_event_reasons', 'edit', 'window', true, 'event_reason', 50);

INSERT INTO public.mdf_fields
  (object_code, field_code, column_name, data_type, base_required, updatable, sensitive,
   picklist_code, ref_object_code, min_length, max_length, text_format, sort_order)
VALUES
  ('event_reason', 'event', 'event', 'picklist', false, true, false, 'ec_event', NULL, NULL, NULL, NULL, 10);

-- ─── 2. The tables ───────────────────────────────────────────────────────────

CREATE TABLE public.event_reasons (
  id              uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id       uuid        NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  code            text        NOT NULL,
  name            text        NOT NULL,
  event           text,
  status          text        NOT NULL DEFAULT 'active',
  effective_start date        NOT NULL DEFAULT current_date,
  effective_end   date,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      uuid,
  CONSTRAINT event_reasons_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT event_reasons_tenant_code_key UNIQUE (tenant_id, code),
  CONSTRAINT event_reasons_updated_by_fkey FOREIGN KEY (tenant_id, updated_by)
    REFERENCES public.users(tenant_id, id),
  CONSTRAINT event_reasons_status_check CHECK (status IN ('active', 'inactive')),
  CONSTRAINT event_reasons_validity_check CHECK (effective_end IS NULL OR effective_end >= effective_start),
  CONSTRAINT event_reasons_code_check CHECK (
    char_length(code) BETWEEN 1 AND 128 AND btrim(code) <> '' AND code !~ '[[:cntrl:]]'),
  CONSTRAINT event_reasons_name_check CHECK (
    char_length(name) BETWEEN 1 AND 200 AND btrim(name) <> '' AND name !~ '[[:cntrl:]]'),
  CONSTRAINT event_reasons_event_check CHECK (
    char_length(event) BETWEEN 1 AND 128 AND event !~ '[[:cntrl:]]'),
  CONSTRAINT event_reasons_event_required CHECK (status = 'inactive' OR event IS NOT NULL)
);

CREATE INDEX idx_event_reasons_updated_by ON public.event_reasons (tenant_id, updated_by);

COMMENT ON TABLE public.event_reasons IS
  'D66 (PR 5c): the reasons of the EC events per tenant (object event_reason); the EC records store the code.';

CREATE TABLE public.event_reason_labels (
  tenant_id  uuid        NOT NULL,
  record_id  uuid        NOT NULL,
  locale     text        NOT NULL,
  label      text        NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  PRIMARY KEY (tenant_id, record_id, locale),
  CONSTRAINT event_reason_labels_record_fkey FOREIGN KEY (tenant_id, record_id)
    REFERENCES public.event_reasons(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT event_reason_labels_updated_by_fkey FOREIGN KEY (tenant_id, updated_by)
    REFERENCES public.users(tenant_id, id),
  CONSTRAINT event_reason_labels_locale_check CHECK (locale IN ('es-MX', 'en-US')),
  CONSTRAINT event_reason_labels_label_check CHECK (
    char_length(label) BETWEEN 1 AND 200 AND btrim(label) <> '' AND label !~ '[[:cntrl:]]')
);

CREATE INDEX idx_event_reason_labels_updated_by ON public.event_reason_labels (tenant_id, updated_by);

COMMENT ON TABLE public.event_reason_labels IS
  'D66: the name of an event_reasons record per locale; es-MX is required and mirrored in event_reasons.name.';

-- ─── 3. The contract's triggers (20261215000200, 20261215000300) ────────────

CREATE TRIGGER event_reasons_mdf_guard BEFORE INSERT OR UPDATE ON public.event_reasons
  FOR EACH ROW EXECUTE FUNCTION public.mdf_foundation_guard();
CREATE TRIGGER event_reasons_mdf_name AFTER INSERT OR UPDATE OF name ON public.event_reasons
  FOR EACH ROW EXECUTE FUNCTION public.mdf_name_to_label();
CREATE TRIGGER event_reason_labels_mdf_guard BEFORE INSERT OR UPDATE ON public.event_reason_labels
  FOR EACH ROW EXECUTE FUNCTION public.mdf_labels_guard();
CREATE TRIGGER event_reason_labels_mdf_name AFTER INSERT OR UPDATE OF label ON public.event_reason_labels
  FOR EACH ROW EXECUTE FUNCTION public.mdf_label_to_name();
CREATE TRIGGER event_reasons_mdf_in_use BEFORE UPDATE OF status ON public.event_reasons
  FOR EACH ROW EXECUTE FUNCTION public.mdf_records_in_use_guard();

-- ─── 4. RLS and privileges ───────────────────────────────────────────────────

ALTER TABLE public.event_reasons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_reasons FORCE ROW LEVEL SECURITY;
ALTER TABLE public.event_reason_labels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_reason_labels FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.event_reasons FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON public.event_reason_labels FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT SELECT ON public.event_reasons TO authenticated, prisma_app, service_role;
GRANT SELECT ON public.event_reason_labels TO authenticated, prisma_app, service_role;

-- The columns prisma_app writes. Never UPDATE on id, tenant_id, code, name
-- (the es-MX label's mirror), created_at, updated_at or updated_by.
GRANT INSERT (tenant_id, code, name, event, status, effective_start, effective_end)
  ON public.event_reasons TO prisma_app;
GRANT UPDATE (event, status, effective_start, effective_end)
  ON public.event_reasons TO prisma_app;
GRANT INSERT (tenant_id, record_id, locale, label) ON public.event_reason_labels TO prisma_app;
GRANT UPDATE (label) ON public.event_reason_labels TO prisma_app;

-- The key is the registry's (rbp_key, rbp_action), not repeated here.
DO $$
DECLARE
  o public.mdf_objects;
  t text;
BEGIN
  SELECT * INTO o FROM public.mdf_objects WHERE code = 'event_reason';
  FOREACH t IN ARRAY ARRAY[o.table_name, o.labels_table] LOOP
    EXECUTE format('CREATE POLICY %1$s_select ON public.%1$I FOR SELECT TO authenticated, prisma_app
                    USING (tenant_id = (SELECT public.requesting_tenant_id()))', t);
    EXECUTE format('CREATE POLICY %1$s_rbp_insert ON public.%1$I FOR INSERT TO prisma_app
                    WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
                                AND (SELECT public.rbp_has_permission(%2$L, %3$L))
                                AND (SELECT public.requesting_aal2()))', t, o.rbp_key, o.rbp_action);
    EXECUTE format('CREATE POLICY %1$s_rbp_update ON public.%1$I FOR UPDATE TO prisma_app
                    USING (tenant_id = (SELECT public.requesting_tenant_id())
                           AND (SELECT public.rbp_has_permission(%2$L, %3$L))
                           AND (SELECT public.requesting_aal2()))
                    WITH CHECK (tenant_id = (SELECT public.requesting_tenant_id())
                                AND (SELECT public.rbp_has_permission(%2$L, %3$L))
                                AND (SELECT public.requesting_aal2()))', t, o.rbp_key, o.rbp_action);
    EXECUTE format('CREATE POLICY no_hard_delete_authenticated ON public.%I
                    AS RESTRICTIVE FOR DELETE TO authenticated, prisma_app, service_role USING (false)', t);
  END LOOP;
END $$;
