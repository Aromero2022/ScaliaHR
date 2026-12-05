-- D62 (Phase 11, PR 1): a person's favorite Admin Center tools, as «My
-- Favorites» in SuccessFactors' Admin Center.
--
-- One row per person and tool. The tools live in code (the registry in
-- apps/web/src/lib/admin-center/tools.ts), so tool_id has no foreign key: the
-- Server Action validates it against the registry with zod, and the CHECK
-- below keeps a write through the Data API to the registry ids' shape. The
-- hub shows only favorites that are in the registry and that the person may
-- use, so a removed tool or a revoked permission never shows.
--
-- Rows are never deleted: unmarking sets deleted_at, and marking again adds a
-- new row. The unique index is partial (deleted_at IS NULL): one active
-- favorite per person and tool, and the unmarked ones stay as history. Only
-- the person reads and writes their own rows; an administrator does not read
-- other people's.

CREATE TABLE public.admin_tool_favorites (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid        NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  user_id    uuid        NOT NULL,
  tool_id    text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT admin_tool_favorites_user_fkey FOREIGN KEY (tenant_id, user_id)
    REFERENCES public.users (tenant_id, id),
  CONSTRAINT admin_tool_favorites_tool_id_shape CHECK (tool_id ~ '^[a-z][a-z0-9-]{0,62}$')
);

CREATE UNIQUE INDEX admin_tool_favorites_active_key ON public.admin_tool_favorites (tenant_id, user_id, tool_id)
  WHERE deleted_at IS NULL;
-- The foreign keys' checks (a tenant's or a user's removal) carry no predicate, so they cannot use the partial
-- index: this one covers both keys, history rows included.
CREATE INDEX admin_tool_favorites_tenant_user_idx ON public.admin_tool_favorites (tenant_id, user_id);

CREATE TRIGGER admin_tool_favorites_updated_at BEFORE UPDATE ON public.admin_tool_favorites
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.admin_tool_favorites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_tool_favorites FORCE ROW LEVEL SECURITY;

CREATE POLICY admin_tool_favorites_select ON public.admin_tool_favorites
  FOR SELECT TO authenticated
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND user_id = (SELECT public.current_app_user_id())
  );
CREATE POLICY admin_tool_favorites_insert ON public.admin_tool_favorites
  FOR INSERT TO authenticated
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND user_id = (SELECT public.current_app_user_id())
  );
CREATE POLICY admin_tool_favorites_update ON public.admin_tool_favorites
  FOR UPDATE TO authenticated
  USING (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND user_id = (SELECT public.current_app_user_id())
  )
  WITH CHECK (
    tenant_id = (SELECT public.requesting_tenant_id())
    AND user_id = (SELECT public.current_app_user_id())
  );
-- No DELETE for anyone (D46): unmarking is deleted_at.
CREATE POLICY admin_tool_favorites_no_delete ON public.admin_tool_favorites
  AS RESTRICTIVE FOR DELETE TO PUBLIC
  USING (false);

-- Explicit, over the defaults: anon gets nothing; authenticated and prisma_app
-- (a member of authenticated, under the same policies) read every column,
-- insert the favorite's columns and change only deleted_at. The id and the
-- timestamps come from the database.
REVOKE ALL ON public.admin_tool_favorites FROM anon, authenticated, prisma_app;
GRANT SELECT (id, tenant_id, user_id, tool_id, created_at, updated_at, deleted_at)
  ON public.admin_tool_favorites TO authenticated, prisma_app;
GRANT INSERT (tenant_id, user_id, tool_id)
  ON public.admin_tool_favorites TO authenticated, prisma_app;
GRANT UPDATE (deleted_at) ON public.admin_tool_favorites TO authenticated, prisma_app;
