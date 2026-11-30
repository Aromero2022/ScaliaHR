# Runbook local — Scalia HR

Operación de la pila local de la Fase 9a: arranque, actualización, rollback, respaldos y restauración. Todo corre contra Supabase local; ninguno de estos comandos toca un proyecto remoto: los scripts se niegan si la base no es `127.0.0.1` o `localhost`. La versión para staging y producción (Railway, Supabase Pro, PITR) se escribe en la Fase 23.

Decisiones de referencia: D17 (contenedores y worker), D20 (correo), D21 (tenant por subdominio), D22 (migraciones seguras), D23 (respaldos), D24 (rollback), D28 (rate limiting) y D36 (prueba de carga) en `docs/ARCHITECTURE.md`.

---

## 1. Arranque

Requisitos: Docker con Compose v2, Node 22.12 o mayor y `npm ci` hecho.

```bash
npm run local:up
```

Qué hace, en orden:

1. Levanta Supabase local (`supabase start`) y aplica las migraciones pendientes (`supabase migration up --local`, igual que el modo producción de D22).
2. Pone contraseñas locales a `prisma_app`, `worker_app` y `email_enqueuer` desde `.env.docker`. Lo crea desde `.env.docker.example` la primera vez y le agrega las variables nuevas después.
3. Guarda las imágenes actuales como `:previous`, construye `web` y `worker` con la revisión de git como etiqueta y los arranca.
4. Pruebas de humo: `/api/health`, un job `system.ping` y un correo que debe llegar a Mailpit.

Al terminar imprime:

| Qué | Dónde |
|-----|-------|
| App | http://localhost:3000 |
| Tenant por subdominio | http://acme-corp.localhost:3000 (`<slug>.localhost`) |
| Health | http://localhost:3000/api/health |
| Studio | http://127.0.0.1:54323 |
| Mailpit (todos los correos) | http://127.0.0.1:54324 |

Logs: `docker logs -f scaliahr-web-1` y `docker logs -f scaliahr-worker-1`.

Parar: `npm run local:down` (contenedores) o `npm run local:down -- --all` (también Supabase; los datos se conservan).

**Si falla al aplicar migraciones** ("Remote migration versions not found…"): el historial de tu base local no coincide con `supabase/migrations` (por ejemplo, venías de otra rama). `supabase db reset` la reconstruye desde cero y **borra sus datos**: haz antes `npm run backup:full` si los necesitas.

## 2. Actualizar a una versión nueva

```bash
git pull
npm ci
npm run local:up
```

`local:up` aplica solo las migraciones nuevas y deja las imágenes que estaban corriendo como `:previous`, listas para el rollback. Para saber qué revisión tiene cada imagen:

```bash
docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' scaliahr-web:local scaliahr-web:previous
```

## 3. Rollback a la imagen anterior

```bash
npm run local:rollback
```

- Vuelve a arrancar `web` y `worker` con las imágenes `:previous` y repite las pruebas de humo.
- Las que estaban corriendo quedan como `:rolled-back`.
- Retrocede un solo paso. Para volver a la versión actual, `npm run local:up` reconstruye el checkout.
- **El esquema no se revierte.** Las migraciones ya aplicadas se quedan, y la versión anterior funciona con ellas porque toda migración sigue la regla expand/contract (D22). Si una migración rompió datos, el rollback de imagen no basta: restaura un respaldo (secciones 5 y 6).
- Si no hay imagen `:previous` (primer `local:up` en esa máquina), el comando se detiene sin cambiar nada.

## 4. Respaldos

Los respaldos contienen datos personales (nombres, correos, RFC, CURP, salarios). Se guardan en `.backups/`, que git y las imágenes ignoran, con permisos solo para tu usuario. No los subas a ningún servicio ni los compartas.

### 4.1 Respaldo completo

```bash
npm run backup:full
```

Crea `.backups/full-<fecha UTC>/` con:

- `app.dump`: esquemas `public`, `pgboss` y `ops`, con estructura, datos y permisos.
- `platform.dump`: cuentas (`auth.users`, identidades, factores MFA, códigos de recuperación, passkeys) e historial de migraciones.
- `manifest.json`: versión de esquema, fecha y SHA-256 de cada archivo.

Las sesiones no se respaldan: tras una restauración todos inician sesión de nuevo.

### 4.2 Export por tenant (lo ejecuta el worker)

```bash
docker exec scaliahr-worker-1 node dist/export-tenant.js <tenant-id>
```

El worker atiende el job `backup.tenant_export` y escribe `/backups/tenants/<tenant-id>/<fecha>.export.gz` en el volumen `scaliahr_backups`. El archivo incluye el registro del tenant, todas las tablas con `tenant_id` y las tablas hijas (`talent_pool_entries`, `succession_nominees`), junto con la versión de esquema, los conteos y el SHA-256. No incluye cuentas de `auth` (van en el respaldo completo), `rate_limits` ni `user_settings`.

Para copiarlo a tu máquina:

```bash
mkdir -p .backups/tenants
docker cp scaliahr-worker-1:/backups/tenants/<tenant-id>/<archivo>.export.gz .backups/tenants/
```

## 5. Restauración completa

Reemplaza toda la base local por un respaldo completo, en una sola transacción: si algo falla, no cambia nada.

```bash
npm run local:down
git checkout <commit cuya última migración coincide con manifest.json>   # solo si cambió
npm run restore:full -- .backups/full-<fecha>
npm run local:up
```

El script se niega a continuar si:

- algún archivo no coincide con su SHA-256;
- la versión de esquema del respaldo no es la última migración del checkout;
- `web` o `worker` siguen corriendo.

## 6. Restauración por tenant

Devuelve un tenant al momento de su export sin tocar a ningún otro tenant. La app puede seguir corriendo; conviene avisar al cliente, porque sus cambios posteriores al export se pierden.

```bash
npm run restore:tenant -- --tenant <tenant-id> --file .backups/tenants/<archivo>.export.gz
```

En una sola transacción:

1. Verifica el archivo: formato, SHA-256 y conteos. Verifica que el tenant sea el del archivo y que la versión de esquema sea la misma.
2. Reemplaza las filas del tenant en las tablas del export por las del archivo.
3. Bitácora: conserva las entradas posteriores al export cuyo usuario existe tras restaurar. Las demás (usuarios creados después del export) no pueden quedar en la base. Se guardan en el reporte `<archivo>.restore-<fecha>.json`, junto al archivo, para que nada se pierda en silencio.
4. Antes del COMMIT revisa todas las llaves foráneas de `public` y los conteos; si algo no cuadra, revierte todo.

Si una cuenta de `auth` del tenant se borró después del export, la restauración se niega (llave foránea de `user_tenant_memberships`): primero restaura las cuentas desde un respaldo completo.

## 7. Simulacros automáticos

CI los corre en cada PR, contra Supabase local:

- `apps/worker/__tests__/integration/backup.test.ts`: export por el worker, restauración por tenant con otro tenant intacto, rechazos (archivo de otro tenant, corrupto, de otro esquema, base remota) y respaldo completo con restauración en sitio tras borrar todos los tenants.
- Job `docker` de CI: `local:up`, export por tenant dentro del contenedor y simulacro de rollback (`local:up` dos veces y luego `local:rollback`).

## 8. Rate limiting (D28)

Un usuario que ve "Demasiados intentos" puede volver a intentarlo cuando pasa el tiempo que indica el mensaje: un minuto para login y MFA, una hora para el alta de empresa. Cada bloqueo deja una línea `rate_limit.blocked` en `docker logs scaliahr-web-1`.

Si hay que desbloquear antes (por ejemplo, tras una prueba), borra las ventanas de esa acción en la base local. Las llaves son hashes, así que se borra la acción completa, para todos los usuarios:

```bash
docker exec supabase_db_ScaliaHR psql -U postgres -c "DELETE FROM public.rate_limits WHERE action IN ('login', 'login_ip')"
```

Los límites de escritura y de rutas HTTP de cada empresa se cambian en Admin Center → Límites de solicitudes.

## 9. Prueba de carga (D36)

Con la pila arriba (`npm run local:up`):

```bash
npm run load:test
```

Qué hace:

1. Borra los tenants `load-*` y sus cuentas de una corrida anterior.
2. Crea `load-big` con 1,000 empleados y `load-a`, `load-b` y `load-c` con 50 cada uno, con cuentas en Supabase Auth local (`load/seed.mjs`; solo acepta la base local).
3. Corre k6 en Docker (`load/pages.js`): cada usuario inicia sesión una vez y abre páginas con 20–40 s entre ellas. Sube a 1,150 usuarios en 2 min, los sostiene 4 min y baja.

Pasa si en estado estable el p95 de las páginas es menor a 500 ms, fallan menos del 1 % y pasan más del 99 % de los checks (cada página responde 200 y no muestra empleados de otro tenant). El resumen queda en `load/.out/summary.json`; ese directorio está fuera de git.
Desde #81 el check de aislamiento tiene además su propio umbral (`rate==1`, D36): una sola página con empleados de otro tenant hace fallar la corrida (k6 sale con 99).

Variables para otras corridas:

| Variable | Default | Qué cambia |
|----------|---------|------------|
| `LOAD_BIG_USERS`, `LOAD_SMALL_USERS` | 1000, 50 | Empleados y cuentas que crea el seed por tenant |
| `LOAD_VUS`, `SMALL_VUS` | 1000, 50 | Usuarios concurrentes en `load-big` y en cada tenant chico (no más que los empleados) |
| `RAMP`, `HOLD` | `2m`, `4m` | Tiempo de subida y tiempo a carga completa |
| `THINK_MIN`, `THINK_MAX` | 20, 40 | Segundos entre páginas de cada usuario |
| `LOAD_SUMMARY` | `summary.json` | Nombre del resumen dentro de `load/.out`; la segunda pasada de CI usa `summary-second.json` (D54) |

Capacidad de un proceso web, con pausas cortas:

```bash
THINK_MIN=2 THINK_MAX=6 LOAD_VUS=150 SMALL_VUS=10 npm run load:test
```

La prueba deja los tenants `load-*` en la base local; la siguiente corrida o `supabase db reset` los borra.

### Qué detecta el CI y qué queda para esta corrida

El job `docker` de CI corre una versión corta (75 usuarios, 40 s a carga completa) en cada PR a `main`. La comparación con `main` (D36) se hace a mano: el loop toma el p95 del log del job y la anota en la tabla de verificación del PR. Ningún script calcula la banda.
Desde D56 el bloqueo es la razón A/B con `main` en el mismo runner: el job corre cuatro pasadas de k6 (`main`, PR, PR, `main`), la pila de `main` sale de un worktree de HEAD^1 con los archivos de `main` y del PR solo se toman el arnés de k6 y los parámetros de carga, y el paso «D56 A/B ratio of the four k6 passes» calcula r = exp(media de ln p95 del PR − media de ln p95 de `main`). Bloquea si r pasa de 1.20 en el intento 1 y en la única repetición; en un push a `main` falla una vez, sin repetición, como «regresión ya mergeada». Las líneas `D56-ab:` del log y el artifact `d56-ab-attempt-<n>` traen el p95, la imagen y la CPU de cada pasada. La banda de abajo queda como «banda global (informativa)» durante 5 corridas de `main` y después se retira.
Durante esas 5 corridas, «sin línea base», el control de deriva y «main sobre el límite» también son informativos: ya no frenan un merge (D56, «Transition»).
Desde el 2026-11-21 cada pasada de `main` corre sobre una pila calentada: antes de `main-1` y de `main-2` hay una pasada de k6 que no se mide (`warm-main-1`, `warm-main-2`), con el mismo arnés, los mismos 8 parámetros y re-seed, y sus archivos propios; si falta o se rompió, la pasada de `main` queda «sin referencia» (o «arnés del PR incompatible con main» si el PR cambió el arnés), y una página con empleados de otro tenant en el calentamiento da «main falla aislamiento» (D56, «Warm-up of `main`'s stack»).
Desde el 2026-11-22 también `pr-1` corre sobre una pila calentada: después del e2e y antes del paso de D36 hay una pasada de k6 que no se mide (`warm-pr-1`), con el mismo arnés, los mismos 8 parámetros y re-seed, y sus archivos propios; si falta o se rompió, el job falla como «calentamiento del PR roto», y una página con empleados de otro tenant en ella da «el PR falla aislamiento». El paso de D36, su línea y la banda informativa no cambian de nombre ni de archivo (D56, «Warm-up of the PR's stack»).
Con los calentamientos queda un sesgo de +0.072 en ln r (media de cuatro corridas A/A: dos con los calentamientos de `main` y dos con los tres, que dieron +0.087), en la dirección que hace la compuerta más estricta con el PR; el usuario lo aceptó el 2026-11-22 y el límite sigue en 1.20. Regla de vigilancia: en cada PR que corra D56, la tabla de verificación anota r, ln r y si el intento 1 salió rojo sin causa de código, y lleva la cuenta desde la tabla anterior; si en los primeros 10 PRs con D56 después de su merge hay 2 o más intentos 1 «sobre el límite en el intento 1» sin regresión real (lectura del PR que agrega D56, confirmada por el usuario el 2026-11-22), se abre un PR propio que haga simétrico el estado de la base de las dos pilas (por ejemplo, `VACUUM (ANALYZE)` antes de cada pasada medida en las dos pilas, que son las pilas locales y efímeras del runner, nunca un proyecto remoto de Supabase). Qué PRs e intentos cuentan y quién decide si hubo causa de código: D56, «Result of the PR warm-up and decision».

- Línea base: la mediana del p95 en estado estable de las últimas 5 corridas de `main`.
- Límite: el mayor entre mediana × 1.2 y mediana + 2 × MAD de esas 5 corridas (MAD sin escalar).
- Una primera corrida sobre el límite se confirma volviendo a correr el job una vez; bloquea si las dos lo pasan. También bloquea si el p95 pasa de 500 ms.
- Si el diff solo toca `**/*.md`, `docs/**` o `.claude/**`, la comparación no aplica (sin cambios en la imagen).
- Edad máxima de la línea base: las 5 corridas válidas se buscan solo entre los últimos 10 commits de `main` (los que `main` fue apuntando, cada uno con su corrida de CI). Si no hay 5, la tabla de verificación dice "sin línea base": la comparación no se aplica (el techo de 500 ms sigue) y el PR no se mergea sin una excepción explícita del usuario. Si alguna de las últimas 3 corridas de `main` no tiene resultado de k6, se investiga por qué y el siguiente PR de la fase no se abre hasta que se abra la investigación.
- Corrida de `main` sobre el límite: cada PR revisa en su tabla de verificación la última corrida de `main` contra la banda de las 5 anteriores. Si la pasa, se anota "main sobre el límite" con el commit. Dos corridas seguidas de `main` sobre su límite cuentan como "deriva (main ×2)": el siguiente PR de la fase no se abre hasta que se abra la investigación.
- La banda de una corrida de `main` sale de las 5 corridas válidas anteriores, todas dentro de la misma ventana de 10 commits. Si no hay 5 anteriores válidas, la tabla dice "main sin revisar"; es informativo y no bloquea. Si la última de `main` no tiene k6, aplica la regla de las últimas 3 corridas sin k6.
- "Dos seguidas" se cuenta por commit de `main`, no por PR: cada PR revisa todas las corridas de `main` que entraron desde la tabla del PR anterior, cada una una sola vez, y "dos seguidas" son dos commits consecutivos del historial de primer padre de `main`.
- Control de deriva (D36): la tabla marca "deriva (referencia)" si la mediana de 5 de `main` supera en más de 50 % la referencia de 92.04 ms, y "deriva (main ×2)" con dos corridas seguidas de `main` sobre su límite. Las dos tienen la misma consecuencia: el siguiente PR de la fase no se abre hasta que se abra la investigación.
- Una corrida de `main` sobre el límite sigue contando en la línea base. No se excluyen valores atípicos: quitarlos bajaría la banda a mano.
- Una investigación se cierra cuando la causa queda escrita en D36 o cuando el usuario acepta el nivel nuevo con una decisión anotada en D36.
- Los últimos 10 commits se cuentan cuando se llena la tabla de verificación del PR, es decir, cuando termina el CI de su head.

El CI ya no detecta regresiones menores a unos +50 %. Con esa banda, el bloqueo falso estimado es 5 %; una regresión de +50 % se bloquea 31 % de las veces, una de +100 % el 60 % y una de +150 % siempre. La muestra es de 9 corridas, así que estos números son un orden de magnitud.
Con la razón de D56 las cifras son otras: una regresión de +20 % se bloquea el 25 % de las veces con la repetición, una de +30 % el 76 % y una de +50 % casi siempre. El bloqueo falso estimado es del orden de 0.003 % con la repetición, y entre 0.02 % y 6 % en un solo intento. Salen de 13 pares A/A: si el ruido real es mayor, el bloqueo falso es mayor y la detección por encima de +20 % es menor (D56, «The limit»).

Por eso la corrida completa de esta sección (1,150 usuarios) se hace en local al cerrar cada fase.

### Corrida completa al cerrar una fase: máquina y árbol de referencia

Desde el cierre de la 9c (2026-11-30, D36), la corrida completa de cierre es una A/B contra un árbol de referencia, en una máquina como la de referencia:

- Máquina de referencia: la de la corrida de cierre de la 9c (`scripts/perf/results/d36-main-ab.tsv`): Intel(R) Xeon(R) Processor @ 2.30GHz (2,300 MHz), 4 vCPU y 15.7 GiB de memoria (16,473,316 kB), con la pila y k6 en la misma máquina. Cada línea del TSV la anota en su columna `machine`.
- Árbol de referencia: ae25e87, el cierre de la 9b. Va como A y el árbol de la fase como B: `bash scripts/perf/full-ab.sh <etiqueta> ae25e87 <árbol de la fase> ABBABAAB` y después `node scripts/perf/analyze-ab.mjs scripts/perf/results/<etiqueta>.tsv` (`scripts/perf/README.md`).
- ae25e87 tiene que dejar sus 4 pasadas de la misma corrida bajo 500 ms (p95 en estado estable). La corrida intercala A y B (ABBABAAB), así que esa condición se revisa al terminar, antes de leer el resultado del árbol de la fase. Si ae25e87 no pasa, la máquina no sirve y la corrida no cuenta, pase o no el árbol de la fase.
- Las dos reglas de esta lista, ae25e87 bajo 500 ms y una máquina como la de referencia en todas las líneas, se revisan a mano. `full-ab.sh` y `analyze-ab.mjs` rechazan una pasada con fallos, con checks o aislamiento bajo 100 % o con una salida de k6 distinta de 0 y 99, pero una pasada sobre 500 ms (salida 99) se escribe y cuenta como medida, y ningún script compara el p95 de ae25e87 con 500 ms ni la columna `machine` entre líneas.
- El árbol de la fase pasa con los criterios de arriba en sus 4 pasadas: p95 en estado estable bajo 500 ms, menos de 1 % de fallos, más de 99 % de checks y ninguna página con empleados de otro tenant.
- Imagen base: si Docker Hub responde 429 al bajar `node:22-alpine`, se usa el espejo público de ECR, `public.ecr.aws/docker/library/node:22-alpine`, pasado como `NODE_IMAGE` (por ejemplo, `NODE_IMAGE=public.ecr.aws/docker/library/node:22-alpine bash scripts/perf/full-ab.sh …`). Los Dockerfiles y el compose ya leen `NODE_IMAGE`, así que no cambian. En una red con un proxy TLS propio, la imagen base necesita además los CA de esa red, y los builds pueden necesitar `BUILD_PROXY` (`scripts/perf/README.md`). Los árboles de #93 se construyeron sobre una base local del espejo de ECR con los CA de su red (D36, «Reference full run on this machine»), y los de #94 sobre una base hecha igual (descripción de #94, «Entorno local»).

### Diagnóstico del primer intento (D54)

En CI, el job `docker` imprime líneas `D36-diag:` en el log y en el resumen del job, y sube el artifact `d36-diag-attempt-<n>` (14 días). Sirven para explicar por qué el intento 1 de k6 tiende a salir más alto que la repetición; no cambian la comparación de D36. Los pasos de diagnóstico, el del artifact incluido, nunca hacen fallar el job: si uno no puede dar su línea, deja una anotación `::error::`. La única excepción es el aislamiento entre tenants de la segunda pasada, que se revisa en su propio paso: falla si su resumen cuenta alguna página con empleados de otro tenant, sea cual sea el código de salida de k6, y si la segunda pasada no dejó ese conteo, solo advierte. La primera pasada no cubre del todo el aislamiento: su umbral de checks tolera hasta 1 % de checks fallidos.
Desde #81 la primera pasada tampoco tolera fallos de aislamiento: su check de aislamiento tiene un umbral propio (`rate==1`, D36), así que una sola página con empleados de otro tenant hace fallar la primera pasada y el job, dentro de lo que el check revisa (D36).

- `runner`: modelo de CPU, `nproc`, `MemTotal` y número de intento.
- `healthy to k6`: segundos entre que el contenedor web queda sano y la primera petición de k6. Dice `exact=no` si las 5 pruebas que guarda Docker ya estaban sanas.
- `sign-ins`: inicios de sesión y reintentos por fase, de cada pasada.
- `standalone`: hash de `.next/standalone` de la imagen web con el BUILD_ID reemplazado. Para comparar el código de dos builds sirve `sha256_without_manifests`: en la medición de D54 (local, del autor del PR, no guardada en el repo), entre dos builds del mismo commit solo cambiaron los manifiestos. Eso vale solo si las dos builds reusan la caché de Next.js: en CI cada intento compila sin ella, y entre los dos intentos de #79 cambiaron además los `page.js` de las 8 rutas con Server Actions, que llevan IDs que se generan en cada build. En CI se compara el código con el `diff` de los dos `standalone-files.txt`: si solo cambian manifiestos y esas páginas, es el mismo código.
- `requests`: filas del CSV de cada pasada y su p95 de páginas en estado estable, que tiene que coincidir con el resumen (`matches_summary=yes`).
- `second pass`: la segunda corrida de k6, en el mismo runner y con la misma configuración, solo informativa. Trae también los checks fallidos y las páginas que mostraron empleados de otro tenant. Una sola página con empleados de otro tenant en su resumen hace fallar el paso «Tenant isolation held in the second k6 pass (D54)», y con él el job.

La segunda pasada no cuenta para D36: ni como corrida del PR, ni como repetición, ni en la línea base de `main`, ni para el límite. El p95 que se compara sigue siendo la línea `{ kind:page,phase:steady }` del paso «k6 load test, short run (D36)», que desde D54 es la única en el log del job.

Para recalcular el p95 con otra ventana, `requests-first.csv.gz` tiene una fila por muestra de cada métrica: `metric_name`, `timestamp` (ms), `metric_value` (ms en `http_req_duration`), `status` y `extra_tags` (`kind`, `page`, `phase`). El percentil de k6 es interpolación lineal entre los rangos vecinos. Para comparar dos imágenes, se hace `diff` de los `standalone-files.txt` de los dos artifacts.

El artifact nunca lleva `accounts.json`: tiene los correos de las cuentas de carga y su contraseña.

## 10. e2e y accesibilidad (D44)

Con la pila arriba (`npm run local:up`), y Chromium de Playwright instalado una vez (`npx playwright install chromium` en `apps/web`):

```bash
npm run e2e
```

Qué hace:

1. Crea tres cuentas `@e2e.scaliahr.test` ligadas a empleadas del tenant demo (empleada, admin con TOTP y admin sin factor), con una contraseña nueva y aleatoria. Solo acepta la base local. La contraseña, el secreto TOTP y las sesiones quedan en una carpeta temporal privada, fuera del repositorio. También agrega la habilidad "Prueba e2e de autoevaluación" (D46).
2. Corre la suite de Playwright de `apps/web` contra `http://localhost:3000`: logins, páginas protegidas, diálogos y "Más" con el teclado, zoom, skeleton y axe en claro y oscuro, y el guardado con datos demo (D46): un cambio de puesto de Patricia Castro con motivo `[e2e]` y una autoevaluación en esa habilidad.
3. Busca la contraseña y los secretos TOTP en los artefactos (también dentro del reporte HTML) y corre gitleaks sobre ellos; si algo aparece, borra los artefactos.
4. Siempre borra las cuentas, sus sesiones y sus factores, y deshace lo guardado con datos demo (el cambio de puesto y la habilidad de prueba), así que se puede repetir sin `supabase db reset`. Las entradas de la bitácora de esas acciones se quedan, como las de los logins.

Resultados en `apps/web/e2e-artifacts` (fuera de git): `report/index.html`, `axe/axe-summary.md`, las capturas en `captures/` y la evidencia del skeleton en `skeleton/`. Para una sola parte, los argumentos van a Playwright: `npm run e2e -- zoom.spec.ts`.

## 11. Diferencias que llegan en la Fase 23

- Respaldos diarios del plan Pro y PITR para producción (D15); los exports por tenant van a almacenamiento privado y cifrado en lugar de un volumen local, y se programan a diario para tenants con licencia.
- Rollback en Railway a la imagen anterior, y procedimiento de restauración sobre staging antes de producción.
- La restauración por tenant y la completa sobre bases hospedadas necesitan su propio procedimiento: hoy los scripts solo aceptan la base local.
