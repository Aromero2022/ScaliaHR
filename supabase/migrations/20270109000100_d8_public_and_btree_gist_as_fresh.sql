-- D8/D22: the schema public and the extension btree_gist end the same on a
-- database created from scratch and on dev.
--
-- Dev was rebuilt with the Step 2 that scripts/db-reset-sync.sh had before
-- 2026-12-13 (inferred: a local database taken through that step gives the
-- diff dev gave). That step created public owned by postgres, without USAGE for
-- PUBLIC and without its comment, and its DROP SCHEMA public CASCADE took with
-- it btree_gist (it lived in public then) and supabase_admin's default
-- privileges for public. The migrations created the extension again, in a public
-- without those defaults: its functions have a NULL ACL in dev, and explicit
-- grants to anon, authenticated and service_role on a database created from
-- scratch. The schema diff of the remote sync reports both differences.
--
-- Both halves are idempotent and are written for postgres, which is not a
-- superuser. What postgres cannot change raises, and nothing is skipped. The
-- file has no BEGIN or COMMIT: supabase db push applies it in one transaction,
-- so a failure in the second half undoes the first too
-- (scripts/test-drift-from-dev-state.sh, step 5).

-- 1. public as Supabase's image creates it (Step 2 of db-reset-sync.sh). The
--    USAGE of prisma_app, worker_app and supabase_auth_admin is left untouched.
ALTER SCHEMA public OWNER TO pg_database_owner;
COMMENT ON SCHEMA public IS 'standard public schema';
GRANT USAGE ON SCHEMA public TO PUBLIC;
-- postgres held its privileges as the owner: with another owner it needs the
-- entry of its own that a database created from scratch has.
GRANT USAGE ON SCHEMA public TO postgres;
REVOKE CREATE ON SCHEMA public FROM anon, authenticated, service_role;

DO $$
DECLARE
  v_owner   text;
  v_comment text;
  v_acl     aclitem[];
  v_wrong   text;
BEGIN
  SELECT n.nspowner::regrole::text, obj_description(n.oid, 'pg_namespace'), n.nspacl
    INTO v_owner, v_comment, v_acl
    FROM pg_namespace n WHERE n.nspname = 'public';

  IF v_owner IS DISTINCT FROM 'pg_database_owner' OR v_comment IS DISTINCT FROM 'standard public schema' THEN
    RAISE EXCEPTION 'D8: schema public is owned by % with comment %, expected pg_database_owner and ''standard public schema''',
      v_owner, coalesce(quote_literal(v_comment), 'NULL');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM aclexplode(v_acl) a WHERE a.grantee = 0 AND a.privilege_type = 'USAGE') THEN
    RAISE EXCEPTION 'D8: PUBLIC has no USAGE on schema public (%)', v_acl;
  END IF;

  SELECT string_agg(DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END, ', ')
    INTO v_wrong
    FROM aclexplode(v_acl) a
   WHERE a.privilege_type = 'CREATE' AND a.grantee <> 'pg_database_owner'::regrole;
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION 'D8: only its owner may create objects in schema public, and these also can: % (%)', v_wrong, v_acl;
  END IF;

  -- A role that does not exist counts as one without USAGE.
  SELECT string_agg(name, ', ')
    INTO v_wrong
    FROM unnest(ARRAY['postgres', 'anon', 'authenticated', 'service_role',
                      'prisma_app', 'worker_app', 'supabase_auth_admin']) AS name
   WHERE NOT EXISTS (SELECT 1 FROM aclexplode(v_acl) a
                      WHERE a.grantee = to_regrole(name) AND a.privilege_type = 'USAGE');
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION 'D8: these roles have no USAGE of their own on schema public: % (%)', v_wrong, v_acl;
  END IF;
END $$;

-- 2. btree_gist with the privileges a CREATE EXTENSION in schema extensions
--    gives: its owner (supabase_admin), postgres and PUBLIC. postgres does not
--    own its functions and cannot revoke what their owner granted, so the
--    extension is created again. PUBLIC keeps EXECUTE for the same reason (D22).
--
--    One DO block, so one transaction: an error (an overlap in the data, a lock
--    that does not arrive in 5 s, something else that depends on the extension)
--    leaves the extension and the three constraints as they were.
DO $$
DECLARE
  -- The only objects that may depend on the extension: schema.table.constraint.
  v_expected CONSTANT text[] := ARRAY[
    'public.ec_compensation.ec_compensation_user_id_daterange_excl',
    'public.ec_job_information.ec_job_information_user_id_daterange_excl',
    'public.ec_personal_information.ec_personal_information_user_id_daterange_excl'
  ];
  v_recreate boolean;
  v_other    text;
  v_saved    jsonb := '[]'::jsonb;
  v_now      text;
  c          record;
BEGIN
  SELECT EXISTS (
    SELECT 1
      FROM pg_extension e
     WHERE e.extname = 'btree_gist'
       AND (e.extnamespace <> 'extensions'::regnamespace
            OR EXISTS (
              SELECT 1
                FROM pg_depend d
                JOIN pg_proc p ON p.oid = d.objid
               WHERE d.classid = 'pg_proc'::regclass AND d.deptype = 'e'
                 AND d.refclassid = 'pg_extension'::regclass AND d.refobjid = e.oid
                 -- Not exactly PUBLIC, the owner and postgres. A NULL ACL explodes to
                 -- no row, so it is not those three either.
                 AND (SELECT count(DISTINCT a.grantee) FILTER (WHERE a.grantee IN (0, p.proowner, 'postgres'::regrole)) <> 3
                             OR count(*) FILTER (WHERE a.grantee NOT IN (0, p.proowner, 'postgres'::regrole)) > 0
                        FROM aclexplode(p.proacl) a
                       WHERE a.privilege_type = 'EXECUTE'))))
    INTO v_recreate;

  IF v_recreate THEN
    -- Everything that depends on an object of the extension without being part
    -- of it, or on the extension itself (another extension that requires it, an
    -- object marked DEPENDS ON EXTENSION, which a DROP takes without CASCADE).
    -- The operators and support functions of its own operator families are part
    -- of it; an index of one of the three constraints is expected.
    WITH member AS (
      SELECT d.classid, d.objid
        FROM pg_depend d
        JOIN pg_extension e ON e.oid = d.refobjid AND e.extname = 'btree_gist'
       WHERE d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e'
    )
    SELECT string_agg(DISTINCT pg_describe_object(d.classid, d.objid, d.objsubid), '; ')
      INTO v_other
      FROM pg_depend d
      JOIN (SELECT classid, objid FROM member
            UNION ALL
            SELECT 'pg_extension'::regclass, e.oid FROM pg_extension e WHERE e.extname = 'btree_gist') m
        ON m.classid = d.refclassid AND m.objid = d.refobjid
     WHERE NOT EXISTS (SELECT 1 FROM member x WHERE x.classid = d.classid AND x.objid = d.objid)
       AND NOT (d.classid = 'pg_amop'::regclass AND EXISTS (
                  SELECT 1 FROM pg_amop o JOIN member f ON f.classid = 'pg_opfamily'::regclass AND f.objid = o.amopfamily
                   WHERE o.oid = d.objid))
       AND NOT (d.classid = 'pg_amproc'::regclass AND EXISTS (
                  SELECT 1 FROM pg_amproc o JOIN member f ON f.classid = 'pg_opfamily'::regclass AND f.objid = o.amprocfamily
                   WHERE o.oid = d.objid))
       AND NOT (d.classid = 'pg_class'::regclass AND EXISTS (
                  SELECT 1
                    FROM pg_constraint con
                    JOIN pg_class r ON r.oid = con.conrelid
                    JOIN pg_namespace n ON n.oid = r.relnamespace
                   WHERE con.conindid = d.objid AND con.contype = 'x'
                     AND format('%s.%s.%s', n.nspname, r.relname, con.conname) = ANY (v_expected)));
    IF v_other IS NOT NULL THEN
      RAISE EXCEPTION 'D8: btree_gist is not recreated, because more than the three expected exclusion constraints depends on it: %', v_other
        USING HINT = 'Decide what happens to those objects in a migration of their own; nothing was changed.';
    END IF;

    -- No overlap can enter while the constraints are away: the tables stay
    -- locked until the block ends. A lock that does not arrive fails the
    -- migration (55P03) instead of holding the application.
    PERFORM set_config('lock_timeout', '5s', true);
    LOCK TABLE public.ec_compensation, public.ec_job_information, public.ec_personal_information
      IN ACCESS EXCLUSIVE MODE;

    FOR c IN
      SELECT n.nspname AS sch, r.relname AS tbl, con.conname AS name, pg_get_constraintdef(con.oid) AS def
        FROM pg_constraint con
        JOIN pg_class r ON r.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = r.relnamespace
       WHERE con.contype = 'x'
         AND format('%s.%s.%s', n.nspname, r.relname, con.conname) = ANY (v_expected)
       ORDER BY con.conname
    LOOP
      v_saved := v_saved || jsonb_build_object('sch', c.sch, 'tbl', c.tbl, 'name', c.name, 'def', c.def);
      EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT %I', c.sch, c.tbl, c.name);
    END LOOP;
    IF jsonb_array_length(v_saved) <> array_length(v_expected, 1) THEN
      RAISE EXCEPTION 'D8: btree_gist is not recreated, because % of the three expected exclusion constraints exist: %',
        jsonb_array_length(v_saved), v_saved;
    END IF;

    -- No CASCADE: a dependent the list above missed stops the DROP.
    DROP EXTENSION btree_gist;
    CREATE EXTENSION btree_gist WITH SCHEMA extensions;

    FOR c IN
      SELECT x->>'sch' AS sch, x->>'tbl' AS tbl, x->>'name' AS name, x->>'def' AS def
        FROM jsonb_array_elements(v_saved) x
    LOOP
      EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I %s', c.sch, c.tbl, c.name, c.def);
      SELECT pg_get_constraintdef(con.oid)
        INTO v_now
        FROM pg_constraint con
       WHERE con.conrelid = format('%I.%I', c.sch, c.tbl)::regclass AND con.conname = c.name;
      IF v_now IS DISTINCT FROM c.def THEN
        RAISE EXCEPTION 'D8: constraint % of %.% came back as % and was %', c.name, c.sch, c.tbl, v_now, c.def;
      END IF;
    END LOOP;
    RAISE NOTICE 'D8: btree_gist created again in schema extensions; % exclusion constraints put back unchanged', jsonb_array_length(v_saved);
  END IF;

  -- Whether or not it was created again. A NULL ACL, a grant to anyone but
  -- PUBLIC, the owner and postgres, or one of those three missing, means this
  -- database gives the extension's functions other privileges than a local one
  -- (default privileges of the owner, which postgres cannot change): the
  -- schema diff would still report them.
  IF NOT EXISTS (SELECT 1 FROM pg_extension e WHERE e.extname = 'btree_gist' AND e.extnamespace = 'extensions'::regnamespace) THEN
    RAISE EXCEPTION 'D8: btree_gist is not installed in schema extensions';
  END IF;
  SELECT string_agg(DISTINCT coalesce(p.proacl::text, 'NULL'), ' | ')
    INTO v_other
    FROM pg_depend d
    JOIN pg_extension e ON e.oid = d.refobjid AND e.extname = 'btree_gist'
    JOIN pg_proc p ON p.oid = d.objid
   WHERE d.classid = 'pg_proc'::regclass AND d.deptype = 'e' AND d.refclassid = 'pg_extension'::regclass
     AND (SELECT count(DISTINCT a.grantee) FILTER (WHERE a.grantee IN (0, p.proowner, 'postgres'::regrole)) <> 3
                 OR count(*) FILTER (WHERE a.grantee NOT IN (0, p.proowner, 'postgres'::regrole)) > 0
            FROM aclexplode(p.proacl) a
           WHERE a.privilege_type = 'EXECUTE');
  IF v_other IS NOT NULL THEN
    RAISE EXCEPTION 'D8: the functions of btree_gist are expected to grant EXECUTE to PUBLIC, their owner and postgres, and to no one else, and have: %', v_other
      USING HINT = 'postgres cannot change these privileges: the owner of the functions has to. Nothing was changed.';
  END IF;
END $$;
