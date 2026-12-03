#!/usr/bin/env bash
# Heap of the web under the full run (RUNBOOK §9 values, unchanged), for one tree.
#   heap-run.sh <label> <rev> [snapshot seconds after k6 starts, default "150"]
# Brings the tree up with perf_switch, recreates only the web container with
# NODE_OPTIONS=--heapsnapshot-signal=SIGUSR2 (same image, same env; the compose
# override heap-override.yml next to this script), runs npm run load:test and
# samples the web cgroup every 10 s. Snapshots: "start" after the seed (before
# load) and one per requested second of k6's clock (#107 used "90 150"; the ramp
# is 2 min). On a tree that keeps the D60 chain the web's memory grows past 2 GiB.
# The first attempt on main (not kept; figures from its log) snapshotted a 1.9 GB
# heap and the kernel killed the web at 13.2 GB RSS (exit 137), so take them
# before that: at 90 s and 150 s the heap was 271 and 543 MiB on main
# (snapshots.tsv).
# Needs: the Supabase CLI on PATH and the stack started (supabase start), Docker,
# and the variables of scripts/perf/lib.sh (NODE_IMAGE, BUILD_PROXY) where the
# builds need them. Local only.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$(git -C "$HERE" rev-parse --show-toplevel)"
source scripts/perf/lib.sh
LABEL=$1 REV=$2 SNAPS="${3:-150}"
TAG="$(git rev-parse --short "$REV")"
DIR="$(perf_tree "$REV")"
OUT="$PERF_REPO/load/.out/heap/$LABEL"; rm -rf "$OUT"; mkdir -p "$OUT"; chmod 777 "$OUT"
perf_build "$DIR" "$TAG"
perf_switch "$DIR" "$TAG"
(cd "$DIR" && NODE_OPTIONS="--heapsnapshot-signal=SIGUSR2" docker compose --env-file .env.docker \
  -f docker-compose.yml -f "$HERE/heap-override.yml" up --no-build --force-recreate --detach --wait --wait-timeout 300 web) > "$OUT/up-web.log" 2>&1
curl -fsS -o /dev/null http://localhost:3000/api/health
perf_log "web up with heapsnapshot-signal, tag=$TAG"
perf_env
node load/seed.mjs "$DB_URL" "$API_URL" "$SERVICE_KEY" load/.out/accounts.json > "$OUT/seed.log" 2>&1
perf_cgroup_dirs
SAMPLES="$OUT/cgroup.txt"; : > "$SAMPLES"
( while true; do printf '%s %s\n' "$(date +%s)" "$(perf_cgroup)" >> "$SAMPLES"; sleep 10; done ) & SAMPLER=$!
K6=""; FAILED=0
trap 'kill $SAMPLER $K6 2>/dev/null || true' EXIT
snap() { # snap <name>: SIGUSR2 to node (pid 1), wait for the file to exist, have bytes and stop growing, copy it out
  local t=$(date +%s) f="" stable=0
  docker kill -s SIGUSR2 scaliahr-web-1 >/dev/null
  for i in $(seq 1 60); do f="$(docker exec scaliahr-web-1 sh -c 'ls -t /app/apps/web/*.heapsnapshot 2>/dev/null | head -1' || true)"; [ -n "$f" ] && break; sleep 1; done
  [ -n "$f" ] || { perf_log "snapshot $1: no file after 60 s"; return 1; }
  local s1=0 s2=0
  for i in $(seq 1 120); do
    [ "$(docker inspect -f '{{.State.Running}}' scaliahr-web-1)" = true ] || { perf_log "snapshot $1: the web container stopped"; return 1; }
    s1="$(docker exec scaliahr-web-1 stat -c %s "$f" 2>/dev/null || echo 0)"; sleep 5; s2="$(docker exec scaliahr-web-1 stat -c %s "$f" 2>/dev/null || echo 0)"
    [ "${s1:-0}" -gt 0 ] && [ "$s1" = "$s2" ] && { stable=1; break; }
  done
  [ "$stable" = 1 ] || { perf_log "snapshot $1: $f still growing after 10 min"; return 1; }
  docker cp "scaliahr-web-1:$f" "$OUT/$1.heapsnapshot" && [ -s "$OUT/$1.heapsnapshot" ] || { perf_log "snapshot $1: docker cp of $f failed"; return 1; }
  docker exec scaliahr-web-1 rm -f "$f" || { perf_log "snapshot $1: could not remove $f in the container"; return 1; }
  perf_log "snapshot $1 ($(du -h "$OUT/$1.heapsnapshot" | cut -f1), $(( $(date +%s) - t )) s, web mem $(( $(perf_cgroup | cut -d' ' -f2) / 1048576 )) MiB)"
}
snap start
# set +e: k6 exits 99 when a threshold is crossed, and its exit code must still be written.
(set +e; LOAD_SUMMARY="summary-$LABEL.json" bash scripts/load-test.sh > "$OUT/k6.txt" 2>&1; echo $? > "$OUT/k6.exit") & K6=$!
until grep -q "running (" "$OUT/k6.txt" 2>/dev/null; do
  [ -e "$OUT/k6.exit" ] && { perf_log "k6 ended before it ran (exit $(cat "$OUT/k6.exit")): see $OUT/k6.txt"; exit 1; }
  sleep 2
done
K6START=$(date +%s)
for at in $SNAPS; do
  d=$(( at - ($(date +%s) - K6START) )); (( d > 0 )) && sleep "$d"
  snap "t${at}" || { FAILED=$((FAILED + 1)); perf_log "snapshot t${at} failed; the load runs to its end"; }
done
wait "$K6" || true
kill "$SAMPLER" 2>/dev/null || true
mv "load/.out/summary-$LABEL.json" "$OUT/summary.json" 2>/dev/null || true
node scripts/perf/pass-stats.mjs "$OUT/summary.json" "$OUT/k6.txt" "$SAMPLES" > "$OUT/stats.tsv" 2>"$OUT/stats.err" || true
stats="$( [ -s "$OUT/stats.tsv" ] && tr '\t' ' ' < "$OUT/stats.tsv" || echo "none (see $OUT/stats.err)")"
k6_exit="$(cat "$OUT/k6.exit" 2>/dev/null || echo none)"
perf_log "done $LABEL k6_exit=$k6_exit snapshots_failed=$FAILED web=$(docker inspect -f '{{.State.Status}}/{{.State.ExitCode}}' scaliahr-web-1) stats=$stats"
# k6 exit 0, or 99 (a threshold crossed), is a result, not a failure of this script;
# any other k6 exit (a crash, a signal, a broken script) or a missing snapshot is.
case "$k6_exit" in 0|99) ;; *) perf_log "k6 exited $k6_exit: see $OUT/k6.txt"; exit 1 ;; esac
[ "$FAILED" = 0 ]
