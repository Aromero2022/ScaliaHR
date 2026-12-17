#!/usr/bin/env bash
# Checks on the web's log (docker logs scaliahr-web-1, saved to a file) in the
# CI jobs whose traffic it holds (D72): the docker job's k6 passes and each e2e
# shard's run.
#   bash scripts/web-log-checks.sh pids <log> [count-file]
#     D36: every app log line names a web process that started; writes how many
#     app lines there were to count-file, if given. A log may have none: only
#     some suites make the web write one, and k6 makes it write none (D36), so
#     the e2e-report job requires one across the shards (app-lines, below).
#   bash scripts/web-log-checks.sh app-lines <counts-dir> <shard-count>
#     adds up <counts-dir>/web-log-shard-<n>/app-lines.txt, n = 1..count: each
#     must be there, and the sum above 0, or the pid check had nothing to check.
#   bash scripts/web-log-checks.sh no-22p02 <log>
#     no 22P02, invalid input syntax for a uuid: /skills-hub once passed
#     "check-any" to can() as the target user id, and the page still rendered.
set -euo pipefail

usage() { echo "usage: bash scripts/web-log-checks.sh pids <log> [count-file] | app-lines <counts-dir> <shard-count> | no-22p02 <log>" >&2; exit 2; }
[ "$#" -ge 2 ] || usage
CHECK="$1"

if [ "$CHECK" = app-lines ]; then
  [ "$#" -eq 3 ] || usage
  case "$3" in '' | *[!0-9]* | 0) echo "::error::the shard count must be a whole number above 0, not $3"; exit 2 ;; esac
  total=0
  for n in $(seq 1 "$3"); do
    file="$2/web-log-shard-$n/app-lines.txt"
    count="$(cat "$file" 2>/dev/null || true)"
    case "$count" in
      '' | *[!0-9]*) echo "::error::shard $n's count of app log lines is missing or not a number ($file)"; exit 1 ;;
    esac
    total=$((total + count))
  done
  if [ "$total" -eq 0 ]; then
    echo "::error::no shard's web log has an app log line: the D36 pid check had nothing to check"
    exit 1
  fi
  echo "$total app log lines across the $3 shards' web logs, each with the pid of a web process"
  exit 0
fi

case "$CHECK" in
  pids) [ "$#" -le 3 ] || usage ;;
  no-22p02) [ "$#" -eq 2 ] || usage ;;
  *) usage ;;
esac
LOG="$2"
if [ ! -s "$LOG" ]; then
  echo "::error::the web's log is missing or empty: $LOG"
  exit 1
fi

case "$CHECK" in
  pids)
    node -e '
      const lines = require("fs").readFileSync(process.argv[1], "utf8").split("\n").flatMap((line) => {
        try { const value = JSON.parse(line); return value && typeof value.event === "string" ? [value] : []; } catch { return []; }
      });
      const starts = lines.filter((line) => line.event === "web.process_started");
      // A start without a whole pid would let app lines without one through.
      const unnamed = starts.filter((line) => !Number.isInteger(line.workerPid) || line.workerPid <= 0);
      if (unnamed.length > 0) { console.log(`::error::${unnamed.length} web.process_started line(s) without a whole workerPid`); process.exit(1); }
      const started = new Set(starts.map((line) => line.workerPid));
      const app = lines.filter((line) => !line.event.startsWith("web."));
      const missing = app.filter((line) => !started.has(line.pid));
      console.log(`${app.length} app log lines, from processes ${[...new Set(app.map((line) => line.pid))].join(", ")}; processes started: ${[...started].join(", ")}`);
      if (missing.length > 0) { console.log(`::error::${missing.length} app log line(s) without the pid of a web process, the first: ${missing[0].event}`); process.exit(1); }
      if (process.argv[2]) require("fs").writeFileSync(process.argv[2], `${app.length}\n`);
    ' "$LOG" "${3:-}"
    ;;
  no-22p02)
    pattern='22P02|invalid input syntax for type uuid'
    found="$(grep -cE "$pattern" "$LOG" || true)"
    if [ "$found" != 0 ]; then
      grep -m 5 -E "$pattern" "$LOG" | cut -c1-400
      echo "::error::the web logged 22P02 (invalid input syntax for a uuid) $found time(s) during the e2e or the k6 passes"
      exit 1
    fi
    echo "no 22P02 in the web's $(wc -l < "$LOG") log lines"
    ;;
esac
