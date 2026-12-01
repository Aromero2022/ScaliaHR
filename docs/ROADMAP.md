# Scalia HR — Roadmap

> **Nota:** El cierre de autorización (D12 — licenciamiento por módulo, `can()`
> en todas las rutas y acciones, caché por request, guards de flag de módulo y
> permisos completos en create-tenant) se ejecuta antes de la Fase 9a como
> prerrequisito de seguridad para todas las fases siguientes.

> **Regla de inversión (Principio 8):** nada que requiera pago se contrata hasta
> que las fases 9a–22 estén completas y probadas al 100 % en local. Todo lo que
> requiere pago vive en la Fase 23.
> Desde D55 ese rango incluye la Fase 22b (Reportes y People Analytics): las fases 9a–22b.

---

## Fases completadas

| Fase | Nombre | Estatus |
|------|--------|---------|
| 1–3 | BizX / Employee Central | Completada |
| 4 | Org Chart (EC) | Completada |
| 5 | SDM (Sucesión) | Completada |
| 6 | RBP + Admin Center | Completada |
| 7 | PMGM (Desempeño y Metas) | Completada |
| 8 | TIH (Talent Intelligence Hub) | Completada |
| 9a | Infraestructura local | Completada (PR #45, #48, #49 y #50; criterio de cierre verificado abajo) |
| 9b | Seguridad y rendimiento local | Completada (PR #51, #52, #53, #54 y #57; criterio de cierre verificado abajo) |
| 9c | Sistema de diseño y responsividad | Completada: cierre anotado el 2026-11-30, por decisión explícita del usuario fechada el 2026-11-29 (PR #60, #61, #62, #63, #64, #65, #67, #68, #69, #71, #72 y #87; investigación de la corrida completa en #90, #91, #92, #93 y #94; criterio de cierre verificado abajo) |

---

## Fases planificadas

| Fase | Nombre | Alcance |
|------|--------|---------|
| 9a | Infraestructura local (completada) | Dockerfile, /api/health, worker pg-boss en docker-compose, lib/email con React Email probado en Mailpit, middleware de tenant con *.localhost, db-remote-sync con reset bloqueado, export por tenant, prueba de restauración local y runbook. Todo corre gratis en local. |
| 9b | Seguridad y rendimiento local (completada) | Rate limiting activo, CSP sin unsafe-eval, server-only, caching por tenant, índices, paginación, logs estructurados en JSON, prueba de carga k6 contra Docker, Dependabot y escaneo de secretos. Errores genéricos con request id, sin rutas de debug, redacción de datos sensibles en logs, bitácora de solo inserción y zod en todas las Server Actions. |
| 9c | Sistema de diseño y responsividad (criterio de cierre pendiente: corrida completa de k6, D36) — actualizado el 2026-11-30: completada, por decisión explícita del usuario fechada el 2026-11-29 (ver el «Estado» de la Fase 9c) | Design tokens, layout y navegación responsive, búsqueda global ⌘K, reglas UX, accesibilidad WCAG 2.2 AA y biblioteca base de componentes, con axe y capturas en 3 breakpoints en CI. Todos los módulos siguientes se construyen sobre ella. |
| 10 | Workflows y Notificaciones | Motor de workflows configurable, notificaciones push/email/in-app, eventos de ciclo de vida del empleado; push por adaptador (local/prueba). Consume el correo y worker de la Fase 9a. |
| 11 | Admin Center base | CRUD de RBP, DPCS, Picklist Center, Import Employee Data, configuración de empresa con Theme Manager por tenant, permiso "Ver dato sensible", reporte de auditoría, política de login y reseteo de contraseña por RH. Desde la decisión del 2026-11-30: «Tomar Acción para…» sobre una persona y su ficha directa desde ⌘K, cuando `/api/colleagues` revise el permiso de cada resultado (D49, D59). Actualizado el 2026-12-01: también la configuración por rol de la tarjeta «Tomar acción» del Home Page (D59, Fase 10 PR 6b). Actualizado el 2026-12-01 (decisión del usuario): el Home Page (Manage Home Page), con su catálogo de tarjetas, mosaicos personalizados con texto enriquecido sanitizado, visibilidad por grupo y configuración versionada y transportable (D59). |
| 12 | Consola de plataforma y suscripciones | Catálogo de planes, alta de clientes, facturación por adaptador (local/prueba), consola del proveedor, acceso de soporte, tenants sandbox, canales de release y conversión demo → cliente. Desde D58: ambientes del cliente (DEV, TEST y PRD) con refresh y transporte de configuración, y calendario de releases. |
| 13 | API pública e integraciones | API REST versionada, API keys, OAuth2, webhooks salientes, documentación OpenAPI. Integraciones con terceros por adaptador (local/prueba). |
| 14 | Onboarding y Offboarding | Alta y preboarding, captura de datos fiscales, firma electrónica por adaptador (local/prueba), tareas por responsable, offboarding con revocación de accesos. |
| 15 | JPB + realineación de TIH | Job Profile Builder: biblioteca de atributos, escalas, tags, Growth Portfolio. Realineación de TIH como capa de skills. |
| 16 | PMGM v2 | Plantillas de formulario, rating scales, route maps, metas de desempeño. |
| 17 | 360 Multi-Rater | Evaluaciones multi-evaluador con formularios configurables y anonimato parcial. |
| 18a | Calibración y Sucesión | Calibración, performance vs. potencial, 9-box, talent pools, sucesión y organigrama de sucesión. Al abrir sus pantallas: políticas de lectura por población de RBP para `succession_nominees`, `talent_pool_entries` y `job_informations` (cerradas con RESTRICTIVE `false` desde D47) y una llave propia para las calificaciones de desempeño y potencial (hasta entonces, `ec.manage_employees`, D47). |
| 18b | Career Development y mentoring | Metas de desarrollo, Career Worksheet, rol objetivo, mentoring. |
| 19 | CPM y Feedback Continuo | Continuous Performance Management: check-ins periódicos y feedback continuo. Definir quién de RH ve el feedback no privado: desde D47, HR Administrator y Owner no tienen `pmgm.view_team_feedback` (mínimo privilegio); cuando el Admin Center deje editar RBP (Fase 11), cada cliente decide si se lo da. |
| 20 | Retención y Bloqueo (DRTM) + autoservicio ARCO | Data Retention & Transparency Module, incluido el autoservicio ARCO. |
| 21 | Time Tracking | Registro de tiempo, aprobaciones, integración con nómina por adaptador (local/prueba). Consume la API de la Fase 13. |
| 22 | RCM | Recruiting Management: requisiciones, candidatos, pipeline y ofertas. Al contratar un candidato, inicia el Onboarding de la Fase 14. |
| 22b | Reportes y People Analytics | Report Center (catálogo por tenant, carpetas y compartir por RBP), constructor de reportes de tabla y de varios dominios sin SQL libre, dashboards y tiles configurables en Admin Center, reportes estándar (headcount, altas y bajas, rotación, ausentismo, desempeño vs. potencial, avance de metas y embudo de RCM), reportes programados que distribuye el worker (correo por adaptador) y exportación CSV/XLSX/PDF desde el worker, con límite de filas y rate limiting. Seguridad heredada de RLS y de las poblaciones de RBP (D47); datos sensibles enmascarados sin "Ver dato sensible" y cada exportación en la bitácora. Consume las vistas de reporte versionadas de las fases 14–22 (D55). Entra en el requisito de entrada de la Fase 23, igual que 9a–22. |
| 23 | Lanzamiento a producción | Única fase con servicios de pago: dominio y Cloudflare, Supabase staging/producción en Pro, Railway, Resend, CI/CD y preview por PR, Sentry, uptime, réplicas, k6 en staging, respaldos diarios y proveedores reales detrás de los adaptadores. Requisito de entrada: fases 9a–22 completas y probadas en local. PITR y export por tenant solo con el primer cliente facturable. |

> **Vistas de reporte (D55):** cada módulo de las fases 14–22 expone sus datos en una vista de reporte versionada que consume la Fase 22b, y la construye en su propia fase. La de Employee Central (fases 1–3, ya construido) llega con la Fase 14 o con la 22b, lo que llegue primero.
>
> **Requisito de entrada de la Fase 23 (D55):** desde D55 es 9a–22b. La fila de la Fase 23, su sección y el Principio 8 dicen 9a–22, y se leen como 9a–22b.

---

## Fase 9a — Infraestructura local

Todo corre gratis en local (Docker + Supabase local). En esta fase no se crea ningún proyecto ni servicio remoto; su contratación ocurre en la Fase 23.

### Contenedor

- Dockerfile multi-etapa con output: "standalone", Node 22 LTS, usuario no root y turbo prune @scaliahr/web.
- Health check /api/health que valida la app y la conexión a la base de datos.
- Rollback documentado en un runbook (en local: volver a la imagen anterior en docker-compose).

### Worker en segundo plano

- Servicio separado en docker-compose para correos, workflows, jobs programados, exports por tenant e integraciones.
- Cola persistente en Postgres (pg-boss o equivalente) con reintentos, backoff y cola de errores (dead letter).

### Correo (lib/email)

- Módulo lib/email con plantillas React Email, multi-idioma y con la marca de cada tenant.
- Envío detrás de un adaptador: en local entrega en el Mailpit de Supabase local, donde se prueba cada plantilla. Resend se conecta al mismo adaptador en la Fase 23.

### Tenant por subdominio

- Middleware que resuelve el tenant por subdominio o por código de empresa, probado en local con *.localhost (`<cliente>.localhost`).

### Migraciones

- db-remote-sync con un modo producción que solo aplica migraciones; el modo reset queda bloqueado para producción (coherente con D7). El bloqueo se prueba en local, sin tocar ningún proyecto remoto.
- Migraciones compatibles hacia atrás (expand/contract).

### Respaldos

- Export lógico por tenant ejecutado por el worker, restaurable sin afectar a los demás tenants, probado contra Supabase local.
- Prueba de restauración local documentada (completa y por tenant).

**Criterio de cierre:** web y worker arrancan en Docker contra Supabase local, /api/health responde, cada plantilla de correo llega a Mailpit, `<cliente>.localhost` resuelve su tenant, el modo reset de db-remote-sync queda bloqueado para producción y una restauración local probada (completa y por tenant).

**Estado: completada** (PR #45, #48, #49 y #50). Cada punto del criterio se prueba en CI en cada PR:

| Punto del criterio | Evidencia |
|--------------------|-----------|
| Web y worker arrancan en Docker contra Supabase local | Job `docker`: `npm run local:up` construye y arranca ambas imágenes (D17) |
| /api/health responde | Prueba de humo de `local:up` y `health.test.ts` (D17) |
| Cada plantilla de correo llega a Mailpit | `email.test.ts` del worker (invitación, reseteo y notificación) y el correo de humo de `local:up` (D20) |
| `<cliente>.localhost` resuelve su tenant | `tenant-host.test.ts`: middleware real con sesiones reales; otro tenant, inexistente o suspendido reciben el mismo 404 (D21) |
| Reset de db-remote-sync bloqueado para producción | `db-sync-guard.test.ts` y `db-sync-modes.test.ts`, sin tocar proyectos remotos (D22) |
| Restauración local probada, completa y por tenant | `backup.test.ts` del worker: export por el worker, restauración por tenant con los demás intactos y restauración completa en sitio (D23) |
| Rollback a la imagen anterior en docker-compose | Simulacro del job `docker` y `docs/RUNBOOK.md` (D24) |

---

## Fase 9b — Seguridad y rendimiento local

Todo se prueba en local, contra el stack en Docker y Supabase local.

### Rate limiting

`lib/rate-limit.ts` y `check_rate_limit` ya existen, pero no se usan en ningún flujo.

- Conectarlo en login, MFA, reseteo de contraseña, alta de tenant, Server Actions de escritura y la API pública.
- Hacerlo fail-closed en login y MFA: hoy, si la RPC falla, deja pasar la petición.
- Permitir que la RPC funcione sin sesión, porque el login ocurre antes de autenticarse.
- Llave de límite por IP + tenant + usuario; responder 429 con Retry-After.
- Límites configurables por tenant desde Admin Center.
- Activar también los límites nativos de Supabase Auth (en local, en `supabase/config.toml`).

### Endurecimiento

- Quitar 'unsafe-eval' de la CSP y reemplazar 'unsafe-inline' en scripts por nonces.
- Poner productionBrowserSourceMaps: false de forma explícita.
- Proteger las llaves privadas con server-only y una regla de lint que impida importarlas en componentes cliente.
- Dependabot y escaneo de secretos en CI.
- Dejar en cero los advisors de seguridad y rendimiento de Supabase, evaluados contra la base local.

### Caching

- unstable_cache con tags por tenant para picklists, configuración de empresa, tema y catálogos de TIH/JPB; invalidar al guardar desde Admin Center.
- Caché de RBP entre peticiones: hoy no existe (D14: contexto de permisos solo por petición). Si algún día se agrega, la llave debe incluir tenant_id y debe invalidarse en cada cambio de role_grants, group_members o permisos, con un test que demuestre que un permiso revocado deja de valer de inmediato.
- Interfaz de caché lista para cambiar a Redis.
- Cachear unos segundos la consulta de tenant del middleware (D21), invalidando al suspender un tenant.

### Escalabilidad

- Prisma por el pooler (transaction mode) con límites de conexión definidos.
- Revisar índices sobre tenant_id y fechas efectivas; paginación obligatoria en listados.
- Prueba de carga con k6 contra el stack en Docker: 1,000 usuarios concurrentes en un tenant y varios tenants a la vez; objetivo p95 < 500 ms.

### Observabilidad

- Logs estructurados en JSON con request id y tenant id.
- Reporte de errores detrás de un adaptador: en local escribe en los logs JSON. Sentry se conecta al mismo adaptador en la Fase 23.

### Errores, logs y bitácora

- Mensajes de error genéricos al usuario con request id; el detalle solo en logs. `error.tsx` global sin stack trace. Hoy 16 respuestas de Server Actions devuelven al cliente el `error.message` de Supabase o Postgres, y no existe ningún `error.tsx`.
- Ninguna ruta de debug en el build de producción, con un test que lo verifique.
- Redacción de datos sensibles en logs (contraseñas, tokens, CURP, RFC, NSS, CLABE, salario).
- Bitácora de solo inserción: sin UPDATE ni DELETE desde la app. Hoy `audit_logs` solo se escribe vía `write_audit_log` y las políticas RESTRICTIVE ya bloquean UPDATE y DELETE; falta revocar TRUNCATE (siguiente viñeta) y cubrirlo con un test. La única excepción es la supresión ARCO de D10 (`anonymize_user`), que corre en la base y reemplaza datos personales.
- Revocar TRUNCATE a `anon`, `authenticated` y `prisma_app` en las tablas de `public`, con un test: TRUNCATE ignora RLS, y hoy esos roles lo tienen en 37 de las 38 tablas por los grants por defecto de Supabase (también los repite `scripts/db-reset-sync.sh`).
- Validación con zod en servidor en todas las Server Actions (verificar las existentes). Hoy validan con zod las de ARCO, empleados, skills-hub y `createTenant`; faltan `performance/actions.ts` (lee `FormData` sin esquema) y `lib/tenant/actions.ts` (regex manual, aunque D2 dice Zod). `lms-sync`, `provision-tenant` y `get-module-flags` llevan `"use server"` sin ser acciones de cliente: quitárselo o validarlas también.

**Criterio de cierre:** prueba de carga k6 contra Docker aprobada, rate limiting activo y probado, CSP sin unsafe-eval, ninguna llave privada importable desde componentes cliente y un error forzado visible en los logs JSON con su request id y tenant id. Además: ninguna Server Action sin zod, ningún mensaje de error interno visible para el usuario, el test de rutas de debug pasando sobre el build de producción y TRUNCATE revocado.

**Estado: completada** (PR #51, #52, #53, #54 y #57). Cada punto del criterio se prueba en CI en cada PR:

| Punto del criterio | Evidencia |
|--------------------|-----------|
| Prueba de carga k6 contra Docker aprobada | `npm run load:test` (D36): 1,000 usuarios en un tenant y 50 en cada uno de otros tres al mismo tiempo, con 20–40 s entre páginas (modelo de carga de D36): p95 217 ms en estado estable, 0 % de fallos y ninguna página con empleados de otro tenant. Con 2–6 s entre páginas, un proceso web aguanta unos 180 usuarios (p95 209 ms); más allá se escala con réplicas en la Fase 23. El job `docker` de CI corre una versión corta en cada PR |
| Rate limiting activo y probado | `rate-limiting.test.ts` contra Supabase local y `rate-limit-coverage.test.ts`, que con el parser de TypeScript falla si una Server Action o ruta HTTP no gasta un token, también en la forma `export const x = async () =>` (D28, D39) |
| CSP sin unsafe-eval | `csp.test.ts` y el paso del job `docker` que revisa el nonce de cada script de `/login` en la imagen de producción (D29) |
| Ninguna llave privada importable desde componentes cliente | `import "server-only"` en los módulos privilegiados y la regla de lint propia, con `no-server-only-in-client.test.ts` (D30) |
| Error forzado visible en los logs JSON con su request id y tenant id | `error-logging.test.ts` contra Supabase local (D27) |
| Ninguna Server Action sin zod | `zod-coverage.test.ts` (D31, con el parser compartido de D39) |
| Ningún mensaje de error interno visible para el usuario | `no-error-leaks.test.ts` y `safeError()` (D27) |
| Test de rutas de debug pasando sobre el build de producción | `scripts/check-prod-build.mjs` sobre el build de producción en el job Lint · Types · Tests · Build (D32) |
| TRUNCATE revocado | `db-privileges.test.ts`, desde la Data API y desde una conexión de la app (D25) |

---

## Fase 9c — Sistema de diseño y responsividad

Base visual y de interacción sobre la que se construyen todos los módulos desde la Fase 10. Corre en local, sin servicios de pago (Principio 8). Decisión de arquitectura: D19.

### Design tokens

- Design tokens como variables CSS: color, tipografía, espaciado en múltiplos de 4, radios y sombras. Tailwind consume los tokens.
- Espaciado de formularios: label→input 8px, input→ayuda 4px, entre campos 20px, entre secciones 24px.
- Hecho en el PR 1 (D40): tokens semánticos con Tailwind 4 sin paleta por defecto, preset Clean como datos con claro, oscuro y alto contraste derivado, `data-theme` y `data-contrast` sin parpadeo, Inter autohospedada (OFL) y la migración de todos los colores literales.

### Layout y navegación

- Layout Holy Grail / Two Column.
- Navegación: sidebar completo colapsable en escritorio, riel de íconos en tablet y dock inferior de máximo 5 íconos con texto en móvil.
- Búsqueda global con ⌘K. Hecho en el PR 6b (D49): personas y destinos del menú; una persona abre el directorio en ella, por id desde el PR 6c (`/employees?person=<uuid>`, nunca un correo en la URL). Las acciones ("Tomar Acción para…") entran con el motor de workflows (Fase 10) o con el Admin Center (Fase 11), y con ellas la ficha directa de la persona, cuando `/api/colleagues` revise el permiso de cada resultado. Desde el PR 5 de la Fase 10 (D59, «Also: workflow actions in ⌘K»), ⌘K busca también en «Mis pendientes» y ejecuta aprobar, devolver, rechazar y comentar con confirmación; «Tomar Acción para…» sobre una persona y la ficha directa siguen abiertas. Por decisión del 2026-11-30, esas dos entran en la Fase 11 (Admin Center y RBP).
- Nombres del menú sin códigos de módulo (hoy "Inicio (BizX)", "Talent Hub (TIH)", "Admin Center"). Hecho en el PR 4 (D43): Inicio, Empleados, Mi perfil, Organigrama, Desempeño, Formación, Habilidades, Derechos ARCO y Administración, desde `lib/i18n/es-MX.ts`; un test fija los nombres y que cada etiqueta corta del dock coincida con su nombre largo. "Talento" queda reservado para Sucesión y Calibración (Fase 18a).
- Hecho en el PR 2 (D41), salvo ⌘K: shell con landmarks y enlace para saltar al contenido, sidebar colapsable desde 1280 px, rail de 768 a 1279 px y dock de 5 entradas con diálogo "Más" bajo 768 px, todo con la misma lista filtrada por módulo y RBP; sin scroll horizontal a 320 px.

### Responsive

- Grid con auto-fit, clamp() con texto de cuerpo mínimo 16px, container queries para widgets, min(100% - 2rem, 65ch) en textos largos, flex-wrap + gap en chips y aspect-ratio en fotos y video.
- Dashboard de 1 a 4 columnas; tablas que se vuelven tarjetas en móvil; formularios largos por pasos. Las tablas que se vuelven tarjetas quedaron hechas en el PR 4 (D43, `Table`, adoptada en empleados). El grid del dashboard y los formularios largos por pasos quedaron hechos en el PR 6d (D51): "Mi Información" y "Mis Objetivos (PMGM)" lado a lado a 1280 px y en una columna a 768 y 360 px, con columnas en `rem` (con dos widgets, una o dos columnas; más columnas llegan con más widgets), y "Actualizar información personal" en tres pasos.

### Reglas UX

- Un solo botón primario por pantalla. Desde el PR 4 (D43) un test estático lo exige por vista, con la regla exacta en D43.
- Áreas táctiles de 44px. Quedan por debajo el buscador de empleados (42 px) y el formulario de límites de Administración (28–30 px), que el PR 4 no tocó; cumplen el mínimo de 24 px de WCAG 2.5.8. El buscador, PersonSearch y el menú de "Tomar Acción" miden 44 px desde el PR 6b (D49); el formulario de límites, en la Fase 11.
- Skeletons en cargas mayores a 400 ms. Hecho en el PR 4 (D43): `Skeleton` en `(protected)/loading.tsx`, con el retraso solo en CSS. Visto en el navegador en el PR 5 (D44): con la respuesta de una navegación retenida 2 s por el e2e, aparece en la página a los 26 ms, se hace visible 417 ms después y sin brillo con movimiento reducido.
- Menús que solo muestran módulos contratados (D12) y permitidos por rol (RBP). El sidebar actual ya filtra por flag de módulo y por `can()` (D14); el riel y el dock usan el mismo filtro.
- Fechas con formato local y la zona horaria del tenant (hoy se muestran ISO crudas: "2026-01-01T00:00:00+00:00"). Hecho en el PR 3 (D42): todas las fechas se formatean en el servidor con `Intl.DateTimeFormat("es-MX")`; los momentos con la zona del tenant (`platform.timezone`, respaldo America/Mexico_City) y reloj de 12 horas, y las fechas sin hora sin convertir de zona. Los componentes cliente reciben texto y un test estático impide que formateen fechas.
- Reglas de redacción (D48, PR 6a): los textos que saludan o se dirigen a una persona concreta, o concuerdan con ella, no llevan género ("Te damos la bienvenida, Ana"); las etiquetas de rol y de campo usan el genérico estándar de RH en México ("Jefe directo", "Empleados", "administrador"); la interfaz habla de tú. Un test estático revisa los saludos con género y las formas de usted más comunes.
- Textos de la UI en un solo módulo, `lib/i18n/es-MX.ts` (D42). El PR 4 (D43) movió desempeño, roles y permisos, el panel de ARCO y Administración. Las que siguen en español fuera del módulo (Habilidades, verificación MFA, los diálogos de cambios del empleado, la página de ARCO, los límites de solicitudes, Formación y los buscadores) pasan cuando se toquen.

### Accesibilidad (WCAG 2.2 AA)

- Labels visibles (nunca solo placeholder).
- Foco visible.
- Navegación completa con teclado.
- Zoom al 200 % sin romper el layout. Hecho en el PR 5 (D44): cada pantalla a 640 px (reflow) y a 1280 px con la raíz al 200 %, sin scroll horizontal, sin texto cortado ni encimado y sin navegación fuera de la ventana; las rejillas cuentan sus columnas en `rem`. Hecho en el PR 6b (D49): la navegación de solo íconos (sidebar contraído y rail) con la raíz al 200 %, con la lista desplazable y los tooltips en la capa superior (Popover API) según 1.4.13.
- prefers-reduced-motion respetado (framer-motion con useReducedMotion). framer-motion todavía no está en el repo; se agrega en esta fase. Hecho en el PR 6d (D51): `motion/react` (paquete `motion` 14.14.0) con `useReducedMotion` y `MotionConfig reducedMotion="user"`; con movimiento reducido el toast y el paso nuevo no se mueven ni se desvanecen, y el e2e lo prueba muestreando sus cuadros.
- PersonSearch (D38) como combobox accesible: role=combobox, listbox con aria-activedescendant, navegación con teclado y anuncio de resultados. Hecho en el PR 6b (D49), con el anuncio en una región polite con debounce y el mensaje seguro ante un 429.
- `<html lang>` en "es-MX" (hoy "en"; WCAG 3.1.1) y textos de la UI en español: "Sign in", "Password", "PERFORMANCE SCORE", "ON TRACK", estados como "ACTIVE". El `lang` quedó hecho en el PR 2 (D41). Los textos quedaron hechos en el PR 3 (D42): login, metadatos, dashboard, perfil, empleados, organigrama y alta de MFA en español desde `lib/i18n/es-MX.ts`, y los estados de la base traducidos al mostrarlos con las etiquetas de todos los enums; un test estático falla si vuelve un texto en inglés conocido.

### Credenciales demo en el login

- La pantalla de login muestra "Demo: elena.martinez@acme.dev / Demo1234!" sin condición, también en la imagen de producción. Que solo aparezca con una variable explícita de demo local, apagada por defecto, con un test que lo verifique en el build de producción.
- Hecho en el PR 2 (D41): la pista sale de `SCALIA_DEMO_LOGIN_HINT`, variable del servidor apagada por defecto e ignorada en producción si `APP_BASE_URL` no es local; `check:prod-build` falla si el bundle del cliente trae la contraseña o el correo demo, y CI revisa que el `/login` de la imagen no la muestre.

### Biblioteca base

- Botón, input, stat card, tabla, modal, toast, skeleton y agenda de día y hora con la zona horaria del tenant visible y aria-labels.
- Hecho en el PR 4 (D43), salvo la agenda de día y hora, que entra con su primer consumidor (Fases 10 y 21): `components/ui/` con Button, Field, Dialog sobre `<dialog>` nativo, StatCard, Badge, Table que se vuelve tarjetas bajo 768 px, Toast y Skeleton, adoptados en las pantallas que toca el PR; un test estático limita a un botón primario por vista y otro impide modales hechos a mano fuera de `components/ui/`.
- El PR 5 (D44) trajo axe en CI, el e2e real de Playwright y las capturas de cierre a 360, 768 y 1280 px. Antes del PR 6, una corrección (D45): la ficha del empleado vuelve a mostrar la información laboral, con unidad de negocio y entidad legal desde el departamento, y ninguna consulta que falla se muestra como "sin datos". Después, dos PR de seguridad: D46 (sin borrado desde la Data API; ids validados con `z.guid()`, así que "Tomar Acción" y "Evaluar" guardan con datos demo) y D47 (lectura de datos personales, de sueldo y de RBP según la población de RBP). Sigue el PR 6, partido en tres, uno a la vez:
  - **6a** (D48): reglas de redacción (saludo neutro "Te damos la bienvenida, Ana", tú en toda la interfaz, "Solo lo propio" para la población `self`; las etiquetas de rol y de campo se quedan en el genérico de RH: "Jefe directo", "Empleados", "administrador") con un test estático, y un solo botón "Tomar Acción": el menú abre el diálogo en la opción elegida y el foco vuelve al botón.
  - **6b** (D49): el menú de "Tomar Acción" como botón de menú de ARIA (teclado completo, 44 px y estado de carga sin doble clic); PersonSearch como combobox accesible (el número de resultados se anuncia con `aria-live` polite y con debounce; un 429 de `/api/colleagues` muestra el mensaje seguro, no "sin resultados") y el buscador de empleados a 44 px; ⌘K con personas y destinos del menú; la navegación de solo íconos con la raíz al 200 %, con tooltips en la capa superior (Popover API) que cumplen WCAG 1.4.13 (aparecen con el cursor y con el foco, se cierran con Esc, siguen visibles si el cursor pasa al tooltip) ligados con `aria-describedby`, en el e2e con teclado. Desde este PR, el k6 de CI se compara con la mediana de las últimas 3 corridas de `main` y bloquea si la supera en más de 20 % en dos corridas seguidas o si pasa de 500 ms (D36).
  - **6c** (D27, D38 y D49): privacidad de las búsquedas. ⌘K abre el directorio por id (`/employees?person=<uuid>`, validado con `z.guid()` dentro del tenant), `/api/colleagues` recibe la búsqueda por POST (solo JSON y desde el mismo host: 415, 403 con request id y 400 para un cuerpo inválido) y los logs enmascaran correos; el `?q=` del buscador de empleados se queda en la URL como exposición conocida (D27).
  - **6d** (D51): `motion/react` con movimiento reducido (licencia MIT anotada en D51 y en la fila de licencias; `check:prod-build` reporta cuánto crece el JS inicial y, si pasa de 30 KB gzip, se propone otra opción antes de seguir; lo que no se ve con `prefers-reduced-motion` se prueba en el e2e), el grid del dashboard y los formularios largos por pasos (cada paso con un título que recibe el foco al cambiar de paso y errores anunciados; al enviar, el servidor valida el objeto completo). Medido a mano con `--baseline` contra `main` (en CI corre sin baseline; D51): el JS inicial de las páginas protegidas crece entre 18.6 y 18.8 kB gzip y el de la ficha del empleado, que también lleva los pasos, 20.3 kB, bajo los 30 KB.

### Pruebas

- axe en CI.
- Capturas en 3 breakpoints: 360, 768 y 1280 px (Playwright ya está en `apps/web`).
- Hecho en el PR 5 (D44): `npm run e2e` corre en el job Docker después de `local:up`, contra la imagen de producción: login de empleada, login de admin con MFA, alta obligatoria de MFA, todas las páginas protegidas, los tres diálogos y "Más" con el teclado, zoom, el skeleton y axe en claro y oscuro con los diálogos abiertos (falla con cualquier violación de wcag2a, wcag2aa, wcag21a, wcag21aa y wcag22aa; sin reglas desactivadas). Cuentas de prueba creadas y borradas en cada corrida, y artefactos escaneados en busca de la contraseña y los secretos TOTP antes de subirlos.

**Criterio de cierre:** axe sin errores en las pantallas existentes y las 3 capturas aprobadas. axe sin errores quedó verificado en CI con el PR 5 (D44), y sus capturas quedaron aprobadas (`docs/capturas/9c-pr5/`). Las del PR 6d (los tres pasos de "Actualizar información personal" y el inicio con su grid, a 360, 768 y 1280 px, en claro y oscuro) están en `docs/capturas/9c-pr6d/`.

**Estado: Completada, por decisión explícita del usuario fechada el 2026-11-29 (cierre anotado el 2026-11-30).** El cierre y los pendientes de la fase están en las dos últimas viñetas de esta sección. El estado que sigue es el anterior y queda como historia.

**Estado: Criterio de cierre pendiente: corrida completa de k6 (D36).** Actualización de estado, anotada en el PR de D57 (#88) el 2026-11-27. Los PR de la fase al 2026-11-27 son #60, #61, #62, #63, #64, #65, #67, #68, #69, #71, #72 y #87. axe sin errores y las 3 capturas quedaron verificados (filas «axe sin errores…» y «Las 3 capturas aprobadas»). El push de #87 a `main` (42bf78d, run 46033928243) pasó en verde, con la razón D56 en 1.0090. Falta la corrida completa de k6 que D36 y la sección 9 de `docs/RUNBOOK.md` piden al cerrar cada fase (fila «Corrida completa de k6 al cerrar la fase»):
- Cifras: dos corridas el 2026-11-27 con 1,150 usuarios y 20–40 s entre páginas dieron un p95 de las páginas en estado estable de 1.23 s y 2.0 s. El límite es 500 ms, y al cerrar 9b D36 midió 217 ms con la misma carga.
- Máquina: un contenedor de 4 vCPU (Intel Xeon a 2.30 GHz) y 15 GB, con la pila y k6 en la misma máquina. Es la misma especificación que la corrida del cierre de 9b (4 vCPU y 15 GB); D36 no anota el modelo de CPU de aquella.
- Sus límites: k6, Postgres y Docker compiten por los mismos 4 vCPU con el proceso web, que a unas 34.5 peticiones/s está cerca de su capacidad (D36 cita unas 40 páginas/s con p95 < 500 ms). Las dos corridas idénticas difieren en 0.8 s, así que una corrida en esta máquina no separa el código del ruido de la máquina. Ese era el límite de las dos corridas del 2026-11-27; la A/B del 2026-11-28 sí lo separa (viñeta de abajo).
- La fase se cierra cuando la investigación abierta en D36 tenga resultado y el usuario decida el cierre. Según la regla de D36, una investigación se cierra cuando su causa queda escrita en D36 o cuando el usuario acepta el nivel nuevo con una decisión anotada allí. El resultado del 2026-11-28 todavía no cumple esa regla: la causa está acotada al código, pero falta aislarla (D36). (Actualizado más abajo, en la actualización de estado del 2026-11-28 del PR «D36: aislar el costo por página de D43 (9c)»: la parte principal quedó identificada.)
- Resultado de la investigación (D36, 2026-11-28): la causa está acotada al código. En esta máquina el código separa los árboles; un par de corridas anterior en otra máquina sugiere que la máquina cambia el tamaño de la diferencia, pero ese par no es una A/B. En una A/B en la misma máquina (ABBA y BAAB, con la corrida completa del RUNBOOK), el árbol del cierre de 9b (ae25e87) dio p95 de 137 a 308 ms y main (2b7a677) de 5.7 a 7.6 s; ln de la razón +3.52, con intervalo al 95 % de +2.28 a +4.75 (t de Student, 2 grados de libertad). Las 4 pasadas de B quedaron arriba de 5.6 s y las 4 de A abajo de 310 ms. La bisección pone el salto visible en D43 (94e2020), sobre un margen que ya era menor en D42 (298 y 523 ms; D40 y D41 no se midieron por separado): el proceso web se satura (inferido del CPU y de la cola, sin una medida directa; D36) y deja de atender las peticiones que pide la carga. La investigación sigue abierta: qué parte lo causa se aísla en un PR propio que queda propuesto en D36, para decisión del usuario, igual que qué hacer después; la fase sigue con su criterio de cierre pendiente.
- Actualización de estado (2026-11-28, PR «D36: aislar el costo por página de D43 (9c)»): por decisión del usuario del 2026-11-27 (opción 1; la configuración de la corrida completa no cambia), la parte principal de D43 quedó identificada y confirmada en la corrida completa, no toda (D36). La mayor parte del costo por página de D43 es el render doble de las filas de `Table` en /employees (cada fila como fila de tabla y como tarjeta): del 63 al 73 % de lo que D43 sube en /employees y del 59 al 62 % de la mezcla, frente a D42, medido por ruta a 15 peticiones/s con el CPU del cgroup del contenedor web, una corrida por variante. `(protected)/loading.tsx` es una segunda parte, indicativa (del 31 al 36 %); no se confirmó en tres rondas el 2026-11-29 (D36); `ToastProvider` y el diccionario es-MX no mostraron algo medible en una corrida. En la corrida completa (ABBA y BAAB, en la máquina de 2.10 GHz de la investigación, no en la de 2.30 GHz de las corridas del 2026-11-27), 94e2020 con cada fila renderizada una vez bajó el p95 de 1.6–8.7 s a 218 ms–1.32 s, más bajo en los 4 pares: ln de la razón −2.03, con intervalo al 95 % de −2.99 a −1.07 (t de Student, 2 grados de libertad, intervalo amplio); 3 de sus 4 pasadas quedaron bajo 500 ms. El PR que lo corrige queda propuesto en D36, para decisión del usuario. La fase sigue con su criterio de cierre pendiente: la corrida completa de k6 bajo 500 ms. (Actualizado más abajo, en la actualización de estado del 2026-11-28 del PR «D43: `Table` renders each row once (9c)»: la corrección se hizo y su corrida completa no pasó. Lo confirmado en la corrida completa fue el candidato frente a su árbol, 94e2020; la corrección no se separó de main.)
- Actualización de estado (2026-11-28, PR «D43: `Table` renders each row once (9c)»): por decisión del usuario del 2026-11-28 (un solo marcado que es fila de tabla desde `md` y tarjeta abajo, por CSS, con roles de tabla explícitos), `Table` renderiza cada fila una sola vez. La corrida completa de la corrección no pasó: en una A/B ABBA y BAAB contra main (b5d5458), con los valores del RUNBOOK, sus 4 pasadas dieron p95 de 5.50 a 17.7 s y las de main de 6.12 a 26.2 s; ln de la razón −0.21, con intervalo al 95 % de −2.82 a +2.40 (t de Student, 2 grados de libertad). En esta máquina la corrida completa no separa la corrección de main, y las 8 pasadas saturan el proceso web. Con el proceso saturado, el p95 depende sobre todo del punto de saturación y del orden de las pasadas: el intervalo no informa, y no prueba que los dos árboles sean iguales. Por ruta, a 15 peticiones/s, /employees queda 16.5 % sobre D42 y 13.1 % bajo main; la meta era D42 ±5 %. En las rutas que la corrección no cambia, la diferencia contra main varió de −19 a +29 % por ronda, del mismo orden que la de /employees (D36). La máquina tiene el mismo modelo que la de la mañana, pero en esta serie D42 midió de 13 a 15 % más lento por ruta que en la serie de la mañana (el contenedor se reinició entre las dos; la causa no se midió); en ella D42 tal vez tampoco pasaría la corrida completa (inferido del CPU, no medido; D36). La investigación de D36 sigue abierta, por decisión del usuario hasta que pase la corrida completa de la corrección. La siguiente parte propuesta es `(protected)/loading.tsx`, para decisión del usuario. La fase sigue con su criterio de cierre pendiente.
- Actualización de estado (2026-11-30, PR «D36: corrida completa de main con esqueletos en esta máquina (9c)», #94): (Reemplazado el 2026-11-29: el esqueleto de cliente se descartó; los esqueletos se quedan como en main.) En esta máquina (Intel Xeon a 2.30 GHz, 4 vCPU), main con `(protected)/loading.tsx` y los esqueletos pasa la corrida completa contra ae25e87 (ABBA y BAAB, valores del RUNBOOK): sus 4 pasadas de 236 a 374 ms, bajo 500 ms, con 83 a 89 % de CPU web. El criterio de la 9c se cumple en esta máquina, para la decisión de cierre del usuario; la fase no se marca como completada. Quitar `loading.tsx` no ahorra CPU por ruta. La memoria web de los árboles posteriores a D43 queda anotada (D36).
- Actualización de estado (2026-11-30, PR «9c: cierre de la fase (D36)»): **la fase queda completada** por decisión explícita del usuario fechada el 2026-11-29, con la corrida de #94 (`d36-main-ab`: main con los esqueletos, sus 4 pasadas de 236 a 374 ms contra el límite de 500 ms, y ae25e87 de 83 a 94 ms, en un contenedor de 4 vCPU con Intel Xeon a 2.30 GHz). La investigación de D36 queda cerrada con sus causas escritas allí: el render doble de las filas de `Table` (corregido en #92), `(protected)/loading.tsx` descartado como causa (`d43-noload`) y la dependencia de la máquina (#92 frente a #93 y #94; el resultado depende de la máquina y el mecanismo no está establecido). La máquina y el árbol de referencia de la corrida de cierre quedan en `docs/RUNBOOK.md`, sección 9. Los PR de la fase son #60, #61, #62, #63, #64, #65, #67, #68, #69, #71, #72 y #87; el estado se anotó en #88; la investigación de la corrida completa se hizo en #90, #91, #92, #93 y #94; y este PR la cierra.
- Pendientes de la 9c, con la fase a la que pasa cada uno (cierre del 2026-11-30):
  - La pasada manual de /employees con NVDA, VoiceOver y TalkBack (axe corre en el e2e, pero no reemplaza a un lector de pantalla; observación de la revisión del cierre): Fase 10.
  - Un e2e más completo de `Table`: hoy `table.spec.ts` cubre /employees con la cuenta admin a 1280, 768, 360 y 320 px; faltan el borde de 767 y 769 px, cuentas que no son admin, `?page=2`, `?q=` y el estado vacío (observación de la revisión del cierre): Fase 10.
  - Pruebas propias de `scripts/perf`: `analyze-ab.mjs`, `pass-stats.mjs` y `summarize-routes.mjs` no tienen pruebas, y ningún script revisa el árbol de referencia bajo 500 ms ni la misma máquina en todas las líneas (`docs/RUNBOOK.md` sección 9; observación de la revisión del cierre): mantenimiento, fuera de una fase.
  - Un perfil de heap bajo la carga completa, por la memoria web de main: de 883 a 1,674 MiB contra 385 a 437 MiB de ae25e87, con una subida entre sus dos pasadas en un mismo contenedor (883 y luego 1,452 MiB); la cifra del cgroup incluye la caché de páginas y no muestra ni descarta una fuga (D36): mantenimiento, antes de la Fase 23.

| Punto del criterio | Evidencia |
|--------------------|-----------|
| axe sin errores en las pantallas existentes | El e2e del job Docker corre axe en cada PR y en cada push a `main` contra la imagen de producción, y falla con cualquier violación de wcag2a, wcag2aa, wcag21a, wcag21aa y wcag22aa (D44): 73/73 en el push de 42bf78d. En la corrida local del PR 6d, 161 escaneos sin violaciones |
| Las 3 capturas aprobadas | `docs/capturas/9c-pr5/` (PR 5, D44) y `docs/capturas/9c-pr6d/` (PR 6d, D51), aprobadas con el merge de cada PR |
| Corrida completa de k6 al cerrar la fase (D36, `docs/RUNBOOK.md` sección 9) | Cumplida: ver la actualización del 2026-11-30, al final de esta celda. No pasó. Dos corridas el 2026-11-27 con los valores del RUNBOOK (1,150 usuarios, 20–40 s entre páginas) sobre el árbol de #88 (42bf78d más los cambios de D57), en un contenedor de 4 vCPU (Intel Xeon a 2.30 GHz) y 15 GB con la pila y k6 en la misma máquina, con la misma especificación que la referencia de D36: p95 de las páginas en estado estable de 1.23 s y 2.0 s contra el límite de 500 ms, con unas 34.5 peticiones/s, 0 % de fallos, 100 % de checks y ninguna página con empleados de otro tenant. Al cerrar 9b, en una máquina de 4 vCPU, D36 midió 217 ms. Pendiente: la investigación quedó abierta en D36 y se hace en un PR propio (comparar en la misma máquina con el árbol del cierre de 9b; probable relación con el cambio de nivel de +96 % de D43, medido en el k6 corto de CI y aún sin investigar) — actualizado el 2026-11-28: esa comparación ya se hizo; la causa está acotada al código, con el salto visible en D43 sobre un margen que ya era menor en D42, y falta aislarla; ver la viñeta del estado y D36 — actualizado otra vez el 2026-11-28: la parte principal de D43 quedó identificada (el render doble de filas de `Table` en /employees; `(protected)/loading.tsx`, indicativa); la corrección queda propuesta en D36 y la corrida completa sigue pendiente — actualizado de nuevo el 2026-11-28 (PR «D43: `Table` renders each row once (9c)»): la corrección se hizo y su corrida completa no pasó (sus 4 pasadas de 5.50 a 17.7 s); ver la viñeta del estado y D36 — actualizado el 2026-11-30 (#94): en un contenedor de 4 vCPU (Intel Xeon a 2.30 GHz), main con #92 y los esqueletos pasó la corrida completa contra ae25e87 (sus 4 pasadas de 236 a 374 ms); el criterio se cumple en esa máquina, para la decisión de cierre del usuario; ver la viñeta del estado y D36 — actualizado el 2026-11-30 (PR «9c: cierre de la fase (D36)»): cumplida, por decisión explícita del usuario del 2026-11-29, con la corrida de #94 (`d36-main-ab`): main con #92 y los esqueletos, sus 4 pasadas de 236 a 374 ms, y ae25e87, sus 4 pasadas de 83 a 94 ms, en la máquina de referencia de `docs/RUNBOOK.md` sección 9; ver la viñeta del estado y D36 |

---

## Fase 10 — Workflows y Notificaciones

Motor de workflows configurable, notificaciones push/email/in-app, eventos de ciclo de vida del empleado. Consume el canal de correo y el worker de la Fase 9a.

- Preferencias de notificación por usuario y opción de desuscribirse de correos no críticos.
- Notificaciones push por adaptador (local/prueba); el proveedor real se conecta en la Fase 23.
- Los correos muestran fechas y horas con la zona horaria del tenant (`platform.timezone`), con las mismas reglas de D42: momentos con la zona del tenant y fechas sin hora sin convertir.
- Acciones en ⌘K ("Tomar Acción para…"): desde el 9c PR 6b, ⌘K busca personas y destinos del menú; las acciones entran con el motor de workflows o con el Admin Center (Fase 11), lo que llegue primero. Con ellas, ⌘K abre la ficha de la persona directamente cuando `/api/colleagues` revise el permiso de cada resultado (hoy abre el directorio filtrado por su id, D49). Actualizado el 2026-11-30 (PR 5): llegaron las acciones del motor sobre «Mis pendientes»; «Tomar Acción para…» sobre una persona y la ficha directa siguen abiertas, con su fase por decidir. Decidido el 2026-11-30: entran en la Fase 11 (Admin Center y RBP), cuando `/api/colleagues` revise el permiso de cada resultado. Actualizado el 2026-12-01 (PR 6b): la acción rápida sobre lo que espera a cada persona vive en el Home Page, en la tarjeta «Tomar acción», como «Take Action» de SuccessFactors; ⌘K conserva sus acciones sobre «Mis pendientes» como segundo acceso, y la configuración de la tarjeta por rol entra en la Fase 11.
- Pendientes que llegan de la 9c (cierre del 2026-11-30): la pasada manual de /employees con NVDA, VoiceOver y TalkBack, y un e2e más completo de `Table`.

### PRs de la fase (D59)

Cada PR abre solo los privilegios que necesita sobre las tablas del PR 1.

- **PR 1 — Modelo y migración (D59):** definiciones versionadas por tenant, pasos en orden con su tipo de aprobador (jefe directo, jefe del jefe directo, rol de RBP, grupo dinámico o persona), contribuidores y CC por paso, una solicitud por cambio ligada a su objeto y a su versión, bitácora inmutable de las acciones y outbox de notificaciones. Seis tablas con `tenant_id`, ENABLE + FORCE RLS, llaves foráneas dentro del tenant y sin DELETE para authenticated. Solo el modelo: sin motor ni pantallas.
- **PR 2 — Motor y outbox en el worker:** iniciar una solicitud con la versión publicada; resolver a quién le toca cada paso; aprobar, rechazar, devolver, comentar y delegar, con su fila en la bitácora y su notificación en el outbox en la misma transacción. El worker de pg-boss (Fase 9a) lleva el outbox a `email.send` (D20) y a un adaptador de push local/prueba, con las fechas en la zona del tenant (D42).
- **PR 3 — Bandeja «Mis pendientes» y acciones:** lo que le toca a cada persona, con las acciones de su paso. Desde este PR, aprobadores, contribuidores y CC leen sus solicitudes. Hecho el 2026-11-30 (D59, «Also: the inbox»): `/inbox` y `/inbox/[requestId]` con sus acciones en diálogos, lectura solo por RLS (el CC ve el estado, no la bitácora) y el enlace del correo a la bandeja; el e2e siembra sus solicitudes en el setup.
- **PR 4 — Preferencias de notificación y desuscripción:** por usuario, con la opción de desuscribirse de los correos no críticos. Hecho el 2026-11-30 (D59, «Also: notification preferences and unsubscribing»): `/profile/notifications` («Avisos») por evento y canal (correo y push), los valores de la empresa en `/admin-center/notifications`, el aviso de solicitudes por aprobar siempre activo, el enlace firmado de un solo uso en cada correo no crítico (con RFC 8058), el worker que respeta las preferencias y el id del outbox como Message-ID.
- **PR 5 — Acciones en ⌘K:** «Tomar Acción para…» con el motor, y la ficha directa de la persona cuando `/api/colleagues` revise el permiso de cada resultado (D49). Hecho el 2026-11-30 (D59, «Also: workflow actions in ⌘K»), la parte del motor: ⌘K lee «Mis pendientes» una vez por apertura (`listMyPending`, con `limitRead` y la misma RLS del PR 3) y busca en el navegador; una solicitud abre su vista dentro del mismo diálogo con aprobar, devolver, rechazar y comentar, cada una con confirmación y por el mismo `actOnRequest`; delegar, reenviar y cancelar siguen en la página de la solicitud; Esc retrocede una vista. Sin migración ni privilegios nuevos. Siguen abiertas «Tomar Acción para…» sobre una persona y la ficha directa con el permiso por resultado en `/api/colleagues` (D49), con su fase por decidir. Decidido el 2026-11-30: «Tomar Acción para…» sobre una persona y su ficha directa entran en la Fase 11 (Admin Center y RBP). Actualizado el 2026-12-01: la acción rápida vive en el Home Page (PR 6b, tarjeta «Tomar acción»), y la configuración de la tarjeta por rol entra en la Fase 11.
- **PR 6 — Configuración en Admin Center:** la pantalla de definiciones, pasos y participantes, y la función que publica una versión y retira la anterior (Principio 4: sin código). Hecho el 2026-12-01 (D59, «Also: workflow configuration in Admin Center»): `/admin-center/workflows` y la página de cada versión, solo con `admin.manage_config` (edición): definiciones, pasos con su tipo de aprobador, contribuidores y CC, Subir/Bajar con teclado y diálogos de la biblioteca de UI. `workflow_publish()` (SECURITY DEFINER, `search_path` vacío, tenant y permiso, solo `prisma_app`) valida la definición completa, publica la versión nueva y retira la anterior en la misma transacción; `workflow_new_version()` copia la publicada en un borrador nuevo. Una versión publicada no cambia para ningún rol (guardias en la base) y las solicitudes en curso siguen con la suya. La Data API ya no escribe la configuración: cada cambio pasa por zod, el limitador y su entrada en la bitácora. El tipo de objeto queda como identificador libre validado, para decisión del usuario.
- **PR 6b — Tarjeta «Tomar acción» en el Home Page (agregado el 2026-12-01, por decisión del usuario):** como «Take Action» de SuccessFactors, lo que espera la aprobación de cada persona, de cualquier módulo con workflows, aparece en su Home Page y se aprueba o rechaza ahí mismo, sin entrar al módulo; no va en la ficha de la persona ni es la función principal de ⌘K, y es distinta del menú «Tomar Acción» de la ficha (D45, D49), que inicia un cambio para alguien. Hecho el 2026-12-01 (D59, «Also: the «Tomar acción» card on the Home Page»): la tarjeta lee con `listMyTakeAction` (el camino de `listMyPending`: `limitRead`, filas validadas con zod y `safeError` con request id) y la misma RLS de la bandeja, solo lo que espera al aprobador del paso actual (el CC, el contribuidor y el iniciador no ven acciones ahí), la más antigua primero, sin filtrar por tipo de objeto (la lectura no filtra; la tarjeta agrupa por tipo). Muestra el total y hasta 5 solicitudes (desde el agrupado, hasta 5 por grupo) con el workflow, la persona, quién la solicitó, el paso y la fecha en la zona del tenant; Aprobar y Rechazar abren un diálogo con comentario opcional y pasan por `actFromHome` (el camino de `actOnRequest`: `limitWrite`, zod y el mensaje del motor con el request id), que no revalida la ruta; la tarjeta quita la solicitud de su lista, mueve el foco y después anuncia (si el grupo queda vacío, desaparece y el foco pasa al siguiente grupo o al título). Carga en Suspense con su esqueleto, con estado vacío y error con request id. Sin migración ni privilegios nuevos. La configuración de la tarjeta por rol entra en la Fase 11. Actualizado el 2026-12-01 (decisión del usuario): entra en la sección «Home Page (Manage Home Page)» de la Fase 11, junto con el catálogo de tarjetas y los mosaicos personalizados. Actualizado el 2026-12-01 (decisión del usuario): la tarjeta agrupa por tipo de solicitud, como «Take Action» de SuccessFactors: un registro de `object_type` a módulo y etiqueta en es-MX (un tipo sin registro toma el nombre del workflow), cada grupo con su etiqueta y su conteo, ordenados por su pendiente más antiguo; cada grupo se abre con un botón con `aria-expanded` y `aria-controls` y lleva a `/inbox?type=` con el filtro validado con zod.
- **PR 7 — Pruebas de la fase:** aquí entran los dos pendientes de la 9c:
  - El e2e completo de `Table`: el borde de 767 y 769 px, cuentas que no son admin, `?page=2`, `?q=` y el estado vacío.
  - La lista de verificación para la pasada manual con NVDA, VoiceOver y TalkBack de /employees y de «Mis pendientes». La pasada la hace el usuario y su resultado se anota en ese PR.
  - Observación del PR 6 (2026-12-01): `link-owner.test.ts` (#88) escribe en el tenant demo y su limpieza (`TestWorld.cleanup`) solo borra los tenants que creó y las cuentas de Auth, así que en la base local quedan usuarios «Owner» con correos largos (`it-<uuid>@example.test`). Con ellos, /employees a 768 px en la vista de la empleada gana un desplazamiento horizontal que no recibe el foco (axe `scrollable-region-focusable`, serio; WCAG 2.1.1). En CI no aparece porque la integración y el e2e corren en bases distintas; en local se quita con `supabase db reset`. Entra aquí: que la prueba limpie sus filas del tenant demo y que el e2e de `Table` cubra un correo largo a 768 px.
  - Observación del PR 6 (2026-12-01): volver a renderizar la página de una versión tras una edición (`revalidatePath` en la acción o `router.refresh()` después) a veces no terminaba: el router de Next dejaba sin datos el segmento bajo el layout de Admin Center y esperaba para siempre (D59, «Also: workflow configuration in Admin Center»). El editor ya no depende de eso. Entra aquí: confirmar si es un defecto del router de Next, en qué versión se corrige, y si la bandeja (que sí usa `revalidatePath`) puede caer en lo mismo.
  - Observación del PR 6b (2026-12-01): en `main`, desde `/inbox?foo=1` el enlace «Mis pendientes» del menú no navega (5 de 5 en local) cuando la bandeja tiene filas; con la bandeja vacía, y en `/employees`, `/dashboard` y `/profile`, sí navega. El router de Next 15.5 deja sin datos el segmento de la página, lo vuelve a pedir, aplica el parche del servidor y aun así no termina la navegación (D59). El PR 6b evita el caso en «Quitar filtro» con una carga completa. Entra aquí: la causa, el enlace del menú y, con la revisión del router que dejó el PR 6 (#103) para este PR, si las acciones que revalidan (la bandeja y ⌘K) caen en lo mismo. Medido el 2026-12-01 en el PR 6b: sí caen. `actOnRequest`, que revalida `/inbox`, a veces no termina su transición: el motor escribe y la respuesta llega completa, pero el diálogo se queda ocupado y no sale el aviso. Un bucle de 30 comentarios en la página de una solicitud se colgó 17 veces en `main` y 11 en la rama del PR 6b, más cuanto más crece el historial de la solicitud (D59).

---

## Fase 11 — Admin Center base

CRUD de RBP (roles, grupos y asignaciones), DPCS (aviso de privacidad versionado, aceptación al iniciar sesión y Set DPCS Statement Status), Picklist Center, Import Employee Data, configuración de empresa (logo, tema, idioma, política de contraseña y MFA), reporte de auditoría, política de login por cliente (correo, número de empleado o ambos) y reseteo de contraseña por RH.

- Al habilitar roles personalizados, `insert_effective_record` (y cualquier función de la base que hoy autorice por `app_role`) debe validar el permiso RBP en lugar del rol fijo.
- Zona horaria e idioma del tenant (`platform.timezone` y `platform.locale`) editables en la configuración de empresa. Al guardar la zona, llamar `revalidateTag(tenantTimeZoneTag(tenantId))`; sin esto, la zona nueva tarda hasta 60 s en verse (D42).
- Crear rol de verdad: hoy el diálogo "Crear Nuevo Rol" es una simulación que no guarda nada y su toast lo dice (D43).
- El formulario de límites de solicitudes pasa a `Field` y `Button` (D43), con áreas táctiles de 44 px (hoy 28–30 px).
- Cada Server Action del CRUD de RBP debe llamar `writeAuditLog()` con la acción correspondiente: `ROLE_CREATED`, `ROLE_UPDATED`, `ROLE_DELETED`, `PERMISSION_GRANTED`, `PERMISSION_REVOKED`, `GROUP_MEMBER_ADDED`, `GROUP_MEMBER_REMOVED`. Las entradas deben incluir `entity_id` (UUID del recurso) y `diff` (campos modificados) para trazabilidad completa.
- Desde D57: activación por tenant del acceso a otras apps Scalia (la primera, Nexo) en Admin Center, con un permiso de RBP; la licencia la otorga la plataforma (D12, Fase 12) y la otra app la lee con una consulta de licencia firmada, sin precios.
- Desde D57 (LFPDPPP): definir si Scalia es encargado (el cliente es el responsable) o responsable. Si es encargado, el flujo de datos de HR a Nexo va en el contrato de encargo y en el aviso de privacidad del cliente; si es responsable, lo cubre el DPCS. Validar con asesoría legal.
- «Tomar Acción para…» sobre una persona y su ficha directa desde ⌘K (decisión del usuario del 2026-11-30): entran aquí, con RBP, cuando `/api/colleagues` revise el permiso de cada resultado (D49). El PR 5 de la Fase 10 trajo a ⌘K solo las acciones del motor sobre «Mis pendientes» (D59). Actualizado el 2026-12-01 (Fase 10, PR 6b): la acción rápida vive en el Home Page, en la tarjeta «Tomar acción»; aquí entra también la configuración de esa tarjeta por rol (qué módulos y acciones muestra a quién), con RBP.

### Theme Manager (D18)

La "configuración de empresa (logo, tema...)" se resuelve con un Theme Manager por tenant, construido sobre los tokens de la Fase 9c.

- 6 presets seleccionables por tenant: Clean (default), Glass, Soft, Midnight, Editorial y Bento. Cada uno con modo claro y oscuro y una variante de alto contraste automática.
- Los presets solo cambian la piel; el layout y la navegación son iguales en todos.
- Estilos excluidos por accesibilidad o legibilidad: Neumorphism, Brutalism, Neo-Brutalism, Y2K, Cyberpunk, Retro y Maximalism.
- Glass: fondo sólido detrás del texto y fallback con prefers-reduced-transparency.
- Marca del cliente: logo claro y oscuro (encabezado, login, correos y PDFs), favicon, fondo de login, banner del dashboard y fondo del preset Glass.
- Colores primario y secundario con validación de contraste (4.5:1 texto, 3:1 componentes); si no cumplen, se ajustan automáticamente.
- Tipografía de una lista cerrada con licencia OFL.
- Íconos: paquete Lucide, Phosphor o Tabler, o íconos propios recoloreados con el color del tema.
- Preferencias por usuario: claro/oscuro/sistema, tamaño de fuente, densidad y reducir movimiento.
- Seguridad: sin CSS libre del cliente; SVG sanitizado en servidor o rasterizado; tipos permitidos PNG, WebP y SVG validados por magic bytes con límite de tamaño; Storage privado por tenant con URLs firmadas.
- El logo de correos y de la app solo puede venir del Storage privado del tenant; no se aceptan URLs externas (evita píxeles de rastreo).
- Cada cambio llama `writeAuditLog()` con `THEME_UPDATED` y `diff`; vista previa antes de publicar y restaurar versión anterior (Principio 5).
- El aviso de privacidad (DPCS) siempre visible en el login, sin importar el tema.

#### Experiencia para administradores sin experiencia técnica

- Asistente en 3 pasos:
  1. Subir logo, con extracción automática de colores y 3 paletas sugeridas.
  2. Elegir uno de los 6 presets en tarjetas que muestran el dashboard real del tenant con su logo.
  3. Vista previa en vivo de login, dashboard y formulario en escritorio y móvil, y publicar.
- Validación de contraste con mensajes en lenguaje simple y botón "Aplicar sugerencia"; nunca mostrar ratios técnicos al usuario básico.
- Recorte, ajuste y compresión de imágenes en el navegador con guías de tamaño; errores de upload que dicen qué hacer. El servidor sigue aplicando las validaciones de seguridad de arriba (magic bytes, límite de tamaño, SVG sanitizado).
- Estados borrador y publicado; deshacer; restaurar versión anterior con un clic; "Volver al tema predeterminado".
- Etiquetas sin jerga ("Color principal", "Logo para fondo oscuro") y ayuda ⓘ en cada campo indicando dónde se ve.
- Modo avanzado oculto por defecto: hex, tipografía, paquete de íconos e íconos propios, dentro de los mismos límites de D18.
- Permiso RBP "Administrar tema", independiente del resto de Admin Center.

**Criterio de cierre del Theme Manager:** un usuario sin experiencia cambia logo, colores y preset, y publica, en menos de 10 minutos sin ayuda.

### Datos sensibles

- Permiso RBP "Ver dato sensible": CURP, RFC, NSS, CLABE y salario enmascarados por defecto; botón "mostrar" solo con ese permiso, y cada revelación registrada con `writeAuditLog()`. Hoy la ficha del empleado muestra CURP, RFC y salario completos a quien pasa RLS (el propio empleado, su jefe directo y admin; D6). NSS y CLABE todavía no existen en el esquema: llegan con la Fase 14. `can()` ya admite permisos por campo (`field_key`).
- Desde D55, "Ver dato sensible" y la auditoría también cubren las exportaciones y los reportes de la Fase 22b: sin el permiso, CURP, RFC, NSS, CLABE y salario salen enmascarados en el reporte, en el archivo exportado y en lo que abre el enlace de un reporte programado, y cada exportación queda en la bitácora con `writeAuditLog()` (reporte, versión, formato y número de filas, sin los valores). El reporte de auditoría muestra esas exportaciones.

### Protección de cuentas

- Pantalla para que un admin con permiso y AAL2 vea las cuentas con login bloqueado por rate limit y las desbloquee, con writeAuditLog().
- Correo al usuario cuando su cuenta acumula intentos fallidos (vía lib/email), sin revelar si el correo existe a quien intenta entrar.
- Bloqueo progresivo en lugar de fijo (por ejemplo, 1, 5 y 15 minutos), configurable por tenant.
- "Olvidé mi contraseña" por autoservicio (revisión de login seguro, 29-11-2026: hoy no existe ningún flujo de recuperación). `resetPasswordForEmail` con PKCE y `/auth/confirm` con `verifyOtp` (enlace de un solo uso, `otp_expiry` de 1 h como máximo), con el rate limiter de D28. La respuesta es siempre "si el correo tiene cuenta, te enviamos un enlace". Después de `updateUser` se cierran las demás sesiones (`signOut({ scope: 'others' })`) y se escribe `writeAuditLog()`. Complementa el reseteo por RH de esta fase; el correo real llega con Resend en la Fase 23.

### Home Page (Manage Home Page)

Decisión del usuario del 2026-12-01 (D59). Es una pieza crucial del producto, como Manage Home Page de SuccessFactors en Admin Center.

- Catálogo de tarjetas del sistema: Tomar acción (Fase 10, PR 6b), Avisos y las que traigan los módulos.
- Mosaicos personalizados con texto enriquecido, con estas reglas desde el primer día:
  - Texto: negritas, cursivas, listas, títulos y enlaces. Se sanitiza al guardar y al mostrar; lo demás se elimina para que nadie meta código escondido.
  - Imagen: solo las que se suben a la biblioteca del Theme Manager, con tipo y tamaño revisados; nada de imágenes de sitios externos ni archivos disfrazados.
  - Enlace: solo https.
  - Accesibilidad: texto alternativo obligatorio en cada imagen y revisión de contraste (WCAG 2.2 AA, como el resto de la plataforma).
  - Esta fase no acepta HTML libre, scripts ni iframes; los mosaicos con HTML personalizado quedan en «Mejoras posteriores al lanzamiento».
- Visibilidad por grupo de RBP o grupo dinámico, secciones y orden; mosaicos opcionales que cada usuario puede ocultar; qué tarjetas ve cada rol, incluida «Tomar acción».
- Versionada: cada cambio del Home Page queda como versión, se puede ver qué cambió y regresar a la anterior, y cada cambio va a la bitácora de auditoría.
- Transportable: la configuración pasa de un ambiente del cliente a otro (de TEST a PRD) con el transporte de configuración de la Fase 12 (Principio 5).

---

## Fase 12 — Consola de plataforma y suscripciones

Catálogo de planes y módulos, alta de clientes por autoservicio con periodo de prueba y alta asistida, activación y suspensión por pago, facturación por adaptador (local/prueba). Consola del proveedor separada del Admin Center del cliente. Subdominio o código de empresa por tenant. Acceso de soporte del proveedor (temporal, auditado, autorizado por el cliente).

- Acceso de soporte del proveedor otorgado por el cliente desde Admin Center, temporal, solo lectura por defecto, con break-glass con motivo obligatorio, banner "Modo soporte", MFA obligatorio y registro en la bitácora del cliente.
- Tenants sandbox ligados al tenant de producción, con refresh y datos anonimizados (LFPDPPP).
  - Desde D58 la amplían las secciones "Ambientes del cliente (DEV, TEST y PRD)", "Refresh entre ambientes" y "Transporte de configuración" de abajo: los tenants sandbox son los ambientes TEST y DEV del cliente.
- Canales de release con flags (universales, opt-in, por módulo D12) y clientes preview.
  - Desde D58 la amplía la sección "Releases a clientes" de abajo.
- Conversión de demo a cliente con licencia: activa el export por tenant y los compromisos de RPO/RTO del contrato.
- Facturación y cobro por adaptador (local/prueba): la activación y suspensión por pago se prueban con la implementación de prueba; el proveedor real se contrata en la Fase 23.
- El e2e del alta por autoservicio (registro → crear tenant → MFA obligatorio) llega con esta fase. El `onboarding.spec.ts` que lo intentaba recorría rutas que la app no tiene (`/signup`, `/app/onboarding`) y se borró en el PR 5 de la 9c (D44); el alta obligatoria de MFA ya la cubre `mfa-enroll.spec.ts`.
- Revisión de login seguro (29-11-2026): `createTenant` (`lib/admin/create-tenant.ts`) es una Server Action que usa `adminPrisma` (se salta RLS) y hoy solo exige sesión y rate limit. Con `enable_signup = true` y `enable_confirmations = false` en `supabase/config.toml`, cualquiera podría crear una cuenta y un tenant. Al construir el alta por autoservicio: exigir el correo confirmado (`enable_confirmations = true`, también en el proyecto alojado) y el flujo de alta de esta fase (prueba, CAPTCHA de la Fase 23), o el permiso de la consola de la plataforma para el alta asistida. Con prueba de que una cuenta sin confirmar recibe un rechazo.
- Al prender o apagar un módulo, llamar revalidateTag(moduleFlagsTag(tenantId)); al suspender un tenant, llamar tenantAccessCache().invalidate(tenantId). Sin esto, un módulo apagado sigue visible hasta 60 s y un tenant suspendido entra hasta 5 s (D35).
- Desde D57: la licencia de otras apps Scalia por tenant vive en la consola de la plataforma (D12), y la otra app la consulta firmada, sin precios. Precios y planes de esas apps quedan fuera de D57.

### Ambientes del cliente (DEV, TEST y PRD)

Equivalente a las instancias de SuccessFactors de un mismo cliente. No son ambientes de la plataforma (esos son el DEV local de la Fase 9a y el staging y la producción de la Fase 23): los tres viven en la plataforma de producción como tenants ligados. La decisión es D58.

- PRD en `<slug>.hr.<dominio>`, TEST en `<slug>-test.hr.<dominio>` y DEV en `<slug>-dev.hr.<dominio>`. Los cubre el comodín `*.hr.<dominio>` de D57, cuyo certificado se decide en la Fase 23, y comparten Supabase; RLS aísla cada uno como a cualquier tenant.
- `tenants.environment` (`prd`, `test` o `dev`) y `tenants.parent_tenant_id`, que apunta al PRD. Suspender el PRD suspende sus ambientes.
- Slugs reservados: nadie registra un slug que termine en `-test` o `-dev`, salvo los ambientes de su propio PRD. La reserva se aplica en la base y en minúsculas, y un slug de PRD tiene como máximo 45 caracteres para que quepa el sufijo, porque `TenantSlug` acepta hasta 50.
- Cuentas: los tres ambientes comparten Supabase Auth, donde el correo es único en toda la instancia (D57). La cuenta de TEST o DEV de una persona usa otra dirección (un alias que autoriza el cliente, o un correo técnico interno como el que D13 crea para el inicio de sesión por número de empleado). Cada ambiente tiene una lista de personas autorizadas: quiénes tienen cuenta en ese ambiente y con qué dirección. La lista vive en el propio tenant del ambiente, bajo su RLS, y la llevan sus propios administradores en su Admin Center, con un permiso RBP y AAL2; la consola de la plataforma crea el primer administrador de cada ambiente, como un alta que pide el cliente (su autorización, como en la regla 3 de D13), auditada y sin acceso posterior. Cada entrada de la lista apunta al usuario que conserva. Ningún administrador del PRD escribe en TEST o DEV a través del vínculo. Esas cuentas sobreviven al refresh, el worker lee la misma lista para limitar el correo del ambiente, y el refresh reemplaza a todos los demás usuarios.
- TEST y DEV muestran la banda "Ambiente de pruebas", solo envían correo a direcciones que autoriza el cliente (las de su lista de personas autorizadas) y tienen sus propios límites de usuarios y almacenamiento. La restricción del correo vive en el worker y falla cerrada: un correo a otra dirección se descarta y se registra, sin la dirección en los logs (D53).
- El catálogo de planes (D12) define qué ambientes incluye cada plan y cuáles se venden aparte. El catálogo es de esta fase; la plataforma pone los flags de módulo de cada ambiente según el plan, como en D12.

### Refresh entre ambientes

- Copia PRD → TEST, PRD → DEV o TEST → DEV del mismo cliente. Lo pide el cliente desde el Admin Center del destino y lo programa el proveedor desde la consola: el proveedor solo elige la ventana y no escribe datos; el worker lo aplica con la autorización de los dos administradores (abajo).
- Lo ejecuta el worker sobre el export por tenant de la Fase 9a: reemplaza las filas de datos del tenant destino y nunca escribe en PRD. Usa el export de D23, no su restauración: cada fila recibe un id nuevo y el `tenant_id` del destino. El destino conserva su fila de `tenants`, los usuarios de su lista de personas autorizadas (con su `auth_uid`) y su bitácora; los empleados copiados llegan como usuarios sin `auth_uid`. Todo corre en una sola transacción con las revisiones de llaves foráneas y conteos de D23.
- Origen y destino son del mismo cliente: `coalesce(parent_tenant_id, id)` es igual en los dos, y lo validan en la base funciones SECURITY DEFINER que solo ejecuta el worker y que rechazan un destino PRD. Son dos pasos, como en el transporte: un administrador del origen, con su propia cuenta de ese tenant, el permiso "Refrescar ambiente" y AAL2, autoriza el export, y uno del destino, con su propia cuenta de ese tenant, el permiso RBP propio "Refrescar ambiente" y AAL2, lo aplica; el worker lee el origen y escribe el destino solo por las funciones del refresh. El export del origen se pide al momento, se anonimiza al transformarse y se borra al terminar, también si el refresh falla.
- Datos personales anonimizados (LFPDPPP): nombres, correos, CURP, RFC, NSS, CLABE, salario y las demás columnas personales de D10; los documentos no se copian. No se copian contraseñas, sesiones, factores MFA ni API keys; las cuentas del destino se regeneran: no se copian del origen, los empleados copiados llegan sin `auth_uid` y el destino conserva las cuentas de su lista de personas autorizadas. La anonimización es por lista permitida y falla cerrada: cada columna de cada tabla copiada está clasificada en un manifiesto (se copia, se anonimiza o se excluye), y una columna sin clasificar hace fallar el refresh y una prueba de catálogo como la de D23. Cubre las columnas personales de D10, el texto libre y el JSON; `audit_logs`, `arco_requests` y la lista de personas autorizadas del origen no viajan. Los tokens son aleatorios, sin mapa de reidentificación, y los correos anonimizados toman la forma `anon-…@removed.local` de D10 y D57. Tampoco viajan credenciales de integración, secretos de webhooks, tokens de invitación o de reseteo ni accesos de soporte.
- Ventana programada, aviso a los usuarios del destino, acceso bloqueado mientras corre y registro en la bitácora de ambos tenants. Si el refresh falla, el destino queda bloqueado y marcado como fallido (la marca se escribe fuera de la transacción del refresh, para que sobreviva a su rollback), con un código de error seguro y el request id en la bitácora de ambos tenants (nunca el mensaje crudo de la base, que puede traer un valor real) y aviso al proveedor y al cliente; solo lo reabre un reintento exitoso o una restauración.

**Criterio de cierre del refresh:** contra la base local, el destino queda con los mismos conteos que el origen en las tablas que se copian (sin contar los usuarios que conserva el destino), sin ningún dato personal real copiado del origen, y el origen no cambia. Además, contra la base local: datos sembrados con un valor centinela en cada columna personal y ningún centinela en ninguna tabla del destino; conteos por tabla copiada, con las exclusiones declaradas; cero sesiones, factores MFA y API keys copiados; un refresh que falla a la mitad deja el destino bloqueado, con el error registrado, y el origen intacto; un refresh hacia un PRD o hacia otro cliente se rechaza en la base; un usuario del destino no lee filas del origen ni de otro cliente, con JWT reales; y un refresh sin la autorización del origen, sin el permiso o con AAL1 se rechaza.

### Transporte de configuración

Equivalente a Instance Sync: mueve configuración, nunca datos de empleados.

- Orden DEV → TEST → PRD. Hacia atrás solo con permiso explícito.
- Qué viaja: roles, grupos y permisos de RBP, picklists, plantillas y formularios, workflows, configuración de empresa y tema, Job Profiles y configuración de módulos. Nunca empleados, cuentas ni secretos. Los flags de módulo (`is_*_active`, D12) nunca viajan: solo la configuración dentro de un módulo, y un paquete con objetos de un módulo inactivo en el destino se rechaza. Los grupos viajan sin miembros, y lo que se borra en el destino es borrado lógico.
- Paquete versionado: el administrador elige los objetos, ve la comparación contra el destino (qué se crea, cambia o borra) y lo simula antes de aplicarlo.
- Se aplica en una sola transacción: si un objeto falla, no cambia nada. Las referencias se resuelven por llave de negocio (código), no por id.
- Antes de aplicar se respalda la configuración del destino, con reversa en un paso.
- Permiso RBP propio, "Transportar configuración", con AAL2. Solo entre ambientes del mismo cliente, es decir, con el mismo `coalesce(parent_tenant_id, id)` (el `parent_tenant_id` del PRD está vacío). Cada transporte queda en la bitácora de ambos tenants con el contenido del paquete, sin secretos.
- Mismo cliente quiere decir `coalesce(parent_tenant_id, id)` igual en los dos lados, validado en la base: dos PRD de clientes distintos nunca coinciden. Son dos pasos: un administrador del origen, con su propia cuenta de ese tenant, el permiso y AAL2, exporta el paquete, y uno del destino, con su propia cuenta de ese tenant, el permiso y AAL2, ve la comparación y lo aplica. El destino es el tenant de la sesión, nunca un dato que mande el cliente. El paquete se valida con zod al simular y al aplicar, y su hash queda en la bitácora de ambos tenants.

**Criterio de cierre del transporte:** un paquete de DEV aplicado en TEST deja la misma configuración en los dos; uno que falla a la mitad no cambia nada; un paquete hacia el tenant de otro cliente se rechaza. Además, contra la base local: la reversa se ejecuta y deja la configuración del destino igual que antes de aplicar; `authenticated` no puede escribir `environment` ni `parent_tenant_id` (repuntar el `parent_tenant_id` da error de la base); dos PRD de clientes distintos nunca cuentan como el mismo cliente; un paquete con empleados, cuentas, secretos o flags de módulo se rechaza completo; y sin el permiso o con AAL1 se rechaza.

### Releases a clientes

- Calendario publicado de releases mayores (por ejemplo, trimestral) y parches cuando hagan falta. Cada release lleva versión, notas en español en la consola y en Admin Center, y correo a los administradores del cliente.
- Los tres ambientes del cliente corren el mismo código, así que la ventana preview se da con flags: lo nuevo se enciende primero en DEV y TEST de todos los clientes, semanas antes que en el PRD de cada cliente. Por eso las migraciones siguen siendo compatibles hacia atrás (expand/contract, D15 y D22).
- Tipos de cambio: universal (se enciende para todos en la fecha publicada), opt-in (el cliente lo enciende desde Admin Center, primero en DEV o TEST) y por módulo (D12). Un opt-in puede volverse universal en un release posterior, con aviso previo.
- Las deprecaciones se anuncian al menos un release antes.
- El despliegue a la producción de la plataforma (Fase 23), donde viven los tres ambientes de cada cliente, ocurre en una ventana de mantenimiento publicada en la página de estado.
- Rollback: primero se apaga el flag, sin redesplegar; si no basta, se vuelve al tag anterior con el runbook de la Fase 9a (D24), que la Fase 23 completa con el rollback en Railway. El rollback se ensaya en staging en cada release mayor (flag apagado y regreso al tag anterior), y el ensayo es requisito para desplegar a producción.

---

## Fase 13 — API pública e integraciones

- API REST versionada (/api/v1) con aislamiento por tenant y permisos según RBP.
- API keys y OAuth2 client credentials que se crean, rotan y revocan desde Admin Center.
- Rate limiting por llave, auditoría de cada llamada y paginación estándar.
- Webhooks salientes firmados y con reintentos (alta, baja, cambio de puesto, aprobación de workflow).
- Documentación OpenAPI y colección de Postman.
- Primeras entidades: empleados, organización/posiciones, ausencias y tiempo.
- Integraciones con sistemas de terceros por adaptador (local/prueba); los proveedores reales se conectan en la Fase 23.
- Desde D57: proveedor de identidad para otras apps Scalia (Nexo) por OIDC con PKCE, aparte de las credenciales de cliente de la API. `sub` = `auth_uid`; `tenant_id` y `slug` como claims aparte; el correo y el número de empleado son claims informativos, solo con el scope autorizado. La otra app vincula por `sub` (con `tenant_id`), nunca por correo. Nunca cookies en el dominio padre (D21).
- Desde D57: evaluar primero el OAuth 2.1/OIDC Server de Supabase Auth (beta; PKCE, ID tokens y JWKS; sus usuarios cuentan como MAUs), con un cliente OIDC estándar del lado de Nexo (Node, sin Supabase); un proveedor propio solo si no cubre. Revisar si corre el hook de claims, si los ID tokens llevan claims propios, si el CLI fijado lo corre en local y el prefijo `__Host-` de las cookies de HR.
- Desde D57: webhook firmado de baja y de anonimización hacia la otra app, y "Vincular mi cuenta" (sus correos ligan al dominio de HR, D20).

---

## Fase 14 — Onboarding y Offboarding

Depende de: Workflows (10), Admin Center (11), worker y lib/email (9a), API (13). No depende de RCM.

### Onboarding

- Alta del nuevo ingreso en EC con fecha efectiva.
- Decidir si la unidad de negocio y la entidad legal se guardan directamente en la información laboral, como en SuccessFactors. Hoy (D45) la ficha del empleado las lee del departamento de cada registro laboral, así que el historial muestra la unidad y la entidad que el departamento tiene hoy, no las de la fecha del registro.
- Una sola fuente de la verdad para el departamento. Hoy (D47) la población `same_department` lee `users.department_id`, mientras que `direct_reports`, el directorio y la ficha del empleado leen el registro laboral vigente (`ec_job_information`, que tiene su propio `department_id`).
- Convertir `users.hire_date` de `timestamptz` a `date` con expand/contract (D22). Hoy guarda la medianoche UTC y se muestra con `formatDateOnly()`, que depende de que la sesión de Postgres esté en UTC (D42).
- Preboarding: portal antes del día 1 con acceso temporal.
- Captura de datos personales y fiscales (RFC, CURP, NSS, CLABE) con permisos por campo (PII sensible).
- Documentos y firma electrónica (contrato, aviso de privacidad, NDA); firma electrónica por adaptador (local/prueba).
- Tareas por responsable (RH, manager, TI, buddy) con plantillas por puesto o ubicación, configurables en Admin Center.
- Asignación automática de cursos LMS y metas iniciales.
- Encuestas a 30/60/90 días.
- Tarea de alta en IMSS.

### Offboarding

- Baja en EC con motivo y fecha efectiva.
- Tareas de devolución de equipo y revocación de accesos (sesiones, LMS, integraciones).
- Desde D34 un JWT revocado sigue pasando el middleware hasta que expira (jwt_expiry 900 s). La baja debe cortar el acceso de inmediato: marca de revocación por usuario leída en el middleware (cacheable como D35) o jwt_expiry menor, con prueba de que un usuario dado de baja recibe 401/redirect en el siguiente request.
  - Revisión de login seguro (29-11-2026): lo mismo pasa al cerrar sesión. `signOut()` revoca el refresh token, pero `getClaims()` valida el JWT de forma local, así que un access token copiado sigue sirviendo hasta 900 s después de salir. La misma marca debe cubrir el cierre de sesión: comprobar que el `session_id` del token siga en `auth.sessions` (cacheable como D35), y hacer el cierre en una Server Action. Con prueba de que una cookie copiada antes de salir recibe redirect en el siguiente request.
- Desde D57: el empleado que sale pierde el acceso a las otras apps Scalia (Nexo) al momento, en cuanto llega el aviso de baja de la Fase 13, que cierra su sesión allá y revoca su refresh token. Un token que HR ya emitió vive hasta 900 s (jwt_expiry, D34) mientras no exista la marca de revocación de la viñeta anterior, así que la otra app revisa el estado de la persona antes de una acción sensible.
- Entrevista de salida y transferencia de conocimiento.
- Datos de finiquito hacia nómina vía API; integración con nómina por adaptador (local/prueba).
- Tarea de baja en IMSS.
- Elegibilidad de recontratación.
- Al cerrar, aplica la política de retención de DRTM (Fase 20).

**Criterio de cierre:** un alta completa desde preboarding hasta el día 1 y una baja con revocación de accesos verificada, ambas con su bitácora de auditoría.

---

## Fase 16 — PMGM v2

Plantillas de formulario, rating scales, route maps y metas de desempeño.

- Convertir `period_start`, `period_end` y `due_date` de `performance_goals` de `timestamptz` a `date` con expand/contract (D22). Hoy guardan la medianoche UTC y se muestran con `formatDateOnly()`, que depende de que la sesión de Postgres esté en UTC (D42).

---

## Fase 20 — Retención y Bloqueo (DRTM) + autoservicio ARCO

Data Retention & Transparency Module, incluido el autoservicio ARCO (LFPDPPP 2025). Hoy el admin procesa las solicitudes ARCO y la supresión existe (D10); faltan el autoservicio y el bloqueo (Known Risk "ARCO Self-Service Not Yet Implemented").

- Autoservicio ARCO para el titular de los datos y bloqueo de datos, además del flujo del admin que ya existe.
- Políticas de retención por tipo de dato; la Fase 14 la aplica al cerrar un offboarding.
- Los dos diálogos de ARCO ("Nueva Solicitud ARCO" y el detalle de una solicitud) pasan al `Dialog` de la biblioteca base (D43); hoy son `<dialog>` nativos con marcado propio. Sus textos ya están en el módulo es-MX.

---

## Fase 22b — Reportes y People Analytics

Report Center, constructor de reportes, dashboards, reportes estándar, reportes programados y exportaciones, sobre las vistas de reporte versionadas que publica cada módulo (D55). Todo corre en local, sin servicios de pago (Principio 8): el worker genera los archivos y el correo sale por el adaptador hacia Mailpit (D20).

Depende de: worker y lib/email (9a), Admin Center con "Ver dato sensible" y el reporte de auditoría (11) y las vistas de reporte de las fases 14–22. Cada reporte estándar llega cuando existe su módulo.

### Report Center

- Catálogo de reportes por tenant, con carpetas.
- Compartir un reporte o una carpeta por RBP (rol o grupo). Compartir da la definición, no las filas: cada quien ve solo lo que su población de RBP le deja ver (D47).

### Constructor de reportes

- Reportes de tabla y de varios dominios (por ejemplo, datos laborales con metas y habilidades), armados con las columnas, filtros, agrupaciones y orden de las vistas de reporte.
- Sin SQL libre, ni en la pantalla ni en la API (Fase 13): cada columna y cada filtro se valida con zod contra el catálogo de las vistas (D31).

### Dashboards y tiles

- Dashboards y tiles configurables en Admin Center (Principio 4), sobre los mismos reportes y la biblioteca base de la 9c (D43). Un tile muestra lo que su reporte le mostraría a quien lo ve.

### Reportes estándar

- Headcount, altas y bajas, rotación, ausentismo, desempeño vs. potencial, avance de metas y embudo de RCM.
- Cada uno depende de su módulo: headcount, altas, bajas y rotación de Employee Central y de Onboarding y Offboarding (14), avance de metas de PMGM (las metas que existen al 2026-11-19 y las de la Fase 16), desempeño vs. potencial de Calibración (18a), ausentismo del registro de tiempo (21) y el embudo de RCM (22).

### Reportes programados

- Programación por reporte; el worker corre cada programación y avisa por el adaptador de correo (D20).
- Requisito previo: al 2026-11-19 la programación de pg-boss está apagada (D17). Hace falta la migración que declare su cola interna y la decisión de cómo la inserta el worker.
- Cada corrida revisa de nuevo los permisos y los flags de módulo (D12) de su dueño; sin ellos, no corre. Si se desactiva al usuario dueño, se detienen todas sus programaciones.
- Confirmada por el usuario el 2026-11-19: la corrida no genera filas para los destinatarios; valida al dueño y manda el aviso. El correo solo lleva un enlace a la app (D20), con asunto genérico y sin el nombre del reporte, sus filtros ni sus datos; las filas se calculan al abrir el enlace, con la sesión y los permisos de quien lo abre, nunca con los del dueño ni con un archivo del dueño.
- Confirmada por el usuario el 2026-11-19: destinatarios solo usuarios activos del mismo tenant, sin direcciones externas.

### Exportación

- CSV, XLSX y PDF generados por el worker, no por el proceso web, con límite de filas por tenant dentro de un tope de la plataforma y rate limiting al pedirla (D28).
- Un archivo exportado solo se entrega a quien lo pidió, en su tenant, por una ruta con sesión que revisa de nuevo `can()`, los flags de módulo y "Ver dato sensible" al descargar; nunca por un enlace público ni firmado sin sesión.
- No es el export por tenant de los respaldos (D23) ni los transport packages (Principio 5).

### Seguridad

- RLS y poblaciones de RBP (D47): las vistas de reporte se leen como quien abre el reporte (`security_invoker`). En un reporte de varios dominios, cada vista muestra solo lo que su módulo le deja ver a esa persona, nunca más que las pantallas del módulo. `worker_app` sigue sin BYPASSRLS.
- El worker nunca lee una vista de reporte con un rol que salte RLS ni con una función SECURITY DEFINER que reciba un id de usuario; mientras no esté decidido cómo toma la identidad de quien pidió la exportación (D55), no se construyen las exportaciones.
- Siguen las reglas de talento de D47: calificaciones solo con `talent_scores()`; `job_informations`, `succession_nominees` y `talent_pool_entries` cerradas hasta la Fase 18a, y el feedback PRIVATE solo para autor y sujeto.
- Sin "Ver dato sensible" (Fase 11), CURP, RFC, NSS, CLABE y salario salen enmascarados en la pantalla y en el archivo; el correo no lleva datos. El enmascarado se hace en el servidor.
- Cada exportación queda en la bitácora con `writeAuditLog()`: quién, qué reporte y versión, el formato y el número de filas, nunca los valores.
- Los trabajos de reporte y de exportación llevan solo ids; el de correo lleva además las direcciones de los destinatarios, como permite D20. Los logs nunca llevan valores de las filas: la lista única de máscaras (D53) no cubre el sueldo, así que la regla es no registrar valores.

### LFPDPPP

- Minimización de datos en los reportes programados: solo las columnas que define el reporte, cada destinatario ve lo que su población de RBP le deja ver y el correo no lleva datos personales.

### Abierto para esta fase (D55)

- Si los reportes quedan detrás del flag `is_wfa_active` (Workforce Analytics, D12).
- Cómo toma el worker la identidad de quien pidió una exportación para leer por RLS sin BYPASSRLS.
- Dónde viven los archivos exportados y por cuánto tiempo (retención, Fase 20); se decide antes de construir la primera exportación.
- El valor del límite de filas y del tope de la plataforma.
- Si las columnas enmascaradas pueden usarse para filtrar, ordenar o agrupar, y un tamaño mínimo de grupo en los agregados, para que no se deduzca un dato enmascarado.
- Destinatarios externos (direcciones fuera del tenant): si se permiten y en qué condiciones. Mientras no se decida, no se permiten.

**Criterio de cierre:** un test contra la base local compara, por cuenta y con los módulos encendidos y apagados, las filas de cada reporte estándar, de su exportación en los tres formatos y de lo que abre el enlace de un reporte programado con lo que `can()` y RLS le dejan ver a esa cuenta. Un archivo pedido por otra cuenta se rechaza al descargarlo, sin "Ver dato sensible" los campos sensibles salen enmascarados y cada exportación deja una entrada en la bitácora sin los valores.

---

## Fase 23 — Lanzamiento a producción

Única fase en la que se contratan servicios de pago (Principio 8). Conecta los proveedores reales detrás de los adaptadores ya probados en local; no agrega funcionalidad de producto.

### Requisito de entrada (antes del primer cliente)

- Fases 9a–22 completas y probadas al 100 % en local.
- Fase 22b (Reportes y People Analytics, D55) completa y probada al 100 % en local: el requisito es 9a–22b.
- Cambiar el factor MFA del owner.
- Sacar los datos demo de las migraciones a seed.sql.
- Sin credenciales demo en ninguna pantalla.
- `can()` como función SECURITY DEFINER en la base.
- Verificar la bitácora de auditoría: **parcialmente resuelto** (PR #42). Login (`AUTH_LOGIN`), MFA (`MFA_ENROLL`, `MFA_VERIFY`, `MFA_ENROLL_FAILED`, `MFA_VERIFY_FAILED`) ya se registran y Admin Center los muestra con `entity`, `entity_id` y `diff`. Desde D28 (Fase 9b) el login y la verificación MFA corren en el servidor, que escribe `AUTH_LOGIN`, `MFA_VERIFY` y `MFA_VERIFY_FAILED`, y los logins fallidos quedan en los logs JSON. Pendiente: cambios de permisos (Fase 11 CRUD de RBP), los logins fallidos en la bitácora y las llamadas directas a la API de Supabase Auth (Known Risk "Login Audit Depends on the Client" en ARCHITECTURE.md).
- Cerrar los Known Risks de ARCHITECTURE.md.
- Comprobar en staging que una llamada directa a la API de Supabase Auth con la anon key recibe 429 de los límites nativos.
- CAPTCHA (Cloudflare Turnstile) en login y alta de tenant, conectado al adaptador desde local con una implementación de prueba.

### Dominio y CDN

- app.scaliahr.com y subdominios por tenant (<cliente>.scaliahr.com) con SSL comodín.
- Assets con cache inmutable y CDN (Cloudflare) delante de Railway.
- Desde D57: dominio por confirmar (se asume scalia.mx).
- Desde D57: certificado `*.hr.<dominio>`. Con Cloudflare en configuración completa, Universal SSL solo cubre un nivel. Opciones: Let's Encrypt con DNS-01 sin proxy (sin costo; esos hosts pierden la CDN y el proxy que escribe la IP del cliente que lee D28), zona en configuración CNAME (requiere plan Business o Enterprise) o Advanced Certificate Manager (de pago).
- Desde D57: la liberación 2 de Nexo, con inicio de sesión por la cuenta de HR, necesita HR en producción (Principio 8).

### Ambientes

- Dos proyectos de Supabase en plan Pro: staging y producción. Las migraciones se validan en staging y se promueven a producción con el modo producción de db-remote-sync (solo aplica migraciones; reset bloqueado, Fase 9a).
- Dos ambientes en Railway (staging y producción), cada uno con sus propias variables y secretos. Ninguna llave de producción vive en staging ni en el repo.
- Worker como servicio separado en Railway, con la misma imagen probada en docker-compose (Fase 9a).
- Réplicas horizontales configuradas en Railway.
- Límites nativos de Supabase Auth (Fase 9b, D28) activados también en staging y producción, con un 429 comprobado en staging. Como el login y el MFA corren en el servidor, las llamadas a Auth deben mandar la IP del usuario en `Sb-Forwarded-For` (llave secreta y `security_sb_forwarded_for_enabled`); si no, todos los usuarios comparten el límite de la IP del servidor.
- Revisión de login seguro (29-11-2026): los valores de sesión de `supabase/config.toml` (`jwt_expiry = 900`, `timebox = "24h"`, `inactivity_timeout = "1h"`) solo valen en local. Configurarlos en staging y producción (los límites de sesión requieren plan Pro) y comprobar en staging que una sesión inactiva más de 1 h pide entrar de nuevo.
- Un proxy delante de la app (Cloudflare o Railway) que escriba `X-Forwarded-For`, del que `lib/rate-limit` toma la IP del cliente (D28).
- Advisors de seguridad y rendimiento de Supabase en cero en staging y producción, incluida la protección de contraseñas filtradas (D11), que requiere plan Pro.
- Privilegios por defecto de `supabase_admin` en el proyecto alojado (D46): todavía dan DELETE a anon y authenticated en lo que crea ese rol, y una migración (que corre como `postgres`) no los cambia. Revisarlos y quitarlos si el proyecto lo permite, y confirmar que el test del catálogo (`no-hard-delete.test.ts`) sigue en cero contra staging.

### CI/CD

- main despliega a staging; un tag o release despliega a producción. El CI actual es requisito para desplegar.
- Ambientes de la plataforma: DEV en local (Fase 9a), TEST en staging (`hr-test.<dominio>` y `*.hr-test.<dominio>`, con su propio certificado: las opciones de D57 aplican también ahí) y PRD en producción (`hr.<dominio>` y `*.hr.<dominio>`). Los ambientes del cliente (Fase 12) viven todos en PRD. Estos nombres son los de la plataforma, no los DEV, TEST y PRD de cada cliente.
- Flujo de un release: PR con CI verde → merge a main → despliegue a staging → humo, e2e y k6 en staging → tag de versión → despliegue a producción en la ventana de mantenimiento → flags según el calendario de releases de la Fase 12.
- Preview por Pull Request contra Supabase staging.
- El runbook de la Fase 9a se completa con el rollback en Railway.

### Correo transaccional (Resend)

- Dominio de envío verificado con SPF, DKIM y DMARC.
- Resend como SMTP personalizado en Supabase Auth: invitaciones, confirmación de cuenta y reseteo de contraseña.
- Resend conectado al adaptador de lib/email (Fase 9a).
- Webhooks de Resend que alimentan una bitácora de envío por tenant (enviado, entregado, rebotado, queja).
- API keys separadas por ambiente; staging solo envía a correos de prueba.

### Observabilidad

- Sentry en web y worker, con releases ligados al despliegue, conectado al adaptador de reporte de errores (Fase 9b).
- Uptime monitoring sobre /api/health con alertas a correo o Slack.
- Panel de métricas: errores, latencia, jobs fallidos, correos rebotados y eventos de rate limiting.

### Rendimiento

- Prueba de carga con k6 en staging: 1,000 usuarios concurrentes en un tenant y varios tenants a la vez; objetivo p95 < 500 ms.
- Dimensionar réplicas del web con el resultado de D36: un proceso aguanta unos 180 usuarios con 2–6 s entre páginas; los caches en memoria (D35) pasan a un store compartido.

### Respaldos

- Respaldo diario del plan Pro desde que exista el proyecto de producción.
- Tenants demo/prueba: sin RPO comprometido; sus términos lo indican.
- RPO y RTO por escrito para clientes con licencia, incluidos en el contrato.
- Prueba de restauración mensual documentada (completa y por tenant).

### Proveedores reales detrás de los adaptadores

- Se contrata cada proveedor real y se conecta a su adaptador: notificaciones push (Fase 10), facturación y cobro (Fase 12), integraciones con terceros (Fase 13), firma electrónica y nómina (Fase 14) e integración con nómina (Fase 21). La implementación local o de prueba se conserva para desarrollo y CI.

### Al dar de alta el primer cliente facturable

Contratar PITR y encender su export por tenant:

- Point-in-Time Recovery: diferido; se contrata al dar de alta el primer cliente facturable (antes no). Cubre todo el proyecto de producción.
- Export lógico por tenant ejecutado por el worker, diario, solo para tenants con licencia activa (se enciende al convertir una demo en cliente), restaurable sin afectar a los demás tenants.

**Criterio de cierre:** ambos ambientes operando, despliegue continuo funcionando, un correo real enviado desde cada ambiente, una restauración probada (completa y por tenant), prueba de carga k6 en staging aprobada y alertas llegando ante un error forzado.

---

## Mejoras posteriores al lanzamiento

Lo que entra después de la Fase 23, cuando la plataforma ya está en producción. Cada elemento es una decisión del usuario y lleva su fecha.

- Mosaicos con HTML personalizado (HTML, scripts e iframes) en el Home Page (decisión del usuario del 2026-12-01, D59), con estas protecciones:
  - Caja aislada: iframe sandbox servido desde un dominio separado; el código corre aparte y no puede leer la sesión ni los datos de ScaliaHR; CSP propia.
  - Lista de sitios permitidos por tenant: solo iframes de los dominios que el cliente autorice.
  - Permiso de RBP aparte, apagado por defecto.
  - Aviso de riesgo al administrador antes de publicar.
  - Versión y bitácora de cada cambio, con regreso a la versión anterior.
  - La misma revisión de accesibilidad que el resto de la plataforma.

---

## Tabla de cumplimiento

> Estados verificados contra el código y la base local de main (commit 0a3c70f) el 2026-11-04, revisados de nuevo con main en 62ea0cc (PR #45, Fase 9a PR 1), con main en 5908222 (PR #48, Fase 9a PR 2: correo y tenant por subdominio, D20 y D21), con main en 3ca8d5d (PR #49, Fase 9a PR 3: migraciones seguras, D22), con main en b101eb7 (PR #50, Fase 9a PR 4: respaldos y runbook, D23 y D24), con main en c28be3f (PR #51, Fase 9b PR 1: privilegios de la base y advisors, D25 y D26), con main en 20e48b5 (PR #52, Fase 9b PR 2: errores seguros y logs JSON, D27), con main en a961e52 (PR #53, Fase 9b PR 3: rate limiting y filtro de búsqueda, D28), con main en e15e0ef (PR #54, Fase 9b PR 4: endurecimiento, D29 a D33), con main en ae25e87 (PR #57, Fase 9b PR 5: rendimiento, D34 a D39), con main en 8f13442 (PR #60, Fase 9c PR 1: design tokens, D40) con main en cdb1ec2 (PR #61, Fase 9c PR 2: layout responsive y navegación, D41), con main en e8459db (PR #62, Fase 9c PR 3: textos en español y fechas con la zona del tenant, D42) con main en 94e2020 (PR #63, Fase 9c PR 4: biblioteca base, D43), con main en a9c4365 (PR #64, Fase 9c PR 5: axe, e2e y capturas de cierre, D44), con main en 7c0f149 (PR #65, corrección de errores de consulta, D45) y con la rama del PR de seguridad D46. Cada fase, al cerrarse, actualiza el estado de sus filas.

| Norma o control | Dónde se cumple | Estado |
|-----------------|-----------------|--------|
| RLS por tenant | Todas las tablas + D3 (Prisma sin bypass) + D6 + D17 (`pgboss`) + D20 (`email_enqueuer`) + D22 (`ops`) + D25 (privilegios) + D35 y D42 (funciones solo para `prisma_app`) + D46 (sin borrado desde la Data API) | Cumple: las 38 tablas de `public`, las 11 de `pgboss` y la de `ops` tienen ENABLE + FORCE RLS y ningún rol de la app (incluidos `worker_app` y `email_enqueuer`) tiene BYPASSRLS. `email_enqueuer` solo inserta trabajos de `email.send` y no lee su contenido; `worker_app` lee la marca del tenant solo a través de `email_branding()`. Desde D25 ningún rol de la app tiene TRUNCATE, TRIGGER, REFERENCES ni MAINTAIN en ninguna tabla, tampoco en las que creen migraciones futuras, con test. Los advisors de seguridad y rendimiento de Supabase quedan en cero contra la base local y CI lo verifica. Desde D42, `public.tenant_time_zone()` (SECURITY DEFINER, `search_path` vacío) da a `prisma_app` solo la zona horaria de un tenant; anon y las sesiones de la Data API reciben 42501, y la política SELECT de `system_configurations` sigue siendo solo para admins, con tests contra la base local. Desde D46 solo hay borrado lógico: anon y authenticated no tienen DELETE en ninguna relación de `public` ni en los privilegios por defecto, no queda ninguna política DELETE permisiva (las RESTRICTIVE `false` siguen como segundo candado) y un borrado desde la Data API recibe 42501; un test contra el catálogo, con control negativo, falla si vuelve cualquiera de los tres. Desde D47 la lectura sigue la población de RBP, la misma que `can()`: datos personales, laborales y de sueldo, habilidades, metas, feedback (el PRIVATE solo para autor y sujeto), ARCO, bitácora, grupos, grants y mapa del LMS se leen como lo propio más lo que dan las llaves que los protegen; tener un rol `is_admin_role` ya no basta. Las calificaciones de `users` no se leen como columna, tampoco por Prisma, sino con `talent_scores()`; el directorio lee nombre, puesto y departamento vigentes con `directory_entries()`; `job_informations`, `succession_nominees` y `talent_pool_entries` quedan cerradas hasta tener pantalla (Fase 18a). Un test compara, por tabla y por cuenta, lo visible por la Data API y por Prisma contra `can()`, con los módulos encendidos y apagados. Las escrituras siguen por `app_role` (Known Risk, Fase 11) — desde D59 (Fase 10, PR 1), `public` tiene 45 tablas, contadas el 2026-11-30 contra la base local con la migración de D59 (39 antes de D59; la cifra de 38 de esta fila es anterior a esa cuenta); las seis de workflows tienen ENABLE + FORCE RLS y las prueba `workflow-model.test.ts` — desde el PR 2 de la Fase 10 son 46, con la séptima de workflows, `workflow_request_assignees`, también con ENABLE + FORCE RLS — actualizado el 2026-11-30 (PR 4 de la Fase 10): son 47, con `notification_preferences`, también con ENABLE + FORCE RLS y sin DELETE para ningún rol |
| Secretos fuera del cliente y del repo | .env fuera del repo + D4 + D17 (`.dockerignore`, `.env.docker` ignorado e imágenes revisadas en CI) + D20 (`EMAIL_ENQUEUE_DATABASE_URL` solo en el servidor) + D30 (server-only) + D33 (gitleaks) + D39 (permisos mínimos en todos los workflows) | Cumple: los módulos con llaves o conexiones privilegiadas (`admin-client`, `tenant-client`, `lib/email`, `moodle-client`) llevan `import "server-only"`, así que importarlos desde un componente cliente rompe el build, y una regla de lint propia lo marca antes, también a través de otros módulos. gitleaks revisa todo el historial de git en cada PR; la única excepción son las llaves demo públicas de Supabase local. El `GITHUB_TOKEN` de CI y de db-remote-sync solo puede leer el repositorio (`permissions: contents: read`), y los checkouts del escaneo de secretos y de db-remote-sync no dejan el token en `.git/config` (`persist-credentials: false`, D39). El build no publica source maps del navegador (D29) — actualizado el 2026-11-30 (PR 4 de la Fase 10): `NOTIFICATION_LINK_SECRET`, que firma los enlaces de desuscripción, vive solo en el servidor (web y worker); el worker no arranca sin él, el valor local de `.env.docker.example` es solo para el stack local, y CI revisa que ninguna imagen lo hornee |
| Rate limiting (429) | 9b (D28) + 23 (límites nativos de Auth en el proyecto alojado) | Cumple en local: login, MFA, alta de tenant, todas las Server Actions y las rutas HTTP gastan un token de `rate_limit_consume()` antes de actuar; solo `prisma_app` puede llamarla. Login, MFA y alta de tenant fallan cerrados. Llaves por IP, por cuenta (tenant + correo) y por usuario en su tenant, guardadas como hash. Las rutas responden 429 con Retry-After y las Server Actions el tiempo de espera. Cada tenant ajusta sus límites de escritura y API desde Admin Center, dentro de topes. Probado contra Supabase local y en la imagen de producción; un test estático con el parser de TypeScript falla si una Server Action o ruta no gasta un token (D39). Los límites nativos de Supabase Auth quedan en `config.toml`, pero la CLI local no aplica los de IP; en la Fase 23 se activan en el proyecto alojado con `Sb-Forwarded-For` — actualizado el 2026-11-30 (PR 4 de la Fase 10): la desuscripción sin sesión (la confirmación y la ruta one-click) gasta un token del bucket `unsubscribe` por IP, 10 por minuto, y falla cerrado; `notification-unsubscribe.test.ts` prueba el 429 contra la base local |
| Fuerza bruta contra la API de Supabase Auth directa | 23 (límites nativos + CAPTCHA) | Pendiente: riesgo aceptado por el Principio 8 (D28) |
| Bloqueo de cuentas por terceros (lockout) | 9b (D28) + 11 (desbloqueo, aviso y bloqueo progresivo) | Parcial: el bloqueo dura 60 s; falta desbloqueo por admin y aviso al usuario |
| Recuperación de contraseña de un solo uso | 11 (protección de cuentas) + 9b (D28) + 23 (Resend) | ⏳ Pendiente: hoy no existe ningún flujo de recuperación (revisión de login seguro, 29-11-2026). Llega en la Fase 11: `resetPasswordForEmail` con PKCE y `/auth/confirm` con `verifyOtp`, un enlace de un solo uso con `otp_expiry` de 1 h como máximo (hoy `supabase/config.toml` no lo fija), con el rate limiter de D28 y la misma respuesta exista o no la cuenta. Después de `updateUser` se cierran las demás sesiones (`signOut({ scope: 'others' })`) y se escribe `writeAuditLog()`. El correo real llega con Resend en la Fase 23. Además, de la revisión del 2026-11-30, para la Fase 11: el enlace deja de servir después del cambio de contraseña; `redirectTo` va fijo en el servidor, con la misma lista de URLs permitidas en staging y producción; el límite cuenta por IP y por correo; y la recuperación no salta el MFA |
| Alta de tenant solo con correo confirmado y `createTenant` con permiso | 12 (alta por autoservicio) + 23 (CAPTCHA) | ⏳ Pendiente: `createTenant` (`lib/admin/create-tenant.ts`) es una Server Action que usa `adminPrisma` (se salta RLS) y hoy, además de validar la entrada con zod y rechazar a quien ya tiene tenant, solo exige sesión y rate limit, y `supabase/config.toml` tiene `enable_signup = true` y `enable_confirmations = false` (revisión de login seguro, 29-11-2026). Llega con el alta por autoservicio de la Fase 12: correo confirmado (`enable_confirmations = true`, también en el proyecto alojado) y el flujo de alta de esa fase (prueba, con el CAPTCHA de la Fase 23) para el alta por autoservicio, o el permiso de la consola de la plataforma para el alta asistida, con prueba de que una cuenta sin confirmar recibe un rechazo. Además, de la revisión del 2026-11-30: la comprobación va dentro de `createTenant` (correo confirmado o permiso de la consola), no solo en la pantalla del alta, porque la Server Action se puede llamar directamente |
| Revocación del JWT al cerrar sesión y al dar de baja | 14 (D34, D35) | ⏳ Pendiente: `signOut()` revoca el refresh token, pero `getClaims()` valida el JWT de forma local, así que un access token sigue sirviendo hasta 900 s (`jwt_expiry`, D34) después de cerrar sesión o de una baja (revisión de login seguro, 29-11-2026). Llega en la Fase 14: el middleware comprueba que el `session_id` del token siga en `auth.sessions` (cacheable como D35) y el cierre de sesión pasa a una Server Action, con prueba de que una cookie copiada antes de salir recibe redirect y un usuario dado de baja recibe 401 o redirect en el siguiente request. Además, de la revisión del 2026-11-30: la caché deja una ventana del tamaño de su vigencia (las de D35 son de 5 y 60 s), así que se invalida al cerrar sesión y al dar de baja; `auth.sessions` está en el esquema `auth`, así que se lee con un privilegio mínimo, y si esa lectura falla el acceso se niega |
| Valores de sesión de staging y producción iguales a los locales | 23 | ⏳ Pendiente: `jwt_expiry = 900`, `timebox = "24h"` e `inactivity_timeout = "1h"` de `supabase/config.toml` solo valen en local (revisión de login seguro, 29-11-2026). En la Fase 23 se configuran en staging y producción (los límites de sesión, `timebox` e `inactivity_timeout`, requieren plan Pro) y se comprueba en staging que una sesión inactiva más de 1 h pide entrar de nuevo |
| CSP estricta | 9b (D29) + 9c (D40) | Cumple: el middleware manda en cada respuesta una CSP con un nonce nuevo y `'strict-dynamic'`; los scripts solo corren con ese nonce, sin `'unsafe-inline'` ni `'unsafe-eval'` (este solo en `next dev`). Todas las páginas se renderizan por petición para llevar el nonce. Probado en la imagen de producción: cero violaciones en 11 páginas con login, formularios y MFA; un script inline inyectado y `eval()` quedan bloqueados. CI revisa que cada script de `/login` lleve el nonce. Los estilos conservan `'unsafe-inline'`. Desde D40 las fuentes son autohospedadas: `font-src 'self'` y `style-src` sin orígenes externos; `check-csp` falla si aparece uno o si la página carga fuentes de Google, y el script inicial del tema lleva el nonce. En la imagen de producción: cero violaciones en 32 cargas (8 páginas en claro, oscuro y alto contraste claro y oscuro) |
| Validación de entradas (zod) | 9b (D28, D31) | Cumple: toda Server Action con entrada la valida con zod antes de usarla, también las que leen FormData (objetivos y feedback de desempeño) y el cambio y la revocación de tenant; los trabajos de correo (al encolar y en el worker, D20), el código de empresa y la configuración del worker (D21) también. Un test estático falla si una Server Action con parámetros no valida, y solo las acciones reales llevan `"use server"`. Los filtros `or()` de PostgREST llevan cada valor entre comillas (`lib/postgrest/filters.ts`), así que "a,id.eq.1)(" ya no agrega condiciones. Los números de página y la búsqueda de personas (`/api/colleagues`) también se validan con zod (D38) |
| Peticiones entre sitios (CSRF) | 9c (D38, PR 6c) + Server Actions de Next.js | Cumple: la única ruta HTTP que recibe datos, `POST /api/colleagues`, revisa después del rate limit y de la sesión que el cuerpo sea `application/json` (415) y que el Origin traiga el mismo host y puerto que la solicitud (403 con el mensaje seguro y el request id; falta de Origin, otro sitio, otro subdominio de tenant, otro puerto y `null` se rechazan). Un cuerpo inválido recibe 400 y un GET 405, así que la búsqueda nunca viaja en la URL. Probado con tests unitarios y en la imagen de producción con el e2e: el Origin real del navegador pasa y los rechazos llegan con su request id. Las Server Actions usan la comprobación propia de Next.js, sin `serverActions.allowedOrigins`: un Origin de otro host recibe "Invalid Server Actions request" antes de que se busque la acción. Comprobado a mano con curl contra la imagen de producción en el PR 6c (Origin ajeno → 500 sin ejecutar nada; Origin propio → 404 por una acción inexistente); no tiene test automático — actualizado el 2026-11-30 (PR 4 de la Fase 10): `POST /unsubscribe/one-click` (RFC 8058) llega sin Origin desde el cliente de correo, así que no revisa el origen: lo autoriza el token firmado del enlace, no lee cookies, solo apaga un aviso no crítico y responde lo mismo si el enlace sirvió o no |
| Errores sin exponer detalles | 9b (D27) + 9c (D45) | Cumple: ningún mensaje de la base, de Supabase Auth ni de servicios llega al usuario; las Server Actions y páginas pasan por `safeError()` (mensaje genérico con el request id), login y MFA usan mensajes genéricos, y `error.tsx`/`global-error.tsx` muestran solo un texto genérico y el digest. Un test estático falla ante cualquier `error.message` hacia el usuario. Desde D45 una consulta que falla tampoco se muestra como "sin datos": la sección muestra su error con el request id, o la página entera si falla su consulta principal; si no se puede leer la fila del empleado, el layout muestra la página de error en lugar de mandar al login. Un test estático con el parser de TypeScript falla si una consulta de Supabase en páginas, Server Actions, rutas o librerías no lee su `error`, con controles negativos; probado contra la base local con un fallo real de PostgREST |
| Sin rutas admin/debug expuestas | 9b (D32) + Admin Center con RBP y MFA | Cumple: CI revisa el build de producción y falla si alguna ruta tiene un segmento de debug o de pruebas (debug, test, dev, playground, sandbox, mock, e2e, seed…) o si hay source maps del navegador; Admin Center exige `can()` y AAL2 |
| Rendimiento bajo carga (k6, p95 < 500 ms) | 9b (D34–D38) + 23 (réplicas de web) | Cumple en local con el modelo de carga de D36: 1,000 usuarios en un tenant y 50 en cada uno de otros tres al mismo tiempo, con 20–40 s entre páginas: p95 217 ms, p99 360 ms, 0 % de fallos. Un proceso web sirve unas 40 páginas/s con p95 < 500 ms (unos 180 usuarios con 2–6 s entre páginas); más allá se escala con réplicas en la Fase 23. Listados paginados y búsqueda de personas en lugar de listas del tenant completo (D38); pool de Prisma explícito (D37). CI corre una versión corta en cada PR y la compara con la mediana de las últimas 3 corridas de `main`: bloquea si la supera en más de 20 % en dos corridas seguidas o si pasa de 500 ms. Ese criterio de 3 corridas y 20 % quedó sustituido por la banda de ruido de D36 (fila siguiente). Si el diff contra `main` solo toca `**/*.md`, `docs/**` o `.claude/**`, k6 corre igual, pero la comparación con la mediana no bloquea y en la tabla de verificación queda "no aplica (sin cambios en la imagen)"; el umbral de 500 ms sigue. Lo detecta el job `docker` con la lista de archivos del diff del merge, no con una variable, y un test revisa que esas rutas no lleguen a las imágenes |
| Detección de regresiones de rendimiento en CI (banda de ruido de k6) | D36 + `docs/RUNBOOK.md` (sección 9) | Cumple por instrucción, con límites conocidos: la banda, el control de deriva y la corrida completa al cerrar cada fase se aplican a mano (el loop principal las anota en la tabla de verificación de cada PR); el CI solo decide si la comparación aplica y mantiene el techo de 500 ms. Línea base: la mediana del p95 en estado estable de las últimas 5 corridas de `main`. Límite: el mayor entre mediana × 1.2 y mediana + 2 × MAD (sin escalar); siguen la confirmación con dos corridas seguidas y el techo de 500 ms. Bloqueo falso estimado: 5 %. Una regresión de +50 % se bloquea 31 % de las veces, una de +100 % el 60 % y una de +150 % siempre; la muestra es de 9 corridas, así que son un orden de magnitud. Las regresiones menores quedan para la corrida completa en local (1,150 usuarios), que se hace al cerrar cada fase. Control de deriva, solo informativo: cada PR reporta la mediana de 5 de `main` contra la referencia de 92.04 ms y la marca "deriva (referencia)" si la supera en más de 50 %; el siguiente PR de la fase no se abre hasta que se abra la investigación. El cambio de nivel de +96 % coincide con `94e2020` (D43), que entró antes de que existiera la comparación con `main`, y sigue sin investigar: puede venir de las páginas de D43 o del e2e que corre antes de k6 desde `a9c4365` (D44). Edad máxima de la línea base: las 5 corridas válidas se buscan solo entre los últimos 10 commits de `main`; si no hay 5, la tabla de verificación dice "sin línea base", la comparación no se aplica (el techo de 500 ms sigue) y el PR no se mergea sin una excepción explícita del usuario; si alguna de las últimas 3 corridas de `main` no tiene resultado de k6, se investiga por qué y el siguiente PR de la fase no se abre hasta que se abra la investigación. Cada PR revisa además la última corrida de `main` contra la banda de las 5 anteriores: si la pasa se anota "main sobre el límite" con el commit, y dos corridas seguidas de `main` sobre su límite cuentan como "deriva (main ×2)", con la misma consecuencia que "deriva (referencia)". La banda de cada corrida de `main` sale de las 5 corridas válidas anteriores dentro de la misma ventana de 10 commits; si no hay 5, la tabla dice "main sin revisar" (informativo, no bloquea). "Dos seguidas" se cuenta por commit de `main`, no por PR: cada PR revisa una sola vez cada corrida de `main` que entró desde la tabla del PR anterior. Una corrida sobre el límite sigue contando en la línea base (no se excluyen valores atípicos). Una investigación se cierra cuando la causa queda escrita en D36 o cuando el usuario acepta el nivel nuevo con una decisión anotada en D36. Los últimos 10 commits se cuentan cuando termina el CI del head del PR |
| Bloqueo de regresiones de rendimiento en CI (razón A/B con `main` en el mismo runner) | D36 + D54 + D56 + `scripts/d56-ab.mjs` + `docs/RUNBOOK.md` (sección 9) | Cumple en CI desde D56, y reemplaza como bloqueo a la banda de la fila anterior, que queda informativa durante 5 corridas de `main`: el job `docker` corre cuatro pasadas de k6 en el mismo runner (`main`, PR, PR, `main`), arma la pila de `main` con los archivos de `main` y toma del PR solo el arnés de k6 y los parámetros de carga. El paso de la razón, sin `if` ni `continue-on-error`, falla si r = exp(media de ln p95 del PR − media de ln p95 de `main`) pasa de 1.20 en el intento 1 y en la única repetición (tope en el script), si falta una pasada o su conteo de aislamiento, si las pasadas no son comparables (parámetros, arnés, imagen, revisión u orden) o si un PR de solo docs cambia un archivo que está en una imagen. Una pasada de `main` que no corre falla cerrado («sin referencia»). Probado con tests unitarios que fallan con cada condición de cierre rota. Límites: la diferencia de historia de la pila (`main` en una pila nueva, el PR después del e2e) todavía no está medida (desde el 2026-11-21 sí: dos A/A dieron r 0.82 y 0.92, y `main` pasó a correr sobre una pila calentada, D56 «Warm-up of `main`'s stack»; desde el 2026-11-22 también `pr-1`, D56 «Warm-up of the PR's stack»), cuyo sesgo residual (+0.072 de media en ln r en cuatro A/A, más estricto con el PR) aceptó el usuario el 2026-11-22 con el límite en 1.20 y una regla de vigilancia en los primeros 10 PRs con D56 después de su merge (D56 «Result of the PR warm-up and decision»), y una regresión lenta de menos de 20 % por PR solo la ve la corrida completa local al cerrar cada fase. Desde la revisión posterior al merge de #82 (2026-11-26): en el paso de la razón, un resumen de pasada que no es JSON falla con el veredicto de su pasada rota (antes «pasadas no comparables») y un `GITHUB_RUN_ATTEMPT` inválido con el del tope (antes sin veredicto); en `record`, la falta de `d56-tree.json`, un parámetro de carga sin valor y un arnés que no se puede leer fallan con el veredicto de la pasada (antes sin veredicto); y `k6 <pasada>` borra también el `d56-pass-<pasada>.json` anterior, para que el paso de la razón no lea el registro de una corrida previa. Probado con 3 tests nuevos y una aserción en el test de `k6`, que fallan al revertir su corrección; el arnés que no se puede leer no tiene test propio. Límite conocido: `checkWarmup` compara el inicio de cada calentamiento con el inicio de la pasada anterior, no con su fin; vale porque los pasos corren en serie (D56 «Limits») — Investigación del push 65b4fa7 (r 1.3042, 2026-11-26) abierta en D56, pendiente de cierre por el usuario. — cerrada el 2026-11-26: ruido del runner, ninguna regresión del código |
| Logging y monitoreo | 9a (`/api/health`) + 9b (logs JSON, D27) + 23 (Sentry) | Parcial: `/api/health` y el HEALTHCHECK de las imágenes existen (D17); web y worker escriben logs JSON con request id, tenant id y redacción de datos sensibles, y los errores pasan por un adaptador de reporte (D27), probado con un error forzado. Faltan Sentry en el mismo adaptador y uptime (23) |
| Bitácora inmutable y sin datos sensibles | 9b + 11 | Parcial: solo se escribe vía `write_audit_log`, UPDATE/DELETE están bloqueados por políticas RESTRICTIVE y TRUNCATE quedó revocado (D25), con tests desde la Data API y desde una conexión de la app; los logs de la app redactan contraseñas, tokens, CURP, RFC, NSS, CLABE y salario (D27). Los `diff` de la bitácora guardan los valores cambiados (salario, datos personales) como registro del cambio; su enmascaramiento para quien los lee va con los datos sensibles de la Fase 11. `anonymize_user` (D10) reemplaza datos personales por ARCO. Desde D28 el login y la verificación MFA se auditan desde el servidor y los logins fallidos quedan en los logs JSON |
| Credenciales demo fuera de producción | 9c (D41) + 23 (sin datos demo) | Cumple en local: el login muestra una pista solo si la variable del servidor `SCALIA_DEMO_LOGIN_HINT` la trae (nunca `NEXT_PUBLIC_`), y se ignora en producción si `APP_BASE_URL` no es local; `check:prod-build` falla si el bundle del cliente contiene la contraseña o el correo demo, y CI revisa el `/login` de la imagen. Pendiente para la Fase 23: sacar los datos demo de las migraciones y ninguna credencial demo en pantalla |
| Uploads seguros (SVG, logos, íconos) | 11 | Pendiente: hoy no hay uploads |
| Datos sensibles enmascarados | 11 | Pendiente: CURP, RFC y salario se muestran completos a quien pasa RLS (D6); desde D47 RLS limita los datos personales a lo propio más `ec.view_team_profiles` y `ec.manage_employees`, y el salario a lo propio más `ec.view_compensation`. NSS y CLABE llegan en la Fase 14 |
| WCAG 2.2 AA (contraste, teclado, zoom, táctil) | 9c (D40, D41, D42, D43, D44, D48, D49 y PR 6d) + validación de colores en 11 | Cumple en las pantallas existentes, verificado con axe en CI (D44): el job Docker corre el e2e contra la imagen de producción y falla con cualquier violación de wcag2a, wcag2aa, wcag21a, wcag21aa y wcag22aa, sin reglas desactivadas ni exclusiones, en 161 escaneos (todas las páginas protegidas y el login a 360, 768 y 1280 px, MFA, los diálogos y "Más" abiertos, cada paso de "Actualizar información personal" y su error del servidor, en claro y oscuro); las buenas prácticas se listan sin fallar. El mismo e2e prueba los diálogos y "Más" solo con el teclado, el zoom (reflow a 640 px y texto al 200 % a 1280 px sin scroll horizontal, sin texto cortado ni encimado y sin navegación fuera de la ventana; 1.4.10 y 1.4.4) y el skeleton. Desde D40 todo color es un token y una prueba revisa sus 121 pares por modo (texto 4.5:1, bordes de controles, foco e indicadores 3:1) en claro, oscuro y alto contraste (7:1 y 4.5:1); el texto terciario y los placeholders también cumplen 4.5:1. Un test estático impide colores literales en los componentes. Foco visible global con el token `focus`. Desde D41: `lang="es-MX"`, enlace para saltar al contenido, navegación con `aria-current`, diálogo "Más" modal con foco atrapado y Esc, tooltips del rail con foco de teclado y Esc, áreas táctiles de 44 px en la navegación, sin scroll horizontal a 320 px (1.4.10) y foco nunca oculto bajo el dock o el header (2.4.11), medidos en la imagen de producción. Desde D42 (3.1.1): textos de la UI en español con el `lang="es-MX"`, estados de la base traducidos y fechas en es-MX; un test estático falla si vuelve un texto en inglés conocido. Desde D43: los diálogos son `<dialog>` nativos con nombre, foco atrapado, Esc y foco devuelto al botón que los abrió, probados con el teclado en la imagen de producción (4.1.2, 2.4.3), y un test estático impide modales hechos a mano; la tabla de empleados se vuelve tarjetas bajo 768 px, sin scroll horizontal a 320 px (1.4.10); los badges siempre llevan el texto del estado (1.4.1) y sus tonos son pares del test de contraste; los formularios migrados tienen label visible con ayuda y error ligados (3.3.2); los mensajes de éxito se anuncian en una región `aria-live` que se pausa con hover y foco (4.1.3, 2.2.1). Desde D44: rejillas con columnas en `rem`, organigrama desplazable con el teclado (2.1.1), etiquetas de Habilidades fuera de las barras de color (1.4.3) y su botón "Evaluar" visible con el foco (2.4.7). Desde D48 (PR 6a): el diálogo de "Tomar Acción" es el `Dialog` de D43, con nombre, abre desde su menú en la opción elegida y devuelve el foco al botón, probado con el teclado y con axe. Desde D49 (PR 6b): el menú de "Tomar Acción" sigue el patrón de botón de menú de ARIA, PersonSearch y ⌘K son combobox de ARIA 1.2 y la navegación de solo íconos funciona con la raíz al 200 %, con tooltips que cumplen 1.4.13, todo probado con el teclado y con axe. Desde D51 (PR 6d): "Actualizar información personal" va por pasos, el título de cada paso recibe el foco al cambiar de paso (2.4.3), los errores quedan junto a cada campo con `aria-invalid` y se anuncian en una región `alert` (3.3.1, 4.1.3), y un error del servidor regresa al paso del campo; probado con el teclado y con axe a 360, 768 y 1280 px. Falta, en la Fase 11, la validación de colores del Theme Manager |
| Movimiento reducido | 9c (D40, D43, D51) | Cumple: las duraciones de transición son tokens que pasan a 0 con `prefers-reduced-motion: reduce` (D40). Desde D51, `motion/react` con `useReducedMotion` y `MotionConfig reducedMotion="user"`: el toast y cada paso nuevo de "Actualizar información personal" entran sin moverse ni desvanecerse con movimiento reducido, y el indicador de carga de los botones solo gira sin él (`motion-safe:animate-spin`, D43). El e2e lo prueba en la imagen de producción, con y sin movimiento reducido, muestreando sus cuadros |
| LFPDPPP 2025: aviso de privacidad | 11 (DPCS visible en todos los temas) | Pendiente: DPCS todavía no existe |
| LFPDPPP 2025: derechos ARCO | 20 | Parcial: el admin procesa solicitudes y la supresión existe (D10); faltan autoservicio y bloqueo (Known Risk registrado) |
| Flujo de datos a otras apps Scalia cubierto (contrato de encargo o aviso de privacidad) | 11 (D57) | ⏳ Pendiente: la Fase 11 define si Scalia es encargado o responsable. Como encargado, el flujo de HR a Nexo va en el contrato de encargo y en el aviso de privacidad del cliente; como responsable, lo cubre el DPCS. Validar con asesoría legal |
| Licencias de fuentes e íconos | 9c (D40, D44) + 11 (OFL, Lucide/Phosphor/Tabler) | Parcial: Inter (SIL OFL 1.1) autohospedada con su licencia en `src/fonts/inter/OFL.txt`, origen y SHA-256 documentados; los presets solo eligen fuentes de una lista cerrada. `@axe-core/playwright` y `axe-core` 4.14.0 (MPL-2.0) son dependencias de desarrollo, solo para las pruebas y sin modificar; `check:prod-build` y el job Docker confirman que no entran al bundle ni a la imagen de producción (D44). `motion` 14.14.0 y sus dependencias `framer-motion` 14.14.0, `motion-dom` 14.14.0 y `motion-utils` 14.7.0 (MIT) entran al bundle del navegador sin modificar (D51). Faltan los paquetes de íconos (Fase 11) |
| Theme Manager usable por administradores sin experiencia técnica | 9c (base, D40) + 11 | Pendiente: la base existe desde D40 (presets como datos, alto contraste derivado, `themeCss()` que valida cada valor y `ensureContrast()` para ajustar colores); el asistente y los 5 presets restantes llegan en la Fase 11 |
| Aislamiento de tenant por subdominio o código de empresa | 9a (D21) + 9b (D34, D35) + 23 (dominio real) | Cumple en local: el middleware solo deja pasar al tenant del token y activo; otro tenant, uno inexistente y uno suspendido reciben el mismo 404, y los anónimos la misma redirección al login. Un tenant suspendido sale de los tokens nuevos (hook). Probado con el middleware real contra Supabase local. Desde D35 el middleware recuerda 5 s un par permitido (tenant pedido, tenant del token), así que un tenant suspendido queda fuera a más tardar 5 s después; los rechazos nunca se guardan. Las cachés entre peticiones llevan el tenant del token en la llave y el RBP no se cachea entre peticiones. La prueba de carga revisa en cada página que no aparezcan empleados de otro tenant (D36) |
| Correo normalizado en la base | D57 | Cumple: `public.users.email` se guarda como `lower(btrim(email))`, con el CHECK `users_email_normalized`; `UNIQUE (tenant_id, email)` sigue por tenant. La migración se detiene sin tocar nada si dos usuarios de un tenant quedarían con el mismo correo (nunca fusiona ni borra). Las rutas que escriben el correo (alta de tenant, `link-owner.sh`, anonimización ARCO) guardan esa forma. Probado contra la base local: mayúsculas o espacios rechazados, duplicado por mayúsculas rechazado, el mismo correo en dos tenants permitido, el correo igual al de `auth.users` para cada usuario cuyo `auth_uid` tiene cuenta, y los pasos de la migración (la detención ante duplicados sin tocar nada, la normalización y el CHECK) corridos en una transacción que se deshace |
| Proveedor de identidad para apps Scalia (OIDC) | 13 (D57) | ⏳ Pendiente: OIDC con PKCE, `sub` = `auth_uid`, `tenant_id` y `slug` como claims aparte, correo y número de empleado informativos con el scope autorizado; nunca cookies en el dominio padre (D21). Primero se evalúa el OAuth 2.1/OIDC Server de Supabase Auth (beta); un proveedor propio solo si no cubre |
| Correo transaccional | 9a (D20) + 23 (Resend, SPF/DKIM/DMARC) | Cumple en local: el worker envía por el adaptador SMTP a Mailpit; enlaces solo al dominio de la app y sus subdominios; marca validada (logo `http(s)`, color con contraste 4.5:1); sin direcciones en los logs; trabajos borrados al día. Desde D53, tampoco hay direcciones en los errores del worker: un rechazo SMTP que cita al destinatario se registra como `[EMAIL]`, con test unitario. Cada plantilla se prueba en Mailpit — actualizado el 2026-11-30 (PR 4 de la Fase 10): cada aviso lleva como Message-ID el id de su fila del outbox, idéntico en un reintento; los no críticos llevan en el pie el enlace firmado para dejar de recibirlos y `List-Unsubscribe` con `List-Unsubscribe-Post` (RFC 8058). `outbox.test.ts` lo prueba en Mailpit |
| Migraciones seguras en producción | 9a (D7, D22) + 23 (staging → producción) | Cumple en local: el modo producción de db-remote-sync solo aplica migraciones pendientes, en orden y sin reparar el historial; reset y repair-push se rechazan para producción y en cualquier base con la marca de producción, antes de tocarla. Probado contra Supabase local, sin proyectos remotos. La regla expand/contract está documentada (D22); hoy se revisa a mano en cada PR |
| Respaldos y restauración | 9a local (D23, D24) + 23 producción | Cumple en local: export por tenant ejecutado por el worker (solo filas de ese tenant, SHA-256 y versión de esquema), restauración por tenant sin tocar a los demás y respaldo completo restaurable en sitio en una transacción, probados en CI contra Supabase local; runbook en `docs/RUNBOOK.md`. Los respaldos tienen datos personales: quedan fuera de git y de las imágenes. Pendiente para la Fase 23: respaldos diarios y PITR del plan Pro, exports diarios a almacenamiento cifrado y restauración sobre bases hospedadas |
| Herramientas de agente (ECC) sin hooks y subordinadas a `CLAUDE.md` | D50 | Cumple: ECC v2.2.3 en `.claude/` con el perfil minimal, sin hooks y sin `.claude/settings.json`; solo quedan las reglas de seguridad y de TypeScript, y `.claude/rules/README.md` dice que `CLAUDE.md` prevalece. Se quitaron las reglas con las 7 contradicciones con `CLAUDE.md`, los agentes y comandos de otros stacks, el catálogo de MCP remotos y la plantilla con `prisma migrate`. `ecc doctor` no reporta faltantes ni drift en el checkout de la instalación; desde otra ruta da error por las rutas absolutas de `install-state.json`. Activar un hook requiere un PR propio |
| Agentes de ECC en los loops: cuándo corre cada uno, la revisión solo reporta | D52 + `CLAUDE.md` | Cumple por instrucción: `CLAUDE.md` asigna a cada uno de los 28 agentes una etapa del loop (entender y planear, implementar, revisión obligatoria sobre el diff contra main, e2e con Playwright local). Para los que no tienen etapa dice que solo corren si se piden o que no se usan, y deja fuera de uso 21 comandos y 5 skills. Los agentes de revisión solo reportan, las correcciones las hace el loop dentro del alcance del PR, y la tabla de verificación de cada PR lleva una fila por agente. No hay control automático; lo revisa quien aprueba el PR. `a11y-architect` y `performance-optimizer` conservan `Write` y `Edit` en su definición, y quitárselos requiere un PR propio |
| Versión de turbo de las imágenes igual a la del lockfile | D17 + D33 + `scripts/check-turbo-version.mjs` (job `app` de CI) | Cumple: el paso «Dockerfiles pin the lockfile's turbo (D17)» del job `app` corre en cada corrida de CI, sin Docker, y falla si `ARG TURBO_VERSION` de `apps/web/Dockerfile` o de `apps/worker/Dockerfile` no es la versión de `node_modules/turbo` en `package-lock.json`, si falta el ARG o si el lockfile no tiene turbo, con un error por archivo. `turbo prune` corre el turbo del ARG, no el del lockfile, y las actualizaciones de npm de Dependabot suben turbo solo en el lockfile, así que su PR falla hasta que se iguala el ARG a mano. Probado con tests del script (coincide, no coincide, falta el ARG o el Dockerfile, lockfile sin turbo o inválido) y del lugar del paso en `ci.yml` |
| Mismos patrones de enmascarado en los logs de web y worker | D27 + D53 | Cumple: `@scaliahr/email/log-masks` es la única lista de máscaras de texto libre; la web la lee desde la fuente y el worker desde `dist`. Correos, JWT, tokens Bearer/Basic, CURP, RFC, CLABE, tarjetas y NSS, con el correo primero. Probado con tests unitarios del worker que fallaban antes (rechazo SMTP con el destinatario, `Bearer` y una dirección que la máscara de NSS partía) y con los tests de redacción de la web sin cambios. Solo se comparten los patrones: el worker no registra `stack` ni `cause` y no vacía claves sensibles |
| Diagnóstico del primer intento de k6 en CI | D36 + D54 + RUNBOOK §9 | Parcial: solo instrumentación, la parte A de la investigación de D36. El job `docker` imprime líneas `D36-diag:` (runner, segundos desde que la web queda sana hasta k6, inicios de sesión y reintentos por fase, hash del código de la imagen web y CSV por petición) y corre una segunda pasada de k6 que no cuenta para D36. Los diagnósticos nunca hacen fallar el job: si uno no puede dar su línea, deja una anotación de error. La excepción es una página de la segunda pasada con empleados de otro tenant en su resumen, que sí lo hace fallar; si la segunda pasada no deja ese conteo, solo advierte. El artifact queda 14 días y nunca lleva `accounts.json`. La regla de D36 no cambia: misma ventana, `HOLD`, fase y límites, y se lee la línea de la primera pasada; la primera pasada suma el CSV y la fase en los inicios de sesión, y su costo no se puede mostrar nulo. Probado con tests unitarios y con los pasos nuevos corridos con `docker` y `npm` falsos. Falta la causa: se escribe en D36 cuando los datos la muestren |
| Aislamiento entre tenants en la prueba de carga | D36 + D54 + `load/pages.js` | Cumple en CI: el aislamiento en la prueba de carga queda en cero en las dos pasadas de k6 del job `docker`, sin tolerancia, en lo que mide su check. El check "no other tenant's employees" busca en el HTML de cada página que abre k6 (las 8 rutas de `load/pages.js`) las etiquetas de los empleados de los tenants de carga (`LoadGrande`, `LoadAlfa`, `LoadBravo` y `LoadCharlie`), salvo la del tenant propio de cada usuario virtual. En la primera pasada tiene su propio umbral (`rate==1`, desde #81): una sola página con una de esas etiquetas hace salir a k6 con 99 y falla el paso de D36 y el job. El umbral general de checks (> 99 %) y la línea `{ kind:page,phase:steady }` que lee D36 no cambian. En la segunda pasada, el paso "Tenant isolation held in the second k6 pass (D54)" falla con cualquier página así cuando su resumen deja el conteo; si no lo deja, solo advierte. Límites: una página que no responde 200 (por ejemplo, una redirección al login) pasa este check salvo que su cuerpo traiga una de esas etiquetas; la cuenta el check "page 200", dentro del 1 % del umbral general. Es una revisión bajo carga, no la garantía de aislamiento: esa es RLS, con sus pruebas contra la base local. Probado con tests unitarios (`load/pages.js` con k6 simulado: una página filtrada entre 150, con la etiqueta de cada uno de los otros tres tenants, deja el umbral general en 99.67 % y hace fallar el nuevo) y en local con k6 v1.8.2 contra un servidor falso (sale con 99 con una página filtrada y con 0 sin ella; el `load/pages.js` de main sale con 0 en los dos casos) |
| Reportes respetan RLS y poblaciones RBP | 22b (D47, D55) | ⏳ Pendiente: la Fase 22b no ha empezado. Las vistas de reporte se leerán como quien ve o abre el reporte (`security_invoker`), con su población de RBP y los flags de módulo; un test contra la base local comparará, por cuenta, las filas de cada reporte con lo que `can()` permite |
| Datos sensibles enmascarados en reportes y exportaciones | 11 + 22b (D55) | ⏳ Pendiente: "Ver dato sensible" llega en la Fase 11 y los reportes en la 22b. Sin ese permiso, CURP, RFC, NSS, CLABE y salario saldrán enmascarados, desde el servidor, en la pantalla y en el archivo exportado; el correo de un reporte programado no lleva datos |
| Exportaciones auditadas y con límite | 11 + 22b (D28, D55) | ⏳ Pendiente: cada exportación quedará en la bitácora con `writeAuditLog()` (reporte, versión, formato y número de filas, sin los valores), con límite de filas por tenant dentro de un tope y rate limiting al pedirla |
| LFPDPPP: minimización de datos en reportes programados | 22b (D55) | ⏳ Pendiente: un reporte programado llevará solo las columnas que define; el correo solo lleva un enlace, sin datos personales, y quien lo abre ve lo que su población de RBP le deja ver |
| Refresh entre ambientes del cliente sin datos personales reales (LFPDPPP) | 12 (D58) | ⏳ Pendiente: llega en la Fase 12. Los datos personales reales que se cuidan son los que vienen del origen; las cuentas de la lista de personas autorizadas del destino se quedan. El refresh PRD → TEST, PRD → DEV o TEST → DEV anonimizará nombres, correos, CURP, RFC, NSS, CLABE, salario y las demás columnas personales de D10, y no copiará documentos; no copiará contraseñas, sesiones, factores MFA, API keys ni los demás secretos de la sección "Refresh entre ambientes", y nunca escribirá en PRD. Se probará contra la base local: el destino sin ningún dato personal real copiado del origen y el origen sin cambios |
| Transporte de configuración solo entre ambientes del mismo `parent_tenant_id` (mismo cliente) | 12 (D58) | ⏳ Pendiente: llega en la Fase 12. El transporte moverá solo configuración, nunca empleados, cuentas ni secretos, y solo entre ambientes del mismo cliente; un paquete hacia el tenant de otro cliente se rechazará. Mismo cliente es `coalesce(parent_tenant_id, id)` igual en los dos lados, validado en la base, así que dos PRD nunca coinciden. Se probará contra la base local |
| Workflows aislados por tenant y sin borrado físico | 10 (D59) + D46 | Cumple en el modelo. Las seis tablas de workflows (`workflow_definitions`, `workflow_steps`, `workflow_step_participants`, `workflow_requests`, `workflow_actions` y `notification_outbox`) tienen `tenant_id`, ENABLE + FORCE RLS y llaves foráneas `(tenant_id, x) → (tenant_id, id)` que no cruzan de tenant. anon, authenticated y `prisma_app` no tienen DELETE, y un borrador se borra con `deleted_at`. `workflow-model.test.ts` lo prueba contra la base local: un tenant no ve ni cambia lo de otro, y ni el dueño de la migración cruza una llave foránea entre tenants. Las suites genéricas encuentran las seis tablas en el catálogo. El motor llega en el PR 2 — actualizado el 2026-11-30 (PR 2): el motor corre en funciones SECURITY DEFINER que solo ejecuta `prisma_app`, con las claims de la sesión, y cada lectura filtra `tenant_id`; la séptima tabla, `workflow_request_assignees`, tiene `tenant_id`, ENABLE + FORCE RLS y está cerrada a la app. `workflow-engine.test.ts` prueba contra la base local que un tenant no alcanza solicitudes ni personas de otro — actualizado el 2026-11-30 (PR 3): la lectura se abrió solo por RLS y dentro del tenant: el iniciador y quienes estuvieron asignados leen la solicitud, su bitácora y sus asignaciones; el CC, la fila de la solicitud y sus propias asignaciones; nadie más. Lo prueba `workflow-inbox-reads.test.ts` por la Data API y por `prisma_app`, con postgres como control — actualizado el 2026-12-01 (PR 6): la configuración solo la escribe `prisma_app` desde las Server Actions de Admin Center; un administrador de otro tenant no lee ni cambia nada de este, mande los ids que mande, y una ruta no puede nombrar un rol, un grupo ni una persona de otro tenant. Lo prueba `workflow-config.test.ts` contra la base local |
| Bitácora de workflows inmutable | 10 (D59) + D25 | Cumple en el modelo. `workflow_actions` no tiene UPDATE ni DELETE para ningún rol de la app (anon, authenticated, `prisma_app` y `worker_app`), y políticas RESTRICTIVE `false` para todos los roles mantienen cerrados el UPDATE y el DELETE aunque un GRANT los abriera, con una prueba que abre uno. Las referencias a personas, solicitudes y definiciones son ON DELETE NO ACTION: borrar una que una fila cita falla, y la bitácora solo sale con su tenant. Hoy la app no escribe en ella; el motor (PR 2) solo debe insertar — actualizado el 2026-11-30 (PR 2): el motor solo inserta, una fila por acción con la asignación con la que se tomó, y `prisma_app` tampoco la cambia; `anonymize_user` (D10) suprime los comentarios de la persona, los de las solicitudes sobre ella y cualquiera que la nombre, y libera sus asignaciones vivas, con prueba contra la base local. Una restricción exige que aprobar, rechazar, devolver y delegar lleven la asignación de la misma solicitud, y que enviar y cancelar no la lleven |
| Versión publicada de un workflow sin cambios (versionada y transportable) | 10 (D59) + 12 (transporte, D58) | Cumple en el modelo. Desde la Data API solo se crean y editan borradores, con sus pasos y participantes, y el INSERT y el UPDATE están limitados por columna: ids, estados y fechas de publicación vienen de la base. Una versión publicada no cambia su ruta, y hay a lo sumo una publicada por código. Publicar llega con la pantalla de Admin Center (PR 6) y el transporte con la Fase 12 — actualizado el 2026-12-01 (PR 6): **Cumple en local.** La Data API ya no crea ni edita borradores (solo lee); los escribe `prisma_app` desde Admin Center. Dos guardias en la base impiden a cualquier rol, el dueño incluido, escribir la ruta de una versión que no sea un borrador vivo o cambiar una publicada salvo para retirarla. `workflow_publish()` valida la definición completa, publica y retira la anterior en la misma transacción, y las solicitudes en curso siguen con su versión. `workflow-config.test.ts` y `workflow-model.test.ts` lo prueban contra la base local; el transporte sigue en la Fase 12 |
| Una solicitud de workflow por cambio, ligada a su objeto y a su versión | 10 (D59) | Cumple en el modelo. `(object_type, object_id)` es único por tenant, donde `object_id` es el id del cambio y no el de la persona o el registro que cambia, y la llave compuesta fija el `object_type` de la solicitud al de su definición. Que la solicitud arranque en una versión publicada lo revisa el motor (PR 2) — actualizado el 2026-11-30 (PR 2): `workflow_start` solo arranca en la versión publicada y sin borrar, y hay a lo sumo una solicitud abierta por persona y tipo de objeto |
| Notificaciones de workflow por el outbox, sin datos personales | 10 (D59) + 9a (D17, D20) + 23 (push real) | ⏳ Pendiente. `notification_outbox` existe, sin datos personales (ids, canal y tipo de evento; un error solo como código en minúsculas), y está cerrada a todos los roles de la app. El worker la procesa en el PR 2, por `email.send` y un adaptador de push local/prueba — actualizado el 2026-11-30 (PR 2): **Cumple en local.** El worker reclama las filas pendientes con un plazo y las entrega por la cola `notification.deliver` con el id de la fila como id del trabajo, así que una fila es un trabajo. El correo sale por el adaptador SMTP, no por `email.send` (D59, «Also»), con la fecha en la zona del tenant (D42); el push, por un adaptador local o de prueba. Reintentos con backoff y, en el último intento, un código seguro; las fallas permanentes se cierran de inmediato y una fila pendiente de más de un día vence. Sin datos personales en el outbox ni en los logs. `outbox.test.ts` lo prueba contra la base local y Mailpit. Estado vigente desde el PR 2: Cumple en local; quedan el push real (Fase 23) y las preferencias (PR 4) — actualizado el 2026-11-30 (PR 3): el enlace del correo y del push lleva a «Mis pendientes» (`/inbox`) en el subdominio del tenant, sin datos del cambio — actualizado el 2026-11-30 (PR 4): el worker respeta las preferencias al entregar y cierra como `suppressed` lo que la persona o la empresa apagaron (`preference.off`) y los avisos de una asignación que ya no está viva (`request.closed`); el motor escribe cada aviso para correo y push; las filas cerradas se borran a los 90 días. Estado vigente: Cumple en local; queda el push real (Fase 23) |
| Motor de workflows solo detrás del rate limiter y zod, con errores controlados | 10 (D59) + 9b (D27, D28, D31) | Cumple en local. Las funciones del motor (iniciar, aprobar, rechazar, devolver, comentar, delegar, reenviar y cancelar) solo las ejecuta `prisma_app`, nunca anon, authenticated ni PUBLIC; su único llamador, `lib/workflows/engine.ts`, gasta un token de escritura, valida con zod y responde cada código del motor con su texto y el request id (`safeError`). Cada acción comprueba que le toque al actor y escribe su bitácora y su outbox en la misma transacción; sin a quién asignar, la solicitud no se crea. `workflow-engine.test.ts` lo prueba contra la base local — actualizado el 2026-11-30 (PR 3): las acciones de la bandeja pasan por un solo Server Action que gasta un token (D28; `actOnWorkflow` ya no gasta el suyo, lo gasta ese Server Action), valida con zod y responde con el mensaje del motor y el request id; una prueba estática impide llamar al motor sin pasar por un Server Action — actualizado el 2026-11-30 (PR 5): ⌘K ejecuta las acciones por el mismo `actOnRequest` (un token de escritura, zod y el mensaje del motor con el request id) y lee la lista con `listMyPending`, que gasta un token de lectura (`limitRead`) y responde una lectura fallida con su request id; las pruebas estáticas de rate limit, zod y autorización pasan sin cambios — actualizado el 2026-12-01 (PR 6): la configuración de workflows pasa por diez Server Actions con `limitWrite()`, zod `.strict()`, sesión AAL2 y `admin.manage_config` (edición), y responde cada código nuevo del motor (`not_allowed`, `not_draft`, `draft_changed`, `draft_exists`, `empty_definition`, `invalid_assignee`, `stale_version`) con su texto y el request id; una prueba estática impide llamar a sus escrituras fuera de ese archivo de Server Actions — actualizado el 2026-12-01 en la Fase 10 (PR 6b): la tarjeta «Tomar acción» del Home lee con `listMyTakeAction` (un token de lectura, zod en las filas y `safeError` con request id) y aprueba o rechaza con `actFromHome`, que gasta un token de escritura, solo deja pasar esas dos acciones con su `z.enum` y responde con el mensaje del motor y el request id, sin revalidar la ruta; las pruebas estáticas de rate limit, zod y autorización pasan sin cambios, y `workflow-take-action.test.ts` prueba contra la base local que el CC, el contribuidor y quien no tiene el paso no actúan y que los límites agotados responden con su mensaje |
| Bandeja «Mis pendientes»: cada persona ve y actúa solo sobre lo suyo | 10 (D59) + 9c (D43, D44) | Cumple en local (PR 3). `/inbox` muestra las solicitudes abiertas que esperan a la persona o que inició, y `/inbox/[requestId]` su bitácora y sus acciones; lo que RLS no muestra es un 404 y una lectura fallida es el error de la página con su request id (D45). Biblioteca de UI con `Table` y `Dialog`, esqueleto compartido, fechas en la zona del tenant (D42). `inbox.spec.ts` recorre el flujo completo con teclado, axe y capturas a 360, 768 y 1280 px en claro y oscuro; `workflow-inbox-actions.test.ts` prueba contra la base local que se rechaza a quien no le toca el paso — actualizado el 2026-11-30 (PR 5): ⌘K busca en «Mis pendientes» con las mismas lecturas y la misma RLS (sin privilegios nuevos) y ejecuta aprobar, devolver, rechazar y comentar con confirmación; un error del motor queda en `role="alert"` y el resultado se anuncia en el toast; teclado completo, foco que vuelve a su lugar, axe sin violaciones y movimiento reducido. `workflow-palette.test.ts` prueba contra la base local que un usuario de otro tenant no recibe nada y `command-palette-inbox.spec.ts` el flujo con teclado, el error de quien ya no tiene el paso y las capturas a 360, 768 y 1280 px en claro y oscuro — actualizado el 2026-12-01 en la Fase 10 (PR 6b): la tarjeta «Tomar acción» del Home muestra solo lo que espera al aprobador del paso actual, con la misma RLS de la bandeja y sin privilegios nuevos; el CC, el contribuidor, el iniciador y otro tenant no ven acciones ahí (`workflow-take-action.test.ts`, contra la base local, también con la sesión de B pidiendo lo de A). Diálogo con comentario opcional, foco a la siguiente solicitud y aviso después; `home-take-action.spec.ts` recorre aprobar con teclado y rechazar con comentario, el error del motor con su código, axe, movimiento reducido, reflow a 640 px, texto al 200 % y capturas a 360, 768 y 1280 px en claro y oscuro — observación del PR 6b de la Fase 10 (2026-12-01): `actOnRequest`, que usan la bandeja y ⌘K, a veces no termina su transición y no sale el aviso, aunque la acción se guardó; crece con el historial de la solicitud y queda para el PR 7 (Fase 10, PR 7, y D59) |
| LFPDPPP: consentimiento y oposición a los avisos no críticos | 10 (D59, PR 4) + asesoría legal | Cumple en local (PR 4), con la exención del aviso crítico por validar con asesoría legal. Cada persona elige por evento y canal en `/profile/notifications` («Como la empresa», «Activado», «Desactivado») y puede oponerse a cada aviso no crítico desde el correo mismo, sin sesión, con un enlace firmado de un solo uso; la empresa fija los valores por defecto en `/admin-center/notifications`. El aviso de solicitudes por aprobar no se puede apagar (lo exige un CHECK de la base): es parte de la función del puesto. Cada cambio queda en la bitácora (`NOTIFICATION_PREFERENCES_UPDATED`, `NOTIFICATION_DEFAULTS_UPDATED`, `NOTIFICATION_UNSUBSCRIBED`). `notification-preferences.test.ts` y `notification-unsubscribe.test.ts` lo prueban contra la base local |
| Desuscripción de correos no críticos sin sesión, de un solo uso y sin efecto entre tenants | 10 (D59, PR 4) + 9b (D27, D28, D31) | Cumple en local (PR 4). El enlace es un HMAC-SHA256 con `NOTIFICATION_LINK_SECRET` del id del aviso, su evento, la versión de la persona y un vencimiento de 30 días, sin datos personales; usarlo mueve la versión, así que sirve una vez. `notification_unsubscribe()` (solo `prisma_app`) vuelve a revisar todo contra la fila real del outbox: un enlace ajeno, vencido, usado, de otro tenant o del aviso crítico no hace nada y recibe la misma respuesta. Abrir el enlace no cambia nada: hay que confirmar (los escáneres de correo abren los enlaces). zod, rate limiter por IP y `safeError` con el id de la solicitud |

---

## Principios

1. **TIH es la capa de skills de la plataforma.** Todas las competencias, habilidades y atributos se gestionan en Talent Intelligence Hub. JPB depende de TIH para su catálogo de atributos.

2. **TIH y JPB alimentan todo el talento.** PMGM, LMS, RCM, SDM y todos los módulos de talento consumen la ontología de skills y los perfiles de puesto definidos en TIH/JPB.

3. **Metas de desempeño y metas de desarrollo son planes separados.** Las metas de desempeño (PMGM) evalúan resultados del rol actual; las metas de desarrollo (Career Development) trazan el crecimiento hacia un rol objetivo. Nunca se mezclan en el mismo plan.

4. **Todo es configurable en Admin Center.** Cada módulo expone su configuración (plantillas, escalas, picklists, políticas) a través de Admin Center, sin necesidad de cambios en código.

5. **Versionado y transportable entre tenants.** Las configuraciones se versionan y pueden exportarse/importarse entre tenants (transport packages) para facilitar pruebas y despliegue multi-entorno.

6. **Plantillas de formulario inmutables una vez lanzadas.** Las plantillas de PMGM y 360 se manejan con import/export. Una vez que una plantilla se lanza (asociada a un ciclo activo), su versión queda fija; los cambios posteriores crean una nueva versión que aplica a ciclos futuros.

7. **Producción primero.** Ningún módulo nuevo sale a clientes sin pasar por staging, con rate limiting, monitoreo y respaldos activos.

8. **Sin inversión hasta tener el producto completo.** Todo se desarrolla y prueba en local (Docker + Supabase local). Los servicios de pago se integran por adaptador, con una implementación local o de prueba, y se contratan solo en la Fase 23, cuando las fases 9a–22 están completas y probadas al 100 % en local. Hasta entonces no hay clientes ni staging; el Principio 7 rige desde el lanzamiento de la Fase 23.
   Desde D55 ese rango incluye la Fase 22b (Reportes y People Analytics): las fases 9a–22b.
