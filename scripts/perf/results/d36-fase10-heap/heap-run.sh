#!/usr/bin/env bash
# Heap of the web under the full run (RUNBOOK §9 values, unchanged), for one tree.
#   heap-run.sh <label> <rev> [snapshot seconds after k6 starts, default "150"]
# Brings the tree up with perf_switch, recreates only the web container with
# NODE_OPTIONS=--heapsnapshot-signal=SIGUSR2 (same image, same env), runs
# npm run load:test and samples the web cgroup every 10 s. Snapshots: "start"
# after the seed (before load) and one per requested second. Under this load the
# web's heap grows past 2 GiB and a snapshot of that size made V8 exhaust the
# machine (OOM-killed at 13 GB RSS), so the snapshots are taken early in the ramp,
# where the heap is a few hundred MiB: the growth between them is the leak.
set -euo pipefail
cd /home/user/ScaliaHR
export PATH=/tmp/claude-0/supa-cli:$PATH NODE_IMAGE=scaliahr-node22-ca:local
source scripts/perf/lib.sh
LABEL=$1 REV=$2 SNAPS="${3:-150}"
TAG="$(git rev-parse --short "$REV")"
DIR="$(perf_tree "$REV")"
OUT="$PERF_REPO/load/.out/heap/$LABEL"; rm -rf "$OUT"; mkdir -p "$OUT"; chmod 777 "$OUT"
perf_build "$DIR" "$TAG"
perf_switch "$DIR" "$TAG"
(cd "$DIR" && NODE_OPTIONS="--heapsnapshot-signal=SIGUSR2" docker compose --env-file .env.docker \
  -f docker-compose.yml -f "$PERF_REPO/load/.out/heap/heap-override.yml" up --no-build --force-recreate --detach --wait --wait-timeout 300 web) > "$OUT/up-web.log" 2>&1
curl -fsS -o /dev/null http://localhost:3000/api/health
perf_log "web up with heapsnapshot-signal, tag=$TAG"
perf_env
node load/seed.mjs "$DB_URL" "$API_URL" "$SERVICE_KEY" load/.out/accounts.json > "$OUT/seed.log" 2>&1
perf_cgroup_dirs
SAMPLES="$OUT/cgroup.txt"; : > "$SAMPLES"
( while true; do printf '%s %s\n' "$(date +%s)" "$(perf_cgroup)" >> "$SAMPLES"; sleep 10; done ) & SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null || true' EXIT
snap() { # snap <name>: SIGUSR2 to node (pid 1), wait for the file to exist, have bytes and stop growing, copy it out
  local t=$(date +%s) f=""
  docker kill -s SIGUSR2 scaliahr-web-1 >/dev/null
  for i in $(seq 1 60); do f="$(docker exec scaliahr-web-1 sh -c 'ls -t /app/apps/web/*.heapsnapshot 2>/dev/null | head -1' || true)"; [ -n "$f" ] && break; sleep 1; done
  [ -n "$f" ] || { perf_log "snapshot $1: no file after 60 s"; return 1; }
  local s1=0 s2=0
  for i in $(seq 1 120); do
    s1="$(docker exec scaliahr-web-1 stat -c %s "$f" 2>/dev/null || echo 0)"; sleep 5; s2="$(docker exec scaliahr-web-1 stat -c %s "$f" 2>/dev/null || echo 0)"
    [ "${s1:-0}" -gt 0 ] && [ "$s1" = "$s2" ] && break
  done
  docker cp "scaliahr-web-1:$f" "$OUT/$1.heapsnapshot" && docker exec scaliahr-web-1 rm -f "$f"
  perf_log "snapshot $1 ($(du -h "$OUT/$1.heapsnapshot" | cut -f1), $(( $(date +%s) - t )) s, web mem $(( $(perf_cgroup | cut -d' ' -f2) / 1048576 )) MiB)"
}
snap start
(LOAD_SUMMARY="summary-$LABEL.json" bash scripts/load-test.sh > "$OUT/k6.txt" 2>&1; echo $? > "$OUT/k6.exit") & K6=$!
until grep -q "running (" "$OUT/k6.txt" 2>/dev/null; do sleep 2; done
K6START=$(date +%s)
for at in $SNAPS; do
  d=$(( at - ($(date +%s) - K6START) )); (( d > 0 )) && sleep "$d"
  snap "t${at}"
done
wait "$K6" || true
kill "$SAMPLER" 2>/dev/null || true
mv "load/.out/summary-$LABEL.json" "$OUT/summary.json" 2>/dev/null || true
node scripts/perf/pass-stats.mjs "$OUT/summary.json" "$OUT/k6.txt" "$SAMPLES" > "$OUT/stats.tsv" 2>"$OUT/stats.err" || true
perf_log "done $LABEL k6_exit=$(cat "$OUT/k6.exit") web=$(docker inspect -f '{{.State.Status}}/{{.State.ExitCode}}' scaliahr-web-1) stats=$(tr '\t' ' ' < "$OUT/stats.tsv")"
