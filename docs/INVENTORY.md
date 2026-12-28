# Scalia HR — Inventario de Plataforma (Octubre 2026)

> Inventario completo por modulo: tablas, politicas RLS, rutas, Server Actions,
> flags de modulo, permisos RBP, y cobertura de tests.

---

## 1. Employee Central (EC)

### Tablas y RLS

| Tabla | RLS | Politicas | Notas |
|-------|-----|-----------|-------|
| `users` | ENABLE+FORCE | SELECT/INSERT/UPDATE tenant isolation; RESTRICTIVE `no_hard_delete_authenticated`; SELECT por columna (D47): `performance_score` y `potential_score` no se leen como columna (anon, authenticated, prisma_app), solo con `talent_scores()` | FKs compuestos a department, job_info, position |
| `departments` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `no_hard_delete_authenticated` | Jerarquia via `parent_id` — desde el PR 5b es un objeto `foundation` del marco: `code` NOT NULL, único por tenant e inmutable aun para la plataforma; `status`, vigencia (`effective_start`, `effective_end`) y `updated_by`; etiquetas por idioma en su tabla `_labels` (`name` es el espejo de la es-MX); INSERT y UPDATE por columna solo `prisma_app` con `ec.manage_org_structure:edit` y AAL2; RESTRICTIVE `USING (false)` en DELETE; una referencia nueva o cambiada debe estar activa y vigente (FOR SHARE) y un registro en uso no se desactiva (PR 5b, 2026-12-09, D66); los departamentos sin código recibieron `D-0001`, `D-0002`…; un ciclo de `parent_id` se rechaza |
| `legal_entities` | ENABLE+FORCE | SELECT (all tenant), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` | — desde el PR 5b es un objeto `foundation` del marco: `code` NOT NULL, único por tenant e inmutable aun para la plataforma; `status`, vigencia (`effective_start`, `effective_end`) y `updated_by`; etiquetas por idioma en su tabla `_labels` (`name` es el espejo de la es-MX); INSERT y UPDATE por columna solo `prisma_app` con `ec.manage_org_structure:edit` y AAL2; RESTRICTIVE `USING (false)` en DELETE; una referencia nueva o cambiada debe estar activa y vigente (FOR SHARE) y un registro en uso no se desactiva (PR 5b, 2026-12-09, D66); `country` es un código de la picklist `country`; `rfc` de 12 o 13 caracteres |
| `business_units` | ENABLE+FORCE | SELECT (all tenant), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` | FK compuesto a legal_entity — desde el PR 5b es un objeto `foundation` del marco: `code` NOT NULL, único por tenant e inmutable aun para la plataforma; `status`, vigencia (`effective_start`, `effective_end`) y `updated_by`; etiquetas por idioma en su tabla `_labels` (`name` es el espejo de la es-MX); INSERT y UPDATE por columna solo `prisma_app` con `ec.manage_org_structure:edit` y AAL2; RESTRICTIVE `USING (false)` en DELETE; una referencia nueva o cambiada debe estar activa y vigente (FOR SHARE) y un registro en uso no se desactiva (PR 5b, 2026-12-09, D66) |
| `locations` | ENABLE+FORCE | SELECT (all tenant), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` | — desde el PR 5b es un objeto `foundation` del marco: `code` NOT NULL, único por tenant e inmutable aun para la plataforma; `status`, vigencia (`effective_start`, `effective_end`) y `updated_by`; etiquetas por idioma en su tabla `_labels` (`name` es el espejo de la es-MX); INSERT y UPDATE por columna solo `prisma_app` con `ec.manage_org_structure:edit` y AAL2; RESTRICTIVE `USING (false)` en DELETE; una referencia nueva o cambiada debe estar activa y vigente (FOR SHARE) y un registro en uso no se desactiva (PR 5b, 2026-12-09, D66); `country` es un código de la picklist `country`; `timezone` es un nombre IANA |
| `job_families` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `no_hard_delete_authenticated` — desde el PR 5d: SELECT por tenant; INSERT y UPDATE solo por `rbp_insert` y `rbp_update` (`ec.manage_job_structure:edit`, AAL2); RESTRICTIVE `USING (false)` en DELETE para todo escritor | — desde el PR 5d es un objeto `foundation` del marco: `family_code` NOT NULL, único por tenant e inmutable aun para la plataforma; `status`, vigencia (`effective_start`, `effective_end`) y `updated_by`; etiquetas por idioma en `job_family_labels` (`name` es el espejo de la es-MX); INSERT y UPDATE por columna solo `prisma_app` con `ec.manage_job_structure:edit` y AAL2; RESTRICTIVE `USING (false)` en DELETE; una referencia nueva o cambiada debe estar activa y vigente (FOR SHARE) y un registro en uso no se desactiva (un rol activo lo usa) (PR 5d, 2026-12-10, D66) |
| `job_roles` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `no_hard_delete_authenticated` — desde el PR 5d: SELECT por tenant; INSERT y UPDATE solo por `rbp_insert` y `rbp_update` (`ec.manage_job_structure:edit`, AAL2); RESTRICTIVE `USING (false)` en DELETE para todo escritor | FK compuesto a job_family — desde el PR 5d es un objeto `foundation` del marco: `role_code` NOT NULL, único por tenant e inmutable aun para la plataforma; `status`, vigencia (`effective_start`, `effective_end`) y `updated_by`; etiquetas por idioma en `job_role_labels` (`name` es el espejo de la es-MX); INSERT y UPDATE por columna solo `prisma_app` con `ec.manage_job_structure:edit` y AAL2; RESTRICTIVE `USING (false)` en DELETE; una referencia nueva o cambiada debe estar activa y vigente (FOR SHARE) y un registro en uso no se desactiva (una clasificación activa o un requisito de `job_role_skills` lo usa) (PR 5d, 2026-12-10, D66) |
| `job_classifications` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `no_hard_delete_authenticated` — desde el PR 5d: SELECT por tenant; INSERT y UPDATE solo por `rbp_insert` y `rbp_update` (`ec.manage_job_structure:edit`, AAL2); RESTRICTIVE `USING (false)` en DELETE para todo escritor | FK compuesto a job_role — desde el PR 5d es un objeto `foundation` del marco: `job_code` NOT NULL, único por tenant e inmutable aun para la plataforma; `status`, vigencia (`effective_start`, `effective_end`) y `updated_by`; etiquetas por idioma en `job_classification_labels` (`title` es el espejo de la es-MX); INSERT y UPDATE por columna solo `prisma_app` con `ec.manage_job_structure:edit` y AAL2; RESTRICTIVE `USING (false)` en DELETE; una referencia nueva o cambiada debe estar activa y vigente (FOR SHARE) y un registro en uso no se desactiva (un registro vigente de `ec_job_information` lo usa); `pay_grade` texto libre de hasta 64 caracteres (PR 5d, 2026-12-10, D66) |
| `positions` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `no_hard_delete_authenticated` | FKs a department, classification, parent_position |
| `ec_job_information` | ENABLE+FORCE | SELECT/INSERT/UPDATE tenant isolation; RESTRICTIVE `ec_job_info_rbp_select` (own + `ec.view_team_profiles` + `ec.manage_employees`, D47); RESTRICTIVE `no_hard_delete_authenticated`; RESTRICTIVE admin-only INSERT/UPDATE (`is_tenant_admin()`) — desde el PR 2c esa RESTRICTIVE pide `ec.manage_employees` (edit) con la persona en la población, `end_date IS NULL` y, para el propio registro, `is_tenant_admin()` (PR 2c, #112, 2026-12-06, D63) | Effective-dated con EXCLUDE btree_gist — desde el PR 4b, `picklist_codes_check` (BEFORE INSERT OR UPDATE, SECURITY DEFINER, `search_path` vacío) revisa cada código nuevo o cambiado de sus campos de picklist contra un valor activo y vigente en `start_date` (23514 `picklist.code_not_offered`); un código sin cambio no se vuelve a revisar y una fila de otro tenant queda para RLS (PR 4b, 2026-12-08, D65) — desde el PR 5c, `event_reason` guarda el código de un registro del objeto «Motivo del evento»: `picklist_codes_check` lo revisa contra un motivo del tenant activo y vigente en `start_date`, leído `FOR SHARE` (23514 `mdf.reference_not_valid`), cuyo evento admite la tabla (`ec_event_reason_events()`, 23514 `ec.event_not_allowed`), solo si el código es nuevo o cambió; los códigos guardados no cambiaron (PR 5c, 2026-12-09, D66) |
| `ec_compensation` | ENABLE+FORCE | SELECT (own + `ec.view_compensation`, D47), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` — desde el PR 2c, INSERT/UPDATE con `ec.manage_compensation` (edit) y la persona en la población, `end_date IS NULL` y, para el propio sueldo, `is_tenant_admin()` (PR 2c, #112, 2026-12-06, D63) | Effective-dated; PII policy RESTRICTIVE — desde el PR 4b, `picklist_codes_check` (BEFORE INSERT OR UPDATE, SECURITY DEFINER, `search_path` vacío) revisa cada código nuevo o cambiado de sus campos de picklist contra un valor activo y vigente en `start_date` (23514 `picklist.code_not_offered`); un código sin cambio no se vuelve a revisar y una fila de otro tenant queda para RLS (PR 4b, 2026-12-08, D65) — desde el PR 5c, `event_reason` guarda el código de un registro del objeto «Motivo del evento»: `picklist_codes_check` lo revisa contra un motivo del tenant activo y vigente en `start_date`, leído `FOR SHARE` (23514 `mdf.reference_not_valid`), cuyo evento admite la tabla (`ec_event_reason_events()`, 23514 `ec.event_not_allowed`), solo si el código es nuevo o cambió; los códigos guardados no cambiaron (PR 5c, 2026-12-09, D66) |
| `ec_personal_information` | ENABLE+FORCE | SELECT (own + `ec.view_team_profiles` + `ec.manage_employees`, D47), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` — desde el PR 2c, INSERT/UPDATE con `ec.manage_employees` (edit), la persona en la población y `end_date IS NULL` (PR 2c, #112, 2026-12-06, D63) | Effective-dated; PII policy RESTRICTIVE — desde el PR 4b, `picklist_codes_check` (BEFORE INSERT OR UPDATE, SECURITY DEFINER, `search_path` vacío) revisa cada código nuevo o cambiado de sus campos de picklist contra un valor activo y vigente en `start_date` (23514 `picklist.code_not_offered`); un código sin cambio no se vuelve a revisar y una fila de otro tenant queda para RLS (PR 4b, 2026-12-08, D65) — desde el PR 5c, `event_reason` guarda el código de un registro del objeto «Motivo del evento»: `picklist_codes_check` lo revisa contra un motivo del tenant activo y vigente en `start_date`, leído `FOR SHARE` (23514 `mdf.reference_not_valid`), cuyo evento admite la tabla (`ec_event_reason_events()`, 23514 `ec.event_not_allowed`), solo si el código es nuevo o cambió; los códigos guardados no cambiaron (PR 5c, 2026-12-09, D66) |
| `object_definitions` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `no_hard_delete_authenticated` | Metadata de objetos — eliminada en el PR 5b, sin lector ni datos; la reemplaza el registro `mdf_objects` (PR 5b, 2026-12-09, D66) |
| `business_rules` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `no_hard_delete_authenticated` | Reglas de negocio — eliminada en el PR 5b, sin lector ni datos (PR 5b, 2026-12-09, D66) |
| `legal_entity_labels`, `business_unit_labels`, `location_labels`, `department_labels` | ENABLE+FORCE | SELECT dentro del tenant; INSERT y UPDATE solo `prisma_app` con `ec.manage_org_structure:edit` y AAL2; UPDATE solo de `label`; RESTRICTIVE `USING (false)` en DELETE | PK (tenant, registro, locale); `es-MX` o `en-US`; 1–200 caracteres sin control; FK compuesta al registro (ON DELETE CASCADE) (PR 5b, 2026-12-09, D66) |
| `event_reasons`, `event_reason_labels` | ENABLE+FORCE | SELECT dentro del tenant (authenticated y `prisma_app`); INSERT por columna y UPDATE solo de `event`, `status` y la vigencia (de `label` en las etiquetas), solo `prisma_app` con `ec.manage_event_reasons:edit` y AAL2; RESTRICTIVE `USING (false)` en DELETE | «Motivo del evento», objeto `foundation` del marco: código inmutable (1–128 caracteres, el de un valor de picklist), `name` espejo de la etiqueta es-MX, `event` (valor de `ec_event`; obligatorio si está activo, `event_reasons_event_required`), estado y vigencia; regla de uso (`mdf.record_in_use`) y `event_reasons_event_guard` (`ec.event_in_use`); sin `workflow_code` (5f) (PR 5c, 2026-12-09, D66) — desde el PR 5f, `workflow_code` (opcional): el workflow que aprobará los cambios hechos con el motivo, con FK compuesta por tenant a su versión publicada (`workflow_definitions.published_code`, columna generada con `UNIQUE (tenant_id, published_code)`), `DEFERRABLE INITIALLY IMMEDIATE` (solo `workflow_publish` la difiere); INSERT y UPDATE de la columna solo `prisma_app` (D66, decisión 11) |
| `job_family_labels`, `job_role_labels`, `job_classification_labels` | ENABLE+FORCE | SELECT dentro del tenant; INSERT y UPDATE solo `prisma_app` con `ec.manage_job_structure:edit` y AAL2; UPDATE solo de `label`; RESTRICTIVE `USING (false)` en DELETE | PK (tenant, registro, locale); `es-MX` o `en-US`; 1–200 caracteres sin control; FK compuesta al registro (ON DELETE CASCADE); backfill con el nombre (o `title`) vigente (PR 5d, 2026-12-10, D66) |

### Rutas

| Ruta | Proteccion auth | `can()` | Module flag |
|------|----------------|---------|-------------|
| `/employees` | `requireAuth()` | `ec.view_org_chart:view` + per-row "Ver perfil" filtering | `is_ec_active` |
| `/employees/[id]` | `requireAuth()` | `ec.view_own_profile:view` (self) / `ec.view_team_profiles:view` (direct reports) / `ec.manage_employees:view` (admin) | `is_ec_active` |

### Server Actions (`employees/[id]/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `createJobChange` | `ec.manage_employees:edit` | Con targetUserId — desde el PR 2c pide AAL2 antes del permiso (PR 2c, #112, 2026-12-06, D63) — desde el PR 4b, sus campos de picklist llegan como códigos y la base los revisa; el formulario ofrece solo los valores activos y vigentes en su fecha, leídos en una consulta (PR 4b, 2026-12-08, D65) — desde el PR 5c, el motivo sale de «Motivo del evento»: el formulario ofrece los motivos activos y vigentes de sus eventos y la acción rechaza uno de otro evento antes de escribir, en el campo «Motivo» (PR 5c, 2026-12-09, D66) — desde el #127, arma el registro nuevo con todos los campos del registro vigente en su fecha (leído con RLS) y encima los del formulario; solo escribe los campos que permite `can()` con `fieldKey` (`tabla.columna`), y la base revisa lo mismo con el privilegio por columna (#127, 2026-12-10, D63) — desde el PR 5e, los campos que la configuración publicada del elemento hace requeridos se piden con zod (también con fecha anterior) y los exige la base; si la configuración no se lee, no se guarda nada (PR 5e, 2026-12-10, D66) |
| `createCompensationChange` | `ec.manage_employees:edit` | Con targetUserId — desde el PR 2c, `ec.manage_compensation:edit` y AAL2 antes del permiso (PR 2c, #112, 2026-12-06, D63) — desde el PR 4b, `currency`, `payGroup` y `eventReason` son códigos de picklist: zod revisa la forma y la base el código; un código rechazado nombra su campo (PR 4b, 2026-12-08, D65) — desde el PR 5c, el motivo sale de «Motivo del evento»: el formulario ofrece los motivos activos y vigentes de sus eventos y la acción rechaza uno de otro evento antes de escribir, en el campo «Motivo» (PR 5c, 2026-12-09, D66) — desde el #127, arma el registro nuevo con todos los campos del registro vigente en su fecha (leído con RLS) y encima los del formulario; solo escribe los campos que permite `can()` con `fieldKey` (`tabla.columna`), y la base revisa lo mismo con el privilegio por columna (#127, 2026-12-10, D63) — desde el PR 5e, los campos que la configuración publicada del elemento hace requeridos se piden con zod (también con fecha anterior) y los exige la base; si la configuración no se lee, no se guarda nada (PR 5e, 2026-12-10, D66) |
| `createPersonalInfoChange` | `ec.manage_employees:edit` | Con targetUserId — desde el PR 2c pide AAL2 antes del permiso (PR 2c, #112, 2026-12-06, D63) — desde el PR 4b, sus campos de picklist llegan como códigos y la base los revisa; el formulario ofrece solo los valores activos y vigentes en su fecha, leídos en una consulta (PR 4b, 2026-12-08, D65) — desde el PR 5c, el motivo sale de «Motivo del evento»: el formulario ofrece los motivos activos y vigentes de sus eventos y la acción rechaza uno de otro evento antes de escribir, en el campo «Motivo» (PR 5c, 2026-12-09, D66) — desde el #127, arma el registro nuevo con todos los campos del registro vigente en su fecha (leído con RLS) y encima los del formulario; solo escribe los campos que permite `can()` con `fieldKey` (`tabla.columna`), y la base revisa lo mismo con el privilegio por columna (#127, 2026-12-10, D63) — desde el PR 5e, los campos que la configuración publicada del elemento hace requeridos se piden con zod (también con fecha anterior) y los exige la base; si la configuración no se lee, no se guarda nada (PR 5e, 2026-12-10, D66) |

### Permisos RBP (seeded)

| permission_key | Uso en codigo |
|----------------|---------------|
| `ec.manage_employees` | `can()` en employees/[id], actions, dashboard (KPIs) |
| `ec.manage_compensation` | `can()` en createCompensationChange; `insert_effective_record` y las políticas de `ec_compensation` (PR 2c, #112, 2026-12-06, D63) |
| `ec.manage_org_structure` | Seeded, sin uso directo en `can()` — desde el PR 5b: `can()` en las tres páginas de «Gestionar datos», sus Server Actions y `/api/mdf/export`; lo piden las políticas de escritura de las cuatro tablas de la organización y de sus etiquetas, y `mdf_records_in_use()` (PR 5b, 2026-12-09, D66); su nivel edit lleva `requires_admin_center` desde `20261215000600`, porque «Gestionar datos» es una herramienta del hub: un rol que la tiene tiene también `admin_center.access` (D63, salvaguarda 4) — desde el PR 5d ya no escribe `job_families`, `job_roles` ni `job_classifications`: las pide `ec.manage_job_structure` (PR 5d, 2026-12-10, D66) |
| `ec.manage_event_reasons` | Nueva en el PR 5c (view y edit, `requires_admin_center`); la recibió, al mismo nivel, todo rol vivo con `admin.manage_picklists`, y la siembran `createTenant` y `seed.sql`. `can()` en las páginas de «Gestionar datos» del objeto «Motivo del evento», sus Server Actions y `/api/mdf/export`; abre también la herramienta «Gestionar datos», que entonces lista solo ese objeto; la piden las políticas de escritura de `event_reasons` y `event_reason_labels` (edit) y `mdf_records_in_use()` (view o edit) (PR 5c, 2026-12-09, D66) |
| `ec.manage_job_structure` | Nueva en el PR 5d (view y edit, `requires_admin_center`, cuenta en la salvaguarda 4); la recibió, con la misma acción, todo rol vivo con `ec.manage_org_structure`, en la misma migración, que falla si alguno se queda sin ella; la siembran `createTenant` y `seed.sql`. `can()` en las páginas de «Gestionar datos» de las familias, los roles y las clasificaciones de puesto, sus Server Actions y `/api/mdf/export`; abre también la herramienta «Gestionar datos», que entonces lista solo esos objetos; la piden las políticas de escritura de las tres tablas y sus etiquetas (edit) y `mdf_records_in_use()` (view o edit) (PR 5d, 2026-12-10, D66) |
| `ec.manage_positions` | Seeded, sin uso directo en `can()` |
| `ec.view_org_chart` | `can()` en employees/page, org-chart/page, sidebar |
| `ec.view_own_profile` | `can()` en employees/[id] (self) |
| `ec.view_team_profiles` | `can()` en employees/[id] (direct reports) |

### Tests

| Test | Tipo | Archivo |
|------|------|---------|
| EC effective dating | Unit | `__tests__/ec-effective-dating.test.ts` |
| Audit + effective records | Integration | `__tests__/integration/audit-and-effective-records.test.ts` |
| Authz matrix (EC perms) | Integration | `__tests__/integration/authz-matrix.test.ts` |
| RESTRICTIVE RLS ec_job_info | Integration | `__tests__/integration/insert-effective-record-rls.test.ts` |
| Escrituras de EC por RBP (D63) | Integration | `__tests__/integration/rbp-ec-writes.test.ts` |
| Claves de D63 para tenants existentes | Integration | `__tests__/integration/rbp-key-backfill.test.ts` |
| createTenant() parity | Integration | `__tests__/integration/create-tenant.test.ts` |
| Campos con picklists: el trigger (inválido, inactivo, fuera de vigencia, sin cambio), el legado con las filas idénticas, la regla de uso y dos tenants (D65, PR 4b) | Integration | `__tests__/integration/picklist-fields.test.ts` |
| Ficha con etiquetas, modal de EC con listas, aviso de valor en uso: teclado, axe y capturas (D65, PR 4b) | E2E | `__tests__/e2e/picklist-fields.spec.ts` |
| Contrato `foundation` de los cuatro objetos de la organización: prueba de catálogo, guardas (código inmutable, nombre espejo, vigencia, zona horaria, país, RFC, ciclo), clave, AAL2, dos tenants y backfill de departamentos (D66, PR 5b) | Integration | `__tests__/integration/mdf-contract.test.ts` |
| Referencias y regla de uso: EC vigente, criterios de grupo, otro objeto y usuarios activos, por tenant; `FOR SHARE` en los dos órdenes (D66, PR 5b) | Integration | `__tests__/integration/mdf-in-use.test.ts` |
| Motivos del evento: dos tenants, empleado sin la clave, sin AAL2, evento que no admite la tabla, filas de EC idénticas antes y después, legado inactivo, `ec_event` cerrado, regla de uso en las tres tablas, guarda del evento, migración de la clave y bitácora (D66, PR 5c) | Integration | `__tests__/integration/event-reasons.test.ts` |
| Estructuras de puestos: dos tenants, sin la clave, solo `ec.manage_org_structure`, sin AAL2, el módulo (EC no se apaga; TIH apagado), códigos inmutables, espejo del nombre, grado salarial, la Data API solo lee, sin DELETE, referencias vigentes, regla de uso en EC y en `job_role_skills`, el nivel de un requisito de un rol sin vigencia, FOR SHARE en los dos órdenes y la migración de la clave con su idempotencia y su comprobación (D66, PR 5d) | Integration | `__tests__/integration/job-structures.test.ts` |

---

## 2. Org Chart

### Tablas y RLS

No tiene tablas propias. Consume `departments` (jerarquia `parent_id`), `positions` (`parent_position_id`) y `ec_job_information` (`manager_id`).

### Rutas

| Ruta | Proteccion auth | `can()` | Module flag |
|------|----------------|---------|-------------|
| `/org-chart` | `requireAuth()` | `ec.view_org_chart:view` | `is_ec_active` |

### Tests

Sin tests dedicados (cubierto por authz-matrix.test.ts).

---

## 3. RBP / Admin Center

### Tablas y RLS

| Tabla | RLS | Politicas | Notas |
|-------|-----|-----------|-------|
| `permission_groups` | ENABLE+FORCE | SELECT (all tenant), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` — desde el PR 2a: privilegios por columna (INSERT y UPDATE solo para `prisma_app`), borrado lógico (`deleted_at`, `deleted_by` puestos por la base) con índices únicos parciales, `is_system` («Todos los empleados») congelado, y no se desactiva mientras un rol, un workflow o una solicitud abierta lo use (PR 2a, #113, 2026-12-06, D63) — desde el PR 2b: `kind` (`static`, `dynamic`) fijo en cuanto el grupo tiene una concesión, un miembro o un criterio; escritura por `admin.manage_permission_groups` (edit); «Todos los empleados» es dinámico sin criterios y «All Managers» dinámico con «Tiene reportes directos»; no se desactiva si una concesión viva lo nombra como grupo objetivo (PR 2b, #114, 2026-12-06, D63) | |
| `permission_roles` | ENABLE+FORCE | SELECT (all tenant), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` — desde el PR 2a: escritura por `admin.manage_roles` (edit), privilegios por columna, borrado lógico con nombre único entre los vivos, `is_admin_role` congelado (sin GRANT de columna), y no se desactiva con concesiones vivas ni en uso por un workflow o una solicitud abierta (salvaguarda 7) (PR 2a, #113, 2026-12-06, D63) | |
| `role_permissions` | ENABLE+FORCE | SELECT (all tenant), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` — desde el PR 2a: FK al catálogo, escritura por `admin.manage_roles` (edit), privilegios por columna, borrado lógico; nadie otorga lo que no tiene (salvaguarda 1) y una herramienta del hub exige `admin_center.access` en el rol (salvaguarda 4, al COMMIT) (PR 2a, #113, 2026-12-06, D63) | Columns: `permission_key`, `field_key`, `action` (v2) |
| `group_members` | ENABLE+FORCE | SELECT (own + `admin.manage_roles`, D47), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` — desde el PR 2a: privilegios por columna, borrado lógico y salvaguardas 1 y 3; su pantalla llega en el PR 2b (PR 2a, #113, 2026-12-06, D63) — desde el PR 2b: SELECT también para `admin.manage_permission_groups` (edit); `source` (`manual`, `criteria`) sin GRANT de columna, escrito solo por la base; los miembros de un grupo dinámico solo los escribe el refresco marcado (PR 2b, #114, 2026-12-06, D63) | FKs compuestos a group y user |
| `role_grants` | ENABLE+FORCE | SELECT (grants de los grupos propios + `admin.manage_roles`, D47), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` — desde el PR 2a: escritura por `admin.manage_roles` (edit), población `all_reports`, privilegios por columna, borrado lógico, salvaguardas 1, 2 y 3 (PR 2a, #113, 2026-12-06, D63) — desde el PR 2b: población `group` con `target_group_id` (FK compuesta, índice y CHECK); un grupo objetivo desactivado es una población vacía (PR 2b, #114, 2026-12-06, D63) | FKs a role y granted_group |
| `permission_group_criteria` | ENABLE+FORCE | SELECT y escritura por `admin.manage_permission_groups` (edit) dentro del tenant; sin DELETE (borrado lógico); privilegios por columna solo para `prisma_app`; un criterio por fila (CHECK) con FK compuesta e índice por criterio e índice único parcial entre los vivos; escribirlo dispara el refresco (PR 2b, #114, 2026-12-06, D63) | Departamento, ubicación, puesto, entidad legal o «Tiene reportes directos» |
| `rbp_permission_catalog` | ENABLE+FORCE | SELECT para authenticated y `prisma_app`; ningún rol de la app escribe (solo migraciones) (PR 2a, #113, 2026-12-06, D63) | 34 parejas (key, action) con módulo, categoría, `requires_admin_center` y `sensitive`; igual a `lib/rbp/catalog.ts` — 36 desde el PR 3a, con `admin.manage_modules` view y edit (PR 3a, #115, 2026-12-06, D64) — 38 desde el PR 4a, con `admin.manage_picklists` view y edit (PR 4a, #118, 2026-12-08, D65) — 40 desde el PR 5c, con `ec.manage_event_reasons` view y edit (PR 5c, 2026-12-09, D66) — 44 desde el PR 5e, con `admin.manage_object_config` view y edit (PR 5e, 2026-12-10, D66) |
| `audit_logs` | ENABLE+FORCE | SELECT (`admin.view_audit_logs`, D47); INSERT revocado a authenticated (via `write_audit_log()` SECURITY DEFINER); RESTRICTIVE `no_update`/`no_delete` — desde el PR 3a: `actor_kind` (`user` con `user_id`, `platform` sin él; CHECK), solo la plataforma escribe filas `platform`, con `platform_write_audit_log()` (PR 3a, #115, 2026-12-06, D64) | Inmutable una vez escrito |
| `system_configurations` | ENABLE+FORCE | SELECT (admin-only), INSERT/UPDATE (admin-only); RESTRICTIVE `no_hard_delete_authenticated` | — desde el PR 6b-3 la política SELECT es solo con `admin.manage_company_settings` (view o edit) sobre `platform.timezone`, `platform.locale` y `company.branding`; se borraron `security.password_policy`, `security.session_timeout_minutes` y `modules.active`, que nadie leía; `company.branding` no tiene escritor y la lee `email_branding()` (PR 6b-3, 2026-12-14, D68) |
| `admin_tool_favorites` | ENABLE+FORCE | SELECT/INSERT/UPDATE solo las filas propias (tenant y `current_app_user_id()`); RESTRICTIVE `no_delete`; INSERT `(tenant_id, user_id, tool_id)`, UPDATE solo `deleted_at` | D62 (Fase 11, PR 1): favoritos de cada persona; desmarcar es `deleted_at` |
| `picklists` | ENABLE+FORCE | SELECT dentro del tenant (authenticated y `prisma_app`); INSERT y UPDATE solo `prisma_app` con `admin.manage_picklists:edit` y AAL2 (`requesting_aal2()`); UPDATE por columna (solo `status`); RESTRICTIVE `no_hard_delete_authenticated` | Código `^[a-z][a-z0-9_]{1,62}$` único por tenant; FK compuestas al padre y a `updated_by`; `picklists_guard` (del sistema solo la plataforma; código, `is_system` y padre congelados); del sistema siempre activa (CHECK) (PR 4a, #118, 2026-12-08, D65) — desde el PR 4c, `picklists_in_use_guard`: no se desactiva una picklist con un valor activo en uso por un registro vigente (23514 `picklist.value_in_use`, todo escritor) (PR 4c, 2026-12-09, D65) — desde el PR 5c, `values_closed` (solo la plataforma lo pone y no cambia: solo la plataforma agrega valores, `ec_event`); el CHECK «del sistema siempre activa» cede su lugar a la guarda: solo la plataforma cambia el estado de una picklist del sistema (42501 `picklist.system_status_platform_only`) y nadie más escribe valores ni etiquetas de una que la plataforma apagó (`event_reason`, del sistema e inactiva) (PR 5c, 2026-12-09, D66) |
| `picklist_labels` | ENABLE+FORCE | Igual que `picklists`; UPDATE solo de `label` | PK (tenant, picklist, locale); es-MX obligatorio al COMMIT; `es-MX` o `en-US`; 1–200 caracteres sin control (PR 4a, #118, 2026-12-08, D65) |
| `picklist_values` | ENABLE+FORCE | Igual que `picklists`; UPDATE por columna sin `external_code`, `picklist_id`, `tenant_id` ni `is_locked` | `external_code` único por picklist; FK compuesta al valor padre; `picklist_values_guard` (código congelado, estado y vigencia de un valor bloqueado solo la plataforma, cascada con el picklist padre) (PR 4a, #118, 2026-12-08, D65) — desde el PR 4b, `picklist_values_in_use_guard`: un valor que usa un registro vigente no se desactiva (23514 `picklist.value_in_use`, para todo escritor), solo termina su vigencia; `picklist_values_in_use(picklist)` da sus ids al Picklist Center con `admin.manage_picklists` view o edit (PR 4b, 2026-12-08, D65) |
| `picklist_value_labels` | ENABLE+FORCE | Igual que `picklist_labels` | PK (tenant, value, locale); es-MX obligatorio al COMMIT (PR 4a, #118, 2026-12-08, D65) |
| `mdf_objects`, `mdf_fields` | ENABLE+FORCE | SELECT para `authenticated` y `prisma_app`; ningún rol de la app escribe (solo las migraciones) | Registro global del marco (D66): clase (`foundation`, `element`, `registered`), tabla, módulo, clave de RBP, vigencia; campos con tipo, obligatorio, picklist, referencia y longitudes; la app los lee de `lib/mdf/mdf.generated.ts` (PR 5b, 2026-12-09, D66) — desde el PR 5e: tres filas `element` (`ec_job_information`, `ec_compensation` y `ec_personal_information`; módulo `ec`, sin clave ni vigencia del marco, no transportables) con sus campos, salvo `position_id`, `manager_id` y `ec_compensation.frequency`, que quedan sin configuración hasta la Fase 14; `mdf_fields` gana `base_visible`, `code_reference` y `legacy_picklist_code`, y `picklist_field_bindings()` lee de aquí (PR 5e, 2026-12-10, D66) |
| `mdf_config_versions`, `mdf_field_config` | ENABLE+FORCE | SELECT dentro del tenant: la versión publicada o retirada para todo miembro, un borrador solo con `admin.manage_object_config` (view o edit); INSERT y UPDATE por columna solo `prisma_app` con esa llave (edit) y AAL2; RESTRICTIVE `USING (false)` en DELETE para todo escritor | La configuración de campos de un objeto `foundation` o elemento de EC por tenant: versiones (borrador, publicada o retirada; un borrador vivo y una publicada por objeto; el número lo asigna la guarda) y, por versión y campo, etiqueta por idioma (NULL es la de la plataforma; 1 a 120 caracteres sin espacios a los lados), requerido, visible y orden (1 a 10,000); el tenant solo endurece; una versión publicada o retirada no cambia ni para la plataforma; un borrador se descarta con `deleted_at`; publica `mdf_config_publish()` (PR 5e, 2026-12-10, D66) |
| `notification_templates` | ENABLE+FORCE | SELECT solo con `admin.manage_notifications` (view o edit), borradores y versiones publicadas, por la Data API o `prisma_app`, y `service_role` como en toda tabla del tenant; INSERT y UPDATE por columna solo `prisma_app` con esa llave (edit) y AAL2; RESTRICTIVE `USING (false)` en DELETE para `authenticated`, `prisma_app` y `service_role` | El texto de un aviso por tenant, evento y locale (`es-MX` o `en-US`): versiones (borrador, publicada o retirada; un borrador vivo y una publicada por pareja; el número lo asigna la guarda); asunto (una línea, hasta 120 unidades UTF-16, hasta 2 marcadores) y cuerpo (hasta 2000, hasta 8 marcadores) en texto plano, con los marcadores fijos `{{empresa}}`, `{{workflow}}` y `{{liga}}` (solo en el cuerpo) y las reglas de `@scaliahr/email` como CHECKs; una versión publicada solo pasa a retirada con su texto igual, ni la plataforma la cambia; un borrador se descarta con `deleted_at`; publica `notification_template_publish()` y vuelve al texto de la plataforma `notification_template_reset()`; sin versión publicada el worker envía el texto de la plataforma (PR 5g, 2026-12-11, D66) |

### Rutas

| Ruta | Proteccion auth | `can()` | Module flag |
|------|----------------|---------|-------------|
| `/admin-center` | `requireAuth()` | Hub (D62): lista `usableAdminTools` (`canMany` por herramienta y acción); 404 sin herramientas | Ninguno (punto de extensión de módulos activos, PR 3) — desde el PR 3b, `activeAdminModules` lee `getModuleFlags`: los módulos del hub con flag se muestran solo si están activos; platform, workflows y notifications siempre (PR 3b, 2026-12-07, D64) |
| `/admin-center/rate-limits` | `requireAuth()` | `admin.manage_config:edit` | Ninguno |
| `/admin-center/system-configuration` | `requireAuth()` | `admin.manage_config:edit` | Ninguno — retirada en el PR 6b-3 (decisión 6): fuera de `ADMIN_TOOL_IDS` y de ⌘K, la ruta no existe (404) y sus favoritos quedaron con `deleted_at` (PR 6b-3, 2026-12-14, D68) |
| `/admin-center/login-policy` | `requireAuth()` | `admin.manage_login_policy:view` o `:edit` — «Contraseña e inicio de sesión»: reglas de contraseña del tenant, quién usa MFA y «Pedir a todos cambiar de contraseña»; con view solo muestra los valores; `limitRead`; 404 sin la llave (PR 6b-3, 2026-12-14, D68) | Ninguno |
| `/admin-center/user-accounts` | `requireAuth()` | `admin.manage_user_accounts:view` o `:edit` — «Cuentas de usuario»: las cuentas bloqueadas por intentos fallidos, con hasta cuándo y desde cuántas direcciones; con edit, «Desbloquear»; `limitRead`; AAL2 (la lista la pide también `locked_accounts()`); 404 sin la llave (PR 6d-1, 2026-12-14, D68) | Ninguno |
| `/admin-center/modules` | `requireAuth()` | `admin.manage_modules:view` o `:edit` — «Módulos activos»: los 12 módulos con «Activo», «Inactivo» y «Sin licencia»; EC como base, sin interruptor; edit para encender y apagar; 404 sin permiso (PR 3b, 2026-12-07, D64) | Ninguno |
| `/admin-center/picklists` | `requireAuth()` | `admin.manage_picklists:view` o `:edit` — «Picklist Center»: las picklists del sistema y del cliente con filtro por estado; crear con edit; 404 sin permiso (PR 4a, #118, 2026-12-08, D65) | Ninguno — desde el PR 4c, el bloque «Importar y exportar en CSV»: exportar todas (view o edit) e importar (edit) (PR 4c, 2026-12-09, D65) |
| `/admin-center/picklists/[code]` | `requireAuth()` | `admin.manage_picklists:view` o `:edit` — los valores de una picklist con etiqueta por idioma, código, orden, estado, vigencia y padre; editar, activar y desactivar con edit; 404 sin permiso o con un código desconocido (PR 4a, #118, 2026-12-08, D65) | Ninguno — desde el PR 4c, exportar esa picklist a CSV (PR 4c, 2026-12-09, D65) |
| `/api/picklists/export` (GET, `?picklist=código` opcional) | Sesión con tenant y AAL2 (la ruta lo revisa: no tiene layout) | `admin_center.access:view` y `admin.manage_picklists:view` o `:edit`; `limitApi`; zod en el parámetro; `Sec-Fetch-Site` `same-origin` o `none`; 404 en todo rechazo; CSV con BOM y fórmulas protegidas, `PICKLIST_EXPORTED` (picklists y filas, nunca valores) en la misma transacción; excepción a D28/22b documentada en D65 (PR 4c, 2026-12-09, D65) | `platform` (la herramienta) |
| `/admin-center/manage-data` | `requireAuth()` | `ec.manage_org_structure:edit` — «Gestionar datos»: los objetos del registro con cuántos registros tienen; `limitRead`; 404 sin permiso (PR 5b, 2026-12-09, D66) | `platform` (la herramienta; los objetos son de `ec`, que no se apaga) — desde el PR 5c también `ec.manage_event_reasons` (view o edit) para el objeto «Motivo del evento»: cada página y la exportación piden `admin_center.access` y la clave del objeto (`lib/mdf/access.ts`); con view se lee y se avisa que es solo lectura (PR 5c, 2026-12-09, D66) |
| `/admin-center/manage-data/[object]` | `requireAuth()` | La clave del objeto según el registro (`ec.manage_org_structure:edit`) — los registros con búsqueda por código o nombre y filtro por estado, crear, e importar y exportar en CSV; sin AAL2 solo lectura con aviso; 404 con un objeto desconocido o sin permiso (PR 5b, 2026-12-09, D66) | `platform` — desde el PR 5c también `ec.manage_event_reasons` (view o edit) para el objeto «Motivo del evento»: cada página y la exportación piden `admin_center.access` y la clave del objeto (`lib/mdf/access.ts`); con view se lee y se avisa que es solo lectura (PR 5c, 2026-12-09, D66) |
| `/admin-center/manage-data/[object]/[id]` | `requireAuth()` | Igual — un registro: editar, terminar vigencia, activar y desactivar (aviso si algo vigente lo usa); 404 con un id que no es uuid o que el tenant no tiene (PR 5b, 2026-12-09, D66) | `platform` |
| `/api/mdf/export` (GET, `?object=código`) | Sesión con tenant y AAL2 (la ruta lo revisa) | `admin_center.access:view` y la clave del objeto; `limitApi`; zod `.strict()` en el parámetro; `Sec-Fetch-Site` `same-origin` o `none`; 404 en todo rechazo; CSV con BOM, referencias por código y fórmulas protegidas; `MDF_EXPORTED` (filas, nunca valores) en la misma transacción (PR 5b, 2026-12-09, D66) | `platform` — desde el PR 5c también `ec.manage_event_reasons` (view o edit) para el objeto «Motivo del evento»: cada página y la exportación piden `admin_center.access` y la clave del objeto (`lib/mdf/access.ts`); con view se lee y se avisa que es solo lectura (PR 5c, 2026-12-09, D66) |
| `/admin-center/configure-objects` | `requireAuth()` | `admin.manage_object_config:view` o `:edit` — «Configurar objetos» y «Configurar Employee Central»: los objetos `foundation` y los elementos de EC, cada uno con su versión publicada y su borrador; `limitRead`; 404 sin permiso (PR 5e, 2026-12-10, D66) | `platform` |
| `/admin-center/configure-objects/[object]` | `requireAuth()` | Igual — la configuración de un objeto: la versión publicada en solo lectura y el borrador con etiquetas por idioma, requerido, visible y orden; crear, guardar, publicar y descartar con edit; 404 con un objeto que el registro no configura o sin permiso (PR 5e, 2026-12-10, D66) | `platform` |
| `/admin-center/audit-log` | `requireAuth()` | `admin.view_audit_logs:view` | Ninguno |
| `/admin-center/manage-roles` | `requireAuth()` | `admin.manage_roles:edit` — desde el PR 2a con el CRUD real: crear, editar, copiar y desactivar roles y sus concesiones (PR 2a, #113, 2026-12-06, D63) | Ninguno |
| `/admin-center/manage-groups` | `requireAuth()` | `admin.manage_permission_groups:edit` — «Gestionar grupos»: crear, editar, copiar y desactivar grupos estáticos y dinámicos con vista previa del número de miembros; 404 sin permiso (PR 2b, #114, 2026-12-06, D63) | Ninguno |
| `/admin-center/user-permissions` | `requireAuth()` | `admin.view_user_permissions:view` — «Ver permisos de usuario» con `rbp_user_permissions`; 404 sin permiso (PR 2b, #114, 2026-12-06, D63) | Ninguno |
| `/admin-center/arco` | `requireAuth()` | `arco.manage:view` | Ninguno |
| `/admin-center/workflows` | `requireAuth()` | `admin.manage_config:edit` — desde el PR 5f, `admin.manage_workflows:view` o `:edit`, también en la página de una versión (con view, solo lectura) (D66) | Ninguno |
| `/admin-center/notifications` | `requireAuth()` | `admin.manage_config:edit` — desde el PR 5f, `admin.manage_notifications:edit` (D66) — desde el PR 5g, `admin.manage_notifications:view` o `:edit`: los textos de cada aviso por idioma, el idioma en que se envían y los avisos de la empresa (con view, una tabla de solo lectura); lee por `limitRead()`; 404 sin la llave (D66) | Ninguno |
| `/admin-center/notifications/[event]/[locale]` | `requireAuth()` | `admin.manage_notifications:view` o `:edit` — el editor del texto de un aviso en un idioma: vista previa en el servidor con datos de ejemplo, borrador, publicar, descartar y «Volver al texto de la plataforma» (con view, solo lectura y vista previa); lee por `limitRead()`; 404 con un evento o locale fuera de las listas cerradas o sin la llave (D66, PR 5g) | Ninguno |
| `/admin-center/workflows/stalled` | `requireAuth()` | `admin.manage_workflows:view` o `:edit` — «Solicitudes detenidas»: las solicitudes pendientes cuyo paso nadie puede aprobar, con «Reasignar» solo con edit; a lo más 200, las que llevan más tiempo, y avisa si hay más; 404 sin la llave (D66, PR 5f) | Ninguno |

Layout de admin-center verifica `admin_center.access:view` y AAL2. Las herramientas están en el registro `lib/admin-center/tools.ts` (D62); `__tests__/admin-center/tools.test.ts` prueba que cada página pide el permiso del registro. `/admin/arco` redirige a `/admin-center/arco` (`next.config.ts`).

### Server Actions (`admin-center/manage-roles/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `createRoleAction` | `admin.manage_roles:edit` | limitWrite, zod contra el catálogo, AAL2; una transacción de `prisma_app` con el candado del tenant y `ROLE_CREATED`, `PERMISSION_GRANTED`, `GRANT_CREATED` (PR 2a, #113, 2026-12-06, D63) |
| `updateRoleAction` | `admin.manage_roles:edit` | Igual; comprobación optimista de `updated_at`; `ROLE_UPDATED`, `GRANT_REVOKED`, `PERMISSION_REVOKED`, `PERMISSION_GRANTED`, `GRANT_CREATED` (PR 2a, #113, 2026-12-06, D63) |
| `copyRoleAction` | `admin.manage_roles:edit` | Igual; un solo INSERT … SELECT, rechazado completo si falta un permiso; `ROLE_CREATED` con `copied_from` (PR 2a, #113, 2026-12-06, D63) |
| `deactivateRoleAction` | `admin.manage_roles:edit` | Igual; borrado lógico, rechazado si el rol está en uso (salvaguarda 7); `ROLE_DELETED` (PR 2a, #113, 2026-12-06, D63) |

### Server Actions (`admin-center/manage-groups/actions.ts`, `admin-center/user-permissions/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `createGroupAction` | `admin.manage_permission_groups:edit` | limitWrite, zod, AAL2; una transacción de `prisma_app` con el candado del tenant y `GROUP_CREATED`, `GROUP_MEMBER_ADDED` o `GROUP_CRITERIA_UPDATED` (PR 2b, #114, 2026-12-06, D63) |
| `updateGroupAction` | `admin.manage_permission_groups:edit` | Igual; comprobación optimista de `updated_at`; `GROUP_UPDATED`, `GROUP_MEMBER_ADDED`, `GROUP_MEMBER_REMOVED`, `GROUP_CRITERIA_UPDATED` (PR 2b, #114, 2026-12-06, D63) |
| `copyGroupAction` | `admin.manage_permission_groups:edit` | Igual; copia miembros o criterios, sin concesiones; `GROUP_CREATED` con `copied_from` (PR 2b, #114, 2026-12-06, D63) |
| `deactivateGroupAction` | `admin.manage_permission_groups:edit` | Igual; borrado lógico, rechazado si el grupo está en uso (salvaguarda 7); `GROUP_DELETED` (PR 2b, #114, 2026-12-06, D63) |
| `previewGroupAction` | `admin.manage_permission_groups:edit` | limitWrite, zod, AAL2; `rbp_group_preview_count`, «Menos de 5» bajo 5 (PR 2b, #114, 2026-12-06, D63) |
| `viewUserPermissionsAction` | `admin.view_user_permissions:view` | limitWrite, zod, AAL2; `rbp_user_permissions` y `USER_PERMISSIONS_VIEWED` en una transacción (PR 2b, #114, 2026-12-06, D63) |

### Server Actions (`admin-center/modules/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `setModuleAction` | `admin.manage_modules:edit` | limitWrite, zod (módulo encendible y booleano), AAL2; una transacción de `prisma_app` con el candado del tenant, el UPDATE de `enabled` y `MODULE_ACTIVATED` o `MODULE_DEACTIVATED`; los códigos de la guarda en es-MX; devuelve la lista guardada, sin revalidar (PR 3b, 2026-12-07, D64) |

### Server Actions (`admin-center/picklists/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `createPicklistAction`, `updatePicklistAction` | `admin.manage_picklists:edit` | limitWrite, zod estricto, AAL2; una transacción de `prisma_app` (con `aal2`) con el candado del tenant (6505), la escritura y `PICKLIST_CREATED` o `PICKLIST_UPDATED`; códigos de las guardas y duplicados en es-MX; safeError; sin adminPrisma ni revalidar (PR 4a, #118, 2026-12-08, D65) |
| `createValueAction`, `updateValueAction`, `setValueStatusAction` | `admin.manage_picklists:edit` | Igual; `PICKLIST_VALUE_CREATED`, `PICKLIST_VALUE_UPDATED` (con la etiqueta vieja y la nueva), `PICKLIST_VALUE_ACTIVATED` y `PICKLIST_VALUE_DEACTIVATED`; devuelven la picklist guardada (PR 4a, #118, 2026-12-08, D65) |
| `importPicklistsCsvAction` | `admin.manage_picklists:edit` | `limitImport` (cubeta `import`: 10 por hora por persona, cerrada si el limitador falla, con límite del tenant), zod en el archivo (1,048,576 bytes antes de leerlo), AAL2; `csv-parse` 7.0.3, UTF-8 estricto, encabezado exacto, 5,000 filas; todo o nada en una transacción de `prisma_app` (60 s) con el candado 6505; reporte por fila (línea, columna, mensaje); solo crea y actualiza; `PICKLIST_IMPORTED` con el hash, las filas, lo creado y lo actualizado; `safeError` (PR 4c, 2026-12-09, D65) |

### Server Actions (`admin-center/manage-data/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `createMdfRecordAction`, `updateMdfRecordAction`, `endMdfRecordValidityAction`, `setMdfRecordStatusAction` | La clave del objeto según el registro (`ec.manage_org_structure:edit`) | limitWrite, zod `.strict()` armado desde el registro (objeto y campos desconocidos rechazados antes de nombrar una tabla; el código no cambia), AAL2; una transacción de `prisma_app` con el candado del tenant (6602), la versión que vio quien edita, las referencias por código dentro del tenant, el registro, sus etiquetas y `MDF_RECORD_CREATED`, `MDF_RECORD_UPDATED` (viejo y nuevo), `MDF_RECORD_ACTIVATED` o `MDF_RECORD_DEACTIVATED`; los códigos de la base llegan al campo que nombran; `safeError` (PR 5b, 2026-12-09, D66) — desde el PR 5c, «Motivo del evento» con `ec.manage_event_reasons:edit`; `ec.event_in_use` y un motivo activo sin evento (`event_reasons_event_required`) llegan al campo «Evento» con su texto (PR 5c, 2026-12-09, D66) — desde el PR 5e, un campo que la configuración publicada hace requerido se pide con zod, en su campo y con la etiqueta del tenant, y lo exige la base (23514 `mdf.field_required`); terminar la vigencia y cambiar el estado no mandan campos y siguen funcionando (PR 5e, 2026-12-10, D66) |
| `importMdfCsvAction` | Igual | `limitImport`, zod en el objeto y el archivo (1,048,576 bytes antes de leerlo), AAL2; el motor del 4c (`lib/csv/read.ts`); reporte por fila en dos fases; todo o nada, padres antes que hijos; `MDF_IMPORTED` con el hash, las filas y los códigos creados y actualizados (PR 5b, 2026-12-09, D66) — desde el PR 5c, el CSV de «Motivo del evento», con la columna `event` por código (PR 5c, 2026-12-09, D66) — desde el PR 5e, cada fila sin un campo que la configuración publicada hace requerido se reporta en su línea y columna, y no se importa nada (PR 5e, 2026-12-10, D66) |

### Server Actions (`admin-center/configure-objects/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `createConfigDraftAction`, `saveConfigDraftAction`, `discardConfigDraftAction`, `publishConfigDraftAction` | `admin.manage_object_config:edit` | limitWrite, zod `.strict()` armado desde el registro (un objeto o un campo que no lista se rechaza antes de nombrar una tabla), AAL2; una transacción de `prisma_app` con el borrador y `MDF_CONFIG_DRAFT_CREATED`, `MDF_CONFIG_DRAFT_UPDATED` (lo que cambió) o `MDF_CONFIG_DRAFT_DELETED`; publicar llama a `mdf_config_publish()` (`MDF_CONFIG_PUBLISHED`) con el `updated_at` que vio quien edita; un campo que la plataforma requiere sigue requerido (el error llega a su campo); `safeError` (PR 5e, 2026-12-10, D66) |

### Server Actions (`admin-center/workflows/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| Las diez escrituras de la configuración de workflows (`createWorkflow`, `updateWorkflowDetails`, `deleteWorkflowDraft`, `createWorkflowVersion`, `saveWorkflowStep`, `moveWorkflowStep`, `removeWorkflowStep`, `addWorkflowParticipant`, `removeWorkflowParticipant` y `publishWorkflow`) y la lectura `reloadWorkflowView` | `admin.manage_workflows:edit` desde el PR 5f (antes `admin.manage_config:edit`) | limitWrite (la lectura, limitRead), zod `.strict()`, AAL2 y `safeError()` con request id, como antes (D59, D66) |
| `reassignWorkflowStep` | `admin.manage_workflows:edit` | limitWrite, zod `.strict()` (`ReassignStep`), AAL2; `workflow_reassign()` en una transacción como `prisma_app`, con su bitácora y `WORKFLOW_STEP_REASSIGNED`; responde la lista de solicitudes detenidas como queda; `safeError()` con request id (D66, PR 5f) |

### Server Actions (`admin-center/notifications/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `saveTemplateDraftAction`, `discardTemplateDraftAction`, `publishTemplateDraftAction` y `resetTemplateAction` | `admin.manage_notifications:edit` | limitWrite, zod `.strict()` (los esquemas de `@scaliahr/email`), AAL2; la escritura como `prisma_app` en una transacción con su bitácora (`NOTIFICATION_TEMPLATE_DRAFT_CREATED`, `_DRAFT_UPDATED` y `_DRAFT_DISCARDED` con el texto viejo y el nuevo; publicar y volver por `notification_template_publish()` y `notification_template_reset()`, que escriben `_PUBLISHED` y `_RESET`); responden el editor como queda; `safeError()` con request id (D66, PR 5g) |
| `previewTemplateAction` | `admin.manage_notifications:view` o `:edit` | limitWrite, zod `.strict()`, AAL2; llena en el servidor el texto que se edita con datos de ejemplo (el nombre del tenant, «Alta de puesto» y una liga de ejemplo armada con la URL base de la plataforma); no escribe, así que no lleva transacción ni bitácora; `safeError()` con request id (D66, PR 5g) |

### Server Actions (`admin-center/login-policy/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `updateLoginPolicyAction` | `admin.manage_login_policy:edit` | limitWrite, zod `.strict()` (largo 8 a 64, símbolo, vencimiento 30 a 365 o apagado, MFA `admins` o `everyone`), AAL2; la escritura por columna y `LOGIN_POLICY_UPDATED` (antes y después de cada columna cambiada) en una transacción; sin cambios no escribe ni audita; `safeError()` con request id (PR 6b-3, 2026-12-14, D68) |
| `requestPasswordChangeAllAction` | `admin.manage_login_policy:edit` | limitWrite, zod `.strict()` (`confirmed: true`), AAL2; `request_password_change_all()` y `PASSWORD_CHANGE_REQUESTED_ALL` (cuántas marcó) en una transacción (PR 6b-3, 2026-12-14, D68) |
| `readLoginPolicyCountAction` | `admin.manage_login_policy:edit` | limitRead, zod `.strict()` (`password_change_reach` o `accounts_without_mfa`), AAL2; no escribe (PR 6b-3, 2026-12-14, D68) |

### Server Actions (`admin-center/user-accounts/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `unlockAccountAction` | `admin.manage_user_accounts:edit` | limitWrite, zod `.strict()` (`userId` con `z.guid()`), AAL2; `unlock_account()` borra los bloqueos y conteos de la cuenta (por dirección y de la cuenta completa) y escribe `ACCOUNT_UNLOCKED` (quién, cuándo, IP y user agent; `{ account, addresses }`) en la misma transacción; una cuenta de otro tenant o un id que no es cuenta se rechazan como la falta de llave; `safeError()` con request id; la página se recarga con su aviso (D70) (PR 6d-1, 2026-12-14, D68) |

### Permisos RBP (seeded)

| permission_key | Uso en codigo |
|----------------|---------------|
| `admin_center.access` | `can()` en layout + sidebar |
| `admin.manage_config` | `can()` en rate-limits, system-configuration, workflows y notifications; `usableAdminTools` — desde el PR 5f, solo rate-limits y system-configuration: workflows pide `admin.manage_workflows` y notifications `admin.manage_notifications` (D66) — desde el PR 6b-3 solo rate-limits: «Configuración del sistema» se retiró (PR 6b-3, 2026-12-14, D68) |
| `admin.manage_roles` | `can()` en manage-roles/page; `usableAdminTools` — desde el PR 2a también en las cuatro Server Actions de manage-roles/actions.ts y en las políticas de escritura de las tablas de RBP (PR 2a, #113, 2026-12-06, D63) |
| `admin.view_audit_logs` | `can()` en audit-log/page; `usableAdminTools` |
| `admin.manage_billing` | Seeded, sin uso en codigo |
| `admin.manage_tenant` | Seeded, sin uso en codigo — desde el PR 2c lo pide `tenants_owner_update` (PR 2c, #112, 2026-12-06, D63) |
| `admin.view_user_permissions` | Seeded a Owner y HR Administrator; su herramienta llega en el PR 2b (PR 2c, #112, 2026-12-06, D63) — desde el PR 2b: `can()` en user-permissions/page, su Server Action y `rbp_user_permissions`; `usableAdminTools` (PR 2b, #114, 2026-12-06, D63) |
| `admin.manage_permission_groups` | Seeded a Owner y HR Administrator; su herramienta llega en el PR 2b (PR 2c, #112, 2026-12-06, D63) — desde el PR 2b: `can()` en manage-groups/page, sus cinco Server Actions, las políticas de `permission_groups`, `permission_group_criteria` y `group_members`, y `rbp_group_preview_count`; `usableAdminTools` (PR 2b, #114, 2026-12-06, D63) |
| `admin.manage_modules` | Seeded (edit) a Owner y HR Administrator; lo piden las políticas de `tenant_modules` (view o edit para leer, edit para cambiar `enabled`); su herramienta «Módulos activos» llega en el PR 3b (PR 3a, #115, 2026-12-06, D64) — desde el PR 3b: `can()` en modules/page (view o edit) y en `setModuleAction` (edit); `usableAdminTools` con `orEdit` (PR 3b, 2026-12-07, D64) |
| `admin.manage_picklists` | Seeded (edit) a Owner y HR Administrator; lo piden las políticas de escritura de las cuatro tablas de picklists, `can()` en picklists/page y [code]/page (view o edit) y en sus cinco Server Actions (edit); `usableAdminTools` con `orEdit` (PR 4a, #118, 2026-12-08, D65) |
| `admin.manage_object_config` | Nueva en el PR 5e (view y edit, `requires_admin_center`, cuenta en la salvaguarda 4); sembrada (edit) a Owner y HR Administrator en los tenants existentes, `createTenant` y `seed.sql`, antes de toda política que la pida; `can()` en configure-objects/page y [object]/page (view o edit) y en sus cuatro Server Actions (edit); la piden las políticas de `mdf_config_versions` y `mdf_field_config` (leer un borrador: view o edit; escribir: edit) y `mdf_config_publish()`; `usableAdminTools` con `orEdit` (PR 5e, 2026-12-10, D66) |
| `admin.manage_workflows` | Nueva en el PR 5f (view y edit, `requires_admin_center`, módulo `platform`); la recibió, al mismo nivel y en la misma migración, todo rol vivo con `admin.manage_config`, personalizados incluidos, y la siembran `createTenant` y `seed.sql`; la piden las políticas de `workflow_definitions`, `workflow_steps` y `workflow_step_participants` (view o edit para leer, edit para escribir), `workflow_new_version()`, `workflow_publish()`, `workflow_stalled_requests()` (view o edit) y `workflow_reassign()` (edit); `can()` en las páginas de workflows y sus Server Actions; `usableAdminTools` (D66) |
| `admin.manage_notifications` | Nueva en el PR 5f (view y edit, `requires_admin_center`, módulo `platform`); la recibió igual que `admin.manage_workflows`; la piden las filas de la empresa de `notification_preferences` (edit) y `can()` en notifications; su nivel view y su pantalla llegan en el PR 5g (D66) — desde el PR 5g, también las políticas de `notification_templates` (view o edit para leer, edit para escribir), `notification_template_publish()` y `notification_template_reset()` (edit), `can()` en el editor y sus Server Actions, y el hub y ⌘K con view o edit (D66) |
| `admin.manage_login_policy` | Nueva en el PR 6b-3 (view y edit, `requires_admin_center`, módulo `platform`, sin `sensitive`); sembrada (edit) a Owner y HR Administrator en los tenants existentes, `createTenant` y `seed.sql`, sin seguir a `admin.manage_config`; la piden las políticas de `tenant_login_policies`, `request_password_change_all()`, los dos conteos, `can()` en login-policy/page (view o edit) y sus tres Server Actions (edit); `usableAdminTools` (PR 6b-3, 2026-12-14, D68) |
| `admin.manage_user_accounts` | Nueva en el PR 6d-1 (view y edit, `requires_admin_center`, módulo `platform`, `sensitive`); sembrada (edit) a Owner y HR Administrator en los tenants existentes, `createTenant` y `seed.sql`; la piden `locked_accounts()` (view o edit), `unlock_account()` (edit), `can()` en user-accounts/page (view o edit) y `unlockAccountAction` (edit); `usableAdminTools`. En el PR 6e también el reseteo por RH (PR 6d-1, 2026-12-14, D68) |

### Tests

| Test | Tipo | Archivo |
|------|------|---------|
| Admin Center authz | Integration | `__tests__/integration/admin-center-authz.test.ts` |
| Hub, favoritos y permisos por herramienta (D62) | Integration | `__tests__/integration/admin-tool-favorites.test.ts` |
| Registro de herramientas y búsqueda (D62) | Unit | `__tests__/admin-center/tools.test.ts`, `__tests__/admin-center/search.test.ts` |
| can() function | Unit | `__tests__/authz/can.test.ts` |
| can RBP chain | Integration | `__tests__/integration/can-rbp-chain.test.ts` |
| can real function | Integration | `__tests__/integration/can-real-function.test.ts` |
| can() coverage (static) | Static | `__tests__/authz/can-coverage.test.ts` |
| authz coverage (static) | Static | `__tests__/static/authz-coverage.test.ts` |
| Authz matrix (full) | Integration | `__tests__/integration/authz-matrix.test.ts` |
| RLS isolation | Integration | `__tests__/integration/rls-isolation.test.ts` |
| Tenants policies | Integration | `__tests__/integration/tenants-policies.test.ts` — por `admin.manage_tenant` desde el PR 2c |
| Salvaguardas de RBP 1 a 7 (D63) | Integration | `__tests__/integration/rbp-safeguards.test.ts`, `__tests__/integration/web-cluster.test.ts` (revocación en los 2 procesos) |
| Server Actions de «Gestionar roles» con su bitácora (D63) | Integration | `__tests__/integration/rbp-actions.test.ts` |
| Catálogo de permisos igual a la base (D63) | Integration | `__tests__/integration/rbp-permission-catalog.test.ts` |
| Reglas del editor de roles (D63) | Unit | `__tests__/rbp/rules.test.ts` |
| Escrituras de RBP sin adminPrisma y códigos `rbp.*` con texto (D63) | Static | `__tests__/static/rbp-writes.test.ts` |
| «Gestionar roles» con teclado, axe y capturas (D63) | E2E | `__tests__/e2e/admin-roles.spec.ts`; lector virtual en `__tests__/e2e/a11y-lector-virtual.spec.ts` |
| Grupos, refresco, marca, salvaguardas de grupos y `rbp_user_permissions` igual a `can()` (D63, PR 2b) | Integration | `__tests__/integration/rbp-groups.test.ts` |
| Server Actions de «Gestionar grupos» y «Ver permisos de usuario» con su bitácora (D63, PR 2b) | Integration | `__tests__/integration/rbp-group-actions.test.ts` |
| «Gestionar grupos» y «Ver permisos de usuario» con teclado, axe y capturas (D63, PR 2b) | E2E | `__tests__/e2e/admin-groups.spec.ts`; lector virtual en `__tests__/e2e/a11y-lector-virtual.spec.ts` (`scripts/a11y/transcripts/gestionar-grupos.txt`, `ver-permisos-usuario.txt`) |
| Module flags | Unit + Integration | `__tests__/tenant-module-flags.test.ts`, `__tests__/integration/module-flags.test.ts` |
| Licencia e interruptor de módulos en la base: guardas, derivación, dependencias, dos tenants, mismo valor en `can()`, `rbp_module_active()` y `tenant_module_flags()`, `actor_kind` (D64, PR 3a) | Integration | `__tests__/integration/tenant-modules.test.ts` |
| Backfills de D64 sin cambios efectivos | Integration | `__tests__/integration/tenant-modules-backfill.test.ts` |
| `scripts/platform-license.mjs` (D64, PR 3a) | Integration | `__tests__/integration/platform-license.test.ts` |
| Picklists en la base: RLS y FORCE, privilegios por columna con una sesión real de `prisma_app`, sin DELETE, dos tenants, AAL1 contra AAL2, cada guarda, FK compuestas, cascada, es-MX al COMMIT y vigencia (D65, PR 4a) | Integration | `__tests__/integration/picklists-db.test.ts` |
| Server Actions del Picklist Center con su bitácora, zod, rechazos y lectura por fecha e idioma (D65, PR 4a) | Integration | `__tests__/integration/picklists-actions.test.ts` |
| «Picklist Center» con teclado, axe y capturas (D65, PR 4a) | E2E | `__tests__/e2e/admin-picklists.spec.ts`; lector virtual en `__tests__/e2e/a11y-lector-virtual.spec.ts` (`scripts/a11y/transcripts/picklists.txt`) |
| Importar y exportar en CSV contra la base local: archivo válido con varias picklists y BOM, errores con rollback completo y reporte por fila, límites de tamaño y filas, fórmulas al exportar, valores bloqueados y en uso, intento de cambiar un `external_code`, dos tenants, permisos, cubetas `import` y `api`, bitácora sin valores (D65, PR 4c) | Integration | `__tests__/integration/picklists-csv.test.ts` |
| Sin tenant no se escribe (42501 como `service_role` y `prisma_app` sin claims), una picklist en uso no se desactiva, `FOR SHARE OF p, v` (D65, PR 4c) | Integration | `__tests__/integration/picklist-fields.test.ts` |
| El mapeo campo → picklist sale solo de `picklist_field_bindings()`: la constante generada igual a la base (D65, PR 4c) | Integration | `__tests__/integration/picklist-bindings.test.ts` |
| Lector y escritor de CSV: RFC 4180, BOM, fórmulas, límites, reporte (D65, PR 4c) | Unit | `__tests__/picklists/picklist-csv.test.ts` |
| Bloque «Importar y exportar en CSV»: foco al reporte, 50 filas, reporte descargable, recarga completa (D65, PR 4c) | Unit | `__tests__/ui/picklist-csv.test.ts` |
| CSV con teclado, axe y capturas; lector virtual del bloque y de un archivo con errores (D65, PR 4c) | E2E | `__tests__/e2e/admin-picklists.spec.ts`; lector virtual en `__tests__/e2e/a11y-lector-virtual.spec.ts` (`scripts/a11y/transcripts/picklists-csv.txt`) |
| El registro del marco igual al archivo generado y a `information_schema` en las dos direcciones, con control negativo; sin escritor (D66, PR 5b) | Integration | `__tests__/integration/mdf-registry.test.ts` |
| Server Actions de «Gestionar datos»: crear, editar, terminar vigencia, activar y desactivar con su bitácora; dos tenants, empleado sin la clave, sin AAL2, módulo, regla de uso (D66, PR 5b) | Integration | `__tests__/integration/mdf-actions.test.ts` |
| CSV de «Gestionar datos» contra la base local: archivo válido, errores en dos fases, rollback desde la base, exportación con fórmulas y vuelta sin cambios, la ruta (D66, PR 5b) | Integration | `__tests__/integration/mdf-csv.test.ts` |
| zod por objeto desde el registro, lector de CSV y forma portable (D66, PR 5b) | Unit | `__tests__/mdf/mdf-input.test.ts` |
| «Gestionar datos» con teclado, ⌘K, axe y capturas (D66, PR 5b) | E2E | `__tests__/e2e/admin-org-data.spec.ts` |
| Lectura de los motivos (ofrecidos y etiquetas, tope de 1,000 filas), campo «Motivo» rechazado y lista vacía en los formularios (D66, PR 5c) | Unit | `__tests__/event-reasons/read.test.ts`, `__tests__/ui/action-modal.test.ts`, `__tests__/ui/personal-info-steps.test.ts` |
| «Motivo del evento» con teclado, axe y capturas: motivos del sistema y de legado, crear uno de «Cambio de sueldo», los formularios por evento, un motivo en uso que no se desactiva, CSV y el empleado fuera; lector virtual de la lista y de un motivo del sistema (D66, PR 5c) | E2E | `__tests__/e2e/admin-event-reasons.spec.ts`, `__tests__/e2e/a11y-lector-virtual.spec.ts` |
| «Estructura de puestos» con teclado, axe y capturas: ⌘K al hub, crear, editar, terminar la vigencia, desactivar y activar una familia, un rol y una clasificación, código repetido, el Dialog de un rol y de una clasificación en uso, CSV con errores y sin ellos y el empleado fuera; lector virtual de una clasificación en uso (D66, PR 5d) | E2E | `__tests__/e2e/admin-job-structures.spec.ts`, `__tests__/e2e/a11y-lector-virtual.spec.ts` |
| Configuración de campos contra la base local: quién lee un borrador y una versión publicada (empleado, otro tenant, Data API, `prisma_app`), la Data API no escribe ni publica, sin la llave o solo con view no se escribe ni se publica, AAL2, un borrador vivo por objeto, publicar retira la anterior con su bitácora, versión publicada inmutable aun para la plataforma, el candado de `updated_at`, solo endurece, el trigger de requeridos (desde `prisma_app` y desde `insert_effective_record`, con fecha anterior, la plataforma sin revisar, otro tenant), un campo oculto se sigue escribiendo según RBP, SECURITY DEFINER con `search_path` vacío y la migración de la llave (D66, PR 5e) | Integration | `__tests__/integration/mdf-config.test.ts` |
| Server Actions de «Configurar objetos»: de borrador a publicación con su bitácora, rechazos antes de escribir (sin AAL2, empleado, nivel view), el borrador de otro tenant, un campo que la plataforma requiere (D66, PR 5e) | Integration | `__tests__/integration/mdf-config-actions.test.ts` |
| Campos requeridos por la configuración en «Gestionar datos», su importación y las tres acciones de EC (con fecha anterior, fin de vigencia, dos tenants), lo que lee el formulario, la marca «Sin evento» y la forma portable (D58) (D66, PR 5e) | Integration | `__tests__/integration/mdf-required-writes.test.ts` |
| La configuración en memoria: reglas de la plataforma, solo endurece, orden, requeridos faltantes, forma portable y zod del editor (D66, PR 5e) | Unit | `__tests__/mdf/mdf-config.test.ts` |
| Formularios y diálogos con una configuración: etiquetas, un campo oculto que no se manda o se conserva, requeridos y el error del servidor en su paso (D66, PR 5e) | Unit | `__tests__/ui/mdf-form-config.test.ts`, `__tests__/ui/action-modal.test.ts`, `__tests__/ui/personal-info-steps.test.ts` |
| «Configurar objetos» con ⌘K, teclado, axe, lector virtual y capturas: un borrador publicado que «Gestionar datos» exige, la vuelta a las reglas de la plataforma y un borrador descartado; la empleada fuera (D66, PR 5e) | E2E | `__tests__/e2e/admin-configure-objects.spec.ts` (`scripts/a11y/transcripts/configurar-objetos.txt`) |
| División de `admin.manage_config` contra la base local: para cada rol de cada tenant, un rol con la llave antes de la migración tiene las dos llaves nuevas al mismo nivel después y uno de sus miembros sigue leyendo la configuración de workflows; un rol personalizado sigue entrando y uno sin la llave no gana acceso (D66, PR 5f) | Integration | `__tests__/integration/workflow-keys.test.ts` |
| Lista cerrada de tipos de objeto: igual a la de la app, privilegios y RLS, una definición solo con un tipo de la lista, la regla de legado, la plataforma sin guarda y la FK de `workflow_object_type_modules` (D66, PR 5f) | Integration | `__tests__/integration/workflow-object-types.test.ts` |
| `workflow_code` del motivo: la FK diferible, códigos rechazados (desconocido, borrador, de otro tenant, mal formado), publicar una versión nueva conserva los motivos, «Gestionar datos», su CSV, `workflow_published_codes()` y el chequeo del transporte (D58) (D66, PR 5f) | Integration | `__tests__/integration/event-reason-workflow.test.ts`, `apps/worker/__tests__/integration/backup.test.ts` |
| Reasignación del administrador: enum y CHECKs, SECURITY DEFINER y grants, rechazos de la base y de la acción, la lista (view, edit, exclusiones, lugar del paso, tope de la lista), la separación de funciones (ni ve ni reasigna una solicitud sobre él o que inició), la página, aprobadores liberados, historial, avisos, bitácora y la persona nombrada aprobando (D66, PR 5f) | Integration | `__tests__/integration/workflow-reassign.test.ts` |
| «Solicitudes detenidas» con su cuenta admin propia: reasignar con el teclado, el foco en el encabezado, la persona nombrada la encuentra en su bandeja, axe y capturas; la empleada fuera (D66, PR 5f) | E2E | `__tests__/e2e/admin-workflows-stalled.spec.ts`, `__tests__/scripts/e2e-suite-admins.test.ts` |
| Buscador de personas: con `required`, `invalid` y `describedBy` el campo dice que es obligatorio, que se rechazó y por qué; sin ellos no lleva esos atributos (D66, PR 5f) | Unit | `__tests__/ui/person-search.test.ts` |
| Textos de los avisos contra la base local: privilegios por rol y columna, SECURITY DEFINER y `search_path` vacío con sus grants, aislamiento entre tenants, borrador invisible sin la llave, un rol con solo view que no escribe ni publica, AAL1 rechazado, versión publicada inmutable (también para la plataforma), publicar o volver con una página vieja, volver conserva el borrador, la bitácora, el corpus de textos por zod y por los CHECKs (marcador desconocido, HTML, asunto con saltos) y `tenant_email_locale()` (D66, PR 5g) | Integration | `__tests__/integration/notification-templates.test.ts` |
| Las Server Actions de los textos de los avisos contra la base local: el flujo completo con el orden y los textos de la bitácora, rechazos que no escriben, view, sin llave, AAL1, otro tenant y la vista previa (D66, PR 5g) | Integration | `__tests__/integration/notification-template-actions.test.ts` |
| Esquemas de la app, mensajes por campo, caracteres de control y separadores, y la forma portable (D66, PR 5g) | Unit | `__tests__/notifications/notification-templates.test.ts` |
| Reglas, textos de la plataforma, llenado y límites de los avisos (D66, PR 5g) | Unit | `packages/email/__tests__/notification-templates.test.ts` |
| El worker envía la versión publicada con Mailpit: no un borrador ni otro idioma, un asunto de una línea sin encabezados nuevos, HTML escapado, sin ids del objeto ni de la persona, push con el título publicado (D66, PR 5g) | Integration | `apps/worker/__tests__/integration/outbox.test.ts` |
| «Avisos de la empresa» y el editor con su cuenta admin propia: rechazos con el foco en el campo, vista previa, borrador, publicar, el correo de Mailpit con la versión publicada y la liga de la plataforma, «Volver al texto de la plataforma», axe, capturas y zoom (D66, PR 5g) | E2E | `__tests__/e2e/notifications.spec.ts` |
| Toda página que llama `limitRead()` está en las listas de la prueba de cuentas admin por suite, y «Avisos de la empresa» necesita la suya (D66, PR 5g) | Unit | `__tests__/scripts/e2e-suite-admins.test.ts` |

---

## 4. PMGM (Performance Management & Goal Management)

### Tablas y RLS

| Tabla | RLS | Politicas | Notas |
|-------|-----|-----------|-------|
| `performance_goals` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `goals_user_visibility` (own + `pmgm.manage_team_goals` + `pmgm.manage_goal_plans`, D47), `goals_user_insert` (own), `goals_user_update` (own+admin); `no_hard_delete_authenticated` | FK compuesto a user — RESTRICTIVE `performance_goals_module_active_insert` y `_update` con `rbp_module_write_active('pmgm')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64) |
| `continuous_feedbacks` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `feedback_participant_visibility` (autor + sujeto + `pmgm.view_team_feedback` si no es PRIVATE, D47), `feedback_author_insert` (own), `feedback_author_update` (own+admin); `no_hard_delete_authenticated` | FKs a author y subject — RESTRICTIVE `continuous_feedbacks_module_active_insert` y `_update` con `rbp_module_write_active('pmgm')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64) |

### Rutas

| Ruta | Proteccion auth | `can()` | Module flag |
|------|----------------|---------|-------------|
| `/performance` | `requireAuth()` | `pmgm.view_own_goals:view` | `is_pmgm_active` |

### Server Actions (`performance/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `createGoal` | `pmgm.view_own_goals:edit` | Solo propio (own-only) |
| `sendFeedback` | `pmgm.give_feedback:edit` | |

### Permisos RBP (seeded)

| permission_key | Uso en codigo |
|----------------|---------------|
| `pmgm.give_feedback` | `can()` en performance/actions (sendFeedback) |
| `pmgm.manage_goal_plans` | Seeded, sin uso directo en `can()` |
| `pmgm.manage_team_goals` | Seeded, sin uso directo en `can()` |
| `pmgm.view_own_goals` | `can()` en performance/page + actions (createGoal) + sidebar |
| `pmgm.view_team_feedback` | Seeded, sin uso directo en `can()` |

### Tests

| Test | Tipo | Archivo |
|------|------|---------|
| Authz matrix (PMGM perms) | Integration | `__tests__/integration/authz-matrix.test.ts` |

---

## 5. TIH (Talent Intelligence Hub)

### Tablas y RLS

| Tabla | RLS | Politicas | Notas |
|-------|-----|-----------|-------|
| `skill_ontology` | ENABLE+FORCE | SELECT (all tenant), INSERT/UPDATE (admin-only); `no_hard_delete_authenticated` | CHECK en status y category — RESTRICTIVE `skill_ontology_module_active_insert` y `_update` con `rbp_module_write_active('tih')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64) — desde el PR 4b, sin el CHECK de `category`: la categoría es un código de la picklist `skill_category` y la revisa `picklist_codes_check` con la fecha de hoy (PR 4b, 2026-12-08, D65) |
| `job_role_skills` | ENABLE+FORCE | SELECT (all tenant), INSERT/UPDATE (admin-only); `no_hard_delete_authenticated` | PK compuesto (tenant, job_role, skill) — RESTRICTIVE `job_role_skills_module_active_insert` y `_update` con `rbp_module_write_active('tih')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64) — desde el PR 5d, `job_role_skills_mdf_references` (BEFORE INSERT OR UPDATE OF `job_role_id`) pide un rol activo y vigente hoy, leído FOR SHARE (23514 `mdf.reference_not_valid`); un requisito cuenta como uso del rol (PR 5d, 2026-12-10, D66) |
| `employee_skills` | ENABLE+FORCE | SELECT (own + `tih.employee_skills`, D47), INSERT (own, sin campos manager), UPDATE (own, column-level GRANT restringe manager_assessed_*); `no_hard_delete_authenticated` | PK compuesto (tenant, user, skill); funciones SECURITY DEFINER para manager assessment — RESTRICTIVE `employee_skills_module_active_insert` y `_update` con `rbp_module_write_active('tih')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64); `upsert_self_assessment` y `set_manager_assessment` revisan tih (`module.inactive`) |

### Rutas

| Ruta | Proteccion auth | `can()` | Module flag |
|------|----------------|---------|-------------|
| `/skills-hub` | `requireAuth()` | `tih.employee_skills:view` | `is_tih_active` |

### Server Actions (`skills-hub/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `updateSelfAssessment` | `tih.employee_skills:edit` | |
| `setManagerAssessment` | `tih.manager_assessment:edit` | Con targetUserId |
| `createSkill` | `tih.ontology:edit` | desde el PR 4b, `category` es un código de `skill_category` revisado por la base (PR 4b, 2026-12-08, D65) |
| `updateSkill` | `tih.ontology:edit` | desde el PR 4b, `category` es un código de `skill_category` revisado por la base (PR 4b, 2026-12-08, D65) |
| `updateJobRoleSkill` | `tih.job_requirements:edit` | Desde el PR 5d, un rol inactivo o fuera de vigencia se rechaza con su mensaje y el request id (PR 5d, 2026-12-10, D66) |

### Permisos RBP

| permission_key | Uso en codigo | Seeded |
|----------------|---------------|--------|
| `tih.employee_skills` | `can()` en page + actions + sidebar | Si (seed.sql, v2 format) |
| `tih.ontology` | `can()` en actions | Si (seed.sql, v2 format) |
| `tih.job_requirements` | `can()` en actions | Si (seed.sql, v2 format) |
| `tih.manager_assessment` | `can()` en skills-hub/actions (setManagerAssessment) | Si |
| `tih.self_assessment` | No se usa en codigo | Si |

> **Nota (v1 legacy):** Las migraciones `20261023070000_tih_skills_hardening.sql` y
> `20261023090000_rbp_tih_seeds.sql` contienen permisos TIH en formato v1
> (`tih.employee_skills.view`, `tih.ontology.view`, `tih.job_requirements.view` — tres
> segmentos con la accion incrustada en la clave). El codigo actual usa formato v2
> (`tih.employee_skills` + columna `action = 'view'`). Los registros v1 quedan como
> datos inertes en `role_permissions`; `seed.sql` y `createTenant()` usan solo v2.

### Tests

| Test | Tipo | Archivo |
|------|------|---------|
| TIH skills hub | Unit | `__tests__/tih-skills-hub.test.ts` |
| TIH RLS integration | Integration | `__tests__/integration/tih-rls-integration.test.ts` |

---

## 6. LMS (Learning Management System)

### Tablas y RLS

| Tabla | RLS | Politicas | Notas |
|-------|-----|-----------|-------|
| `lms_tenant_map` | ENABLE+FORCE | SELECT/INSERT/UPDATE (tenant isolation via `requesting_tenant_id()`); sin DELETE | Mapeo tenant Scalia ↔ Moodle — RESTRICTIVE `lms_tenant_map_module_active_insert` y `_update` con `rbp_module_write_active('lms')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64) |
| `lms_user_map` | ENABLE+FORCE | SELECT (own + `admin.manage_roles`, D47), INSERT/UPDATE (tenant isolation via `requesting_tenant_id()`); sin DELETE | Mapeo usuario Scalia ↔ Moodle — RESTRICTIVE `lms_user_map_module_active_insert` y `_update` con `rbp_module_write_active('lms')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64) |

### Rutas

| Ruta | Proteccion auth | `can()` | Module flag |
|------|----------------|---------|-------------|
| `/lms` | `requireAuth()` | `lms.access:view` | `is_lms_active` |

### Permisos RBP

| permission_key | Uso en codigo | Seeded |
|----------------|---------------|--------|
| `lms.access` | `can()` en lms/page + sidebar | Si (seed.sql, Employee role) |

### Tests

| Test | Tipo | Archivo |
|------|------|---------|
| LMS integration (Moodle) | Unit | `__tests__/lms-integration.test.ts` |
| LMS launch route | Unit | `__tests__/lms-launch-route.test.ts` |

---

## 7. ARCO (Acceso, Rectificacion, Cancelacion, Oposicion)

### Tablas y RLS

| Tabla | RLS | Politicas | Notas |
|-------|-----|-----------|-------|
| `arco_requests` | ENABLE+FORCE | SELECT (own como subject + `arco.manage`, D47), INSERT (admin-only), UPDATE (admin-only); sin DELETE | Funciones: `anonymize_user()`, `export_user_data()`, `scrub_personal_data()` — desde el 2026-12-28 (D10), `export_user_data()` pide una solicitud de acceso abierta para exportar a otra persona, y el disparador `users_personal_preferences_anonymize`, sobre `users`, borra las preferencias, los avisos y los favoritos de quien se anonimiza |

### Rutas

| Ruta | Proteccion auth | `can()` | Module flag |
|------|----------------|---------|-------------|
| `/admin-center/arco` | `requireAuth()` (y el layout de admin-center: `admin_center.access:view` y AAL2) | `arco.manage:view` | Ninguno |

Desde D62 (Fase 11, PR 1) `/admin/arco` redirige aquí y las acciones piden AAL2.

### Server Actions (`admin-center/arco/actions.ts`)

| Action | `can()` | Notas |
|--------|---------|-------|
| `createArcoRequest` | `arco.manage:view` | |
| `processArcoRequest` | `arco.manage:view` | |
| `exportUserData` | `arco.manage:view` | Recibe el id de la solicitud, que debe ser de acceso y estar abierta; la descarga queda en la bitácora, no así una llamada directa a la Data API (D10, 2026-12-28) |

### Permisos RBP

| permission_key | Uso en codigo | Seeded |
|----------------|---------------|--------|
| `arco.manage` | `can()` en page + actions; hub y ⌘K por `usableAdminTools` (D62) | Si |
| `arco.anonymize` | No se usa en codigo | Si |

### Tests

| Test | Tipo | Archivo |
|------|------|---------|
| AI anonymizer | Unit | `__tests__/ai-anonymizer.test.ts` |
| ARCO field permissions | Unit | `__tests__/arco-field-permissions.test.ts` |
| ARCO actions authz | Unit | `__tests__/arco-actions-authz.test.ts` |
| ARCO anonymization | Unit | `__tests__/arco-anonymization.test.ts` |
| Anonymize user (DB) | Integration | `__tests__/integration/anonymize-user.test.ts` |
| Archivo de exportación y sus errores | Unit | `__tests__/arco-export.test.ts` |
| Preferencias en la exportación y al anonimizar (DB) | Integration | `__tests__/integration/arco-preferences.test.ts` |

---

## 8. SDM (Succession & Development Management)

### Tablas y RLS

| Tabla | RLS | Politicas | Notas |
|-------|-----|-----------|-------|
| `talent_pools` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `no_hard_delete_authenticated` | — RESTRICTIVE `talent_pools_module_active_insert` y `_update` con `rbp_module_write_active('sdm')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64) |
| `talent_pool_entries` | ENABLE+FORCE | Tenant isolation via parent join (EXISTS on talent_pools); RESTRICTIVE `no_hard_delete_authenticated`; RESTRICTIVE `talent_pool_entries_closed` (`false` para anon y authenticated hasta la Fase 18a, D47) | — RESTRICTIVE `talent_pool_entries_module_active_insert` y `_update` con `rbp_module_write_active('sdm')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64) |
| `succession_plans` | ENABLE+FORCE | CRUD tenant isolation; RESTRICTIVE `no_hard_delete_authenticated` | — RESTRICTIVE `succession_plans_module_active_insert` y `_update` con `rbp_module_write_active('sdm')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64) |
| `succession_nominees` | ENABLE+FORCE | Tenant isolation via parent join (EXISTS on succession_plans); RESTRICTIVE `no_hard_delete_authenticated`; RESTRICTIVE `succession_nominees_closed` (`false` para anon y authenticated hasta la Fase 18a, D47) | — RESTRICTIVE `succession_nominees_module_active_insert` y `_update` con `rbp_module_write_active('sdm')`: con el módulo apagado no se escribe, ni por PostgREST (PR 3c, 2026-12-07, D64) |

### Rutas

Sin rutas implementadas aun (tablas existen pero no hay UI).

### Permisos RBP

| permission_key | Uso en codigo | Seeded |
|----------------|---------------|--------|
| `sdm.manage_succession` | No se usa en `can()` aun | Si |
| `sdm.nominate_successors` | No se usa en `can()` aun | Si |

### Tests

Sin tests dedicados.

---

## 9. Plataforma / Core

### Tablas y RLS

| Tabla | RLS | Politicas | Notas |
|-------|-----|-----------|-------|
| `tenants` | ENABLE+FORCE | SELECT (own tenant), UPDATE (owner-only via `has_app_role('owner')`); sin INSERT/DELETE para authenticated — desde el PR 2c el UPDATE pide `admin.manage_tenant` (edit) por RBP (PR 2c, #112, 2026-12-06, D63) | Module flags como columnas booleanas — desde el PR 3a, `is_*_active` son el valor efectivo de `tenant_modules` y solo los escribe su trigger; cualquier otra escritura se rechaza (`module.flags_derived`) (PR 3a, #115, 2026-12-06, D64) |
| `tenant_modules` | ENABLE+FORCE | SELECT con `admin.manage_modules` (view o edit) en su tenant; UPDATE solo de `enabled` para `prisma_app` con edit; sin INSERT ni DELETE para ningún rol de la app; `service_role` solo lee; guarda en la base (solo la plataforma licencia, sin licencia no se enciende, EC siempre encendido, dependencias) (PR 3a, #115, 2026-12-06, D64) | Licencia de la plataforma e interruptor del tenant; sin fila = nunca licenciado |
| `tenant_module_dependencies` | ENABLE+FORCE | SELECT para authenticated, `prisma_app` y `service_role`; solo migraciones escriben (PR 3a, #115, 2026-12-06, D64) | Vacía; una dependencia entra en la fase cuyo código lee otro módulo |
| `user_tenant_memberships` | ENABLE+FORCE | SELECT (own rows via `auth.uid()`); sin INSERT/UPDATE/DELETE para authenticated | CHECK: app_role IN (owner, hr_admin, manager, employee) |
| `user_settings` | ENABLE+FORCE | SELECT/INSERT/UPDATE (own, con validacion de membership activa) | active_tenant_id |
| `user_display_preferences` | ENABLE+FORCE | SELECT/INSERT/UPDATE de la fila propia en la empresa de la sesión, solo para `prisma_app` y por columna; sin DELETE para ningún rol; nada para anon, authenticated ni `service_role` (PR 7h-1, 2026-12-27, D18) | «Apariencia» (`/profile/appearance`): claro u oscuro, más contraste, movimiento y transparencia; una fila por persona y empresa — desde el PR 7h-2 (2026-12-28), también tamaño de letra (`font_size`) y densidad (`density`), con los mismos permisos por columna |
| `rate_limits` | Sin politicas user-facing | Solo service_role | Funciones SECURITY DEFINER |
| `workflow_object_type_modules` | ENABLE+FORCE | SELECT para authenticated, `prisma_app` y `service_role`; solo migraciones o la plataforma escriben; EC no se permite (CHECK) | Vacía: a qué módulo pertenece un tipo de objeto de workflow; con su módulo apagado, sus solicitudes quedan congeladas (PR 3c, 2026-12-07, D64, D61) |
| `workflow_object_types` | ENABLE+FORCE | SELECT para authenticated, `prisma_app` y `service_role`; ningún rol de la app escribe (solo migraciones y la plataforma); RESTRICTIVE `USING (false)` para DELETE | La lista cerrada de tipos de objeto que llevan workflow (D66, PR 5f): `ec_job_information`, `ec_compensation` y `ec_personal_information`, con su módulo; `workflow_object_type_modules` la referencia con FK compuesta y la guarda `workflow_definitions_object_type` exige un tipo de la lista en una definición nueva o en un cambio de tipo (`workflow.object_type_not_listed`) |
| `tenant_login_policies` | ENABLE+FORCE | Ninguna política permisiva todavía: ningún rol de la app la lee ni la escribe (solo `service_role` lee); RESTRICTIVE DELETE `USING (false)` para todos; la lee el hook como `postgres` (PR 6b-1, 2026-12-12, D68) | Una fila por tenant (backfill, `createTenant`, `seed.sql`); CHECKs de D68 (longitud 8–64, vencimiento NULL o 30–365, enumeraciones, escalones de bloqueo en orden); `policy_started_at` lo pone su trigger. SELECT y UPDATE con `admin.manage_login_policy` llegan en el PR 6b-3 — desde el PR 6b-3: SELECT para `prisma_app` con `admin.manage_login_policy` (view o edit) en su tenant y UPDATE de `password_min_length`, `password_require_symbol`, `password_max_age_days`, `mfa_required_for` y `updated_by` (igual a `current_app_user_id()`) con la llave (edit) y AAL2; anon y authenticated siguen sin privilegios (PR 6b-3, 2026-12-14, D68) |
| `account_security_states` | ENABLE+FORCE | RESTRICTIVE FOR ALL `USING (false) WITH CHECK (false)`; sin grants para anon, authenticated ni `prisma_app`; la lee el hook como `postgres` y la escribe el trigger de `auth.users` (PR 6b-1, 2026-12-12, D68) | Una fila por cuenta, solo cuando hay algo que guardar; sus escritores SECURITY DEFINER para `prisma_app` llegan en el PR 6b-2. El PR 6d-1 (2026-12-14, D68) le agrega `login_failures`, `login_failures_since`, `locked_until` y `lock_notified_at`, que escriben solo las funciones del bloqueo como `postgres` (ver `account_login_failures`) |
| `account_login_failures` | ENABLE+FORCE | RESTRICTIVE FOR ALL `USING (false) WITH CHECK (false)`; sin grants para anon, authenticated ni `prisma_app` (solo SELECT de `service_role`); sin DELETE para authenticated; la escriben solo las funciones del bloqueo como `postgres` (PR 6d-1, 2026-12-14, D68) | Una fila por cuenta y dirección IP: la IP como hash (base64url SHA-256, 43 caracteres, CHECK), nunca la dirección; fallas en la ventana fija de 15 minutos, escalón (0–5) y bloqueo de esa dirección; las filas de la cuenta sin fallas en más de un día se depuran al contar su siguiente falla. `account_security_states` gana `login_failures`, `login_failures_since`, `locked_until` y `lock_notified_at` (conteo y bloqueo de la cuenta completa y el último correo de aviso) |

### Rutas

| Ruta | Proteccion auth | `can()` | Module flag |
|------|----------------|---------|-------------|
| `/` | Publica | N/A | N/A |
| `/login` | Publica | N/A | N/A |
| `/dashboard` | `requireAuth()` | `ec.manage_employees:view` (KPIs opcionales) | Ninguno |
| `/profile` | `requireAuth()` | **NINGUNA** | Ninguno |
| `/mfa/enroll` | `requireAuth()` | N/A (flujo auth) | N/A |
| `/mfa/verify` | `requireAuth()` | N/A (flujo auth) | N/A |

### Auth Hooks y Funciones SECURITY DEFINER

| Funcion | Acceso | Proposito |
|---------|--------|-----------|
| `custom_access_token_hook(jsonb)` | `supabase_auth_admin` only | Inyecta tenant_id + app_role en JWT — desde el PR 2c, también `rbp_admin` (G4) (PR 2c, #112, 2026-12-06, D63) — desde el PR 6b-1, también `mfa_all`; sin `tenant_id` (y con `app_role` employee) en un token AAL1 de quien debe usar MFA (decisión 17); rechaza con 403 las reglas 1 a 3 del item 4; sin fila de política, MFA para todos (PR 6b-1, 2026-12-12, D68) |
| `requesting_tenant_id()` | authenticated, prisma_app | Lee tenant_id del JWT |
| `is_tenant_admin()` | authenticated, prisma_app | Verifica admin via role_grants v2 |
| `current_app_user_id()` | authenticated | Mapea auth.uid() a users.id dentro del tenant |
| `has_app_role(text)` | authenticated | Verifica app_role claim en JWT — desde el PR 2c ninguna política ni función la usa (PR 2c, #112, 2026-12-06, D63) |
| `write_audit_log(...)` | authenticated, service_role | Fuerza tenant/user de sesion |
| `insert_effective_record(...)` | authenticated | Hardened: tabla cerrada, format(%I), tenant forzado — autoriza por RBP (`ec.manage_employees`, `ec.manage_compensation`) y nadie escribe su propio sueldo ni su propio registro de puesto salvo `is_tenant_admin()` (PR 2c, #112, 2026-12-06, D63) |
| `rate_limit_consume(...)` | prisma_app | Rate limiting (D28): gasta un token y devuelve los segundos de espera |
| `rls_auto_enable()` | service_role | Event trigger auto-enable RLS en tablas nuevas |
| `rbp_visible_user_ids(text, rbp_action)` | authenticated | D47: usuarios que la sesión puede ver con una llave (unión de las poblaciones de sus grants) |
| `rbp_has_permission(text, rbp_action)` | authenticated | D47: si la sesión tiene una llave, sin importar la población |
| `rbp_context(uuid, uuid)` | prisma_app | D47: tenant, grants y permisos de un usuario para `can()` |
| `rbp_target_in_population(uuid, uuid, uuid, text)` | prisma_app | D47: si un usuario está en una población (`direct_reports`, `same_department`) de otro |
| `talent_scores(uuid[])` | authenticated | D47: calificaciones propias y de la población de `ec.manage_employees` |
| `directory_entries(uuid[])` | authenticated | D47: nombre, puesto y departamento vigentes del tenant, con `ec.view_org_chart` (42501 sin ella) |
| `rbp_holds_admin_permission(uuid, uuid)` | ninguno (la llama el hook) | Si la persona tiene un permiso de categoría admin, para el claim `rbp_admin` (PR 2c, #112, 2026-12-06, D63) |
| `session_account_tenant()` | prisma_app | Tenant, persona y suspensión de la cuenta de `sub` por `users.auth_uid`, para las rutas del paso MFA, la auditoría y el limitador sin tenant en el token (PR 6b-1, 2026-12-12, D68) |
| `record_password_change()` y su trigger en `auth.users` | ninguno (trigger) | Registra `password_changed_at` cuando cambia `encrypted_password`; nunca falla la escritura de Auth (WARNING) ni borra un cambio obligatorio (PR 6b-1, 2026-12-12, D68) |
| `login_policy_lockout_steps_valid(smallint[])` | prisma_app (el CHECK la ejecuta con el rol que escribe la fila) | El CHECK de los escalones de bloqueo (PR 6b-1, 2026-12-12, D68) |
| `tenant_login_policies_started_at()` | ninguno (trigger) | El trigger que pone `policy_started_at` (PR 6b-1, 2026-12-12, D68) |
| `login_policy_password_change_reach()` y `login_policy_accounts_without_mfa()` | prisma_app | Los conteos de las dos confirmaciones de «Contraseña e inicio de sesión»: las cuentas a las que llegaría `request_password_change_all()` y las cuentas activas sin factor verificado, del tenant de la sesión; 42501 sin la llave (edit), en AAL1 o sin tenant; 0 para un tenant suspendido (PR 6b-3, 2026-12-14, D68) |
| `login_locked(text, text)`, `record_login_failure(text, text)` y `record_login_success(text, text)` | prisma_app | El bloqueo del inicio de sesión (correo de la cuenta de Auth, hash de la IP): si el intento encuentra un bloqueo, contar una falla (con `ACCOUNT_LOCKED` como la plataforma al empezar un bloqueo y una fila con el tenant y los minutos si toca avisar por correo, una vez en 24 h) y reiniciar los conteos al entrar; un identificador sin cuenta no escribe nada (PR 6d-1, 2026-12-14, D68) |
| `locked_accounts()` y `unlock_account(uuid, inet, text)` | prisma_app | «Cuentas de usuario»: las cuentas bloqueadas del tenant de la sesión con `admin.manage_user_accounts` (view o edit) y AAL2, y su desbloqueo con la llave (edit) y AAL2, que escribe `ACCOUNT_UNLOCKED`; 42501 sin la llave, en AAL1 o con una cuenta de otro tenant (PR 6d-1, 2026-12-14, D68) |
| `login_lockout_account(text)` y `login_lockout_is_owner(uuid, uuid)` | ninguno (internas) | La cuenta de un correo y si es Owner (las tres llaves de la salvaguarda 3 de RBP), para las funciones del bloqueo (PR 6d-1, 2026-12-14, D68) |
| `rbp_module_active`, `rbp_population_user_ids`, `rbp_user_ids` | ninguno (internas) | D47: módulo activo por prefijo de llave y población, definida una sola vez |
| `tenant_modules_effective`, `tenant_modules_apply` y los triggers de D64 | ninguno (internas) | Valor efectivo de los módulos y su escritura en `tenants.is_*_active` (PR 3a, #115, 2026-12-06, D64) |
| `platform_write_audit_log(...)` | solo su dueño (la plataforma) | Fila de bitácora con la plataforma como actor (PR 3a, #115, 2026-12-06, D64) |
| `rbp_module_write_active(tenant_module)` | authenticated, prisma_app | Si el módulo está activo en el tenant de la sesión; lo llaman las políticas de escritura de las tablas de un solo módulo (PR 3c, 2026-12-07, D64) |
| `workflow_object_type_active(uuid, text)` | ninguno (interna) | Si el módulo del tipo de objeto está activo; la usan `workflow_my_request_ids`, `workflow_lock_request`, `workflow_start` y el outbox (PR 3c, 2026-12-07, D64) |
| `notification_outbox_freeze(uuid)` | worker_app | Libera una fila del outbox de un módulo apagado sin enviarla ni contar reintento; el siguiente relay usa un job id nuevo (`relay_generation`) (PR 3c, 2026-12-07, D64) |
| `mdf_records_in_use(text)` | authenticated, prisma_app | Los ids de los registros en uso de un objeto, para quien tiene su clave (view o edit); desde el PR 5c cuenta también los códigos guardados por un campo ligado al objeto (los motivos en EC) (PR 5b y 5c, 2026-12-09, D66) |
| `ec_event_reason_events()`, `event_reasons_event_guard()`, `picklist_field_bindings()` | ninguno (internas) | Los eventos que admite cada tabla de EC, la guarda del evento de un motivo en uso y la lista de campos ligados a una picklist o a un objeto; solo las leen los triggers SECURITY DEFINER (PR 5c, 2026-12-09, D66) — desde el PR 5e, `picklist_field_bindings()` lee el registro (`mdf_fields`) y es STABLE; sus 13 filas no cambian (PR 5e, 2026-12-10, D66) |
| `event_reasons_system()`, `event_reasons_seed_system(uuid)`, `event_reasons_absorb_legacy(uuid)`, `event_reasons_migrate_tenant(uuid)` | solo su dueño (la plataforma) | Los motivos del sistema con su evento, su siembra en un tenant (`createTenant`, `seed.sql`), el legado como motivos inactivos sin evento y la migración por tenant con su entrada de bitácora (PR 5c, 2026-12-09, D66) |
| `mdf_config_publish(uuid, timestamptz)` | prisma_app | Publica un borrador de la configuración de campos y retira la versión publicada en la misma transacción, con `MDF_CONFIG_PUBLISHED`; SECURITY DEFINER con `search_path` vacío; revisa el tenant, `admin.manage_object_config` (edit) y `requesting_aal2()` por sí misma, filtra cada sentencia por el tenant y rechaza un borrador que cambió desde que se revisó (PR 5e, 2026-12-10, D66) |
| `mdf_required_fields_check()`, `mdf_config_version_guard()`, `mdf_field_config_guard()` | ninguno (triggers) | Un campo que la versión publicada del tenant hace requerido, exigido al guardar en cada objeto `foundation` y elemento de EC (SECURITY DEFINER con `search_path` vacío; 23514 `mdf.field_required`; en UPDATE solo si el campo cambia; la plataforma no se revisa); las guardas de las versiones (número, solo endurece, una versión publicada o retirada no cambia) (PR 5e, 2026-12-10, D66) |
| `workflow_published_codes()` | authenticated, prisma_app | Los workflows publicados del tenant, código y nombre, para quien tiene `ec.manage_event_reasons` o `admin.manage_workflows` (view o edit); nadie más recibe filas (D66, PR 5f) |
| `workflow_stalled_requests()` | authenticated, prisma_app | Las solicitudes pendientes del tenant cuyo paso actual nadie puede aprobar, con el lugar del paso en la ruta, para quien tiene `admin.manage_workflows` (view o edit); sin las de un módulo apagado ni las que son sobre esa persona o que ella inició (D66, PR 5f) |
| `workflow_reassign(uuid, uuid, text)` | prisma_app | Reasigna un paso detenido a una persona que puede actuar: revisa la llave (edit) y `requesting_aal2()`, rechaza una solicitud sobre el administrador o que él inició, libera a los aprobadores del paso, avisa, y escribe el historial y `WORKFLOW_STEP_REASSIGNED` (D66, PR 5f) |
| `notification_template_publish(uuid, timestamptz)` | prisma_app | Publica un borrador del texto de un aviso y retira la versión publicada en la misma transacción: revisa el tenant, `admin.manage_notifications` (edit) y `requesting_aal2()`, rechaza una página vieja y escribe `NOTIFICATION_TEMPLATE_PUBLISHED` con el texto viejo y el nuevo (D66, PR 5g) |
| `notification_template_reset(text, text, uuid)` | prisma_app | Retira la versión publicada de un evento e idioma, así se envía otra vez el texto de la plataforma; conserva un borrador vivo; mismas revisiones; `NOTIFICATION_TEMPLATE_RESET` con el texto viejo (D66, PR 5g) |
| `notification_template_for(uuid, text)` | worker_app | El texto publicado del evento de una fila pendiente del outbox en un idioma, con el nombre de su workflow; el worker nunca lee la tabla (D66, PR 5g) |
| `tenant_email_locale(uuid)` | prisma_app | El `platform.locale` de un tenant, para que el editor diga en qué idioma se envían los avisos, como `tenant_time_zone()` de D42 (D66, PR 5g) |
| `notification_template_guard()`, `notification_template_session()` | ninguno (trigger e interna) | La guarda de las versiones (número, identidad y versión publicada inmutable) y la revisión de tenant, llave y AAL2 de las dos funciones de arriba (D66, PR 5g) |

### Module Flags

| Flag | Modulo | Usado en route guard |
|------|--------|---------------------|
| `is_ec_active` | Employee Central | Si (`/employees`, `/employees/[id]`, `/org-chart`) |
| `is_pmgm_active` | Performance & Goals | Si (`/performance`) |
| `is_sdm_active` | Succession & Development | **NO** |
| `is_rcm_active` | Recruiting | **NO** |
| `is_lms_active` | Learning Management | Si (`/lms`) |
| `is_onb_active` | Onboarding | **NO** |
| `is_comp_active` | Compensation | **NO** |
| `is_wfa_active` | Workforce Analytics | **NO** |
| `is_wfp_active` | Workforce Planning | **NO** |
| `is_tme_active` | Time Management | **NO** |
| `is_tih_active` | Talent Intelligence Hub | Si (`/skills-hub`) |
| `is_pos_mgmt_active` | Position Management | **NO** |

### Tests Core

| Test | Tipo | Archivo |
|------|------|---------|
| JWT claims | Unit | `__tests__/auth/claims.test.ts` |
| MFA policy | Unit | `__tests__/auth/mfa-policy.test.ts` |
| MFA enroll | Unit | `__tests__/auth/mfa-enroll.test.ts` |
| Middleware | Unit | `__tests__/auth/middleware.test.ts` |
| Sin caché entre peticiones (módulos y suspensión) | Unit + Integration | `__tests__/tenant-access-cache.test.ts`, `__tests__/integration/tenant-module-flags-cache.test.ts` (PR 3c, 2026-12-07, D64) |
| Cabecera del proceso web solo en pruebas | Unit | `__tests__/headers/web-process-header.test.ts` (PR 3c, 2026-12-07, D64) |
| La siguiente petición en los 2 procesos | E2E | `__tests__/e2e/two-processes.spec.ts` (job de Docker, PR 3c, 2026-12-07, D64) |
| Escrituras con el módulo apagado | Integration | `__tests__/integration/module-write-policies.test.ts` (PR 3c, 2026-12-07, D64) |
| Trabajo en curso congelado | Integration | `__tests__/integration/workflow-frozen-work.test.ts`, `apps/worker/__tests__/integration/frozen-outbox.test.ts` (PR 3c, 2026-12-07, D64) |
| Middleware location | Unit | `__tests__/middleware-location.test.ts` |
| Forbidden name | Unit | `__tests__/forbidden-name.test.ts` |
| Security headers | Unit | `__tests__/headers/security-headers.test.ts` |
| Rate limiting | Unit | `__tests__/rate-limit/check-rate-limit.test.ts` |
| Link owner script | Unit + Integration | `__tests__/scripts/link-owner.test.ts`, `__tests__/integration/link-owner.test.ts` |
| app_role constraint | Integration | `__tests__/integration/app-role-constraint.test.ts` |
| DB advisors | Integration | `__tests__/integration/db-advisors.test.ts` |
| MFA flow | Integration | `__tests__/integration/mfa-flow.test.ts` |
| S1 security hardening | Integration | `__tests__/integration/s1-security-hardening.test.ts` |
| Seed demo membership | Integration | `__tests__/integration/seed-demo-membership.test.ts` |
| Onboarding E2E | E2E | `__tests__/e2e/onboarding.spec.ts` |

---

## 10. Hallazgos Transversales

### Tablas Legacy / Sin Uso

| Tabla | Estado | Razon |
|-------|--------|-------|
| `job_informations` | LEGACY — no se usa en codigo | Reemplazada por `ec_job_information` (effective-dated). La tabla existe con RLS e indices activos pero ningun archivo en `apps/web/src/` la referencia. Desde D47 la cierra una RESTRICTIVE `job_informations_closed` (`false` para anon y authenticated). |
| `role_assignments` | DROPPED | Eliminada en `s1_deprecate_rbp_v1.sql`. Migrada a `role_grants` + `group_members` (RBP v2). |

### Rutas Sin Proteccion de Permisos RBP

> **Actualizacion (FASE B, 2026-10-31):** Las rutas previamente listadas aqui
> ahora tienen guardias `can()` + module flags. Ver secciones de cada modulo.

Las siguientes rutas estan dentro de `(protected)` pero no verifican `can()`:

| Ruta | Riesgo |
|------|--------|
| `/profile` | Sin restriccion (self-service, aceptado) |
| `/mfa/enroll` | Sin restriccion (flujo auth, aceptado) |
| `/mfa/verify` | Sin restriccion (flujo auth, aceptado) |

### Server Actions Sin `can()`

> **Actualizacion (FASE B, 2026-10-31):** Todos los Server Actions previamente
> listados ahora incluyen guardias `can()`. Ver secciones EC, PMGM, TIH.

No quedan Server Actions sin `can()` en rutas protegidas (excepto las de
allowlist: profile, MFA).

### Permisos Seeded Pero Sin Uso Directo en Codigo

> **Actualizacion (FASE B, 2026-10-31):** La mayoria de permisos EC/PMGM/TIH
> ahora se verifican con `can()`. Los que quedan sin uso directo son:

| permission_key | Modulo | Nota |
|----------------|--------|------|
| `ec.manage_org_structure` | EC | Seeded, sin ruta que lo consuma — desde el PR 5b la consumen «Gestionar datos» y `/api/mdf/export`, con `requires_admin_center` (D66) |
| `ec.manage_job_structure` | EC | Nueva en el PR 5d (view y edit): la consumen «Gestionar datos» (familias, roles y clasificaciones de puesto) y `/api/mdf/export`, con `requires_admin_center` (D66) |
| `ec.manage_positions` | EC | Seeded, sin ruta que lo consuma |
| `pmgm.manage_goal_plans` | PMGM | Seeded, sin UI de admin goals |
| `pmgm.manage_team_goals` | PMGM | Seeded, sin UI de team goals |
| `pmgm.view_team_feedback` | PMGM | Seeded, sin UI de team feedback |
| `sdm.manage_succession` | SDM | Seeded, sin rutas SDM |
| `sdm.nominate_successors` | SDM | Seeded, sin rutas SDM |
| `admin.manage_billing` | Admin | Seeded, sin UI billing |
| `admin.manage_tenant` | Admin | Seeded, sin UI tenant config — la política `tenants_owner_update` lo pide desde el PR 2c (PR 2c, #112, 2026-12-06, D63) |
| `arco.anonymize` | ARCO | Seeded, sin uso en `can()` |
| `tih.self_assessment` | TIH | Seeded, sin uso en `can()` |

### Permisos v1 Legacy en Migraciones (Inertes)

Las siguientes claves existen en `role_permissions` como datos insertados por
migraciones v1 (`20261023070000_tih_skills_hardening.sql` y
`20261023090000_rbp_tih_seeds.sql`). Usan el formato de 3 segmentos
(`module.resource.action`) que el codigo ya no consume — `can()` busca
`permission_key` de 2 segmentos (`module.resource`) + columna `action`:

| permission_key (v1) | Equivalente v2 |
|---------------------|----------------|
| `tih.employee_skills.view` | `tih.employee_skills` + action `view` |
| `tih.ontology.view` | `tih.ontology` + action `view` |
| `tih.job_requirements.view` | `tih.job_requirements` + action `view` |

Estos registros no causan conflicto (claves distintas). El seed.sql y
createTenant() solo usan formato v2.

### Datos Demo en Migraciones (deberian estar en seed.sql)

| Migracion | Datos |
|-----------|-------|
| `20261021234500_ec_position_and_foundation.sql` | 4 job families, 9 job roles, 9 classifications, 13 positions |
| `20261022040000_rbp_admin_center.sql` | 3 permission roles, 3 groups, 16 role_permissions, 5 system_configurations |
| `20261023010000_pmgm_user_visibility.sql` | 6 performance goals, 4 continuous feedbacks |
| `20261023020000_tih_talent_intelligence_hub.sql` | 12 skills, job_role_skill mappings, employee_skills |
| `20261023030100_auth_tenant_claims.sql` | user_tenant_memberships para demo auth users |
| `20261023040000_rbp_model_v2.sql` | Owner role, owner permissions, role_grants |
| `20261023050000_ec_foundation.sql` | 1 legal entity, 3 business units, 3 locations |
| `20261023050100_ec_effective_dated.sql` | ec_job_information, ec_compensation, ec_personal_information para 10 empleados |
| `20261023050300_seed_25_employees.sql` | 15 empleados adicionales (e11-e25) con historial completo |
| `20261023070000_tih_skills_hardening.sql` | TIH RBP permission seeds |
| `20261023090000_rbp_tih_seeds.sql` | TIH-specific groups, roles, role_permissions |
| `20261024030000_s1_deprecate_rbp_v1.sql` | Migracion v1 a v2 (convierte role_assignments a role_grants/group_members) |
| `20261028060000_normalize_app_roles.sql` | Fix demo seed membership |
| `20261028070000_admin_center_access_permission.sql` | admin_center.access permission |
| `20261029010000_arco_manage_permission.sql` | arco.manage permission |

### Module Flags Sin Route Guard

> **Actualizacion (FASE B, 2026-10-31):** `is_ec_active` y `is_pmgm_active`
> ahora tienen route guards. Solo quedan flags sin guard para modulos sin UI:

| Flag | Ruta que deberia proteger |
|------|--------------------------|
| `is_pos_mgmt_active` | Rutas de posiciones (cuando existan en UI) |

---

## Resumen

| Metrica | Valor |
|---------|-------|
| Tablas activas | 29 |
| Tablas legacy | 1 (`job_informations`) |
| Tablas con ENABLE+FORCE RLS | 29/29 |
| Tablas con RESTRICTIVE no_hard_delete | 22 |
| Tablas con RESTRICTIVE admin-only INSERT/UPDATE | 3 (`ec_personal_information`, `ec_compensation`, `ec_job_information`) |
| Funciones SECURITY DEFINER | 17 — cifra anterior; hoy son 56 en `public`, contadas contra la base local el 2026-12-06 con `rbp_holds_admin_permission` del PR 2c — 94 el 2026-12-08, contadas contra la base local con las migraciones del PR 4b (D65) |
| Rutas protegidas | 13 |
| Rutas con `can()` | 10 de 13 (excepto profile, mfa/enroll, mfa/verify) |
| Server Actions | 11 |
| Server Actions con `can()` | 11 de 11 |
| Permission keys seeded (v2) | 28 |
| Permission keys usados en codigo | 17 |
| Module flags definidos | 12 |
| Module flags en route guards | 4 de 12 (ec, pmgm, lms, tih) |
| Tests unitarios | 19 |
| Tests estaticos (can coverage) | 2 |
| Tests de integracion | 17 |
| Tests E2E | 1 |
| Migraciones con datos demo | 15 |
