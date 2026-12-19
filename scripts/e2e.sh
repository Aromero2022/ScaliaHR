#!/usr/bin/env bash
# e2e with Playwright and axe (D44) against the LOCAL Docker stack started by
# `npm run local:up`. Extra arguments go to `playwright test`.
#   1. creates the e2e accounts (scripts/e2e-accounts.mjs), with a new random
#      password, in a private folder outside the repository;
#   2. runs apps/web's Playwright suite; reports, the axe report and the
#      screenshots go to apps/web/e2e-artifacts;
#   3. looks for the password, the TOTP secrets and the signed unsubscribe link
#      of the run (D59, PR 4) in the artifacts (the HTML
#      report's embedded zip included) and runs gitleaks over them;
#      since D72 also in a shard's blob report, and for the recovery-token shape;
#   4. always deletes the accounts, their sessions and factors, and the private
#      folder. If the scan did not pass, it deletes the artifacts too, so a
#      leak can never be uploaded.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
ARTIFACTS="$REPO_ROOT/apps/web/e2e-artifacts"

SUPABASE_CLI_VERSION="3.6.0"
supabase_cli() {
  if command -v supabase >/dev/null 2>&1; then
    supabase "$@"
  else
    npx --yes "supabase@${SUPABASE_CLI_VERSION}" "$@"
  fi
}

# Not supabase-test-env.sh: it resets role passwords the running containers use.
status="$(supabase_cli status --output env)" || { echo "::error::supabase status failed — is the local stack running?"; exit 1; }
value() { printf '%s\n' "$status" | sed -n "s/^$1=//p" | head -1 | sed -e 's/^"\(.*\)"$/\1/'; }
DB_URL="$(value DB_URL)"
# D18 (PR 7c): the setup stores the theme suite's brand files in local Storage, and the cleanup removes them
# (scripts/lib/local-storage.mjs refuses any other endpoint); as in scripts/supabase-test-env.sh.
export STORAGE_S3_URL="$(value STORAGE_S3_URL)"
export STORAGE_S3_REGION="$(value S3_PROTOCOL_REGION)"
export STORAGE_S3_ACCESS_KEY_ID="$(value S3_PROTOCOL_ACCESS_KEY_ID)"
export STORAGE_S3_SECRET_ACCESS_KEY="$(value S3_PROTOCOL_ACCESS_KEY_SECRET)"

curl -fsS -o /dev/null http://localhost:3000/api/health || { echo "::error::the web container is not up: run npm run local:up first"; exit 1; }

E2E_PRIVATE_DIR="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/scaliahr-e2e.XXXXXX")"
EXTRACT_DIR="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/scaliahr-e2e-scan.XXXXXX")"
chmod 700 "$E2E_PRIVATE_DIR"
export E2E_PRIVATE_DIR
SCANNED=0

finish() {
  local code=$?
  node scripts/e2e-accounts.mjs cleanup "$DB_URL" || code=1
  if [ "$SCANNED" != 1 ] && [ -d "$ARTIFACTS" ]; then
    rm -rf "$ARTIFACTS"
    echo "::error::the e2e artifacts were deleted: they did not pass the secret scan"
  fi
  rm -rf "$E2E_PRIVATE_DIR" "$EXTRACT_DIR"
  exit "$code"
}
trap finish EXIT

rm -rf "$ARTIFACTS"
# D59 (PR 4): the setup signs an unsubscribe link with @scaliahr/email (built
# here: CI does not build the packages on the host) and the stack's own secret
# (the one the web container checks it with), read from .env.docker.
npm run build --workspace @scaliahr/email >/dev/null
# D18 (PR 7c): and @scaliahr/storage, which stores the theme suite's brand files.
npm run build --workspace @scaliahr/storage >/dev/null
NOTIFICATION_LINK_SECRET="$(sed -n 's/^NOTIFICATION_LINK_SECRET=//p' .env.docker 2>/dev/null | tail -1)" \
  node scripts/e2e-accounts.mjs setup "$DB_URL" "$(value API_URL)" "$(value SERVICE_ROLE_KEY)" "$(value ANON_KEY)"

set +e
# D59 (PR 7): the phase's end-to-end test also reads the local database and
# Mailpit (apps/web/__tests__/e2e/support/local-stack.ts refuses any other host).
# D68 (PR 6b-2): and local Auth, with its public anon key, for a session of
# another device (password-change.spec.ts).
(cd apps/web && E2E_BASE_URL=http://localhost:3000 E2E_ARTIFACTS_DIR="$ARTIFACTS" \
  E2E_DB_URL="$DB_URL" E2E_MAILPIT_URL="$(value MAILPIT_URL)" \
  E2E_AUTH_URL="$(value API_URL)" E2E_ANON_KEY="$(value ANON_KEY)" npx playwright test "$@")
e2e_status=$?
set -e

node scripts/e2e-accounts.mjs scan "$ARTIFACTS" "$EXTRACT_DIR"
if [ -d "$ARTIFACTS" ]; then
  bash scripts/check-secrets.sh "$ARTIFACTS" "$EXTRACT_DIR"
  # CI uploads the artifacts only when this file exists (D44).
  printf 'Escaneo de secretos aprobado: búsqueda exacta de la contraseña y los secretos TOTP de la corrida, forma del token de recovery y gitleaks.\n' > "$ARTIFACTS/escaneo-de-secretos.txt"
fi
SCANNED=1
exit "$e2e_status"
