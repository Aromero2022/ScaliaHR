#!/usr/bin/env bash
# The HTML of the given routes for one tree, as the load test receives it, and its
# byte breakdown (html-breakdown.mjs). Same tree switch and seed as prof-run.sh.
#   html-run.sh <rev>[=<tag>] "<route> ..."
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../../lib.sh"
spec=$1; read -ra ROUTES <<<"$2"
rev="${spec%%=*}"; tag="${spec#*=}"; [ "$tag" = "$spec" ] && tag="$(git -C "$PERF_REPO" rev-parse --short "$rev")"
perf_name_ok "$tag"
OUT="$PERF_REPO/load/.out/html/$tag"; rm -rf "$OUT"; mkdir -p "$OUT" "$HERE/$tag"
dir="$(perf_tree "$rev")"
perf_build "$dir" "$tag"
perf_switch "$dir" "$tag"
(cd "$PERF_REPO" && node load/seed.mjs "$DB_URL" "$API_URL" "$SERVICE_KEY" load/.out/accounts.json) > "$OUT/seed.log" 2>&1
node "$HERE/html-fetch.mjs" "$API_URL" "$ANON_KEY" "$PERF_REPO/load/.out/accounts.json" "$OUT" "${ROUTES[@]}"
for f in "$OUT"/*.html; do
  b="$(basename "$f" .html)"
  node "$HERE/html-breakdown.mjs" "$f" > "$HERE/$tag/html-$b.txt"
done
perf_log "done html $tag"
