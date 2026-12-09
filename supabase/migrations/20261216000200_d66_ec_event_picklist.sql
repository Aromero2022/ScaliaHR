-- D66 (Phase 11 PR 5c, decision 8 of section (c)): ec_event, the system
-- picklist of the events a reason belongs to, with closed values.
--
-- The eight events are the platform's: HIRE, REHIRE, JOB_CHANGE, PROMOTION,
-- TRANSFER, DATA_CHANGE, PAY_CHANGE and TERMINATION. The code reads them
-- (the events each EC table allows, ec_event_reason_events()), so a tenant
-- may relabel them but not add one, delete one or change a code:
--   * picklists.values_closed marks a list whose values only the platform
--     adds (picklist_values_guard); only the platform sets it, and it never
--     changes;
--   * the eight values are locked (is_locked), so their status and validity
--     do not change either (picklist.value_locked), and codes never change
--     (picklist.value_identity_frozen); nothing is ever deleted.
--
-- The event_reason picklist leaves the system lists: its values move to the
-- object «Motivo del evento» (20261216000400 rebinds the columns,
-- 20261216000500 moves the values), which deactivates it. The CHECK
-- picklists_system_active (a system picklist is always active) gives way to a
-- guard: only the platform changes the status of a system picklist, and nobody but the platform writes the values or
-- labels of a system picklist the platform turned off, so it stays as the
-- platform left it. The application already refuses deactivating a system
-- picklist (lib/picklists/admin.ts); this is the database's line.

-- ─── 1. picklists.values_closed ──────────────────────────────────────────────

ALTER TABLE public.picklists ADD COLUMN values_closed boolean NOT NULL DEFAULT false;
GRANT SELECT (values_closed) ON public.picklists TO authenticated;

ALTER TABLE public.picklists DROP CONSTRAINT picklists_system_active;

-- ─── 2. Guards ───────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.picklists_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_platform boolean := public.rbp_writer_is_platform();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT v_platform AND NEW.is_system THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.system_platform_only';
    END IF;
    IF NOT v_platform AND NEW.values_closed THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.closed_platform_only';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.code IS DISTINCT FROM OLD.code OR NEW.is_system IS DISTINCT FROM OLD.is_system
       OR NEW.values_closed IS DISTINCT FROM OLD.values_closed
       OR NEW.parent_picklist_id IS DISTINCT FROM OLD.parent_picklist_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.identity_frozen';
    END IF;
    IF NOT v_platform AND OLD.is_system AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.system_status_platform_only';
    END IF;
  END IF;
  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN v_platform THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.picklist_values_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_platform       boolean := public.rbp_writer_is_platform();
  v_parent_list    uuid;
  v_list           public.picklists%ROWTYPE;
BEGIN
  SELECT p.* INTO v_list
  FROM public.picklists p
  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.picklist_id;

  IF NOT v_platform AND v_list.is_system AND v_list.status = 'inactive' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.system_inactive';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NOT v_platform AND NEW.is_locked THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.locked_platform_only';
    END IF;
    IF NOT v_platform AND v_list.values_closed THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.values_closed';
    END IF;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.picklist_id IS DISTINCT FROM OLD.picklist_id
       OR NEW.external_code IS DISTINCT FROM OLD.external_code
       OR NEW.is_locked IS DISTINCT FROM OLD.is_locked
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.value_identity_frozen';
    END IF;
    IF NOT v_platform AND OLD.is_locked
       AND (NEW.status IS DISTINCT FROM OLD.status
            OR NEW.effective_start IS DISTINCT FROM OLD.effective_start
            OR NEW.effective_end IS DISTINCT FROM OLD.effective_end) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.value_locked';
    END IF;
  END IF;

  -- The cascade: a value of a child picklist names a value of the parent
  -- picklist (same tenant by the composite key); a value of a picklist with no
  -- parent names none.
  v_parent_list := v_list.parent_picklist_id;

  IF v_parent_list IS NULL THEN
    IF NEW.parent_value_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'picklist.parent_not_allowed';
    END IF;
  ELSIF NEW.parent_value_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'picklist.parent_required';
  ELSIF NOT EXISTS (
    SELECT 1 FROM public.picklist_values pv
    WHERE pv.tenant_id = NEW.tenant_id AND pv.id = NEW.parent_value_id
      AND pv.picklist_id = v_parent_list
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'picklist.parent_wrong_picklist';
  END IF;

  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN v_platform THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

-- The two label tables: what a label belongs to and its locale never change,
-- and the labels of a system picklist the platform turned off are the
-- platform's alone.
CREATE OR REPLACE FUNCTION public.picklist_labels_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_platform boolean := public.rbp_writer_is_platform();
  v_list_id  uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.locale IS DISTINCT FROM OLD.locale
       OR (TG_TABLE_NAME = 'picklist_labels'
           AND (to_jsonb(NEW) ->> 'picklist_id') IS DISTINCT FROM (to_jsonb(OLD) ->> 'picklist_id'))
       OR (TG_TABLE_NAME = 'picklist_value_labels'
           AND (to_jsonb(NEW) ->> 'value_id') IS DISTINCT FROM (to_jsonb(OLD) ->> 'value_id')) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.label_identity_frozen';
    END IF;
  END IF;
  IF NOT v_platform THEN
    IF TG_TABLE_NAME = 'picklist_labels' THEN
      v_list_id := (to_jsonb(NEW) ->> 'picklist_id')::uuid;
    ELSE
      SELECT pv.picklist_id INTO v_list_id
      FROM public.picklist_values pv
      WHERE pv.tenant_id = NEW.tenant_id AND pv.id = (to_jsonb(NEW) ->> 'value_id')::uuid;
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.picklists p
      WHERE p.tenant_id = NEW.tenant_id AND p.id = v_list_id
        AND p.is_system AND p.status = 'inactive'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'picklist.system_inactive';
    END IF;
  END IF;
  NEW.updated_at := now();
  NEW.updated_by := CASE WHEN v_platform THEN NULL ELSE public.current_app_user_id() END;
  RETURN NEW;
END;
$$;

-- ─── 3. The system lists, with ec_event and without event_reason ───────────

-- The lists: code, es-MX name, and whether its values are closed (only the
-- platform adds them). event_reason is no longer one: tenants created from
-- now on do not get it, and in the tenants that have it it stays, inactive
-- (20261216000500).
DROP FUNCTION public.picklists_system_lists();

CREATE FUNCTION public.picklists_system_lists()
RETURNS TABLE (code text, label text, closed boolean)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  VALUES
    ('gender',             'Género',                            false),
    ('marital_status',     'Estado civil',                      false),
    ('country',            'País',                              false),
    ('nationality_legacy', 'Nacionalidad (valores anteriores)', false),
    ('currency',           'Moneda',                            false),
    ('pay_group',          'Grupo de pago',                     false),
    ('ec_event',           'Evento',                            true),
    ('skill_category',     'Categoría de habilidad',            false)
$$;

-- The values, as 20261212000100 wrote them, with the eight events of ec_event
-- (locked) in place of the values of event_reason.
CREATE OR REPLACE FUNCTION public.picklists_system_values()
RETURNS TABLE (picklist_code text, external_code text, sort_order integer, active boolean, locked boolean, label text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT 'gender', v.c, v.s, true, false, v.l FROM (VALUES
      ('F', 10, 'Femenino'),
      ('M', 20, 'Masculino'),
      ('X', 30, 'No binario'),
      ('U', 40, 'Prefiere no decirlo')
    ) AS v(c, s, l)
  UNION ALL
  SELECT 'marital_status', v.c, v.s, true, false, v.l FROM (VALUES
      ('SINGLE',     10, 'Soltero(a)'),
      ('MARRIED',    20, 'Casado(a)'),
      ('COMMON_LAW', 30, 'Unión libre'),
      ('SEPARATED',  40, 'Separado(a)'),
      ('DIVORCED',   50, 'Divorciado(a)'),
      ('WIDOWED',    60, 'Viudo(a)')
    ) AS v(c, s, l)
  UNION ALL
  SELECT 'pay_group', v.c, v.s, true, false, v.l FROM (VALUES
      ('WEEKLY',   10, 'Nómina semanal'),
      ('BIWEEKLY', 20, 'Nómina quincenal'),
      ('MONTHLY',  30, 'Nómina mensual')
    ) AS v(c, s, l)
  UNION ALL
  SELECT 'ec_event', v.c, v.s, true, true, v.l FROM (VALUES
      ('HIRE',        10, 'Contratación'),
      ('REHIRE',      20, 'Recontratación'),
      ('JOB_CHANGE',  30, 'Cambio de puesto'),
      ('PROMOTION',   40, 'Promoción'),
      ('TRANSFER',    50, 'Transferencia'),
      ('DATA_CHANGE', 60, 'Cambio de datos'),
      ('PAY_CHANGE',  70, 'Cambio de sueldo'),
      ('TERMINATION', 80, 'Baja')
    ) AS v(c, s, l)
  UNION ALL
  SELECT 'skill_category', v.c, v.s, true, true, v.l FROM (VALUES
      ('technical', 10, 'Técnica'),
      ('soft',      20, 'Interpersonal'),
      ('language',  30, 'Idioma')
    ) AS v(c, s, l)
  UNION ALL
  SELECT 'country', v.c, v.s, v.a, false, v.l FROM (VALUES
      ('AF', 10, true, 'Afganistán'),
      ('AL', 20, true, 'Albania'),
      ('DE', 30, true, 'Alemania'),
      ('AD', 40, true, 'Andorra'),
      ('AO', 50, true, 'Angola'),
      ('AI', 60, true, 'Anguila'),
      ('AQ', 70, true, 'Antártida'),
      ('AG', 80, true, 'Antigua y Barbuda'),
      ('SA', 90, true, 'Arabia Saudita'),
      ('DZ', 100, true, 'Argelia'),
      ('AR', 110, true, 'Argentina'),
      ('AM', 120, true, 'Armenia'),
      ('AW', 130, true, 'Aruba'),
      ('AU', 140, true, 'Australia'),
      ('AT', 150, true, 'Austria'),
      ('AZ', 160, true, 'Azerbaiyán'),
      ('BS', 170, true, 'Bahamas'),
      ('BD', 180, true, 'Bangladés'),
      ('BB', 190, true, 'Barbados'),
      ('BH', 200, true, 'Baréin'),
      ('BE', 210, true, 'Bélgica'),
      ('BZ', 220, true, 'Belice'),
      ('BJ', 230, true, 'Benín'),
      ('BM', 240, true, 'Bermudas'),
      ('BY', 250, true, 'Bielorrusia'),
      ('BO', 260, true, 'Bolivia'),
      ('BA', 270, true, 'Bosnia y Herzegovina'),
      ('BW', 280, true, 'Botsuana'),
      ('BR', 290, true, 'Brasil'),
      ('BN', 300, true, 'Brunéi'),
      ('BG', 310, true, 'Bulgaria'),
      ('BF', 320, true, 'Burkina Faso'),
      ('BI', 330, true, 'Burundi'),
      ('BT', 340, true, 'Bután'),
      ('CV', 350, true, 'Cabo Verde'),
      ('KH', 360, true, 'Camboya'),
      ('CM', 370, true, 'Camerún'),
      ('CA', 380, true, 'Canadá'),
      ('BQ', 390, true, 'Caribe neerlandés'),
      ('QA', 400, true, 'Catar'),
      ('TD', 410, true, 'Chad'),
      ('CZ', 420, true, 'Chequia'),
      ('CL', 430, true, 'Chile'),
      ('CN', 440, true, 'China'),
      ('CY', 450, true, 'Chipre'),
      ('VA', 460, true, 'Ciudad del Vaticano'),
      ('CO', 470, true, 'Colombia'),
      ('KM', 480, true, 'Comoras'),
      ('KP', 490, true, 'Corea del Norte'),
      ('KR', 500, true, 'Corea del Sur'),
      ('CR', 510, true, 'Costa Rica'),
      ('CI', 520, true, 'Côte d’Ivoire'),
      ('HR', 530, true, 'Croacia'),
      ('CU', 540, true, 'Cuba'),
      ('CW', 550, true, 'Curazao'),
      ('DK', 560, true, 'Dinamarca'),
      ('DM', 570, true, 'Dominica'),
      ('EC', 580, true, 'Ecuador'),
      ('EG', 590, true, 'Egipto'),
      ('SV', 600, true, 'El Salvador'),
      ('AE', 610, true, 'Emiratos Árabes Unidos'),
      ('ER', 620, true, 'Eritrea'),
      ('SK', 630, true, 'Eslovaquia'),
      ('SI', 640, true, 'Eslovenia'),
      ('ES', 650, true, 'España'),
      ('US', 660, true, 'Estados Unidos'),
      ('EE', 670, true, 'Estonia'),
      ('SZ', 680, true, 'Eswatini'),
      ('ET', 690, true, 'Etiopía'),
      ('PH', 700, true, 'Filipinas'),
      ('FI', 710, true, 'Finlandia'),
      ('FJ', 720, true, 'Fiyi'),
      ('FR', 730, true, 'Francia'),
      ('GA', 740, true, 'Gabón'),
      ('GM', 750, true, 'Gambia'),
      ('GE', 760, true, 'Georgia'),
      ('GH', 770, true, 'Ghana'),
      ('GI', 780, true, 'Gibraltar'),
      ('GD', 790, true, 'Granada'),
      ('GR', 800, true, 'Grecia'),
      ('GL', 810, true, 'Groenlandia'),
      ('GP', 820, true, 'Guadalupe'),
      ('GU', 830, true, 'Guam'),
      ('GT', 840, true, 'Guatemala'),
      ('GF', 850, true, 'Guayana Francesa'),
      ('GG', 860, true, 'Guernsey'),
      ('GN', 870, true, 'Guinea'),
      ('GQ', 880, true, 'Guinea Ecuatorial'),
      ('GW', 890, true, 'Guinea-Bisáu'),
      ('GY', 900, true, 'Guyana'),
      ('HT', 910, true, 'Haití'),
      ('HN', 920, true, 'Honduras'),
      ('HU', 930, true, 'Hungría'),
      ('IN', 940, true, 'India'),
      ('ID', 950, true, 'Indonesia'),
      ('IQ', 960, true, 'Irak'),
      ('IR', 970, true, 'Irán'),
      ('IE', 980, true, 'Irlanda'),
      ('BV', 990, true, 'Isla Bouvet'),
      ('IM', 1000, true, 'Isla de Man'),
      ('CX', 1010, true, 'Isla de Navidad'),
      ('NF', 1020, true, 'Isla Norfolk'),
      ('IS', 1030, true, 'Islandia'),
      ('AX', 1040, true, 'Islas Åland'),
      ('KY', 1050, true, 'Islas Caimán'),
      ('CC', 1060, true, 'Islas Cocos'),
      ('CK', 1070, true, 'Islas Cook'),
      ('FO', 1080, true, 'Islas Feroe'),
      ('GS', 1090, true, 'Islas Georgia del Sur y Sándwich del Sur'),
      ('HM', 1100, true, 'Islas Heard y McDonald'),
      ('FK', 1110, true, 'Islas Malvinas'),
      ('MP', 1120, true, 'Islas Marianas del Norte'),
      ('MH', 1130, true, 'Islas Marshall'),
      ('UM', 1140, true, 'Islas menores alejadas de EE. UU.'),
      ('PN', 1150, true, 'Islas Pitcairn'),
      ('SB', 1160, true, 'Islas Salomón'),
      ('TC', 1170, true, 'Islas Turcas y Caicos'),
      ('VG', 1180, true, 'Islas Vírgenes Británicas'),
      ('VI', 1190, true, 'Islas Vírgenes de EE. UU.'),
      ('IL', 1200, true, 'Israel'),
      ('IT', 1210, true, 'Italia'),
      ('JM', 1220, true, 'Jamaica'),
      ('JP', 1230, true, 'Japón'),
      ('JE', 1240, true, 'Jersey'),
      ('JO', 1250, true, 'Jordania'),
      ('KZ', 1260, true, 'Kazajistán'),
      ('KE', 1270, true, 'Kenia'),
      ('KG', 1280, true, 'Kirguistán'),
      ('KI', 1290, true, 'Kiribati'),
      ('KW', 1300, true, 'Kuwait'),
      ('LA', 1310, true, 'Laos'),
      ('LS', 1320, true, 'Lesoto'),
      ('LV', 1330, true, 'Letonia'),
      ('LB', 1340, true, 'Líbano'),
      ('LR', 1350, true, 'Liberia'),
      ('LY', 1360, true, 'Libia'),
      ('LI', 1370, true, 'Liechtenstein'),
      ('LT', 1380, true, 'Lituania'),
      ('LU', 1390, true, 'Luxemburgo'),
      ('MK', 1400, true, 'Macedonia del Norte'),
      ('MG', 1410, true, 'Madagascar'),
      ('MY', 1420, true, 'Malasia'),
      ('MW', 1430, true, 'Malaui'),
      ('MV', 1440, true, 'Maldivas'),
      ('ML', 1450, true, 'Mali'),
      ('MT', 1460, true, 'Malta'),
      ('MA', 1470, true, 'Marruecos'),
      ('MQ', 1480, true, 'Martinica'),
      ('MU', 1490, true, 'Mauricio'),
      ('MR', 1500, true, 'Mauritania'),
      ('YT', 1510, true, 'Mayotte'),
      ('MX', 1520, true, 'México'),
      ('FM', 1530, true, 'Micronesia'),
      ('MD', 1540, true, 'Moldavia'),
      ('MC', 1550, true, 'Mónaco'),
      ('MN', 1560, true, 'Mongolia'),
      ('ME', 1570, true, 'Montenegro'),
      ('MS', 1580, true, 'Montserrat'),
      ('MZ', 1590, true, 'Mozambique'),
      ('MM', 1600, true, 'Myanmar (Birmania)'),
      ('NA', 1610, true, 'Namibia'),
      ('NR', 1620, true, 'Nauru'),
      ('NP', 1630, true, 'Nepal'),
      ('NI', 1640, true, 'Nicaragua'),
      ('NE', 1650, true, 'Níger'),
      ('NG', 1660, true, 'Nigeria'),
      ('NU', 1670, true, 'Niue'),
      ('NO', 1680, true, 'Noruega'),
      ('NC', 1690, true, 'Nueva Caledonia'),
      ('NZ', 1700, true, 'Nueva Zelanda'),
      ('OM', 1710, true, 'Omán'),
      ('NL', 1720, true, 'Países Bajos'),
      ('PK', 1730, true, 'Pakistán'),
      ('PW', 1740, true, 'Palaos'),
      ('PA', 1750, true, 'Panamá'),
      ('PG', 1760, true, 'Papúa Nueva Guinea'),
      ('PY', 1770, true, 'Paraguay'),
      ('PE', 1780, true, 'Perú'),
      ('PF', 1790, true, 'Polinesia Francesa'),
      ('PL', 1800, true, 'Polonia'),
      ('PT', 1810, true, 'Portugal'),
      ('PR', 1820, true, 'Puerto Rico'),
      ('HK', 1830, true, 'RAE de Hong Kong (China)'),
      ('MO', 1840, true, 'RAE de Macao (China)'),
      ('GB', 1850, true, 'Reino Unido'),
      ('CF', 1860, true, 'República Centroafricana'),
      ('CG', 1870, true, 'República del Congo'),
      ('CD', 1880, true, 'República Democrática del Congo'),
      ('DO', 1890, true, 'República Dominicana'),
      ('RE', 1900, true, 'Reunión'),
      ('RW', 1910, true, 'Ruanda'),
      ('RO', 1920, true, 'Rumania'),
      ('RU', 1930, true, 'Rusia'),
      ('EH', 1940, true, 'Sáhara Occidental'),
      ('WS', 1950, true, 'Samoa'),
      ('AS', 1960, true, 'Samoa Americana'),
      ('BL', 1970, true, 'San Bartolomé'),
      ('KN', 1980, true, 'San Cristóbal y Nieves'),
      ('SM', 1990, true, 'San Marino'),
      ('MF', 2000, true, 'San Martín'),
      ('PM', 2010, true, 'San Pedro y Miquelón'),
      ('VC', 2020, true, 'San Vicente y las Granadinas'),
      ('SH', 2030, true, 'Santa Elena'),
      ('LC', 2040, true, 'Santa Lucía'),
      ('ST', 2050, true, 'Santo Tomé y Príncipe'),
      ('SN', 2060, true, 'Senegal'),
      ('RS', 2070, true, 'Serbia'),
      ('SC', 2080, true, 'Seychelles'),
      ('SL', 2090, true, 'Sierra Leona'),
      ('SG', 2100, true, 'Singapur'),
      ('SX', 2110, true, 'Sint Maarten'),
      ('SY', 2120, true, 'Siria'),
      ('SO', 2130, true, 'Somalia'),
      ('LK', 2140, true, 'Sri Lanka'),
      ('ZA', 2150, true, 'Sudáfrica'),
      ('SD', 2160, true, 'Sudán'),
      ('SS', 2170, true, 'Sudán del Sur'),
      ('SE', 2180, true, 'Suecia'),
      ('CH', 2190, true, 'Suiza'),
      ('SR', 2200, true, 'Surinam'),
      ('SJ', 2210, true, 'Svalbard y Jan Mayen'),
      ('TH', 2220, true, 'Tailandia'),
      ('TW', 2230, true, 'Taiwán'),
      ('TZ', 2240, true, 'Tanzania'),
      ('TJ', 2250, true, 'Tayikistán'),
      ('IO', 2260, true, 'Territorio Británico del Océano Índico'),
      ('TF', 2270, true, 'Territorios Australes Franceses'),
      ('PS', 2280, true, 'Territorios Palestinos'),
      ('TL', 2290, true, 'Timor Oriental'),
      ('TG', 2300, true, 'Togo'),
      ('TK', 2310, true, 'Tokelau'),
      ('TO', 2320, true, 'Tonga'),
      ('TT', 2330, true, 'Trinidad y Tobago'),
      ('TN', 2340, true, 'Túnez'),
      ('TM', 2350, true, 'Turkmenistán'),
      ('TR', 2360, true, 'Turquía'),
      ('TV', 2370, true, 'Tuvalu'),
      ('UA', 2380, true, 'Ucrania'),
      ('UG', 2390, true, 'Uganda'),
      ('UY', 2400, true, 'Uruguay'),
      ('UZ', 2410, true, 'Uzbekistán'),
      ('VU', 2420, true, 'Vanuatu'),
      ('VE', 2430, true, 'Venezuela'),
      ('VN', 2440, true, 'Vietnam'),
      ('WF', 2450, true, 'Wallis y Futuna'),
      ('YE', 2460, true, 'Yemen'),
      ('DJ', 2470, true, 'Yibuti'),
      ('ZM', 2480, true, 'Zambia'),
      ('ZW', 2490, true, 'Zimbabue')
    ) AS v(c, s, a, l)
  UNION ALL
  SELECT 'currency', v.c, v.s, v.a, false, v.l FROM (VALUES
      ('MXN', 10, true, 'Peso mexicano'),
      ('USD', 20, true, 'Dólar estadounidense'),
      ('AFN', 30, false, 'Afgani afgano'),
      ('MGA', 40, false, 'Ariari malgache'),
      ('THB', 50, false, 'Baht tailandés'),
      ('PAB', 60, false, 'Balboa panameño'),
      ('ETB', 70, false, 'Bir etíope'),
      ('VED', 80, false, 'Bolívar digital'),
      ('VES', 90, false, 'Bolívar venezolano'),
      ('BOB', 100, false, 'Boliviano'),
      ('GHS', 110, false, 'Cedi ghanés'),
      ('KES', 120, false, 'Chelín keniano'),
      ('SOS', 130, false, 'Chelín somalí'),
      ('TZS', 140, false, 'Chelín tanzano'),
      ('UGX', 150, false, 'Chelín ugandés'),
      ('CRC', 160, false, 'Colón costarricense'),
      ('SVC', 170, false, 'Colón salvadoreño'),
      ('NIO', 180, false, 'Córdoba nicaragüense'),
      ('CZK', 190, false, 'Corona checa'),
      ('DKK', 200, false, 'Corona danesa'),
      ('ISK', 210, false, 'Corona islandesa'),
      ('NOK', 220, false, 'Corona noruega'),
      ('SEK', 230, false, 'Corona sueca'),
      ('GMD', 240, false, 'Dalasi gambiano'),
      ('DZD', 250, false, 'Dinar argelino'),
      ('BHD', 260, false, 'Dinar bareiní'),
      ('IQD', 270, false, 'Dinar iraquí'),
      ('JOD', 280, false, 'Dinar jordano'),
      ('KWD', 290, false, 'Dinar kuwaití'),
      ('LYD', 300, false, 'Dinar libio'),
      ('MKD', 310, false, 'Dinar macedonio'),
      ('RSD', 320, false, 'Dinar serbio'),
      ('TND', 330, false, 'Dinar tunecino'),
      ('AED', 340, false, 'Dírham de los Emiratos Árabes Unidos'),
      ('MAD', 350, false, 'Dírham marroquí'),
      ('STN', 360, false, 'Dobra santotomense'),
      ('AUD', 370, false, 'Dólar australiano'),
      ('BSD', 380, false, 'Dólar bahameño'),
      ('BBD', 390, false, 'Dólar barbadense'),
      ('BZD', 400, false, 'Dólar beliceño'),
      ('BND', 410, false, 'Dólar bruneano'),
      ('CAD', 420, false, 'Dólar canadiense'),
      ('BMD', 430, false, 'Dólar de Bermudas'),
      ('KYD', 440, false, 'Dólar de las Islas Caimán'),
      ('TTD', 450, false, 'Dólar de Trinidad y Tobago'),
      ('XCD', 460, false, 'Dólar del Caribe Oriental'),
      ('FJD', 470, false, 'Dólar fiyiano'),
      ('GYD', 480, false, 'Dólar guyanés'),
      ('HKD', 490, false, 'Dólar hongkonés'),
      ('JMD', 500, false, 'Dólar jamaicano'),
      ('LRD', 510, false, 'Dólar liberiano'),
      ('NAD', 520, false, 'Dólar namibio'),
      ('NZD', 530, false, 'Dólar neozelandés'),
      ('SBD', 540, false, 'Dólar salomonense'),
      ('SGD', 550, false, 'Dólar singapurense'),
      ('SRD', 560, false, 'Dólar surinamés'),
      ('VND', 570, false, 'Dong vietnamita'),
      ('AMD', 580, false, 'Dram armenio'),
      ('CVE', 590, false, 'Escudo de Cabo Verde'),
      ('PLN', 600, false, 'Esloti polaco'),
      ('EUR', 610, false, 'Euro'),
      ('AWG', 620, false, 'Florín arubeño'),
      ('XCG', 630, false, 'Florín caribeño'),
      ('HUF', 640, false, 'Forinto húngaro'),
      ('BIF', 650, false, 'Franco burundés'),
      ('XAF', 660, false, 'Franco CFA de África Central'),
      ('XOF', 670, false, 'Franco CFA de África Occidental'),
      ('XPF', 680, false, 'Franco CFP'),
      ('KMF', 690, false, 'Franco comorense'),
      ('CDF', 700, false, 'Franco congoleño'),
      ('GNF', 710, false, 'Franco guineano'),
      ('RWF', 720, false, 'Franco ruandés'),
      ('CHF', 730, false, 'Franco suizo'),
      ('DJF', 740, false, 'Franco yibutiano'),
      ('HTG', 750, false, 'Gourde haitiano'),
      ('UAH', 760, false, 'Grivna ucraniana'),
      ('PYG', 770, false, 'Guaraní paraguayo'),
      ('MMK', 780, false, 'Kiat de Myanmar'),
      ('PGK', 790, false, 'Kina papú'),
      ('LAK', 800, false, 'Kip laosiano'),
      ('AOA', 810, false, 'Kuanza angoleño'),
      ('MWK', 820, false, 'Kwacha malauí'),
      ('ZMW', 830, false, 'Kwacha zambiano'),
      ('GEL', 840, false, 'Lari georgiano'),
      ('ALL', 850, false, 'Lek albanés'),
      ('HNL', 860, false, 'Lempira hondureño'),
      ('SLE', 870, false, 'Leone'),
      ('MDL', 880, false, 'Leu moldavo'),
      ('RON', 890, false, 'Leu rumano'),
      ('SHP', 900, false, 'Libra de Santa Elena'),
      ('EGP', 910, false, 'Libra egipcia'),
      ('GBP', 920, false, 'Libra esterlina'),
      ('GIP', 930, false, 'Libra gibraltareña'),
      ('LBP', 940, false, 'Libra libanesa'),
      ('FKP', 950, false, 'Libra malvinense'),
      ('SYP', 960, false, 'Libra siria'),
      ('SDG', 970, false, 'Libra sudanesa'),
      ('SSP', 980, false, 'Libra sursudanesa'),
      ('SZL', 990, false, 'Lilangeni esuatiní'),
      ('TRY', 1000, false, 'Lira turca'),
      ('LSL', 1010, false, 'Loti lesotense'),
      ('AZN', 1020, false, 'Manat azerbaiyano'),
      ('TMT', 1030, false, 'Manat turcomano'),
      ('BAM', 1040, false, 'Marco convertible de Bosnia y Herzegovina'),
      ('MZN', 1050, false, 'Metical mozambiqueño'),
      ('NGN', 1060, false, 'Naira nigeriano'),
      ('ERN', 1070, false, 'Nakfa eritreo'),
      ('BTN', 1080, false, 'Ngultrum butanés'),
      ('TWD', 1090, false, 'Nuevo dólar taiwanés'),
      ('ILS', 1100, false, 'Nuevo séquel israelí'),
      ('ZWG', 1110, false, 'Oro zimbabuense'),
      ('TOP', 1120, false, 'Paanga tongano'),
      ('MOP', 1130, false, 'Pataca macaense'),
      ('ARS', 1140, false, 'Peso argentino'),
      ('CLP', 1150, false, 'Peso chileno'),
      ('COP', 1160, false, 'Peso colombiano'),
      ('CUP', 1170, false, 'Peso cubano'),
      ('DOP', 1180, false, 'Peso dominicano'),
      ('PHP', 1190, false, 'Peso filipino'),
      ('UYU', 1200, false, 'Peso uruguayo'),
      ('BWP', 1210, false, 'Pula botsuano'),
      ('GTQ', 1220, false, 'Quetzal guatemalteco'),
      ('ZAR', 1230, false, 'Rand sudafricano'),
      ('BRL', 1240, false, 'Real brasileño'),
      ('QAR', 1250, false, 'Rial catarí'),
      ('IRR', 1260, false, 'Rial iraní'),
      ('OMR', 1270, false, 'Rial omaní'),
      ('SAR', 1280, false, 'Rial saudí'),
      ('YER', 1290, false, 'Rial yemení'),
      ('KHR', 1300, false, 'Riel camboyano'),
      ('MYR', 1310, false, 'Ringit malasio'),
      ('BYN', 1320, false, 'Rublo bielorruso'),
      ('RUB', 1330, false, 'Rublo ruso'),
      ('MVR', 1340, false, 'Rupia de Maldivas'),
      ('LKR', 1350, false, 'Rupia esrilanquesa'),
      ('INR', 1360, false, 'Rupia india'),
      ('IDR', 1370, false, 'Rupia indonesia'),
      ('MUR', 1380, false, 'Rupia mauriciana'),
      ('NPR', 1390, false, 'Rupia nepalí'),
      ('PKR', 1400, false, 'Rupia pakistaní'),
      ('SCR', 1410, false, 'Rupia seychellense'),
      ('PEN', 1420, false, 'Sol peruano'),
      ('KGS', 1430, false, 'Som kirguís'),
      ('UZS', 1440, false, 'Som uzbeko'),
      ('TJS', 1450, false, 'Somoni tayiko'),
      ('BDT', 1460, false, 'Taka bangladesí'),
      ('WST', 1470, false, 'Tala samoano'),
      ('KZT', 1480, false, 'Tenge kazajo'),
      ('MNT', 1490, false, 'Tugrik mongol'),
      ('MRU', 1500, false, 'Uguiya mauritano'),
      ('VUV', 1510, false, 'Vatu vanuatense'),
      ('KPW', 1520, false, 'Won norcoreano'),
      ('KRW', 1530, false, 'Won surcoreano'),
      ('JPY', 1540, false, 'Yen japonés'),
      ('CNY', 1550, false, 'Yuan renminbi')
    ) AS v(c, s, a, l)
$$;

-- picklists_seed_system as 20261212000100 wrote it, setting values_closed from
-- the list's definition when it creates the list.
CREATE OR REPLACE FUNCTION public.picklists_seed_system(p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_taken text;
BEGIN
  SELECT string_agg(p.code, ', ' ORDER BY p.code) INTO v_taken
  FROM public.picklists p
  JOIN public.picklists_system_lists() s ON s.code = p.code
  WHERE p.tenant_id = p_tenant_id AND NOT p.is_system;
  IF v_taken IS NOT NULL THEN
    RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'picklist.system_code_taken',
      DETAIL = format('tenant %s: %s', p_tenant_id, v_taken);
  END IF;

  INSERT INTO public.picklists (tenant_id, code, is_system, values_closed)
  SELECT p_tenant_id, s.code, true, s.closed FROM public.picklists_system_lists() s
  ON CONFLICT (tenant_id, code) DO NOTHING;

  INSERT INTO public.picklist_labels (tenant_id, picklist_id, locale, label)
  SELECT p_tenant_id, p.id, 'es-MX', s.label
  FROM public.picklists_system_lists() s
  JOIN public.picklists p ON p.tenant_id = p_tenant_id AND p.code = s.code
  ON CONFLICT DO NOTHING;

  INSERT INTO public.picklist_values (tenant_id, picklist_id, external_code, sort_order, status, effective_start, is_locked)
  SELECT p_tenant_id, p.id, v.external_code, v.sort_order,
         CASE WHEN v.active THEN 'active' ELSE 'inactive' END, DATE '1900-01-01', v.locked
  FROM public.picklists_system_values() v
  JOIN public.picklists p ON p.tenant_id = p_tenant_id AND p.code = v.picklist_code
  ON CONFLICT (tenant_id, picklist_id, external_code) DO NOTHING;

  INSERT INTO public.picklist_value_labels (tenant_id, value_id, locale, label)
  SELECT p_tenant_id, pv.id, 'es-MX', v.label
  FROM public.picklists_system_values() v
  JOIN public.picklists p ON p.tenant_id = p_tenant_id AND p.code = v.picklist_code
  JOIN public.picklist_values pv ON pv.tenant_id = p_tenant_id AND pv.picklist_id = p.id AND pv.external_code = v.external_code
  ON CONFLICT DO NOTHING;
END;
$$;

REVOKE ALL ON FUNCTION public.picklists_system_lists() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.picklists_system_values() FROM PUBLIC, anon, authenticated, service_role, prisma_app;
REVOKE ALL ON FUNCTION public.picklists_seed_system(uuid) FROM PUBLIC, anon, authenticated, service_role, prisma_app;

-- ec_event in the tenants that exist today (idempotent: what exists stays).
DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT id FROM public.tenants ORDER BY id LOOP
    PERFORM public.picklists_seed_system(v_tenant);
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM public.tenants t
    WHERE NOT EXISTS (
      SELECT 1 FROM public.picklists p
      WHERE p.tenant_id = t.id AND p.code = 'ec_event' AND p.is_system AND p.values_closed
        AND (SELECT count(*) FROM public.picklist_values pv WHERE pv.tenant_id = t.id AND pv.picklist_id = p.id AND pv.is_locked) = 8
    )
  ) THEN
    RAISE EXCEPTION 'D66: a tenant without the closed system picklist ec_event and its eight locked values';
  END IF;
END;
$$;
