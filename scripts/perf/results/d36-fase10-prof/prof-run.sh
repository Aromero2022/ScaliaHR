#!/usr/bin/env bash
# CPU profile of the web (node --cpu-prof) under route-cpu.sh's short run, one
# profile per route, for one tree, with pg_stat_statements over the same run.
#   prof-run.sh <rev>[=<tag>] "<route> ..."
# Per route: the tree's web is recreated with NODE_OPTIONS=--cpu-prof (same image
# and env; prof-override.yml), a 15 s warm-up and a 60 s run at 15 requests/s
# (RATE and DURATION as route-cpu.sh, unchanged), then the web stops with
# SIGTERM so Node writes the profile. The profile covers the warm-up as well.
# pg_stat_statements is reset after the warm-up and read after the run.
# Needs the Supabase CLI on PATH and supabase start; local only.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/../../lib.sh"
spec=$1; read -ra ROUTES <<<"$2"
rev="${spec%%=*}"; tag="${spec#*=}"; [ "$tag" = "$spec" ] && tag="$(git -C "$PERF_REPO" rev-parse --short "$rev")"
perf_name_ok "$tag"
RATE=15
K6_IMAGE="$(sed -n 's/^K6_IMAGE="\([^"]*\)".*/\1/p' "$PERF_REPO/scripts/load-test.sh")"
OUTDIR="$PERF_REPO/load/.out"; OUT="$OUTDIR/prof/$tag"; rm -rf "$OUT"; mkdir -p "$OUT"; chmod 777 "$OUT"
dir="$(perf_tree "$rev")"
perf_build "$dir" "$tag"
perf_switch "$dir" "$tag"
(cd "$PERF_REPO" && node load/seed.mjs "$DB_URL" "$API_URL" "$SERVICE_KEY" load/.out/accounts.json) > "$OUT/seed.log" 2>&1
k6run() { # k6run <route> <duration> <name>
  docker run --rm --network host --user "$(id -u):$(id -g)" \
    -v "$PERF_REPO/scripts/perf/route-cpu.js:/perf/route-cpu.js:ro" -v "$OUTDIR:/out" \
    -e BASE_URL=http://localhost:3000 -e SUPABASE_URL="$API_URL" -e ANON_KEY="$ANON_KEY" -e ACCOUNTS=/out/accounts.json \
    -e ROUTE="$1" -e RATE="$RATE" -e DURATION="$2" \
    "$K6_IMAGE" run --quiet --summary-export "/out/prof/$tag/$3.json" /perf/route-cpu.js > "$OUT/$3.txt" 2>&1 || perf_die "k6 on $1: see $OUT/$3.txt"
}
psql_db() { docker exec -i supabase_db_ScaliaHR psql -U postgres -v ON_ERROR_STOP=1 -At "$@"; }
for route in "${ROUTES[@]}"; do
  name="$(printf '%s' "$route" | tr -c 'A-Za-z0-9' '_')"
  (cd "$dir" && NODE_OPTIONS="--cpu-prof --cpu-prof-dir=/tmp/prof" docker compose --env-file .env.docker \
    -f docker-compose.yml -f "$HERE/prof-override.yml" up --no-build --force-recreate --detach --wait --wait-timeout 300 web) > "$OUT/up-$name.log" 2>&1
  curl -fsS -o /dev/null http://localhost:3000/api/health
  k6run "$route" 15s "$name-warm"
  psql_db -c "select pg_stat_statements_reset()" >/dev/null
  k6run "$route" 60s "$name"
  psql_db -F $'\t' -c "select calls, round(total_exec_time::numeric,1), round(mean_exec_time::numeric,3), rows, regexp_replace(left(query, 300), '\s+', ' ', 'g') from pg_stat_statements where query not ilike '%pg_stat_statements%' order by total_exec_time desc limit 40" > "$OUT/$name-pgss.tsv"
  docker stop -t 60 scaliahr-web-1 >/dev/null
  docker cp scaliahr-web-1:/tmp/prof "$OUT/prof-$name" >/dev/null 2>&1 || perf_die "no profile for $route (did the web exit cleanly?)"
  ls "$OUT/prof-$name"/*.cpuprofile >/dev/null 2>&1 || perf_die "no .cpuprofile for $route"
  perf_log "profile $tag $route $(du -sh "$OUT/prof-$name" | cut -f1) requests=$(node -e 'console.log(require(process.argv[1]).metrics["http_reqs{kind:page}"]?.count)' "$OUT/$name.json")"
done
(cd "$dir" && docker compose --env-file .env.docker up --no-build --force-recreate --detach --wait --wait-timeout 300 web) > "$OUT/up-plain.log" 2>&1
perf_log "done prof $tag"
