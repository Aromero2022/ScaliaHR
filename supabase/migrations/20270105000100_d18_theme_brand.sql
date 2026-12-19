-- D18 (Phase 11 PR 7d-1): a company's brand colors and font on its theme
-- versions, checked in the database too, and «Descartar borrador» (the user's
-- answers of 2026-12-19 to the 12 questions of PR 7d, ROADMAP).
--
-- What a version gains:
-- - primary_color: the accent (answer 3: one color; the dark and high-contrast
--   variants derive by themselves in apps/web/src/lib/theme/brand.ts). A
--   primary that does not reach 3:1 on the four surfaces a control rests on in
--   the preset's light mode is never stored (answer 2): the CHECK
--   theme_versions_primary_contrast refuses it for every writer, so a write
--   that skips the screen and the Server Action is refused as well. Changing
--   the preset under a stored primary re-checks it (answer 4): a draft never
--   holds a failing color, so none is published.
-- - secondary_color: the header bar. Its text and its focus ring are derived to
--   reach 4.5:1 on any color (the user's precision to answer 10), so the
--   database checks only its format.
-- - font_id: one font for body and headings, of the closed list (answer 5);
--   Source Serif 4 is not on it (it stays Editorial's headings).
-- Null keeps the preset's own value. Colors are lowercase #rrggbb.
--
-- The contrast here is the one of apps/web/src/lib/theme/contrast.ts, bit for
-- bit: the same 256 linearized sRGB values (srgb-linear.ts), the same order of
-- operations, in float8, and 3:1 unrounded. theme_preset_light() holds each
-- preset's four light resting surfaces (canvas, surface, surface-muted,
-- surface-raised). theme-brand-db.test.ts compares both with the TypeScript; a
-- migration that changes a preset's light surfaces replaces theme_preset_light()
-- and re-checks the stored versions (ALTER TABLE ... VALIDATE CONSTRAINT after
-- re-adding the CHECK as NOT VALID).
--
-- «Descartar borrador» (answer 7): the draft becomes discarded, a soft delete,
-- never a DELETE. It replaces 7c's «sin Descartar borrador» (answer 5 of 7c,
-- 20270104000100_d18_theme_versions.sql). Only theme_discard_draft() makes a
-- version discarded: it checks the session, the key (edit) and AAL2 as
-- theme_publish does, and writes THEME_UPDATED (discard_draft). A discarded
-- version never changes again, is not restorable and leaves the one-draft slot
-- free. Its files stay named, so they are still never purged (D75, 7c).
--
-- The page theme and the branded login read the new columns: tenant_theme()
-- and login_brand() return them (answer 8: the login, with the opt-in, uses the
-- published colors and font).

-- ─── 1. The contrast, as contrast.ts computes it ────────────────────────────
-- Pure functions. A CHECK runs them as the writer, so prisma_app executes them;
-- nobody else needs to.

CREATE FUNCTION public.theme_srgb_linear()
RETURNS float8[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
  SELECT ARRAY[
    0, 0.0003035269835488375, 0.000607053967097675, 0.0009105809506465125, 0.00121410793419535,
    0.0015176349177441874, 0.001821161901293025, 0.0021246888848418626, 0.0024282158683907, 0.0027317428519395373,
    0.003035269835488375, 0.003346535763899161, 0.003676507324047436, 0.004024717018496307, 0.004391442037410293,
    0.004776953480693729, 0.005181516702338386, 0.005605391624202723, 0.006048833022857055, 0.006512090792594474,
    0.006995410187265387, 0.007499032043226175, 0.008023192985384994, 0.008568125618069307, 0.009134058702220787,
    0.009721217320237847, 0.010329823029626938, 0.010960094006488246, 0.011612245179743887, 0.012286488356915872,
    0.012983032342173012, 0.013702083047289686, 0.014443843596092545, 0.01520851442291271, 0.01599629336550963,
    0.016807375752887384, 0.017641954488384078, 0.018500220128379697, 0.019382360956935723, 0.0202885630566524,
    0.021219010376003558, 0.02217388479338738, 0.02315336617811041, 0.024157632448504756, 0.025186859627361627,
    0.026241221894849898, 0.027320891639074897, 0.028426039504420793, 0.0295568344378088, 0.030713443732993635,
    0.03189603307301153, 0.033104766570885055, 0.03433980680868217, 0.03560131487502034, 0.03688945040110004,
    0.0382043715953465, 0.03954623527673283, 0.04091519690685319, 0.042311410620809675, 0.043735029256973465,
    0.04518620438567554, 0.0466650863368801, 0.048171824226889426, 0.04970656598412723, 0.05126945837404324,
    0.052860647023180246, 0.05448027644244237, 0.05612849004960009, 0.05780543019106723, 0.0595112381629812,
    0.06124605423161761, 0.06301001765316767, 0.06480326669290577, 0.06662593864377289, 0.06847816984440017,
    0.07036009569659588, 0.07227185068231748, 0.07421356838014963, 0.07618538148130785, 0.07818742180518633,
    0.08021982031446831, 0.0822827071298148, 0.08437621154414882, 0.08650046203654976, 0.08865558628577294,
    0.09084171118340767, 0.09305896284668747, 0.0953074666309647, 0.09758734714186246, 0.09989872824711389,
    0.1022417330881013, 0.10461648409110419, 0.10702310297826761, 0.10946171077829933, 0.1119324278369056,
    0.11443537382697373, 0.11697066775851084, 0.11953842798834562, 0.12213877222960187, 0.12477181756095049,
    0.12743768043564743, 0.1301364766903643, 0.13286832155381798, 0.13563332965520566, 0.13843161503245183,
    0.14126329114027164, 0.14412847085805777, 0.14702726649759498, 0.14995978981060856, 0.15292615199615017,
    0.1559264637078274, 0.1589608350608804, 0.16202937563911096, 0.1651321945016676, 0.16826940018969075,
    0.1714411007328226, 0.17464740365558504, 0.17788841598362914, 0.18116424424986022, 0.184474994500441,
    0.18782077230067787, 0.1912016827407914, 0.19461783044157582, 0.19806931955994886, 0.20155625379439707,
    0.20507873639031693, 0.20863687014525575, 0.21223075741405523, 0.21586050011389923, 0.21952619972926923,
    0.2232279573168085, 0.22696587351009836, 0.23074004852434915, 0.23455058216100522, 0.238397573812271,
    0.24228112246555486, 0.24620132670783548, 0.25015828472995344, 0.25415209433082675, 0.2581828529215958,
    0.26225065752969623, 0.26635560480286247, 0.2704977910130658, 0.27467731206038465, 0.2788942634768104,
    0.2831487404299921, 0.2874408377269175, 0.29177064981753587, 0.2961382707983211, 0.3005437944157765,
    0.3049873140698863, 0.30946892281750854, 0.31398871337571754, 0.31854677812509186, 0.32314320911295075,
    0.3277780980565422, 0.33245153634617935, 0.33716361504833037, 0.341914424908661, 0.3467040563550296,
    0.35153259950043936, 0.3564001441459435, 0.3613067797835095, 0.3662525955988395, 0.3712376804741491,
    0.37626212299090644, 0.3813260114325301, 0.386429433787049, 0.39157247774972326, 0.39675523072562685,
    0.40197777983219574, 0.4072402119017367, 0.41254261348390375, 0.4178850708481375, 0.4232676699860717,
    0.4286904966139067, 0.4341536361747489, 0.4396571738409188, 0.44520119451622786, 0.45078578283822346,
    0.45641102318040466, 0.4620769996544071, 0.467783796112159, 0.47353149614800955, 0.4793201831008268,
    0.4851499400560704, 0.4910208498478356, 0.4969329950608704, 0.5028864580325687, 0.5088813208549338,
    0.5149176653765214, 0.5209955732043543, 0.5271151257058131, 0.5332764040105052, 0.5394794890121071,
    0.5457244613701866, 0.5520114015120001, 0.5583403896342679, 0.5647115057049292, 0.5711248294648731,
    0.5775804404296506, 0.5840784178911641, 0.5906188409193369, 0.5972017883637634, 0.6038273388553378,
    0.6104955708078648, 0.6172065624196511, 0.6239603916750761, 0.6307571363461468, 0.6375968739940326,
    0.6444796819705821, 0.6514056374198242, 0.6583748172794486, 0.665387298282272, 0.6724431569576875,
    0.6795424696330938, 0.6866853124353134, 0.6938717612919899, 0.7011018919329731, 0.7083757798916868,
    0.7156935005064807, 0.7230551289219693, 0.7304607400903537, 0.7379104087727308, 0.7454042095403874,
    0.7529422167760779, 0.7605245046752924, 0.7681511472475071, 0.7758222183174236, 0.7835377915261935,
    0.7912979403326302, 0.799102738014409, 0.8069522576692516, 0.8148465722161012, 0.8227857543962835,
    0.8307698767746546, 0.83879901174074, 0.846873231509858, 0.8549926081242338, 0.8631572134541023,
    0.8713671191987973, 0.8796223968878317, 0.8879231178819663, 0.8962693533742664, 0.9046611743911496,
    0.9130986517934192, 0.9215818562772946, 0.9301108583754237, 0.938685728457888, 0.9473065367331999,
    0.9559733532492861, 0.9646862478944651, 0.9734452903984125, 0.9822505503331171, 0.9911020971138298,
    1
  ]::float8[];
$$;

-- theme_luminance(), theme_contrast() and theme_primary_ok() are plpgsql: the session keeps their plans, with
-- theme_srgb_linear() folded into a constant. As SQL functions calling each other, the CHECK spent about 25 ms on
-- one row (6 ms a contrast); in plpgsql it is under 0.1 ms. The arithmetic is the same.

-- WCAG relative luminance of a lowercase #rrggbb; null for anything else.
CREATE FUNCTION public.theme_luminance(p_hex text)
RETURNS float8
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
DECLARE
  t float8[] := public.theme_srgb_linear();
BEGIN
  IF p_hex IS NULL OR p_hex !~ '^#[0-9a-f]{6}$' THEN
    RETURN NULL;
  END IF;
  RETURN (0.2126::float8 * t[1 + ('x' || substr(p_hex, 2, 2))::bit(8)::integer]
          + 0.7152::float8 * t[1 + ('x' || substr(p_hex, 4, 2))::bit(8)::integer])
         + 0.0722::float8 * t[1 + ('x' || substr(p_hex, 6, 2))::bit(8)::integer];
END;
$$;

-- WCAG contrast ratio, from 1 to 21; null when either color is not one.
CREATE FUNCTION public.theme_contrast(p_a text, p_b text)
RETURNS float8
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
DECLARE
  la float8 := public.theme_luminance(p_a);
  lb float8 := public.theme_luminance(p_b);
BEGIN
  -- greatest() and least() skip nulls, so a null luminance must give null here first.
  IF la IS NULL OR lb IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN (greatest(la, lb) + 0.05::float8) / (least(la, lb) + 0.05::float8);
END;
$$;

-- Each preset's light canvas, surface, surface-muted and surface-raised (apps/web/src/lib/theme/presets/*.ts).
CREATE FUNCTION public.theme_preset_light(p_preset text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
  SELECT CASE p_preset
    WHEN 'clean' THEN ARRAY['#f8fafc', '#ffffff', '#f8fafc', '#f1f5f9']
    WHEN 'glass' THEN ARRAY['#eaf1f8', '#ffffff', '#f4f8fc', '#e6eef7']
    WHEN 'soft' THEN ARRAY['#fbf7f4', '#ffffff', '#fcf9f7', '#f5eeea']
    WHEN 'midnight' THEN ARRAY['#f3f3f9', '#ffffff', '#f7f7fc', '#ebebf5']
    WHEN 'editorial' THEN ARRAY['#f8f6f1', '#fffdf8', '#faf8f3', '#f1ede4']
    WHEN 'bento' THEN ARRAY['#f2f2f3', '#ffffff', '#f7f7f8', '#ececee']
  END;
$$;

-- Whether p_color may be p_preset's primary: 3:1 on each of the four, unrounded. False for an unknown preset or a
-- malformed color.
CREATE FUNCTION public.theme_primary_ok(p_preset text, p_color text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
DECLARE
  s text[] := public.theme_preset_light(p_preset);
BEGIN
  RETURN coalesce(
    public.theme_contrast(p_color, s[1]) >= 3::float8
    AND public.theme_contrast(p_color, s[2]) >= 3::float8
    AND public.theme_contrast(p_color, s[3]) >= 3::float8
    AND public.theme_contrast(p_color, s[4]) >= 3::float8,
    false);
END;
$$;

REVOKE ALL ON FUNCTION public.theme_srgb_linear() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.theme_luminance(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.theme_contrast(text, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.theme_preset_light(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.theme_primary_ok(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.theme_srgb_linear() TO prisma_app;
GRANT EXECUTE ON FUNCTION public.theme_luminance(text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.theme_contrast(text, text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.theme_preset_light(text) TO prisma_app;
GRANT EXECUTE ON FUNCTION public.theme_primary_ok(text, text) TO prisma_app;

-- ─── 2. The columns and their rules ─────────────────────────────────────────

ALTER TABLE public.theme_versions
  ADD COLUMN primary_color   text,
  ADD COLUMN secondary_color text,
  ADD COLUMN font_id         text,
  ADD COLUMN discarded_at    timestamptz,
  ADD COLUMN discarded_by    uuid;

ALTER TABLE public.theme_versions
  DROP CONSTRAINT theme_versions_status_check,
  DROP CONSTRAINT theme_versions_published_stamp;

ALTER TABLE public.theme_versions
  ADD CONSTRAINT theme_versions_status_check CHECK (status IN ('draft', 'published', 'retired', 'discarded')),
  -- A discarded version was a draft: never published.
  ADD CONSTRAINT theme_versions_published_stamp CHECK ((status IN ('draft', 'discarded')) = (published_at IS NULL)),
  ADD CONSTRAINT theme_versions_discarded_stamp
    CHECK ((status = 'discarded') = (discarded_at IS NOT NULL) AND (discarded_by IS NULL OR status = 'discarded')),
  ADD CONSTRAINT theme_versions_primary_format CHECK (primary_color IS NULL OR primary_color ~ '^#[0-9a-f]{6}$'),
  ADD CONSTRAINT theme_versions_secondary_format CHECK (secondary_color IS NULL OR secondary_color ~ '^#[0-9a-f]{6}$'),
  -- BRAND_FONTS of apps/web/src/lib/theme/brand.ts (theme-brand-db.test.ts compares them).
  ADD CONSTRAINT theme_versions_font_check
    CHECK (font_id IS NULL OR font_id IN ('inter', 'source-sans-3', 'atkinson-hyperlegible')),
  -- A retired or discarded version never changes again, so only a draft and the published one are checked.
  ADD CONSTRAINT theme_versions_primary_contrast
    CHECK (status IN ('retired', 'discarded') OR primary_color IS NULL OR public.theme_primary_ok(preset_id, primary_color)),
  ADD CONSTRAINT theme_versions_discarded_by_fkey FOREIGN KEY (tenant_id, discarded_by) REFERENCES public.users(tenant_id, id);

CREATE INDEX idx_theme_versions_discarded_by ON public.theme_versions (tenant_id, discarded_by);

COMMENT ON TABLE public.theme_versions IS
  'D18 (PR 7c, 7d): versions of a tenant''s theme (draft, published, retired, discarded): the preset, the brand colors and font, the login opt-in and the logo and login background files; every page reads only the published version.';

-- The draft's new values, by column, under the same policies (the key, edit, and AAL2).
GRANT INSERT (primary_color, secondary_color, font_id) ON public.theme_versions TO prisma_app;
GRANT UPDATE (primary_color, secondary_color, font_id) ON public.theme_versions TO prisma_app;

-- ─── 3. The guard: 7c's, a discarded version, and the new columns frozen ────

CREATE OR REPLACE FUNCTION public.theme_version_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := CASE WHEN public.rbp_writer_is_platform() THEN NULL ELSE public.current_app_user_id() END;
  v_file  record;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- A version is born a draft, or published by theme_restore (prisma_app holds no INSERT on status).
    IF NEW.status NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_draft';
    END IF;
    -- One more than any version the tenant ever had: a number names one row for good (audit entries cite it).
    -- Every insert of the tenant (a new draft, theme_restore's copy) takes this lock until it commits, so the
    -- next one reads the max after it and two never get the same number (the unique key would refuse one).
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('theme_versions:' || NEW.tenant_id::text, 0));
    SELECT coalesce(max(t.version), 0) + 1 INTO NEW.version
    FROM public.theme_versions t WHERE t.tenant_id = NEW.tenant_id;
    NEW.created_at := now();
    NEW.created_by := v_actor;
    NEW.updated_at := now();
    NEW.updated_by := v_actor;
    NEW.retired_at := NULL;
    NEW.discarded_at := NULL;
    NEW.discarded_by := NULL;
    IF NEW.status = 'published' THEN
      NEW.published_at := now();
      NEW.published_by := v_actor;
    ELSE
      NEW.published_at := NULL;
      NEW.published_by := NULL;
      NEW.restored_from_version := NULL;
    END IF;
  ELSE
    IF (NEW.id, NEW.tenant_id, NEW.version, NEW.created_at, NEW.created_by, NEW.restored_from_version)
       IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.version, OLD.created_at, OLD.created_by, OLD.restored_from_version) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'theme.identity_frozen';
    END IF;

    -- A published version only goes to retired, and nothing else of it changes.
    IF OLD.status = 'published' THEN
      IF NEW.status = 'retired'
         AND (NEW.preset_id, NEW.login_brand, NEW.logo_light_file_id, NEW.logo_dark_file_id, NEW.login_background_file_id,
              NEW.primary_color, NEW.secondary_color, NEW.font_id,
              NEW.updated_at, NEW.updated_by, NEW.published_at, NEW.published_by, NEW.discarded_at, NEW.discarded_by)
             IS NOT DISTINCT FROM
             (OLD.preset_id, OLD.login_brand, OLD.logo_light_file_id, OLD.logo_dark_file_id, OLD.login_background_file_id,
              OLD.primary_color, OLD.secondary_color, OLD.font_id,
              OLD.updated_at, OLD.updated_by, OLD.published_at, OLD.published_by, OLD.discarded_at, OLD.discarded_by)
      THEN
        NEW.retired_at := now();
        RETURN NEW;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_draft';
    END IF;

    -- PR 7d: a draft is discarded as it is, and a discarded version (like a retired one) never changes again.
    IF OLD.status = 'draft' AND NEW.status = 'discarded' THEN
      IF (NEW.preset_id, NEW.login_brand, NEW.logo_light_file_id, NEW.logo_dark_file_id, NEW.login_background_file_id,
          NEW.primary_color, NEW.secondary_color, NEW.font_id,
          NEW.updated_at, NEW.updated_by, NEW.published_at, NEW.published_by, NEW.retired_at)
         IS NOT DISTINCT FROM
         (OLD.preset_id, OLD.login_brand, OLD.logo_light_file_id, OLD.logo_dark_file_id, OLD.login_background_file_id,
          OLD.primary_color, OLD.secondary_color, OLD.font_id,
          OLD.updated_at, OLD.updated_by, OLD.published_at, OLD.published_by, OLD.retired_at)
      THEN
        NEW.discarded_at := now();
        NEW.discarded_by := v_actor;
        RETURN NEW;
      END IF;
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_draft';
    END IF;
    IF OLD.status <> 'draft' OR NEW.status NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_draft';
    END IF;

    -- A draft changes under its policies; only theme_publish (or the platform) makes it published.
    NEW.updated_at := now();
    NEW.updated_by := v_actor;
    IF NEW.status = 'published' THEN
      NEW.published_at := now();
      NEW.published_by := v_actor;
    END IF;
  END IF;

  -- Each file is live and of its purpose. FOR SHARE: a soft delete of the file waits for this transaction, and
  -- then its guard sees this version (storage.file_in_use); a delete that came first is seen here.
  FOR v_file IN
    SELECT x.file_id, x.purpose
    FROM (VALUES (NEW.logo_light_file_id, 'logo'), (NEW.logo_dark_file_id, 'logo'),
                 (NEW.login_background_file_id, 'login_background')) AS x(file_id, purpose)
    WHERE x.file_id IS NOT NULL
  LOOP
    PERFORM 1 FROM public.stored_files f
    WHERE f.tenant_id = NEW.tenant_id AND f.id = v_file.file_id
      AND f.purpose = v_file.purpose AND f.deleted_at IS NULL
    FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'theme.file_not_valid';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

-- ─── 4. The audit entry and restore carry the new values ────────────────────

-- As 7c's, with the three brand values ([before, after]; null is the preset's own). apps/web/src/lib/theme/
-- theme-admin.ts builds the same object for a saved draft.
CREATE OR REPLACE FUNCTION public.theme_audit_change(p_old public.theme_versions, p_new public.theme_versions)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'preset', jsonb_build_array(coalesce((p_old).preset_id, 'clean'), coalesce((p_new).preset_id, 'clean')),
    'login_brand', jsonb_build_array(coalesce((p_old).login_brand, false), coalesce((p_new).login_brand, false)),
    'logo_light', jsonb_build_array((p_old).logo_light_file_id, (p_new).logo_light_file_id),
    'logo_dark', jsonb_build_array((p_old).logo_dark_file_id, (p_new).logo_dark_file_id),
    'login_background', jsonb_build_array((p_old).login_background_file_id, (p_new).login_background_file_id),
    'primary', jsonb_build_array((p_old).primary_color, (p_new).primary_color),
    'secondary', jsonb_build_array((p_old).secondary_color, (p_new).secondary_color),
    'font', jsonb_build_array((p_old).font_id, (p_new).font_id));
$$;

-- As 7c's; the copy takes the brand values too (and the CHECK re-checks its primary against its preset).
CREATE OR REPLACE FUNCTION public.theme_restore(p_version_id uuid, p_expected_published_id uuid)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
  v_actor  uuid;
  v_source public.theme_versions;
  v_old    public.theme_versions;
  v_new    public.theme_versions;
BEGIN
  SELECT s.tenant_id, s.actor_id INTO v_tenant, v_actor FROM public.theme_session() s;

  PERFORM 1 FROM public.theme_versions t WHERE t.tenant_id = v_tenant ORDER BY t.version FOR UPDATE;

  SELECT * INTO v_old FROM public.theme_versions t WHERE t.tenant_id = v_tenant AND t.status = 'published';
  IF v_old.id IS DISTINCT FROM p_expected_published_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.published_changed';
  END IF;
  -- Only a retired version is restored: not a draft, not the one in force, not a discarded one, not another
  -- tenant's.
  SELECT * INTO v_source FROM public.theme_versions t
  WHERE t.tenant_id = v_tenant AND t.id = p_version_id AND t.status = 'retired';
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_restorable';
  END IF;

  UPDATE public.theme_versions t SET status = 'retired'
  WHERE t.tenant_id = v_tenant AND t.id = v_old.id;
  INSERT INTO public.theme_versions AS t (tenant_id, status, preset_id, login_brand, logo_light_file_id,
                                          logo_dark_file_id, login_background_file_id, primary_color,
                                          secondary_color, font_id, restored_from_version)
  VALUES (v_tenant, 'published', v_source.preset_id, v_source.login_brand, v_source.logo_light_file_id,
          v_source.logo_dark_file_id, v_source.login_background_file_id, v_source.primary_color,
          v_source.secondary_color, v_source.font_id, v_source.version)
  RETURNING * INTO v_new;

  PERFORM public.write_audit_log(
    v_tenant, v_actor, 'THEME_UPDATED', 'theme_version', v_new.id::text,
    jsonb_build_object('action', 'restore', 'version', v_new.version, 'restored_from', v_source.version,
                       'retired_version', v_old.version)
      || public.theme_audit_change(v_old, v_new));
  RETURN v_new.version;
END;
$$;

-- ─── 5. «Descartar borrador» (answer 7) ─────────────────────────────────────
-- expected_updated_at is the draft the administrator saw, as in theme_publish. The change of the audit entry goes
-- from the draft to what stays in force (the published version, or Clean).

CREATE FUNCTION public.theme_discard_draft(p_draft_id uuid, p_expected_updated_at timestamptz)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant    uuid;
  v_actor     uuid;
  v_draft     public.theme_versions;
  v_published public.theme_versions;
BEGIN
  SELECT s.tenant_id, s.actor_id INTO v_tenant, v_actor FROM public.theme_session() s;

  PERFORM 1 FROM public.theme_versions t WHERE t.tenant_id = v_tenant ORDER BY t.version FOR UPDATE;

  -- Missing and another tenant's give the same answer (D21).
  SELECT * INTO v_draft FROM public.theme_versions t WHERE t.tenant_id = v_tenant AND t.id = p_draft_id;
  IF NOT FOUND OR v_draft.status <> 'draft' THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.not_draft';
  END IF;
  IF v_draft.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'theme.draft_changed';
  END IF;
  SELECT * INTO v_published FROM public.theme_versions t WHERE t.tenant_id = v_tenant AND t.status = 'published';

  UPDATE public.theme_versions t SET status = 'discarded'
  WHERE t.tenant_id = v_tenant AND t.id = v_draft.id
  RETURNING * INTO v_draft;

  PERFORM public.write_audit_log(
    v_tenant, v_actor, 'THEME_UPDATED', 'theme_version', v_draft.id::text,
    jsonb_build_object('action', 'discard_draft', 'version', v_draft.version)
      || public.theme_audit_change(v_draft, v_published));
  RETURN v_draft.version;
END;
$$;

REVOKE ALL ON FUNCTION public.theme_discard_draft(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.theme_discard_draft(uuid, timestamptz) TO prisma_app;

-- ─── 6. What every page and the branded login read ──────────────────────────
-- The return types change, so both are dropped and created again, with 7c's grants.

DROP FUNCTION public.tenant_theme(uuid);
CREATE FUNCTION public.tenant_theme(p_tenant_id uuid)
RETURNS TABLE (preset_id text, primary_color text, secondary_color text, font_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT v.preset_id, v.primary_color, v.secondary_color, v.font_id
  FROM public.theme_versions v WHERE v.tenant_id = p_tenant_id AND v.status = 'published';
$$;

REVOKE ALL ON FUNCTION public.tenant_theme(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_theme(uuid) TO prisma_app;

-- As 7c's (by the subdomain's slug only; no row unless the tenant exists, is not suspended and its published
-- version has the opt-in), with the published brand values.
DROP FUNCTION public.login_brand(text);
CREATE FUNCTION public.login_brand(p_slug text)
RETURNS TABLE (tenant_name text, preset_id text,
               logo_light_file_id uuid, logo_light_sha256 text,
               logo_dark_file_id uuid, logo_dark_sha256 text,
               login_background_file_id uuid, login_background_sha256 text,
               primary_color text, secondary_color text, font_id text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT t.name, v.preset_id, ll.id, ll.sha256, ld.id, ld.sha256, bg.id, bg.sha256,
         v.primary_color, v.secondary_color, v.font_id
  FROM public.tenants t
  JOIN public.theme_versions v ON v.tenant_id = t.id AND v.status = 'published' AND v.login_brand
  LEFT JOIN public.stored_files ll ON ll.tenant_id = t.id AND ll.id = v.logo_light_file_id AND ll.deleted_at IS NULL
  LEFT JOIN public.stored_files ld ON ld.tenant_id = t.id AND ld.id = v.logo_dark_file_id AND ld.deleted_at IS NULL
  LEFT JOIN public.stored_files bg ON bg.tenant_id = t.id AND bg.id = v.login_background_file_id AND bg.deleted_at IS NULL
  WHERE t.slug = p_slug AND t.suspended_at IS NULL;
$$;

REVOKE ALL ON FUNCTION public.login_brand(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.login_brand(text) TO prisma_app;

-- ─── 7. The proof ───────────────────────────────────────────────────────────

DO $$
DECLARE
  v_role text;
  v_fn   text;
  v_bad  text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.theme_versions'::regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'D18: theme_versions must have RLS enabled and forced';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'theme_versions'
             AND permissive = 'PERMISSIVE' AND cmd IN ('DELETE', 'ALL')) THEN
    RAISE EXCEPTION 'D18: theme_versions takes no permissive DELETE or ALL policy';
  END IF;

  -- prisma_app writes the brand values of a draft, never a discard stamp.
  FOREACH v_fn IN ARRAY ARRAY['primary_color', 'secondary_color', 'font_id'] LOOP
    IF NOT has_column_privilege('prisma_app', 'public.theme_versions', v_fn, 'INSERT')
       OR NOT has_column_privilege('prisma_app', 'public.theme_versions', v_fn, 'UPDATE') THEN
      RAISE EXCEPTION 'D18: prisma_app must write theme_versions.%', v_fn;
    END IF;
  END LOOP;
  FOREACH v_fn IN ARRAY ARRAY['discarded_at', 'discarded_by', 'status'] LOOP
    IF has_column_privilege('prisma_app', 'public.theme_versions', v_fn, 'INSERT')
       OR has_column_privilege('prisma_app', 'public.theme_versions', v_fn, 'UPDATE') THEN
      RAISE EXCEPTION 'D18: prisma_app writes theme_versions.%', v_fn;
    END IF;
  END LOOP;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'worker_app'] LOOP
    IF has_table_privilege(v_role, 'public.theme_versions', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
      RAISE EXCEPTION 'D18: % holds a privilege on theme_versions', v_role;
    END IF;
  END LOOP;

  -- The definer functions keep 7c's shape; the pure ones are invoker, immutable and with an empty search_path.
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('theme_version_guard', 'theme_restore', 'theme_discard_draft', 'tenant_theme', 'login_brand')
      AND (NOT p.prosecdef OR NOT (p.proconfig @> ARRAY['search_path=""']) OR NOT (r.rolbypassrls OR r.rolsuper))
  ) THEN
    RAISE EXCEPTION 'D18: the theme functions are SECURITY DEFINER, with an empty search_path and an owner that bypasses RLS';
  END IF;
  IF (SELECT count(*) FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace
        AND p.proname IN ('theme_srgb_linear', 'theme_luminance', 'theme_contrast', 'theme_preset_light', 'theme_primary_ok')
        AND NOT p.prosecdef AND p.provolatile = 'i' AND p.proconfig @> ARRAY['search_path=""']) <> 5 THEN
    RAISE EXCEPTION 'D18: the contrast functions are invoker, immutable and with an empty search_path';
  END IF;
  FOREACH v_fn IN ARRAY ARRAY['public.theme_discard_draft(uuid, timestamptz)', 'public.theme_restore(uuid, uuid)',
                              'public.tenant_theme(uuid)', 'public.login_brand(text)', 'public.theme_srgb_linear()',
                              'public.theme_luminance(text)', 'public.theme_contrast(text, text)',
                              'public.theme_preset_light(text)', 'public.theme_primary_ok(text, text)'] LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'worker_app'] LOOP
      IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION 'D18: % may execute %', v_role, v_fn;
      END IF;
    END LOOP;
    IF NOT has_function_privilege('prisma_app', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'D18: prisma_app must execute %', v_fn;
    END IF;
  END LOOP;

  -- The contrast: 256 values from 0 to 1, black on white 21:1, and each preset's own accent passes as a primary.
  IF array_length(public.theme_srgb_linear(), 1) <> 256 OR (public.theme_srgb_linear())[1] <> 0
     OR (public.theme_srgb_linear())[256] <> 1 OR public.theme_contrast('#000000', '#ffffff') <> 21 THEN
    RAISE EXCEPTION 'D18: the contrast functions do not compute WCAG contrast';
  END IF;
  SELECT string_agg(x.preset, ', ') INTO v_bad
  FROM (VALUES ('clean', '#4f46e5'), ('glass', '#0b6bcb'), ('soft', '#b83b6a'), ('midnight', '#6b3fd4'),
               ('editorial', '#9b1c31'), ('bento', '#0f7a5c')) AS x(preset, accent)
  WHERE NOT public.theme_primary_ok(x.preset, x.accent);
  IF v_bad IS NOT NULL OR public.theme_primary_ok('clean', '#ffffff') OR public.theme_primary_ok('unknown', '#000000')
     OR public.theme_primary_ok('clean', '#FFFFFF') THEN
    RAISE EXCEPTION 'D18: theme_primary_ok must take each preset''s own accent (not: %) and refuse white, an unknown preset and uppercase', coalesce(v_bad, 'none');
  END IF;
END;
$$;
