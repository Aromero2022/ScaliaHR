#!/usr/bin/env bash
# D72: CI's e2e-report job. CI runs the e2e suite (D44) in shards, each on its own
# local stack and with its own secret scan (scripts/e2e.sh). This joins what they
# wrote into apps/web/e2e-artifacts, the one artifact CI uploads:
#   1. every shard's files, axe scans and blob report (scripts/e2e-shards.mjs
#      merge); a shard that did not pass its own scan stops it;
#   2. one HTML report (playwright merge-reports) and one axe report and summary
#      from every shard's scans (support/axe-summary-reporter.ts);
#   3. scans the result: the recovery-token shape (each shard's own secrets never
#      leave its job, whose scan looked for them) and gitleaks. If anything up to
#      here fails, it deletes the artifacts, so nothing unscanned can be uploaded;
#   4. each test of the suite's list ran once and passed, login.setup.ts once per
#      shard, and each shard ran the files its plan gives it and no other (PR
#      7i-2, scripts/e2e-shard-plan.mjs), so no file ran in two shards or in
#      none (scripts/e2e-shards.mjs check). After
#      the scan, so a failed run's report is still uploaded.
#   bash scripts/e2e-report.sh <shards-dir> <shard-count>
#     where <shards-dir>/e2e-shard-<n> holds shard n's artifact, n = 1..count.
# Exit codes: 0 every shard merged, scanned and passed; 2 bad arguments; any
# other code a failed step. Before the scan passes the artifacts are deleted;
# after it (a failed check or test) they stay, scanned, for the upload.
set -euo pipefail

[ "$#" -eq 2 ] || { echo "usage: bash scripts/e2e-report.sh <shards-dir> <shard-count>" >&2; exit 2; }
SHARDS_DIR="$1"
COUNT="$2"
case "$COUNT" in '' | *[!0-9]* | 0) echo "::error::the shard count must be a whole number above 0, not ${COUNT}"; exit 2 ;; esac

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
ARTIFACTS="$REPO_ROOT/apps/web/e2e-artifacts"
WORK="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/scaliahr-e2e-report.XXXXXX")"
SCANNED=0

finish() {
  local code=$?
  if [ "$SCANNED" != 1 ] && [ -d "$ARTIFACTS" ]; then
    rm -rf "$ARTIFACTS"
    echo "::error::the merged e2e artifacts were deleted: the merge, its checks or its secret scan did not pass"
  fi
  rm -rf "$WORK"
  exit "$code"
}
trap finish EXIT

rm -rf "$ARTIFACTS"
shards=()
for n in $(seq 1 "$COUNT"); do shards+=("$SHARDS_DIR/e2e-shard-$n"); done
node scripts/e2e-shards.mjs merge "$ARTIFACTS" "$WORK/blobs" "${shards[@]}"

# The JSON report and the list stay in $WORK: only the check reads them.
# merge-reports exits 1 when a merged test failed, after writing every report:
# its status waits until the scan, so a failed run's report is still scanned
# and uploaded. Any other failure shows as a missing report below.
# merge-reports unpacks the blob reports in the folder it reads (each one's
# .jsonl and a resources/ folder): it reads a copy, and the check reads the
# blob reports as the merge of the shards left them.
merge_status=0
cp -R "$WORK/blobs" "$WORK/merge-input"
(cd apps/web && E2E_ARTIFACTS_DIR="$ARTIFACTS" PLAYWRIGHT_HTML_OUTPUT_DIR="$ARTIFACTS/report" PLAYWRIGHT_HTML_OPEN=never \
  PLAYWRIGHT_JSON_OUTPUT_FILE="$WORK/merged.json" \
  npx playwright merge-reports --reporter html,json,./__tests__/e2e/support/axe-summary-reporter.ts "$WORK/merge-input") || merge_status=$?
[ -s "$WORK/merged.json" ] || { echo "::error::the merge wrote no JSON report (merge-reports exited ${merge_status})"; exit 1; }
for file in report/index.html axe/axe-report.json axe/axe-summary.md; do
  [ -s "$ARTIFACTS/$file" ] || { echo "::error::the merge wrote no $file"; exit 1; }
done

node scripts/e2e-accounts.mjs scan-shape "$ARTIFACTS" "$WORK/scan"
bash scripts/check-secrets.sh "$ARTIFACTS" "$WORK/scan"
# CI uploads the artifacts only when this file exists (D44).
printf 'Escaneo de secretos aprobado en cada uno de los %s shards (búsqueda exacta de la contraseña y los secretos TOTP de su corrida, forma del token de recovery y gitleaks) y en el artefacto unido (forma del token de recovery y gitleaks).\n' "$COUNT" > "$ARTIFACTS/escaneo-de-secretos.txt"
SCANNED=1

(cd apps/web && npx playwright test --list --reporter=json > "$WORK/list.json") \
  || { echo "::error::playwright test --list failed: the suite's list, which the check needs, could not be read"; exit 1; }
node scripts/e2e-shards.mjs check "$WORK/list.json" "$WORK/merged.json" "$WORK/blobs" "$COUNT"
# The check names what failed; a failed merged test fails this too, whatever the check found.
if [ "$merge_status" != 0 ]; then
  echo "::error::playwright merge-reports exited ${merge_status}: a merged test failed"
  exit "$merge_status"
fi
