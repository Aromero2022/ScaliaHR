#!/usr/bin/env bash
# Screenshots and HTML of one tree (capture.mjs), after the same tree switch and
# seed as route-cpu.sh. Writes to load/.out/captures/<tag> (git-ignored).
#   capture-run.sh <rev>[=<tag>] "<route> ..."
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../../lib.sh"
spec=$1; read -ra ROUTES <<<"$2"
rev="${spec%%=*}"; tag="${spec#*=}"; [ "$tag" = "$spec" ] && tag="$(git -C "$PERF_REPO" rev-parse --short "$rev")"
perf_name_ok "$tag"
OUT="$PERF_REPO/load/.out/captures/$tag"; rm -rf "$OUT"; mkdir -p "$OUT"
dir="$(perf_tree "$rev")"
perf_build "$dir" "$tag"
perf_switch "$dir" "$tag"
(cd "$PERF_REPO" && node load/seed.mjs "$DB_URL" "$API_URL" "$SERVICE_KEY" load/.out/accounts.json) > "$OUT/seed.log" 2>&1 \
  || { tail -20 "$OUT/seed.log" >&2; perf_die "the seed failed for $tag"; }
node "$HERE/capture.mjs" "$API_URL" "$ANON_KEY" "$PERF_REPO/load/.out/accounts.json" "$OUT" "${ROUTES[@]}" > "$OUT/capture.log"
n="$(find "$OUT" -name '*.png' | wc -l)"
[ "$n" -gt 0 ] || perf_die "no screenshots for $tag"
perf_log "done captures $tag: $n screenshots"
