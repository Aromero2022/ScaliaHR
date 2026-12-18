#!/usr/bin/env bash
# One command for the whole local stack (Phase 9a, D17, D24):
#   1. Supabase local via the Supabase CLI, plus any pending migration
#   2. local-only passwords for prisma_app, worker_app and email_enqueuer
#   3. web and worker containers (docker-compose.yml); the images being
#      replaced are kept as :previous
#   4. smoke checks: /api/health, one system.ping job and one email in Mailpit
#
#   bash scripts/local-up.sh              build the current checkout and start it
#   bash scripts/local-up.sh --rollback   start the :previous images again (npm run local:rollback)
#   bash scripts/local-up.sh --build-only build both images of this checkout and start nothing: no
#                                         Supabase, no containers (D72, the CI's images job)
#   bash scripts/local-up.sh --prebuilt   start this checkout's images, already loaded (docker load)
#                                         from --build-only, without building (D72, the CI's other jobs)
# Exit codes: 0 done; 1 a refused check, or one whose own command failed (::error:: says which); 2 a wrong option; any other,
# the own code of a command that failed (docker, curl, supabase, node), under set -e.
# Never touches a remote project: it aborts unless the database is on this machine.
set -euo pipefail

MODE="build"
case "${1:-}" in
  "") ;;
  --rollback) MODE="rollback" ;;
  --build-only) MODE="build-only" ;;
  --prebuilt) MODE="prebuilt" ;;
  *) printf '::error::Unknown option %s (only --rollback, --build-only or --prebuilt)\n' "$1" >&2; exit 2 ;;
esac
[ "$#" -le 1 ] || { printf '::error::One option at most, not %s\n' "$*" >&2; exit 2; }

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=scripts/lib/local-db-guard.sh
source scripts/lib/local-db-guard.sh

SUPABASE_CLI_VERSION="3.6.0"
ENV_FILE=".env.docker"

log() { printf '\n==> %s\n' "$*"; }
die() { printf '::error::%s\n' "$*" >&2; exit 1; }

supabase_cli() {
  if command -v supabase >/dev/null 2>&1; then
    supabase "$@"
  else
    npx --yes "supabase@${SUPABASE_CLI_VERSION}" "$@"
  fi
}

git_revision() { git describe --always --dirty --abbrev=12 2>/dev/null || echo unknown; }
image_revision() {
  docker image inspect -f '{{or (index .Config.Labels "org.opencontainers.image.revision") "unknown"}}' "$1"
}

prepare_env_file() {
  if [ ! -f "$ENV_FILE" ]; then
    cp .env.docker.example "$ENV_FILE"
    log "Created $ENV_FILE from .env.docker.example"
  fi
  # An $ENV_FILE from an earlier version lacks newer variables: add them.
  while IFS= read -r line; do
    case "$line" in '' | '#'*) continue ;; esac
    if ! grep -q "^${line%%=*}=" "$ENV_FILE"; then
      printf '%s\n' "$line" >> "$ENV_FILE"
      log "Added ${line%%=*} to $ENV_FILE from .env.docker.example"
    fi
  done < .env.docker.example
}

IMAGES="scaliahr-web scaliahr-worker"

docker info >/dev/null 2>&1 || die "Docker is not running."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 (docker compose) is required."

if [ "$MODE" = "build-only" ]; then
  # D72: the anon key is the build argument of $ENV_FILE (the fixed key of Supabase
  # local); --prebuilt checks that the Supabase it starts on has the same one.
  # docker compose reads the whole file even to build: the Supabase network and
  # Mailpit host, unknown without Supabase and unused by a build, get placeholders.
  prepare_env_file
  GIT_REVISION="$(git_revision)"
  # --prebuilt matches this label against its own checkout: "unknown" would match any build.
  [ "$GIT_REVISION" != unknown ] || die "git cannot name this checkout's revision: --build-only labels the images with it."
  export GIT_REVISION
  log "Building web and worker ${GIT_REVISION}, starting nothing"
  SUPABASE_NETWORK=unused MAILPIT_HOST=unused docker compose --env-file "$ENV_FILE" build
  for image in $IMAGES; do
    printf '%s:local is revision %s\n' "$image" "$(image_revision "${image}:local")"
  done
  exit 0
fi

[ -d node_modules/pg ] || die "Dependencies are missing: run npm ci first."

log "Starting Supabase local"
# Services left out of Supabase local; CI also leaves out studio (D26).
supabase_cli start -x "${SUPABASE_EXCLUDE:-realtime,imgproxy,edge-runtime,logflare,vector,supavisor}"

status="$(supabase_cli status --output env)"
status_value() {
  printf '%s\n' "$status" | sed -n "s/^$1=//p" | head -1 | sed -e 's/^"\(.*\)"$/\1/'
}
DB_URL="$(status_value DB_URL)"
ANON_KEY="$(status_value ANON_KEY)"
MAILPIT_URL="$(status_value MAILPIT_URL)"

require_local_db_url "$DB_URL" || exit 1

# Pending migrations only, like the production mode of db-remote-sync (D22). A
# history that differs from supabase/migrations stops here; `supabase db reset`
# rebuilds the local database from scratch (its data is lost).
log "Applying pending migrations"
supabase_cli migration up --local

prepare_env_file

log "Setting local-only passwords for prisma_app, worker_app and email_enqueuer"
node --env-file="$ENV_FILE" scripts/set-local-role-passwords.mjs "$DB_URL"

DB_PORT="$(printf '%s' "$DB_URL" | sed -E 's#^.*@[^:/]+:([0-9]+)/.*$#\1#')"
DB_CONTAINER="$(docker ps --filter "publish=${DB_PORT}" --format '{{.Names}}' | head -1)"
[ -n "$DB_CONTAINER" ] || die "Could not find the Supabase database container on port ${DB_PORT}."
SUPABASE_NETWORK="$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' "$DB_CONTAINER" | grep '^supabase_network_' | head -1)"
[ -n "$SUPABASE_NETWORK" ] || die "Could not find the Supabase Docker network of ${DB_CONTAINER}."
export SUPABASE_NETWORK
export NEXT_PUBLIC_SUPABASE_ANON_KEY="$ANON_KEY"
# D68 (PR 6e-1): the web's Auth admin key, at run time only (docker-compose.yml).
SUPABASE_SERVICE_ROLE_KEY="$(status_value SERVICE_ROLE_KEY)"
[ -n "$SUPABASE_SERVICE_ROLE_KEY" ] || die "supabase status gave no SERVICE_ROLE_KEY."
export SUPABASE_SERVICE_ROLE_KEY
# D75 (PR 7a): Storage's S3 keys for the web and the worker, at run time only (docker-compose.yml); Supabase
# local prints them with storage-api running.
STORAGE_S3_REGION="$(status_value S3_PROTOCOL_REGION)"
STORAGE_S3_ACCESS_KEY_ID="$(status_value S3_PROTOCOL_ACCESS_KEY_ID)"
STORAGE_S3_SECRET_ACCESS_KEY="$(status_value S3_PROTOCOL_ACCESS_KEY_SECRET)"
[ -n "$STORAGE_S3_REGION" ] && [ -n "$STORAGE_S3_ACCESS_KEY_ID" ] && [ -n "$STORAGE_S3_SECRET_ACCESS_KEY" ] \
  || die "supabase status gave no S3 keys: is storage-api running (SUPABASE_EXCLUDE must not list it)?"
# Storage checks a signature against the host and port Kong forwards, and Kong forwards its published port
# (54321), never 8000: a request signed for http://kong:8000 fails with SignatureDoesNotMatch. So the containers
# reach Kong through that published port on the Docker host (extra_hosts in docker-compose.yml).
STORAGE_S3_CONTAINER_URL="$(status_value STORAGE_S3_URL | sed -E 's#^(https?://)[^/:]+#\1host.docker.internal#')"
[ -n "$STORAGE_S3_CONTAINER_URL" ] || die "supabase status gave no STORAGE_S3_URL."
export STORAGE_S3_REGION STORAGE_S3_ACCESS_KEY_ID STORAGE_S3_SECRET_ACCESS_KEY STORAGE_S3_CONTAINER_URL

MAILPIT_PORT="$(printf '%s' "$MAILPIT_URL" | sed -E 's#^.*:([0-9]+)/?$#\1#')"
MAILPIT_HOST="$(docker ps --filter "publish=${MAILPIT_PORT}" --format '{{.Names}}' | head -1)"
[ -n "$MAILPIT_HOST" ] || die "Could not find the Mailpit container of Supabase local on port ${MAILPIT_PORT}."
export MAILPIT_HOST

if [ "$MODE" = "rollback" ]; then
  for image in $IMAGES; do
    docker image inspect "${image}:previous" >/dev/null 2>&1 \
      || die "There is no ${image}:previous image: nothing to roll back to (it exists after a second npm run local:up)."
  done
  for image in $IMAGES; do
    docker image inspect "${image}:local" >/dev/null 2>&1 && docker tag "${image}:local" "${image}:rolled-back"
    docker tag "${image}:previous" "${image}:local"
  done
  log "Rolling web and worker back to the previous images (network ${SUPABASE_NETWORK})"
  docker compose --env-file "$ENV_FILE" up --no-build --force-recreate --detach --wait --wait-timeout 300
elif [ "$MODE" = "prebuilt" ]; then
  # D72: only images built from this very checkout, and a web built with this
  # Supabase's anon key (a build argument, so part of the image).
  GIT_REVISION="$(git_revision)"
  [ "$GIT_REVISION" != unknown ] || die "git cannot name this checkout's revision: --prebuilt starts only images of a named one."
  for image in $IMAGES; do
    docker image inspect "${image}:local" >/dev/null 2>&1 \
      || die "There is no ${image}:local image: load the images of npm run local:up -- --build-only first."
    built="$(image_revision "${image}:local")"
    [ "$built" = "$GIT_REVISION" ] || die "${image}:local is revision ${built}, not this checkout's ${GIT_REVISION}."
  done
  # An empty key is in every file: grep would find it in any image.
  [ -n "$ANON_KEY" ] || die "supabase status gave no ANON_KEY: --prebuilt cannot check the web's anon key."
  # grep exits 1 when no file has the key; anything else is docker or grep failing.
  key_status=0
  docker run --rm --entrypoint sh scaliahr-web:local -c 'grep -rqF -- "$1" /app/apps/web/.next' sh "$ANON_KEY" || key_status=$?
  case "$key_status" in
    0) ;;
    1) die "scaliahr-web:local was built with another anon key than this Supabase's (supabase status)." ;;
    *) die "Could not look for the anon key in scaliahr-web:local: docker run exited ${key_status}." ;;
  esac
  log "Starting the loaded web and worker ${GIT_REVISION} (network ${SUPABASE_NETWORK})"
  docker compose --env-file "$ENV_FILE" up --no-build --detach --wait --wait-timeout 300
else
  for image in $IMAGES; do
    if docker image inspect "${image}:local" >/dev/null 2>&1; then
      docker tag "${image}:local" "${image}:previous"
    fi
  done
  GIT_REVISION="$(git_revision)"
  export GIT_REVISION
  log "Building and starting web and worker ${GIT_REVISION} (network ${SUPABASE_NETWORK})"
  docker compose --env-file "$ENV_FILE" up --build --detach --wait --wait-timeout 300
fi
for image in $IMAGES; do
  printf '%s:local is revision %s\n' "$image" "$(image_revision "${image}:local")"
done

WEB_ADDRESS="$(docker compose --env-file "$ENV_FILE" port web 3000)"
log "Checking http://${WEB_ADDRESS}/api/health"
curl -fsS "http://${WEB_ADDRESS}/api/health"
echo

log "Checking that the worker consumes system.ping"
docker compose --env-file "$ENV_FILE" exec -T worker node dist/smoke.js

SMOKE_TO="smoke-$(date +%s)@scaliahr.localhost"
log "Checking that the worker delivers email to Mailpit (${SMOKE_TO})"
docker compose --env-file "$ENV_FILE" exec -T worker node dist/smoke.js email "$SMOKE_TO"
curl -fsS "${MAILPIT_URL}/api/v1/search?query=to:${SMOKE_TO}" | grep -q '"messages_count":1' \
  || die "The smoke email to ${SMOKE_TO} did not reach Mailpit (is the demo tenant from supabase/seed.sql present?)."
echo "[smoke] email delivered to Mailpit"

cat <<EOF

Local stack is up.
  App:      http://localhost:${WEB_ADDRESS##*:}
  Health:   http://localhost:${WEB_ADDRESS##*:}/api/health
  Studio:   http://127.0.0.1:54323
  Mailpit:  ${MAILPIT_URL}
  Tenants:  http://<slug>.localhost:${WEB_ADDRESS##*:}  (demo: http://acme-corp.localhost:${WEB_ADDRESS##*:})
Logs: docker logs -f scaliahr-web-1   |   docker logs -f scaliahr-worker-1
Stop: npm run local:down   (add -- --all to stop Supabase too)
Runbook (rollback, backups, restore): docs/RUNBOOK.md
EOF
