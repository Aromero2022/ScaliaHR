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

**Desde el PR 7a (D75, 2026-12-18): Storage local.**

- `local:up` ya no excluye `storage-api`. Lee de `supabase status` la región y las llaves S3 de Storage (`S3_PROTOCOL_REGION`, `S3_PROTOCOL_ACCESS_KEY_ID`, `S3_PROTOCOL_ACCESS_KEY_SECRET`) y se detiene si no están; si definiste `SUPABASE_EXCLUDE`, no incluyas `storage-api`.
- `web` y `worker` las reciben solo en tiempo de ejecución y llegan al endpoint por el puerto publicado de Kong en el host de Docker (`http://host.docker.internal:54321/storage/v1/s3`, que `local-up.sh` arma como `STORAGE_S3_CONTAINER_URL`), no por `http://kong:8000`: Storage compara la firma S3 con el host y el puerto que Kong reenvía, y Kong reenvía su puerto publicado, así que una petición firmada para `kong:8000` falla con `SignatureDoesNotMatch`.
- `web` además necesita `STORAGE_LINK_SECRET` en `.env.docker` (firma los enlaces de 5 minutos a los archivos). `local:up` lo agrega desde `.env.docker.example` con un valor solo para local; fuera de tu máquina, genera uno aleatorio de 32 bytes en base64url.
- Para correr la app fuera de Docker, `.env.example` lista las mismas variables (`STORAGE_S3_*` y `STORAGE_LINK_SECRET`).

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
- `cross-schema.sql`: triggers de tablas de otros esquemas que llaman a una función de `public`, `pgboss` u `ops`, como `record_password_change` en `auth.users`.
- `manifest.json`: versión de esquema, fecha y SHA-256 de cada archivo.

Las sesiones no se respaldan: tras una restauración todos inician sesión de nuevo.

**Desde el PR 7a (D75, 2026-12-18): el respaldo completo trae los archivos.** La versión 3 de `manifest.json` agrega:

- `files/<llave>`: los bytes de cada archivo de `stored_files` que no se ha purgado, copiados del bucket privado `tenant-files` de Supabase Storage.
- `files.json`: la llave, el SHA-256 y el tamaño de cada uno, con su propio SHA-256 en `manifest.json`.

Las dos copias de la base y la lista de archivos salen de la misma foto (snapshot). Una sesión de `psql` toma el candado del bucket hasta copiar el último archivo, así que el barrido del worker (`storage.sweep`, que usa el mismo candado) no purga nada a la mitad. Antes de `npm run backup:full`:

```bash
npm run build -w @scaliahr/storage
```

El endpoint S3 y sus llaves salen de `STORAGE_S3_*` o, si no están, de `supabase status` (`local_storage_env` en `scripts/lib/local-db-container.sh`). Storage tiene que estar corriendo: `supabase status` muestra `S3_PROTOCOL_ACCESS_KEY_ID`. El script se niega con un endpoint que no sea local.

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

**Desde el PR 7a (D75, 2026-12-18): el export es la versión 2 y trae los archivos del tenant.** Después de las filas va una línea `#file` por cada archivo de `stored_files` que no se ha purgado: su llave, su SHA-256, su tamaño y los bytes en base64. El `#end` cuenta los archivos. El worker los lee del bucket con `STORAGE_S3_*` (en `docker-compose.yml`, por el puerto publicado de Kong en el host de Docker, como se explica arriba).

## 5. Restauración completa

Reemplaza toda la base local por un respaldo completo, en una sola transacción: si algo falla, no cambia nada.

```bash
npm run local:down
git checkout <commit cuya última migración coincide con manifest.json>   # solo si cambió
npm run restore:full -- .backups/full-<fecha>
npm run local:up
```

El script se niega a continuar si:

- el respaldo no es de la versión 2 de `manifest.json` (no trae `cross-schema.sql`): toma uno nuevo con `npm run backup:full`;
- algún archivo no coincide con su SHA-256;
- la versión de esquema del respaldo no es la última migración del checkout;
- `web` o `worker` siguen corriendo.

**Desde el PR 7a (D75, 2026-12-18):** solo se restaura un respaldo de la versión 3, así que la primera condición de la lista de arriba se lee «no es de la versión 3»: un respaldo de la versión 2 también se rechaza. Uno de la versión 2 es anterior a `stored_files` y no trae ninguno de los archivos del bucket.

El script revisa cada archivo contra `files.json` antes de escribir el primero. Luego los sube al bucket antes de la transacción: una llave nombra un solo archivo, cuyos bytes nunca cambian. Antes del COMMIT, las filas de `stored_files` sin purgar tienen que ser exactamente los archivos del respaldo. Igual que el respaldo, necesita `npm run build -w @scaliahr/storage` y el Storage local corriendo.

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

**Desde el PR 7a (D75, 2026-12-18): los archivos del tenant.**

- Solo se restaura un export de la versión 2.
- Antes de la transacción, el script revisa que cada archivo coincida con su SHA-256 y con su fila de `stored_files`.
- Después sube los archivos al bucket, con el candado del barrido tomado hasta que la transacción termina.
- Si la restauración falla, esos bytes quedan sin fila viva y el barrido los borra cuando tienen más de 24 horas.
- Antes del COMMIT, las filas del tenant sin purgar tienen que ser exactamente los archivos del export.

Antes de `npm run restore:tenant`:

```bash
npm run build -w @scaliahr/storage
```

El endpoint S3 y sus llaves van en `STORAGE_S3_*`, y el script se niega con un endpoint que no sea local.

## 7. Simulacros automáticos

CI los corre en cada PR, contra Supabase local:

- `apps/worker/__tests__/integration/backup.test.ts`: export por el worker, restauración por tenant con otro tenant intacto, rechazos (archivo de otro tenant, corrupto, de otro esquema, base remota) y respaldo completo con restauración en sitio tras borrar todos los tenants.
- Job `docker` de CI: `local:up`, export por tenant dentro del contenedor y simulacro de rollback (`local:up` dos veces y luego `local:rollback`).
- Desde el PR 7a (D75): las mismas pruebas de `backup.test.ts` suben archivos al bucket local y comprueban que el export, el respaldo completo y las dos restauraciones los devuelvan con su SHA-256. `apps/worker/__tests__/integration/storage-sweep.test.ts` prueba el barrido contra la base y el Storage locales: huérfanos a las 24 h, purga a los 30 días del borrado, llaves ajenas intactas y el candado.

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

Desde #107 (D36, decisión del usuario del 2026-12-03) el web corre `WEB_PROCESSES` procesos de Node, 2 por defecto (de 1 a 4), que comparten el puerto 3000 (`apps/web/runtime/cluster.cjs`). La corrida de cierre y la del CI usan los 2; ae25e87, el árbol de referencia, sigue con 1. Para la capacidad de un proceso, la pila se levanta con `WEB_PROCESSES=1 npm run local:up` antes de la corrida de arriba. La columna de CPU del web suma los procesos y puede pasar de 100 %; la memoria también es la suma. En la imagen, cada línea JSON del log del web (las de `cluster.cjs` y las del logger de la app) lleva `pid`, el proceso que la escribió; las de texto de Next no. El CI lo revisa en las líneas de la app; las del middleware corren en el sandbox Edge de Next, que copia `process.env` al crearse, y ninguna pasada del CI las produce: al subir de versión Next, se revisa a mano con la pila arriba deteniendo PostgREST unos segundos (`docker stop supabase_rest_ScaliaHR`, luego `docker start`) y abriendo una página con sesión, para que el middleware escriba `tenant.access_lookup` con su `pid`.

La prueba deja los tenants `load-*` en la base local; la siguiente corrida o `supabase db reset` los borra.

### Qué detecta el CI y qué queda para esta corrida

El job `docker` de CI corre una versión corta (75 usuarios, 40 s a carga completa) en cada PR a `main`. La comparación con `main` (D36) se hace a mano: el loop toma el p95 del log del job y la anota en la tabla de verificación del PR. Ningún script calcula la banda.
Desde D56 el bloqueo es la razón A/B con `main` en el mismo runner: el job corre cuatro pasadas de k6 (`main`, PR, PR, `main`), la pila de `main` sale de un worktree de HEAD^1 con los archivos de `main` y del PR solo se toman el arnés de k6 y los parámetros de carga, y el paso «D56 A/B ratio of the four k6 passes» calcula r = exp(media de ln p95 del PR − media de ln p95 de `main`). Bloquea si r pasa de 1.20 en el intento 1 y en la única repetición; en un push a `main` falla una vez, sin repetición, como «regresión ya mergeada». Las líneas `D56-ab:` del log y el artifact `d56-ab-attempt-<n>` traen el p95, la imagen y la CPU de cada pasada. La banda de abajo queda como «banda global (informativa)» durante 5 corridas de `main` y después se retira.
Durante esas 5 corridas, «sin línea base», el control de deriva y «main sobre el límite» también son informativos: ya no frenan un merge (D56, «Transition»).
Desde el 2026-11-21 cada pasada de `main` corre sobre una pila calentada: antes de `main-1` y de `main-2` hay una pasada de k6 que no se mide (`warm-main-1`, `warm-main-2`), con el mismo arnés, los mismos 8 parámetros y re-seed, y sus archivos propios; si falta o se rompió, la pasada de `main` queda «sin referencia» (o «arnés del PR incompatible con main» si el PR cambió el arnés), y una página con empleados de otro tenant en el calentamiento da «main falla aislamiento» (D56, «Warm-up of `main`'s stack»).
Desde el 2026-11-22 también `pr-1` corre sobre una pila calentada: después del e2e y antes del paso de D36 hay una pasada de k6 que no se mide (`warm-pr-1`), con el mismo arnés, los mismos 8 parámetros y re-seed, y sus archivos propios; si falta o se rompió, el job falla como «calentamiento del PR roto», y una página con empleados de otro tenant en ella da «el PR falla aislamiento». El paso de D36, su línea y la banda informativa no cambian de nombre ni de archivo (D56, «Warm-up of the PR's stack»).
Desde D72 (2026-12-17) el job `docker` ya no corre el e2e: `warm-pr-1` va justo después de la revisión de D41, sobre una pila recién levantada con las imágenes que construyó el job `images` (`npm run local:up -- --prebuilt`). Las cuatro pasadas, la razón, el límite de 1.20 y la única repetición no cambian.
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
- Actualización de estado (2026-12-02, cierre de la Fase 10): **la corrida cuenta y `main` no pasa.**
  - **Corrida:** `d36-fase10-ab` (`scripts/perf/results/d36-fase10-ab.tsv`), con A ae25e87, B `main` 4763e0b y la secuencia ABBABAAB. Las 8 pasadas medidas fueron de 12:57 a 14:22 UTC.
  - **Máquina:** Intel(R) Xeon(R) Processor @ 2.30GHz, 2,300 MHz, 4 vCPU y 16,473,200 kB. Son 116 kB menos que la línea de referencia, y las dos son 15.7 GiB.
  - **Por qué cuenta:** ae25e87 dejó sus 4 pasadas bajo 500 ms (111.52 a 151.05 ms).
  - **`main`:** p95 en estado estable de 1,359.66, 3,772.80, 348.36 y 2,105.37 ms. Tres de las cuatro pasadas quedaron sobre 500 ms, con el proceso web saturado (92 a 114 % de CPU).
  - **Lo que sí se cumple:** en las 8 pasadas, 0 % de fallas, 100 % de checks y ninguna página con empleados de otro tenant.
  - **Estadística:**
    - ln(B/A) por par: +2.277 y +3.218 (ABBA), +1.139 y +2.914 (BAAB);
    - media +2.387 (razón 10.88);
    - desviación estándar agrupada por orden 1.087, con 2 gl;
    - intervalo del 95 % con t(2) = 4.303: de +0.048 a +4.726.
  - **Memoria del web por pasada:** `main` 3,224, 2,011, 1,525 y 2,108 MiB, contra 883 a 1,674 MiB de la 9c. ae25e87 423 a 538 MiB.
  - **Imágenes:** se construyeron sobre el espejo de ECR de `node:22-alpine`, con la CA del proxy de esta red agregada en una base local, y `BUILD_PROXY`.
  - **Causa:** no está medida, y la investigación queda abierta (D36, «Phase 10 closing run»).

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

1. Crea tres cuentas `@e2e.scaliahr.test` ligadas a empleadas del tenant demo (empleada, admin con TOTP y admin sin factor), con una contraseña nueva y aleatoria. Solo acepta la base local. La contraseña, el secreto TOTP y las sesiones quedan en una carpeta temporal privada, fuera del repositorio. También agrega la habilidad "Prueba e2e de autoevaluación" (D46). Desde entonces crea además una cuenta admin propia para cada suite que la necesita (`E2E_SUITE_ADMINS` en `scripts/e2e-accounts.mjs`), y el paso 4 las borra todas.
2. Corre la suite de Playwright de `apps/web` contra `http://localhost:3000`: logins, páginas protegidas, diálogos y "Más" con el teclado, zoom, skeleton y axe en claro y oscuro, y el guardado con datos demo (D46): un cambio de puesto de Patricia Castro con motivo `[e2e]` y una autoevaluación en esa habilidad.
3. Busca la contraseña y los secretos TOTP en los artefactos (también dentro del reporte HTML) y corre gitleaks sobre ellos; si algo aparece, borra los artefactos. También busca la forma del token de recovery. En un shard (D72) busca además dentro de su reporte blob, que guarda el valor esperado de cada matcher y los parámetros de algunas llamadas (el valor de `fill`, el texto que se teclea, la URL de `goto`): por eso ninguna prueba pasa a un matcher un secreto ni un token de sesión, y los secretos se teclean con `fillSecret`.
4. Siempre borra las cuentas, sus sesiones y sus factores, y deshace lo guardado con datos demo (el cambio de puesto y la habilidad de prueba), así que se puede repetir sin `supabase db reset`. Las entradas de la bitácora de esas acciones se quedan, como las de los logins.

Resultados en `apps/web/e2e-artifacts` (fuera de git): `report/index.html`, `axe/axe-summary.md`, las capturas en `captures/` y la evidencia del skeleton en `skeleton/`. Para una sola parte, los argumentos van a Playwright: `npm run e2e -- zoom.spec.ts`. Si hiciste una pasada manual con lectores de pantalla, corre antes `npm run demo:pasada:limpiar` (sección 12).

En CI (D72), el e2e corre en cuatro shards, cada uno en su propio job (`e2e shard n/4`) y con su propia pila. El job `images` construye las imágenes una sola vez (`npm run local:up -- --build-only`) y las pasa como artefacto `pr-images` (1 día); cada shard las carga y levanta la pila con `npm run local:up -- --prebuilt`, que no construye y se niega a arrancar con imágenes de otra revisión o de otra llave anon. Dónde quedan los resultados de una corrida de CI:

- `e2e-artifacts` (job `e2e report and secret scan, all shards`): el reporte HTML unido de los cuatro shards, el reporte y el resumen de axe de todos los escaneos, las capturas y la evidencia del skeleton; 14 días. Solo se sube si el escaneo de los artefactos unidos pasó.
- `e2e-shard-1` a `e2e-shard-4`: los artefactos de cada shard (su reporte blob, sus escaneos de axe y sus capturas), 14 días, solo si el escaneo de ese shard pasó.
- `web-log-shard-1` a `web-log-shard-4`: solo cuántas líneas de la app tuvo el log del web de cada shard; el log no sale del job.

Para repetir un shard en local, con la pila arriba: `E2E_BLOB_REPORT=1 npm run e2e -- --shard=2/4` (el proyecto `login` corre completo en cada shard). Para unir shards corridos en local, se copia `apps/web/e2e-artifacts` de cada uno a `<carpeta>/e2e-shard-<n>` y se corre `bash scripts/e2e-report.sh <carpeta> 4`: escribe el reporte unido en `apps/web/e2e-artifacts`, lo escanea y revisa que cada prueba corrió una vez y pasó.

Desde el PR 7i-2 (2026-12-29, decisión 2 del usuario del 2026-12-28), y en lugar de lo que dicen los párrafos anteriores de este apartado sobre cuatro shards, `--shard=2/4` y `e2e-report.sh <carpeta> 4`, son 9 shards (`e2e shard n/9`, `e2e-shard-1` a `e2e-shard-9`, `web-log-shard-1` a `web-log-shard-9`) y ya no los reparte `--shard` de Playwright, que divide por número de pruebas: `scripts/e2e-shard-plan.mjs` reparte los archivos por los segundos que tardó cada uno en CI (`apps/web/__tests__/e2e/shard-timings.json`), el más largo primero y cada uno al shard que lleva menos. `node scripts/e2e-shard-plan.mjs show 9` enseña el reparto. Un archivo de pruebas nuevo necesita su línea en `shard-timings.json` (los segundos de una corrida local sirven para empezar) y uno que se borra sale de ahí: sin eso no hay plan y ningún shard corre. Para repetir un shard en local, con la pila arriba: `E2E_BLOB_REPORT=1 E2E_SHARD=2 npm run e2e -- $(node scripts/e2e-shard-plan.mjs files 2 9)`; para unirlos, `bash scripts/e2e-report.sh <carpeta> 9`, que además revisa que cada shard corrió los archivos de su plan y ningún otro. El límite de todo el CI es de 35 minutos: si se pasa, se agrega un shard a la matriz del job `e2e` y a los dos `9` del job del reporte (una prueba estática los mantiene iguales). Los segundos de `shard-timings.json` se actualizan con los de la última corrida de CI cuando el reparto deja de estar parejo.

Un job que falla se relanza una sola vez con «Re-run failed jobs» (GitHub relanza también los que dependen de él); cualquier relanzamiento cuenta para el tope de D56, así que nunca hay intento 3. Después de 1 día ya no está `pr-images`: hay que usar «Re-run all jobs», que cuenta como esa misma única repetición.

## 11. Diferencias que llegan en la Fase 23

- Respaldos diarios del plan Pro y PITR para producción (D15); los exports por tenant van a almacenamiento privado y cifrado en lugar de un volumen local, y se programan a diario para tenants con licencia.
- Rollback en Railway a la imagen anterior, y procedimiento de restauración sobre staging antes de producción.
- La restauración por tenant y la completa sobre bases hospedadas necesitan su propio procedimiento: hoy los scripts solo aceptan la base local.

## 12. Pasada manual con lectores de pantalla

Es para la pasada que hace una persona con NVDA, TalkBack o VoiceOver. La lista de verificación está en el PR 7 de la Fase 10 (#105).

Actualizado el 2026-12-04 (decisión del usuario): la pasada manual completa queda para antes de salir a clientes (Fase 23). En la Fase 10 la cubren el e2e de `Table` y las pruebas con lector de pantalla virtual (`apps/web/__tests__/e2e/a11y-lector-virtual.spec.ts`), que corren con `npm run e2e` contra la imagen de producción. Recorren la navegación, `/employees`, «Mis pendientes» y la tarjeta «Tomar acción» como lo haría un lector (siguiente elemento, siguiente título, siguiente región, Tab) y, cuando pasan, guardan lo que se anuncia en `scripts/a11y/transcripts/<pantalla>.txt`: cada línea `» …` es lo que se hizo y las de abajo, lo que el lector dijo. Sirven de guía para la pasada manual: lo que dice NVDA debería coincidir, con sus propias palabras.

`npm run demo:pasada` deja la app lista en el tenant demo (Acme Corp): cuatro cuentas y solicitudes pendientes. Solo acepta la pila local. Con cualquier otra base se detiene sin tocar nada, con la misma guarda que `load/seed.mjs` y `scripts/e2e-accounts.mjs`.

### 12.1 Qué crea

Crea cuatro cuentas `@pasada.scaliahr.test`, cada una ligada a una persona del tenant demo:

| Cuenta | Persona | Para qué |
|---|---|---|
| `empleada@pasada.scaliahr.test` | Gabriela Morales | `/employees` sin permisos de admin; inicia las solicitudes |
| `admin@pasada.scaliahr.test` | Ana Torres (hr_admin) | `/employees` como admin; pide el código TOTP |
| `aprobadora@pasada.scaliahr.test` | Laura Díaz | «Mis pendientes», el detalle de una solicitud, ⌘K y «Tomar acción» |
| `jefe@pasada.scaliahr.test` | Pedro Sánchez, jefe de Gabriela | Lo mismo, con sus propias solicitudes |

Cada cuenta tiene una contraseña aleatoria nueva. Las contraseñas se imprimen **una sola vez** en la terminal; no se escriben en archivos ni en logs. Cópialas a tu gestor de contraseñas o deja la terminal abierta. La admin necesita un segundo factor (hr_admin pide AAL2): el script imprime su secreto TOTP y un enlace `otpauth://`. Agrégalo a tu app de autenticación con el secreto («ingresar clave de configuración»).

Las solicitudes se crean con el motor real, con las funciones de D59 y no con INSERT directos:
- **Cuatro workflows.** Cada uno se crea, recibe su paso y se publica con la sesión de la admin, con las mismas escrituras que Admin Center y con `workflow_publish()` al final:
  - «Cambio de puesto», de tipo `ec_job_information`, que la tarjeta llama «Cambios de puesto»;
  - «Solicitud de ausencia», de un tipo que el registro no nombra, así que la tarjeta lo llama por su workflow.
  
  Hay uno de cada tipo para Laura y otro para Pedro: un paso de persona tiene un solo aprobador.
- **Solicitudes**, iniciadas por Gabriela con `workflow_start()`, cada una sobre otra persona:
  - Laura tiene 4 de «Cambios de puesto» y 1 de «Solicitud de ausencia», así que «Tomar acción» muestra dos grupos;
  - Pedro tiene 3 y 1;
  - una de las de Laura tiene historial: Laura comentó (`workflow_comment()`) y la devolvió (`workflow_send_back()`), y Gabriela la reenvió (`workflow_resubmit()`). Su bitácora dice envío, comentario, devolución y reenvío.

Al terminar, el script comprueba esos números y esa bitácora. Si algo no cuadra, borra lo que alcanzó a crear y se detiene sin imprimir contraseñas.

No se borra sola. Si la corres otra vez, primero limpia lo suyo y luego lo crea de nuevo, con contraseñas nuevas. Si falla o la interrumpes con Ctrl+C, borra lo que alcanzó a crear. Si la interrumpes dos veces, sale de inmediato: corre después `npm run demo:pasada:limpiar`.

### 12.2 Desde cero en Windows

Los scripts de la pila son de bash y la pila corre en Docker. Por eso, en Windows los comandos van dentro de WSL 2 (Ubuntu). El navegador y NVDA corren en Windows y abren la app en `localhost`: Docker Desktop publica ahí los puertos.

1. **WSL 2 con Ubuntu.** En PowerShell como administrador, corre `wsl --install -d Ubuntu`. Reinicia, abre «Ubuntu» desde el menú Inicio y crea tu usuario de Linux.
2. **Docker Desktop** (docker.com, «Docker Desktop for Windows»).
   - En Settings → General, deja marcada «Use the WSL 2 based engine».
   - En Settings → Resources → WSL integration, activa Ubuntu.
   - Déjalo abierto mientras trabajes.
   - En Ubuntu, `docker version` y `docker compose version` deben responder.
3. **Node 22.12 o mayor, dentro de Ubuntu** (no el de Windows). Con nvm:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
   # cierra y vuelve a abrir Ubuntu
   nvm install 22
   node --version   # v22.12.0 o mayor
   ```
4. **El código**, en el disco de Ubuntu (en `/mnt/c` es mucho más lento). Si el repositorio es privado, git te pide tu usuario de GitHub y un token como contraseña.
   ```bash
   sudo apt-get update && sudo apt-get install -y git
   git clone https://github.com/Aromero2022/ScaliaHR.git ~/ScaliaHR
   cd ~/ScaliaHR
   npm ci
   ```
5. **La pila:** `npm run local:up`. La primera vez descarga las imágenes de Supabase y construye la app, y tarda varios minutos. Al terminar imprime las direcciones (sección 1).
6. **Las cuentas y las solicitudes:** `npm run demo:pasada`. Guarda lo que imprime.
7. **En Chrome de Windows**, abre http://localhost:3000. Es la dirección que usa el e2e, y la cuenta entra a su tenant. También sirve la dirección del tenant por subdominio, http://acme-corp.localhost:3000. Correos y avisos de las acciones: Mailpit, en http://127.0.0.1:54324.

No hay costo ni servicios remotos: todo corre en tu equipo.

### 12.3 NVDA

- **Descarga:** nvaccess.org → Download. Es gratis; el donativo es opcional.
- **Con permisos de administrador:** ejecuta el descargado y elige «Instalar NVDA en este equipo».
- **Sin permisos de administrador:**
  1. Ejecuta el descargado y elige «Crear copia portable».
  2. Como carpeta, elige una tuya (por ejemplo, `Documentos\NVDA`).
  3. Abre `nvda.exe` desde esa carpeta.
  
  La copia portable no lee las pantallas seguras de Windows (el aviso de permisos ni el inicio de sesión), pero sí el navegador, que es lo que se prueba aquí. Al ejecutar el descargado también puedes elegir «Continuar ejecutando» para usarlo sin instalar nada.
- **Idioma y voz:** NVDA+N → Preferencias → Opciones → Voz.
- **Para anotar lo que dijo:** Herramientas → Visor de voz muestra en texto todo lo que lee.

Teclas básicas. La tecla NVDA es Insert, o Bloq Mayús con la distribución de portátil:

| Tecla | Qué hace |
|---|---|
| Ctrl | Calla la voz |
| NVDA+Q | Sale de NVDA |
| NVDA+Espacio | Cambia entre modo exploración y modo foco |
| Tab / Mayús+Tab | Siguiente / anterior elemento enfocable |
| H / Mayús+H | Siguiente / anterior encabezado (1 a 6: por nivel) |
| D / Mayús+D | Siguiente / anterior región (banner, navegación, principal) |
| K, B, E, F, T | Siguiente enlace, botón, campo de edición, campo de formulario, tabla |
| Ctrl+Alt+flechas | Moverse por las celdas de una tabla |
| NVDA+F7 | Lista de enlaces, encabezados y regiones |
| NVDA+T | Lee el título de la ventana |
| NVDA+Tab | Lee el elemento con el foco |

**La navegación es una sola** (desde #107): un solo `<nav aria-label="Principal">` que cambia de forma con el ancho. Debajo de 768 px es un dock abajo, con hasta 5 entradas; de 768 a 1279 px, un rail de íconos; desde 1280 px, un sidebar que se contrae. En Chrome de Windows prueba los tres anchos cambiando el tamaño de la ventana o con las herramientas de desarrollo (F12 y Ctrl+Mayús+M); en el teléfono se ve el dock. Qué revisar con NVDA:
- **Landmark «Principal».** Con D, o con NVDA+F7 → Regiones, hay una sola navegación, «navegación Principal», y un solo «principal». Una segunda navegación es un hallazgo.
- **«Saltar al contenido».** El primer Tab de la página lo enfoca y lo muestra. Enter lleva el foco al contenido principal, y el siguiente Tab sigue dentro de él, no en el menú. Si el contenido no tiene controles, como el Home de una empleada sin pendientes, ese Tab sale de la página, pero tampoco vuelve al menú.
- **Etiquetas cortas y completas.** En el dock se oyen las cortas (Inicio, Pendientes, Empleados, Perfil), sin sílabas partidas: el guion que las corta en pantalla no se lee. En el rail y en el sidebar se oyen las completas (Mis pendientes, Mi perfil, Organigrama…), aunque el rail solo muestre íconos y el sidebar esté contraído. La página en la que estás se anuncia como actual.
- **El menú «Más»** (solo en el dock, cuando hay más secciones de las que caben). Se anuncia como el botón «Más», contraído, que abre un diálogo. Enter abre el diálogo «Más secciones» con el foco dentro, y Tab no sale de él; ahí las secciones tienen su nombre completo. Esc lo cierra y el foco vuelve a «Más».
- **En el sidebar,** el botón «Contraer menú» o «Expandir menú» se anuncia con su estado.

Las pruebas con lector virtual no cubren dos de estos puntos, que quedan para esta pasada: que Tab no salga del diálogo «Más» y el sidebar contraído (recorren el sidebar expandido).

**Transcripciones del lector de pantalla** (desde el 2026-12-29). `scripts/a11y/transcripts` dice, pantalla por pantalla, lo que oye el lector virtual, y sirve de referencia para esta pasada. El e2e compara cada una con lo que el lector dice en esa corrida y falla si no coinciden, también en CI.

- **Si la prueba falla:** lee la diferencia. Si es un cambio querido de la app o del seed, regenera; si se perdió un nombre o cambió un rol, es un fallo de accesibilidad y se corrige la app.
- **Regenerar:** con la base recién reiniciada y la imagen de producción. Revisa el cambio de cada archivo antes del commit.

```bash
npx --yes supabase@3.6.0 db reset --local && SCALIA_TEST_WEB_PROCESS_HEADER=1 npm run local:up
```

```bash
UPDATE_A11Y_TRANSCRIPTS=1 npm run e2e -- a11y-lector-virtual admin-company-settings admin-configure-objects password-change
```

- **La fecha y la hora** en que llegó una solicitud cambian solas en cada corrida. En `tomar-accion` y `mis-pendientes`, y solo ahí, se guardan como `[día] [mes] [año], [hora]:[minutos] [a.m. o p.m.]`: NVDA debe leer en ese lugar una fecha con ese formato, como «29 dic 2026, 3:08 p.m.». Todo lo demás se guarda tal como se oye.
- **Qué no va a coincidir con NVDA:** los datos son los del e2e (elementos `[e2e]` y sus conteos), no los de `demo:pasada`; los roles y estados están en inglés porque son los de la biblioteca; y `» Enter` actúa sobre el control que la prueba enfocó antes, que no siempre es el último que se leyó. Compara nombres, roles, estados y orden, no la pronunciación.

### 12.4 Desde un teléfono

Hoy la app local solo se abre en `localhost`. Desde otra máquina de la wifi no carga, por cuatro motivos:
- el contenedor web publica el puerto 3000 solo en `127.0.0.1` (D4);
- el navegador llama a Supabase en `http://localhost:54321`, una dirección fija en el build;
- el tenant se resuelve por `<slug>.localhost`, y una IP no lo resuelve;
- la cookie del código de empresa es `Secure` en el build de producción que corre el contenedor, y por http en una IP el navegador la descarta.

Abrirla en la wifi cambia configuración y código. Esa decisión está pendiente en #105, con sus riesgos.

**Android con TalkBack, sin cambiar nada:** `adb reverse` hace que el `localhost` del teléfono sea el de la computadora. Sirve por cable USB y también por la misma wifi, con «Depuración inalámbrica» (Android 11 o mayor).
1. En el teléfono, en Ajustes → Acerca del teléfono, toca siete veces «Número de compilación».
2. En Opciones de desarrollador, activa «Depuración por USB» o «Depuración inalámbrica».
3. En Windows (no en Ubuntu), descarga las «SDK Platform-Tools» de developer.android.com y abre una terminal en esa carpeta.
4. Conecta el teléfono:
   - por USB: conéctalo, `adb devices` y acepta el aviso en el teléfono;
   - por wifi: en «Depuración inalámbrica» → «Vincular dispositivo con código», corre `adb pair <ip>:<puerto>` con el código, y luego `adb connect <ip>:<puerto>`, con la IP y el puerto que muestra esa pantalla.
5. Corre:
   ```
   adb reverse tcp:3000 tcp:3000
   adb reverse tcp:54321 tcp:54321
   ```
6. En Chrome del teléfono, abre http://localhost:3000. TalkBack: Ajustes → Accesibilidad → TalkBack.

**iPhone con VoiceOver:** iOS no tiene un equivalente de `adb reverse`. Hasta que decidas lo de la wifi, la pasada móvil se hace con TalkBack. VoiceOver de macOS con Safari sí funciona en `localhost` si tienes una Mac con la pila.

### 12.5 Al terminar

```bash
npm run demo:pasada:limpiar
```

Borra solo lo que creó `demo:pasada`: las cuatro cuentas con sus sesiones y factores, y los cuatro workflows `pasada-*` con sus solicitudes, su bitácora, sus asignaciones y sus avisos. Lo demás que hayas cambiado durante la pasada se queda, por ejemplo una preferencia en «Avisos» o un dato de un perfil. También se quedan las entradas de la bitácora de auditoría: los logins y la configuración de los workflows.

Antes de `npm run e2e`, limpia la pasada. El e2e usa a las mismas personas del tenant demo, y su preparación se detiene si ya tienen otra cuenta. Por lo mismo, `demo:pasada` se detiene sin borrar nada si hay cuentas del e2e de una corrida en curso o que no terminó, o si esas personas tienen otra cuenta.

La prueba de integración de `demo:pasada` (`demo-pasada.test.ts`) crea y limpia lo mismo. No corras la integración a la mitad de una pasada: al terminar, borra lo que hayas creado. Vuelve a correr `npm run demo:pasada` después.

Para apagar la pila: `npm run local:down`.

## 13. Break-glass: un tenant sin administrador (D63)

Un tenant debe conservar a una persona activa con `admin_center.access` (view), `admin.manage_roles` (edit) y `admin.manage_tenant` (edit) (salvaguarda 3 de D63). La guarda en la base que impide quitar a la última llega con el PR 2a; hasta entonces, y después si la persona se fue sin entregar el rol, el tenant puede quedarse sin nadie, y nada dentro de la app lo devuelve. Lo hace la plataforma, con la conexión privilegiada que usa `adminPrisma` (`ADMIN_DATABASE_URL`, D30; en local es `postgresql://postgres:postgres@127.0.0.1:54322/postgres`). Esa conexión nunca va en código cliente, y su rol debe saltarse RLS (superusuario o `BYPASSRLS`, como `postgres`): las tablas de RBP tienen FORCE RLS, y con otro rol la inserción no encuentra filas.

Antes de empezar, pide por escrito al cliente quién va a ser el administrador y anota el número de ticket. La persona ya debe existir en el tenant, activa y con su membresía activa.

**1. Confirma que no queda nadie** (solo lectura). Si sale alguna fila, detente: no es un break-glass, y esa persona puede entregar el rol desde la app.

```bash
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -v tenant=<TENANT_ID> -f break-glass-check.sql
```

`break-glass-check.sql`:

```sql
SELECT u.id, u.email
FROM public.users u
WHERE u.tenant_id = :'tenant'::uuid AND u.status = 'ACTIVE' AND u.deleted_at IS NULL
  AND (SELECT count(DISTINCT rp.permission_key)
       FROM public.group_members gm
       JOIN public.role_grants rg ON rg.tenant_id = gm.tenant_id AND rg.granted_group_id = gm.group_id
       JOIN public.role_permissions rp ON rp.tenant_id = rg.tenant_id AND rp.role_id = rg.role_id
       WHERE gm.tenant_id = u.tenant_id AND gm.user_id = u.id
         AND (rp.permission_key, rp.action) IN (('admin_center.access','view'), ('admin.manage_roles','edit'), ('admin.manage_tenant','edit'))
      ) = 3;
```

**2. Devuelve el rol con su entrada de bitácora**, en una sola transacción (`-1`). La persona designada entra al grupo al que se otorgó primero el rol Owner (marcado `is_admin_role`), solo si está activa y su membresía también. En la misma sentencia se escribe `RBP_BREAK_GLASS` en `audit_logs`, así que la bitácora solo se escribe si se agregó la membresía. `write_audit_log()` pide un usuario con sesión y la plataforma no la tiene, así que se inserta directo. `audit_logs.user_id` debe ser una persona del tenant, así que la entrada lleva a la persona restituida, y el `diff` dice que lo hizo la plataforma (`by: platform`) y con qué ticket; aparece en el reporte de auditoría del Admin Center.

```bash
psql "$ADMIN_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -v tenant=<TENANT_ID> -v person=<USER_ID> -v ticket=<TICKET> -f break-glass.sql
```

`break-glass.sql`:

```sql
WITH added AS (
  INSERT INTO public.group_members (tenant_id, group_id, user_id)
  SELECT :'tenant'::uuid, rg.granted_group_id, u.id
  FROM public.users u
  JOIN public.user_tenant_memberships utm
    ON utm.user_id = u.auth_uid AND utm.tenant_id = u.tenant_id AND utm.is_active
  JOIN LATERAL (
    SELECT rg.granted_group_id
    FROM public.role_grants rg
    JOIN public.permission_roles r ON r.id = rg.role_id AND r.tenant_id = rg.tenant_id
    WHERE rg.tenant_id = :'tenant'::uuid AND r.name = 'Owner' AND r.is_admin_role
    ORDER BY rg.created_at
    LIMIT 1
  ) rg ON true
  WHERE u.id = :'person'::uuid AND u.tenant_id = :'tenant'::uuid
    AND u.status = 'ACTIVE' AND u.deleted_at IS NULL
  RETURNING tenant_id, group_id, user_id
)
INSERT INTO public.audit_logs (tenant_id, user_id, action, entity, entity_id, diff)
SELECT tenant_id, user_id, 'RBP_BREAK_GLASS', 'group_members', user_id::text,
       jsonb_build_object('by', 'platform', 'ticket', :'ticket', 'role', 'Owner', 'group_id', group_id)
FROM added
RETURNING id;
```

Debe devolver una fila. Si devuelve cero, no cambió nada: la persona no está activa en el tenant, su membresía no está activa o el tenant no tiene el rol Owner otorgado a ningún grupo; revisa cuál antes de seguir. Si la persona ya estaba en ese grupo, falla con una violación de unicidad y tampoco cambia nada: entonces el problema es otro (por ejemplo, al rol Owner le falta una de las tres claves); revísalo con el paso 1 y los permisos del rol.

**3. Comprueba** corriendo otra vez el paso 1: ahora debe salir la persona. Si no sale, el rol Owner del tenant no tiene las tres claves; la restitución no basta y hay que revisar sus permisos.

Después:

- La persona debe volver a iniciar sesión. Su siguiente token trae `rbp_admin` en `true` y la app le pide MFA (AAL2) en todas partes (G4). Con el token anterior le puede tardar hasta 15 minutos (`jwt_expiry`).
- Confirma en el reporte de auditoría del Admin Center que aparece `RBP_BREAK_GLASS` con el ticket.
- Las dos consultas se probaron contra la base local (2026-12-06, PR 2c, #112): la de escritura dentro de una transacción revertida, con una persona activa (una fila), una inactiva (cero filas) y una que ya estaba en el grupo (violación de unicidad), y el paso 3 encontró a la persona. La versión para producción se escribe en la Fase 23.

---

## 14. Base remota de dev: sync con aprobación y detector de desfase (D7, D22)

Esta es la única sección del runbook que toca un proyecto alojado. Los pasos son del dueño del repositorio, en GitHub y en el proyecto de Supabase de dev; ningún script ni agente los ejecuta. Referencia: nota del 2026-12-22 en D22.

Qué hay:

- **DB Remote Sync** (`db-remote-sync.yml`): aplica las migraciones. Se arranca a mano, o lo prepara **DB Dev Sync** para dev en modo production. En los dos casos espera la aprobación del environment `remote-db`.
- **DB Dev Sync** (`db-dev-sync.yml`): después de cada CI verde en main revisa si a dev le faltan migraciones y, si le faltan, deja el sync esperando tu «Approve». Mientras dev siga atrás, cada merge verde vuelve a pedirla.
- **DB Drift Check** (`db-drift-check.yml`): en cada push a main y una vez al día compara las migraciones de main con las de dev. Solo lee. Queda en rojo después de cada merge con migraciones hasta que apruebes el sync.

### 14.1 Puesta en marcha (una sola vez, después del merge)

El orden importa: el rol de solo lectura lo crea una migración, así que no existe en dev hasta que el primer sync (paso d) aplica esa migración. Por eso (d) va antes que (b) y (c).

**(0) Borrar los respaldos sin cifrar y tratarlos como expuestos.** Antes de todo lo demás, borra en GitHub los artefactos `db-backup-*` de las corridas anteriores de DB Remote Sync (Actions → cada run → Artifacts → papelera). Lo haces tú en GitHub; ningún script lo hace. Se subieron sin cifrar, el repositorio es público y cualquier usuario con sesión en GitHub pudo descargarlos mientras existieron (30 días por artefacto). El volcado de datos incluye el esquema `auth`: correos, hashes de contraseña, sesiones y refresh tokens, y los secretos de los factores MFA. Borrar no deshace una descarga, así que, si alguna corrida contra dev llegó a subir su artefacto: cambia las contraseñas de las cuentas de dev (y cualquier contraseña reutilizada en otro lado), cierra sus sesiones, vuelve a enrolar su MFA, rota `PRISMA_APP_PASSWORD`, rota cualquier token que estuviera escrito en el esquema (por ejemplo en un webhook), porque el volcado de esquema también iba en claro, y revisa si esos datos incluían información personal real.

Rotación que acompaña al paso (0) (decisión del 2026-12-22), en este orden:

1. **Contraseña de la base de dev.** En el dashboard de Supabase del proyecto de dev: Project Settings → Database → Reset database password. Después actualiza el secret `SUPABASE_DB_URL` del environment `remote-db` con el URL nuevo; hasta entonces DB Remote Sync falla al conectar, sin aplicar nada.
2. **Contraseña de `prisma_app`.** Genera una nueva, guárdala en el secret `PRISMA_APP_PASSWORD` de `remote-db` y en la configuración de la aplicación que se conecta a dev. El sync del paso (d) la aplica en la base; si la aplicación la necesita antes, cámbiala a mano con `\password prisma_app` desde `psql`.
3. **Sesiones de dev.** Conectado a dev como `postgres`, `DELETE FROM auth.sessions;` cierra todas las sesiones y borra con ellas sus refresh tokens. Un token de acceso ya emitido sigue sirviendo hasta que vence (una hora con la configuración por defecto); para cortarlo antes hay que rotar el JWT secret del proyecto, que también invalida las llaves `anon` y `service_role`.

**(a) Revisor obligatorio en `remote-db`.** GitHub → Settings → Environments → `remote-db` → Required reviewers: `Aromero2022`. Deja «Prevent self-review» apagado (eres quien hace los merges y quien aprueba) y, en Deployment branches and tags, deja solo `main`. Confirma que los secretos `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_URL`, `SUPABASE_PROJECT_REF` y `PRISMA_APP_PASSWORD` viven en ese environment y no como secretos del repositorio: un secreto del repositorio lo lee cualquier job sin aprobación.

**(a-bis) Llave del respaldo.** Cualquier usuario con sesión en GitHub puede descargar los artefactos de un run de un repositorio público, así que el respaldo de datos se sube cifrado con age. En tu equipo:

```bash
age-keygen -o scalia-dev-backup.key
```

El comando imprime la llave pública (`age1...`). Guarda el archivo `scalia-dev-backup.key`, que es la llave privada, fuera del repositorio (gestor de contraseñas); sin él no se puede leer ningún respaldo. En GitHub → Environments → `remote-db` → Environment secrets, crea `BACKUP_AGE_RECIPIENT` con la llave pública. Sin ese secreto, o si no es una llave de age, el sync se detiene antes del primer volcado y no toca la base. La llave privada no va nunca a GitHub.

**(d) Primer sync a mano.** Actions → DB Remote Sync → Run workflow: target `dev`, mode `production`, confirm `CONFIRM`. Aprueba el run cuando GitHub lo pida. Aplica las migraciones pendientes (entre ellas la que crea `db_drift_reader`) y deja el artefacto `db-backup-<run_id>`. El access-token hook se queda ENCENDIDO en modo production (D9).

**(b) Acceso del rol de solo lectura.** La migración `20270108000100_d22_db_drift_reader.sql` crea `db_drift_reader` con NOLOGIN y sin contraseña; ninguna contraseña vive en el repositorio. Genera en tu gestor una contraseña larga, solo de letras y números (así el URL no necesita codificarla), y, conectado al proyecto de dev como `postgres` con `psql`, habilita el acceso:

```sql
ALTER ROLE db_drift_reader WITH LOGIN;
\password db_drift_reader
```

`\password` pide la contraseña en la terminal (pega ahí la generada) y manda al servidor un `ALTER ROLE` que solo lleva su hash. Escrita dentro de la sentencia (`ALTER ROLE ... PASSWORD '...'`) quedaría en claro en los logs de Postgres, que registran el DDL, en `~/.psql_history` y en el historial del SQL Editor; por eso no se usa el SQL Editor para este paso. Ese `LOGIN` es la única diferencia que el chequeo de esquema del sync tolera para este rol (`supabase/drift-allowlist.txt`). Para rotar la contraseña, repite `\password` y actualiza el secreto del paso (c).

Qué puede hacer quien tenga ese URL: leer el historial de migraciones y nada más de la aplicación. Como cualquier rol de la base, conserva lo que tiene PUBLIC: tablas temporales y objetos grandes, que ocupan disco. Por eso el URL es un secreto y, si se filtra, se rota.

Lo que la migración ya dejó hecho, para que puedas revisarlo (no hace falta correrlo):

```sql
CREATE ROLE db_drift_reader NOLOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 3;
ALTER ROLE db_drift_reader SET default_transaction_read_only = on;
ALTER ROLE db_drift_reader SET statement_timeout = '10s';
GRANT USAGE ON SCHEMA supabase_migrations TO db_drift_reader;
GRANT SELECT ON supabase_migrations.schema_migrations TO db_drift_reader;
```

Comprobación, conectado como `db_drift_reader`: la primera consulta responde y la segunda falla con `permission denied`.

```sql
SELECT count(*) FROM supabase_migrations.schema_migrations;
SELECT count(*) FROM public.users;
```

**(c) Environment `remote-db-check`.** GitHub → Settings → Environments → New environment: `remote-db-check`, sin revisores, con Deployment branches and tags limitado a `main`. Crea ahí el secreto `SUPABASE_DB_READONLY_URL` con el URL del *session pooler* (Dashboard de Supabase → Connect → Session pooler; los runners de GitHub no tienen IPv6 y el host directo solo responde por IPv6 sin el add-on de IPv4), con el usuario `db_drift_reader.<project-ref>` y la contraseña codificada para URL:

```text
postgresql://db_drift_reader.<project-ref>:<contraseña>@<host-del-pooler>:5432/postgres?sslmode=require
```

Ese environment no lleva ningún otro secreto.

**(e) Detector en verde.** Actions → DB Drift Check → Run workflow (rama `main`). Debe terminar con «Remote is up to date: N migrations.».

### 14.2 Operación diaria

- Merge con migraciones: DB Drift Check queda en rojo y lista las que faltan; DB Dev Sync deja un run «Waiting». Ábrelo, revisa la lista de migraciones del resumen y pulsa Review deployments → Approve. Al terminar, vuelve a correr DB Drift Check o espera al siguiente push.
- Para no aplicar: Review deployments → Reject. El siguiente merge verde vuelve a pedir la aprobación mientras dev siga atrás.
- Un run que espera aprobación aplica solo las migraciones de su resumen (las del commit que probó el CI), no las de merges posteriores; el run siguiente pide su propia aprobación.
- Antes de arrancar DB Remote Sync a mano, rechaza o cancela el run de DB Dev Sync que esté esperando: los dos comparten el grupo de concurrencia `db-remote-sync`, el manual se quedaría en cola detrás del que espera y un run más nuevo lo cancelaría.
- Si un sync aplicó las migraciones y falló después (chequeo de esquema, objetos críticos o contraseña de `prisma_app`), el run queda en rojo pero DB Drift Check queda en verde, porque solo compara el historial. Lee el log, corrige la causa y vuelve a correr DB Remote Sync (dev, production): no encuentra nada pendiente y completa los pasos que faltaron.
- Para repetir un run de DB Dev Sync usa «Re-run all jobs», no «Re-run failed jobs»: así la comprobación del revisor obligatorio se repite.
- Si el CI de main falla o se cancela, DB Dev Sync no prepara nada (queda como omitido). El aviso es DB Drift Check, en rojo en cada push y una vez al día.
- Un run de DB Dev Sync aprobado tarde, cuando otro más nuevo ya se aplicó, no hace daño: `db push` no encuentra nada pendiente o se niega ante un historial que no conoce.

### 14.3 Qué significa cada rojo

| Mensaje | Causa | Qué hacer |
|---|---|---|
| `The database is behind main by N migration(s)` | Faltan migraciones en dev | Aprobar el run pendiente de DB Dev Sync, o correr DB Remote Sync (dev, production) |
| `The database has N migration(s) that are not in main` | Alguien aplicó algo a dev fuera de main, o el run es de un commit de main anterior al último sync (por ejemplo, un CI viejo vuelto a correr) | Si el run es de un commit viejo, es falsa alarma: mira el de la punta de main. Si no, no sincronizar: averiguar de dónde salió; si hay que rehacer dev, es DB Remote Sync en modo `reset`, arrancado a mano |
| `The commit CI tested is not on main` | El CI corrió sobre algo que no es la rama main (un tag llamado `main`) | Nada se preparó. Revisar quién creó ese tag |
| `DB Drift Check only runs on main` | Se arrancó a mano desde otra rama | Arrancarlo de nuevo con la rama `main` |
| `The read-only credential is missing` | Falta el secreto o el environment `remote-db-check` | Paso (c) |
| `Could not read the migration history (authentication failed)` | Contraseña o usuario del URL | Pasos (b) y (c) |
| `Could not read the migration history (could not connect)` | Host del pooler, red o proyecto en pausa | Revisar el URL y el estado del proyecto |
| `The migration history is empty or unreadable` | Base vacía o un reset que quedó a medias | Revisar la base a mano antes de cualquier sync |
| `The environment 'remote-db' has no required reviewer` | Se quitó el revisor | Paso (a). El sync no se prepara sin revisor |
| `BACKUP_AGE_RECIPIENT is missing` | Falta el secreto del environment `remote-db`, o no es una llave pública de age | Paso (a-bis) |
| `The schema backup failed` / `The data backup is empty or incomplete` | `supabase db dump` falló o no llegó al final, o la base no tiene ninguna tabla (proyecto nuevo, o un reset que falló antes de crear la primera) | Nada se aplicó. Revisar el log del paso y repetir. Una base sin tablas no se puede respaldar ni sincronizar con el workflow: se levanta a mano con `bash scripts/db-reset-sync.sh "$DB_URL" dev` desde un checkout de main |
| `D8: btree_gist is not recreated, because more than the three expected exclusion constraints depends on it: …` | Algo en la base, creado fuera de las migraciones, usa `btree_gist` (el mensaje lo nombra) | Nada cambió y la migración no quedó registrada. Decidir qué pasa con ese objeto en una migración aparte y repetir el sync |
| `D8: btree_gist is not recreated, because N of the three expected exclusion constraints exist: …` | Falta en la base una de las tres restricciones EXCLUDE de las tablas `ec_*` (alguien la quitó a mano) | Nada cambió y las que había siguen puestas. Reponer la que falta con su definición original (migración `20261023050100`) y repetir el sync |
| `D8: constraint … came back as … and was …` o `D8: btree_gist is not installed in schema extensions` | La extensión o una restricción no quedaron como estaban | Nada cambió. No se espera en ninguna base conocida: avisar con el texto completo |
| `D8: the functions of btree_gist are expected to grant EXECUTE to PUBLIC, their owner and postgres, and to no one else, and have: …` | El proyecto alojado da a las funciones de la extensión otros privilegios que la base local (privilegios por defecto de `supabase_admin`) | Nada cambió. `postgres` no puede corregirlo: avisar antes de cualquier otro intento (sección 14.5) |
| `D8: schema public is owned by …`, `D8: PUBLIC has no USAGE …`, `D8: only its owner may create objects …`, `D8: these roles have no USAGE …` | `public` no quedó como en una base creada desde cero | La migración no quedó registrada. El mensaje trae los privilegios encontrados: avisar con ese texto |
| `must be owner of schema public`, `must be able to SET ROLE "pg_database_owner"`, `must be owner of extension btree_gist` u otro error de permisos de PostgreSQL (el texto exacto no se pudo ver en local, donde `postgres` sí puede), al aplicar `20270109000100` | En el proyecto alojado `postgres` no puede hacer ese cambio | Nada cambió. No hay arreglo desde el repositorio sin otra decisión: avisar con el texto del error (sección 14.5) |
| `canceling statement due to lock timeout` al aplicar `20270109000100` | Otra sesión tenía ocupada una de las tablas `ec_compensation`, `ec_job_information` o `ec_personal_information` más de 5 s | Nada cambió. Repetir el sync cuando dev esté sin uso |
| `could not create exclusion constraint` al aplicar `20270109000100` | Dos registros de una misma persona se traslapan en una de esas tablas. No debería poder pasar: la restricción que lo impide sigue puesta hasta que las tablas quedan bloqueadas | Nada cambió: la restricción anterior sigue puesta. Revisar los datos antes de repetir |

### 14.4 Descifrar y restaurar un respaldo

Cada run de DB Remote Sync que supera el paso de respaldo deja el artefacto `db-backup-<run_id>` (30 días) con `pre-sync-schema.sql.age` y `pre-sync-data.sql.age`, los dos cifrados. Descárgalo del run y descífralos con tu llave privada:

```bash
age -d -i scalia-dev-backup.key pre-sync-data.sql.age > pre-sync-data.sql
```

```bash
age -d -i scalia-dev-backup.key pre-sync-schema.sql.age > pre-sync-schema.sql
```

Qué contiene el volcado de datos (visto el 2026-12-22 con la CLI 3.6.0 contra la base local): filas de `auth` (cuentas, hashes de contraseña, sesiones, refresh tokens, factores MFA), de `public`, de `pgboss` y de `storage` (buckets y objetos; los archivos mismos no). No trae el historial de migraciones. El volcado de esquema no trae objetos fuera de los esquemas volcados, como el trigger sobre `auth.users`; por eso el esquema se reconstruye con las migraciones y no con ese archivo, que queda como referencia.

Restaurar deja la base como estaba al tomar el respaldo: vuelven las cuentas, contraseñas y sesiones de ese momento y se pierde todo lo posterior. Pasos, para dev (production no se restaura así: es la Fase 23):

1. Reconstruye el esquema que la base tenía al tomar el respaldo. El respaldo se toma antes de aplicar, así que ese esquema es el de las migraciones del commit del run menos las que ese run tenía pendientes (las lista su log, en el paso «Dry run», y el resumen de DB Dev Sync). DB Remote Sync en modo `reset` no sirve aquí: siempre aplica todas las de main, y `vaciar.sql` borraría después las filas que esas migraciones nuevas siembran sin que el volcado viejo las devuelva. Hazlo desde tu equipo, en un worktree aparte del commit del run: borra ahí (sin commit) los archivos de las migraciones pendientes y corre `bash scripts/db-reset-sync.sh "$DB_URL" dev`. Agregado el 2026-12-24 (D77): si la base ya tiene aplicada la migración `20270110000100_d77_new_objects_without_privileges.sql` y el worktree es de un commit anterior a ella, corre antes, conectado como `postgres`, `ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;`. El script de ese commit todavía no lo hace, y sin eso el chequeo de esquema del paso 4 falla: señala la función `compute_arco_due_date` y esa misma sentencia. Con un worktree de un commit que ya trae la migración, el script lo hace solo.
2. Guarda esto como `vaciar.sql`. Se niega a correr sobre una base con la marca de producción y vacía solo las tablas que el volcado vuelve a llenar:

```sql
DO $$
DECLARE t text;
BEGIN
  IF to_regclass('ops.production_marker') IS NULL THEN
    RAISE EXCEPTION 'Falta ops.production_marker: corre antes el paso 1';
  END IF;
  IF EXISTS (SELECT 1 FROM ops.production_marker) THEN
    RAISE EXCEPTION 'Esta base tiene la marca de producción: aquí no se restaura';
  END IF;
  SELECT string_agg(format('%I.%I', schemaname, tablename), ', ') INTO t
    FROM pg_tables
   WHERE schemaname IN ('public', 'pgboss')
      OR (schemaname = 'auth' AND tablename <> 'schema_migrations')
      OR (schemaname = 'storage' AND tablename IN ('buckets', 'objects'));
  EXECUTE 'TRUNCATE ' || t || ' CASCADE';
END $$;
```

3. Vacía y carga en una sola transacción; si algo falla, no cambia nada:

```bash
psql "$DB_URL" -X -1 -v ON_ERROR_STOP=1 -f vaciar.sql -f pre-sync-data.sql
```

4. Comprueba, todavía en ese worktree: `bash scripts/check-schema-drift.sh --db-url "$DB_URL"` debe decir `No schema drift.` y los conteos de `public.users` y `auth.users` deben ser los del respaldo.
5. Cuando la causa del daño esté corregida, vuelve a aplicar las migraciones pendientes con DB Remote Sync (dev, production).

Si dev tiene webhooks creados a mano (`supabase_functions.hooks`), el volcado también trae sus filas y la carga puede fallar por llave duplicada; la transacción se revierte completa. Vacía esa tabla dentro de `vaciar.sql` y repite.

Ensayado el 2026-12-22 contra la base local, con una migración pendiente al tomar el respaldo (165 aplicadas de 166), 37 usuarios en `public` y una cuenta en `auth`: respaldo cifrado con `scripts/db-backup.sh` y descifrado; daño simulado (cuenta de `auth` borrada y los 37 nombres sobrescritos); paso 1 sin el archivo de la migración pendiente (`scripts/db-reset-sync.sh "$DB_URL" local`: 165 aplicadas, sin diferencias); pasos 2 a 4 (37 usuarios con sus nombres, 1 cuenta, `No schema drift.`); paso 5 con `scripts/db-migrate-sync.sh` (166 aplicadas, detector al día). No se ensayó contra el proyecto alojado: ahí `postgres` no es superusuario y podría no poder vaciar alguna tabla de `auth` o de `storage`; en ese caso la transacción falla completa y la base queda como el paso 1 la dejó.

Al terminar, borra `pre-sync-data.sql` y `pre-sync-schema.sql` de tu equipo: son copias en claro.

### 14.5 Lo que no se pudo probar antes del merge

Nada de esto corrió contra GitHub ni contra el proyecto alojado. Se confirma en el primer uso. Los cuatro primeros puntos, si fallan, fallan sin aplicar nada; el quinto falla a mitad del sync:

- Que el `GITHUB_TOKEN` (el job pide `actions: read`; no está confirmado que ese permiso baste) lea los revisores del environment. Si no puede, el job `gate` falla en cada run y DB Dev Sync no prepara nada; el sync manual no depende de él y el log del job muestra el error de la API. En ese caso la corrección es un PR aparte (por ejemplo, un token de solo lectura como secreto del job).
- Que la regla «Deployment branches and tags: main» de los dos environments esté puesta: es lo que impide que un workflow editado en otra rama lea sus secretos. Es configuración de GitHub y este repositorio no puede comprobarla.
- Que los secretos del environment `remote-db` lleguen al workflow llamado desde DB Dev Sync. Si llegan vacíos, el paso «Validate environment secrets» detiene el run.
- Que el pooler acepte al rol `db_drift_reader` con el usuario `db_drift_reader.<project-ref>`.
- Que `postgres` pueda dar al rol el SELECT sobre el historial en el proyecto alojado. Si no puede, la migración falla con `db_drift_reader cannot read supabase_migrations.schema_migrations` y no queda registrada. Es la última de la lista, así que las anteriores de ese sync ya quedaron aplicadas: el run queda en rojo, el detector sigue sin credencial y la corrección es una migración nueva en otro PR.

Una excepción a «la base queda intacta»: el chequeo de esquema posterior al sync ahora usa `--db-url` y corre después de aplicar. Si en el primer sync encuentra una diferencia que solo existe en dev, las migraciones ya están aplicadas y el run queda en rojo; es el caso de 14.2 que empieza con «Si un sync aplicó las migraciones y falló después».


Agregado el 2026-12-23 (el primer sync de dev, run 51214460048):

- Confirmado en el primer uso: el `GITHUB_TOKEN` sí lee los revisores del environment (job «remote-db requires a reviewer» de DB Dev Sync, run 51205197960, en verde).
- La excepción del párrafo anterior ocurrió: el run aplicó las 117 migraciones que faltaban (dev quedó con 166) y «Verify: schema diff» encontró 572 sentencias. La causa: dev se reconstruyó la última vez con el paso 2 que `scripts/db-reset-sync.sh` tenía antes del 2026-12-13. Esa historia se deduce del repositorio, no se leyó de dev; lo comprobado es que una base local llevada por ese paso da las mismas 572 sentencias. Ese paso dejó `public` con dueño `postgres`, sin USAGE para PUBLIC y sin comentario, y su `DROP SCHEMA public CASCADE` se llevó `btree_gist` (que vivía en `public`) y los privilegios por defecto de `supabase_admin`; la extensión se volvió a crear sin ellos y sus funciones quedaron en dev con ACL NULL, mientras que una base creada desde cero les da GRANT explícitos a anon, authenticated y service_role. No se agregó nada a `supabase/drift-allowlist.txt`: la migración `20270109000100_d8_public_and_btree_gist_as_fresh.sql` deja las dos cosas iguales en ambos lados (ARCHITECTURE, D8 y D22, notas del 2026-12-23).
- Lo que esa migración no pudo probar antes del merge, porque nada corrió contra el proyecto alojado. Se probó en local con `postgres`, que ahí tampoco es superusuario:
  - Que `postgres` pueda cambiar el dueño de `public` a `pg_database_owner` (necesita ser el dueño de la base).
  - Que `postgres` pueda quitar y volver a crear `btree_gist` (en local lo permite supautils).
  - Que, al crearla en `extensions`, sus funciones queden con los mismos privilegios que en local: el dueño (`supabase_admin`), PUBLIC y `postgres`.
  - Que ninguna otra cosa en dev dependa de `btree_gist` y que las tres restricciones EXCLUDE de las tablas `ec_*` sigan ahí.
  Si alguno falla, la migración falla completa, no queda registrada y dev queda como estaba, `public` incluido (el paso 5 de `scripts/test-drift-from-dev-state.sh` lo prueba en cada PR con un sync que falla a propósito); los mensajes están en 14.3. No es un caso para reintentar a ciegas ni para agregar la diferencia a la lista de permitidas.
- PUBLIC conserva EXECUTE sobre las funciones de `btree_gist`, antes y después de la migración: solo su dueño (`supabase_admin`) puede quitarlo. Lo que se quita son los GRANT explícitos a anon, authenticated y service_role. De las 188 funciones, 164 reciben un argumento `internal` y no se pueden llamar desde SQL; las otras 24 solo calculan con sus argumentos. El schema `extensions` no debe exponerse en la API del proyecto (la lista de schemas expuestos, en la configuración de la API del dashboard): revísalo en dev y, en la Fase 23, en staging y producción.

### 14.6 Completar el run 51214460048 sin repetir migraciones

El run 51214460048 dejó aplicadas las 166 migraciones y se detuvo en «Verify: schema diff». No corrieron «Verify: critical objects» ni «Remote: set prisma_app password», así que la contraseña de `prisma_app` en dev no es todavía la del secreto `PRISMA_APP_PASSWORD`. Los dos pasos se completan con un sync más, después del merge del PR que trae la migración `20270109000100`; `db push` solo aplica lo que falta en el historial, así que las 166 no se repiten.

1. Espera el CI de main en verde sobre ese merge.
2. Si hay un run de DB Dev Sync esperando aprobación, basta con aprobarlo (14.2). Mientras el detector no tenga su credencial (pasos (b) y (c) de 14.1), DB Dev Sync no prepara nada: arranca entonces DB Remote Sync a mano con `target: dev`, `mode: production`, `confirm: CONFIRM` y la rama `main`, y aprueba el despliegue en `remote-db`.
3. En el log, en este orden:
   - «Remote: apply pending migrations (production)»: una sola migración, `20270109000100_d8_public_and_btree_gist_as_fresh.sql`, y `Applied: 167 / Expected: 167` (si para entonces main trae más migraciones, también se aplican y el número es mayor). Mientras se aplica, las tablas `ec_compensation`, `ec_job_information` y `ec_personal_information` quedan bloqueadas unos segundos: conviene correrlo con dev sin uso.
   - «Verify: schema diff»: `No schema drift.`. Si ya hiciste el paso (b), antes aparece `ALTER ROLE "db_drift_reader" WITH LOGIN;` bajo «Allowed differences»; es lo esperado.
   - «Verify: critical objects»: `All critical objects verified.`
   - «Remote: set prisma_app password»: `prisma_app password set from PRISMA_APP_PASSWORD secret.` Si rotaste esa contraseña (paso (0) de 14.1), el secreto ya debe tener la nueva antes de arrancar.
4. Si el run falla al aplicar la migración, dev queda como estaba, con 166 migraciones, y los pasos siguientes vuelven a saltarse: busca el mensaje en 14.3. Si falla después, corrige la causa y repite el mismo sync: ya no encuentra nada pendiente y solo corre las verificaciones y la contraseña.
5. Para repetir solo las verificaciones y la contraseña en cualquier otro momento, sin migraciones nuevas en main: el mismo DB Remote Sync (dev, production). Con el historial al día no aplica nada.

### 14.7 Tablas nuevas sin exponer por defecto: el interruptor «Automatically expose new tables» (D77)

Qué es: en el dashboard de Supabase, el proyecto tiene un interruptor que decide si cada tabla nueva de `public` queda abierta a la API desde que nace. La migración `20270110000100_d77_new_objects_without_privileges.sql` ya deja la base como si estuviera apagado. Este paso solo pone el dashboard de acuerdo con la base. Se hace una vez, y **después** de que el sync aplique la migración: si lo apagas antes, dev queda distinto de las migraciones hasta que corra el sync.

1. Mergea el PR y espera el CI de main en verde.
2. DB Dev Sync deja un run en «Waiting», porque el merge trae una migración. Ábrelo, revisa que el resumen liste `20270110000100_d77_new_objects_without_privileges.sql` y pulsa Review deployments → `remote-db` → Approve and deploy (14.2).
3. Espera a que el run termine en verde. En el log, «Verify: schema diff» debe decir `No schema drift.`. Si el run falla, no sigas: busca el mensaje en 14.3.
4. Abre el dashboard de Supabase y entra al proyecto de dev.
5. En el menú de la izquierda entra a Data API y abre Settings.
6. Busca el interruptor «Automatically expose new tables». Hay dos casos:
   - **Ya aparece apagado.** No cambies nada.
   - **Aparece encendido.** Haz clic en el interruptor para apagarlo y, si la página muestra un botón para guardar o confirmar, púlsalo. Según el SQL que Supabase publica para este interruptor (D77), al apagarlo quita de los privilegios por defecto lo mismo que la migración ya quitó, así que la base no debería cambiar. No se probó contra el proyecto alojado: lo comprueba el paso 8.
7. Qué debe verse al terminar: el interruptor apagado y el contador de tablas expuestas en 0 de N. Lo que importa es el 0. N es el total que cuenta el dashboard: tú leíste 91 el 2026-12-24, y sube con cada migración que crea tablas. No es solo `public`, que en local tiene 77 tablas; 91 coincide con sumar las de `pgboss`, `rbp_refresh` y `ops`, pero no se comprobó qué schemas cuenta.
8. Comprueba que dev sigue igual que las migraciones: Actions → DB Remote Sync → Run workflow, con target `dev`, mode `production` y confirm `CONFIRM`, y aprueba el run. Con el historial al día no aplica nada. «Verify: schema diff» debe decir otra vez `No schema drift.`.

Si algo no se ve así:

- **El contador no está en 0.** No lo corrijas desde el dashboard. Anota qué tablas aparecen como expuestas y avisa: los privilegios de una tabla solo se cambian con una migración.
- **«Verify: schema diff» falla en el paso 8.** Copia las sentencias que imprime. Si empiezan con `ALTER DEFAULT PRIVILEGES FOR ROLE "postgres"`, el interruptor cambió algo que la migración no cubre: no lo arregles a mano en dev y avisa, porque hace falta otra migración.

De aquí en adelante:

- No vuelvas a encender el interruptor. Si alguien lo enciende, Supabase vuelve a dar privilegios por defecto a anon, authenticated y `service_role`, y dev queda distinto de las migraciones. DB Drift Check no lo ve, porque solo compara el historial de migraciones. Lo detecta el «Verify: schema diff» del siguiente sync, que falla con sentencias `ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public"`. El arreglo es apagarlo otra vez y repetir el paso 8.
- Cada tabla nueva sigue necesitando sus GRANT en su propia migración. Con el interruptor apagado, una tabla a la que se le olvide el GRANT queda cerrada en vez de abierta.
- Lo que este paso no cubre: los privilegios por defecto del rol interno `supabase_admin`, que ni la migración ni el interruptor cambian (D77; pendiente de la Fase 23).

Lo que no se pudo probar antes del merge, porque nada corrió contra el proyecto alojado: si el interruptor se apaga solo al aplicarse la migración o hay que apagarlo a mano, y qué cuenta exactamente el dashboard como «tabla expuesta». Por eso el paso 6 cubre los dos casos.

---

## 15. Ver la app en Codespaces

Sirve para revisar la app completa desde el navegador, sin instalar nada en tu computadora: entrar, usar el código de verificación (MFA), abrir Admin Center y cerrar sesión. El Codespace es una computadora en la nube de GitHub. Trae un escritorio con su propio navegador (Chromium) y tú lo ves en una pestaña del tuyo.

**Por qué con un escritorio.** Si abres la app con la dirección `https://…-3000.app.github.dev`, la verificación en dos pasos no funciona: la página busca la base en `localhost`, y ahí `localhost` es tu computadora. Dentro del escritorio, `localhost` es el Codespace y todo funciona (D78). Por eso, no abras la app desde la pestaña «Puertos» ni con los enlaces `http://localhost:…` que salen en la terminal.

Los botones de GitHub están en inglés, y aquí se escriben igual. Las pestañas del Codespace pueden salir en español: «Ports» es «Puertos».

### 15.1 Antes de la primera vez: que no te cobren

El plan gratuito de GitHub da cada mes 120 horas-núcleo, que con 4 núcleos son 30 horas de uso, y 15 GB de almacenamiento. Un Codespace detenido no gasta horas, pero sí almacenamiento, y uno de estos ocupa cerca de 16 GB. Haz esto una sola vez:

1. **Presupuesto en 0.** Con él, GitHub bloquea los Codespaces cuando se acaba lo gratuito, en vez de cobrarte.
   1. Abre https://github.com/settings/billing y elige «Budgets and alerts».
   2. Si ya hay un presupuesto de Codespaces en $0 que detiene el uso, no hagas nada más.
   3. Si no, haz clic en «New budget», elige «Product-level budget» y «Codespaces», escribe `0` y marca «Stop usage when budget limit is reached». Guarda. Si esa casilla no aparece, no agregues un método de pago: sin él, GitHub también bloquea en vez de cobrar.
2. **Borrado automático a los 7 días.** Por si se te olvida eliminar uno.
   1. Haz clic en tu foto, luego en «Settings» y, en el menú de la izquierda, en «Codespaces».
   2. En «Default retention period» escribe `7` y haz clic en «Save». Solo cuenta para los Codespaces que crees después.

### 15.2 Crear el Codespace

1. Abre https://github.com/Aromero2022/ScaliaHR. En el selector de ramas, que dice `main`, elige la rama que quieres ver. La de un PR está bajo su título.
2. Haz clic en el botón verde «Code», en la pestaña «Codespaces», en los tres puntos «…» y en «New with options…».
3. En «Machine type» elige **4-core**. Con 2 núcleos no alcanza la memoria.
4. Haz clic en «Create codespace». La primera vez tarda varios minutos. Está listo cuando la terminal, abajo, termina de instalar y te deja escribir.

### 15.3 Arrancar la app y crear las cuentas de prueba

En la terminal del Codespace, un comando a la vez. Espera a que cada uno termine.

```bash
npm run local:up
```

La primera vez construye todo y tarda varios minutos. Al final imprime las direcciones de la app; no las abras desde ahí.

```bash
npm run demo:pasada
```

Crea las cuentas de prueba e imprime sus contraseñas y el secreto del código de verificación **una sola vez**. Guárdalas en tu gestor de contraseñas. En la app de códigos de tu teléfono (Google Authenticator, por ejemplo) agrega una cuenta con «Ingresar clave de configuración» y escribe el «secreto TOTP» de la cuenta admin. Si las pierdes, corre el comando otra vez: crea otras nuevas. Al final también dice «Abre http://localhost:3000»: eso funciona solo dentro del escritorio (15.4).

### 15.4 Abrir el escritorio

1. Abre la pestaña **Ports** («Puertos»), junto a la terminal. En la fila **6080, «Escritorio»**, pasa el cursor sobre la dirección y haz clic en el ícono del globo. Se abre otra pestaña de tu navegador.
2. Haz clic en **Connect**. No pide contraseña: lo protege que el puerto es privado y solo se abre con tu sesión de GitHub.
3. Regresa a la terminal del Codespace y corre:
   ```bash
   npm run codespace:abrir
   ```
4. Vuelve a la pestaña del escritorio: ahí está la app en la página de inicio de sesión.

**Nunca cambies un puerto a público** («Port Visibility» → «Public») ni agregues otros. Cualquiera con la dirección podría usar tu escritorio, con tus sesiones abiertas. Si te pasó, elimina el Codespace (15.7) y crea otro.

**En el navegador del escritorio abre solo la app**, no otras páginas: una página maliciosa podría intentar controlar el escritorio.

**Para pegar una contraseña en el escritorio:** haz clic en la pestaña gris del borde izquierdo y luego en el ícono del portapapeles. Pega ahí la contraseña y cierra el panel con la misma pestaña gris. Haz clic en el campo de la app y presiona Ctrl+V (también en Mac).

### 15.5 Entrar

1. **Como empleada.** Entra con `empleada@pasada.scaliahr.test` y su contraseña. Deja vacío «Código de empresa (opcional)». Recorre lo que quieras y haz clic en «Cerrar sesión», abajo a la izquierda.
2. **Como admin.** Entra con `admin@pasada.scaliahr.test` y su contraseña. La app pide un código de 6 dígitos: escribe el que muestra tu teléfono. En el menú abre **«Administración»** (Admin Center), escribe `tema` en «Buscar herramientas» y haz clic en **«Tema»**.

Qué hace cada cuenta está en la sección 12.1.

### 15.6 Probar un PR antes de aprobarlo

Crea el Codespace desde la rama del PR (15.2). Si ya tienes uno abierto y no quieres crear otro, cambia `NUMERO` por el del PR y corre, uno a la vez:

```bash
gh pr checkout NUMERO
```

```bash
npm ci
```

```bash
npm run local:up
```

```bash
npm run codespace:abrir
```

Si uno termina con error, no sigas ni apruebes el PR: lo que verías es la versión anterior. Copia el mensaje y pide ayuda.

Cuatro cuidados:

- **Solo PRs de tus loops, o de Dependabot con el CI en verde.** El repositorio es público y cualquiera puede abrir un PR. Al probarlo, su código corre en tu Codespace con permiso para escribir en el repositorio. En la página del PR, bajo el título, debe decir que lo abrió `Aromero2022` o `dependabot` (con la etiqueta «bot»). Si la rama aparece como `otra-persona:rama`, viene de una copia ajena: no lo pruebes.
- **La rama debe tener este cambio.** Si es anterior, no trae el escritorio ni el comando `codespace:abrir`. En la página del PR haz clic en «Update branch» y luego crea el Codespace.
- **Si el PR cambia la carpeta `.devcontainer/`**, crea el Codespace desde su rama (15.2): cambiar de rama no cambia el escritorio ni las herramientas.
- **No regreses a otra rama en el mismo Codespace.** Si el PR trae una migración, la base ya no es la de `main`. Elimina ese Codespace y crea otro.

### 15.7 Al terminar

- **En cada pausa, detenlo.** Abre https://github.com/codespaces, haz clic en «…» junto al Codespace y en «Stop codespace». Cerrar la pestaña no lo detiene: sigue gastando horas hasta que pasan 30 minutos sin uso. Para seguir después, ábrelo desde esa misma página y corre `npm run local:up` y `npm run codespace:abrir`. Las cuentas y sus contraseñas siguen ahí.
- **Al terminar de revisar el PR, elimínalo.** En la misma página: «…» y «Delete». Se borran la base y las cuentas de prueba, que se crean de nuevo con `npm run demo:pasada` en el siguiente Codespace. Lo que está en GitHub no se borra; un cambio que hayas hecho en el Codespace sin subirlo, sí.

### 15.8 Si algo no sale así

| Qué ves | Qué hacer |
|---|---|
| `codespace:abrir` dice «La app no está lista» | Corre `npm run local:up`, espera a que termine y vuelve a intentar. |
| `codespace:abrir` dice «no es la del código que tienes ahora» | Corre `npm run local:up`. Si termina con error, no sigas: la app abierta es la anterior. |
| `codespace:abrir` dice «solo funciona dentro del Codespace» | El Codespace se creó antes de este cambio: cambiar de rama no le agrega el escritorio. Elimínalo y crea otro desde la rama del PR (15.2). |
| No aparece el puerto 6080, o dice «Missing script: codespace:abrir» | La rama es anterior a este cambio (15.6), o el Codespace no terminó de crearse bien. Elimínalo y crea otro. |
| `local:up` dice «Dependencies are missing» | Corre `npm ci`, espera a que termine y vuelve a correr `npm run local:up`. |
| `local:up` dice «Docker is not running» | Espera un minuto y vuelve a correrlo: Docker arranca unos segundos después que el Codespace. |
| El escritorio está gris y vacío | Es normal antes de `npm run codespace:abrir`. Si sigue así después, o el navegador no responde, córrelo otra vez. Si no cambia, detén el Codespace y vuelve a abrirlo. |
| El escritorio dice «Disconnected» | Recarga esa pestaña y haz clic en «Connect». |
| La app no deja iniciar sesión | Corre `npm run local:up` e inténtalo de nuevo. |
| La app no acepta el código, o pide configurar la verificación otra vez | Revisa que la abriste dentro del escritorio, en `http://localhost:3000`. Si es así, espera el siguiente código de tu teléfono. |
| GitHub dice que se acabó tu cuota | Elimina los Codespaces que no uses. Las horas se renuevan el mes siguiente. |
| Otro error | Copia el mensaje completo, sin contraseñas, y pide ayuda. |

## 16. npm audit: el control semanal y la lista de avisos aceptados (D33)

El workflow «npm audit» compara `npm audit` con `.github/npm-audit-accepted.json`. Corre en los PR que cambian un `package.json`, `package-lock.json` o el propio control, y cada lunes en `main`. Si la corrida del lunes falla, abre el issue «npm audit: the weekly check failed» o agrega un comentario al que esté abierto.

Para correrlo en tu máquina, desde la raíz del repo:

```bash
node scripts/check-npm-audit.mjs
```

### 16.1 Qué significa cada rojo

- «finding that is not on the accepted list» o «advisory … is not on the accepted list»: hay un aviso alto o crítico nuevo. Primero se busca una versión que lo corrija sin salto mayor y se sube solo esa entrada del lockfile (`npm update <paquete> --package-lock-only`, con el npm del `packageManager`). Si no existe, se clasifica (workspace, si llega a producción, por qué no es explotable aquí, en qué fase se corrige) y se agrega su entrada a la lista en un PR, con la fila «Cadena de suministro de npm» del ROADMAP actualizada. Nunca `npm audit fix --force`, y ningún `overrides` sin su motivo escrito en esa fila.
- «npm audit now rates it …»: el paquete ya estaba en la lista, pero `npm audit` le subió la severidad. Se vuelve a leer el motivo con los avisos nuevos; si sigue siendo cierto, se actualiza `severity` en la entrada.
- «npm audit no longer reports it»: el aviso ya se corrigió o se retiró. Se borra la entrada, o el id, de la lista.
- «its review date … has passed»: toca volver a leer la entrada. Si el motivo sigue siendo cierto, se pone una fecha nueva; si no, se corrige el paquete.
- «The npm audit check could not finish»: `npm audit` falló o respondió algo que el script no entiende (el registro caído, por ejemplo, o sin responder en dos minutos). No dice nada sobre los avisos: se vuelve a correr.

### 16.2 El issue

El issue no se cierra solo. Cuando la corrida del lunes vuelve a verde, se cierra a mano. Mientras siga abierto, cada lunes en rojo le agrega un comentario en lugar de abrir otro.
