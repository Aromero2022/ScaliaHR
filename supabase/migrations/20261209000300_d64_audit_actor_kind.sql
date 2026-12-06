-- D64, Phase 11 PR 3a: the platform as an actor of the tenant's audit log.
--
-- LICENSE_CHANGED is written by the platform (scripts/platform-license.mjs,
-- createTenant), which is no user of the tenant. audit_logs.actor_kind says
-- who acted: 'user' with the user's id, or 'platform' with none (the CHECK
-- holds the pair). Only the platform writes a 'platform' row: the guard below
-- refuses it from any other role, and platform_write_audit_log(), the
-- platform's writer, is executable by its owner alone.

ALTER TABLE public.audit_logs
  ADD COLUMN actor_kind text NOT NULL DEFAULT 'user';

ALTER TABLE public.audit_logs
  ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.audit_logs
  ADD CONSTRAINT audit_logs_actor_kind CHECK (
    actor_kind IN ('user', 'platform')
    AND ((actor_kind = 'user') = (user_id IS NOT NULL))
  );

COMMENT ON COLUMN public.audit_logs.actor_kind IS
  'D64: user (user_id is the actor) or platform (no user_id; written only by the platform).';

-- authenticated reads audit rows with its table-level SELECT; prisma_app has
-- column grants (D47), so it is given the new column. Both through their
-- policies.
GRANT SELECT (actor_kind) ON public.audit_logs TO prisma_app;

CREATE FUNCTION public.audit_logs_actor_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.actor_kind = 'platform' AND NOT public.rbp_writer_is_platform() THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'audit.platform_actor_only';
  END IF;
  RETURN NEW;
END;
$$;

-- Not SECURITY DEFINER: it reads the writer's session (rbp_writer_is_platform).
-- The roles that write audit rows execute it; called directly it only reads
-- the session and writes nothing.
REVOKE ALL ON FUNCTION public.audit_logs_actor_guard() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
GRANT EXECUTE ON FUNCTION public.audit_logs_actor_guard() TO authenticated, service_role, prisma_app;

CREATE TRIGGER audit_logs_actor_guard
  BEFORE INSERT OR UPDATE ON public.audit_logs
  FOR EACH ROW EXECUTE FUNCTION public.audit_logs_actor_guard();

-- The platform's writer: a row of the tenant's audit log with the platform as
-- its actor. Its owner alone executes it (the platform connects as postgres,
-- D30); it re-checks the writer in case EXECUTE is ever granted.
CREATE FUNCTION public.platform_write_audit_log(
  p_tenant_id uuid,
  p_action    text,
  p_entity    text  DEFAULT NULL,
  p_entity_id text  DEFAULT NULL,
  p_diff      jsonb DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF NOT public.rbp_writer_is_platform() THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'audit.platform_actor_only';
  END IF;
  IF p_tenant_id IS NULL OR p_action IS NULL OR p_action !~ '^[A-Z][A-Z0-9_]{1,62}$' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'audit.platform_invalid_entry';
  END IF;

  INSERT INTO public.audit_logs (tenant_id, user_id, actor_kind, action, entity, entity_id, diff)
  VALUES (p_tenant_id, NULL, 'platform', p_action, p_entity, p_entity_id, p_diff)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.platform_write_audit_log(uuid, text, text, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, prisma_app;
