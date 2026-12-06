#!/bin/bash
# The Claude notes call (notes.ts) on one transcript, with the spend cap checked first.
#   run_notes.sh <setup> <call> <transcript.jsonl>
# Reads the running total from results/spend.md, refuses if it plus MAX_CALL_USD would pass
# CAP_USD, logs the call's cost (usage.json total.costUsd) there, and stops on USAGE_LIMIT.
# The key is sourced from ~/.config/kakashi-eval/env inside this command only.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
SPEND=$HERE/results/spend.md
CAP_USD=${CAP_USD:-2.00}
MAX_CALL_USD=${MAX_CALL_USD:-0.12}
setup=$1; call=$2; tr=$3
out=${NOTES_DIR:-$HOME/bake/notes}/$setup/$call
[ -s "$out/summary.json" ] && { echo "have $out"; exit 0; }
total=$(awk -F'|' '/^\| [0-9]+ \|/ {t=$6} END {gsub(/ /,"",t); print t+0}' "$SPEND")
n=$(awk -F'|' '/^\| [0-9]+ \|/ {n=$2} END {gsub(/ /,"",n); print n+0}' "$SPEND")
if python3 -c "import sys; sys.exit(0 if $total + $MAX_CALL_USD <= $CAP_USD else 1)"; then :; else
  echo "SPEND CAP: $total spent, a call may cost up to $MAX_CALL_USD, cap $CAP_USD: not calling"; exit 4; fi
mkdir -p "$(dirname "$out")"
cd "$REPO"
(set -a; . "$HOME/.config/kakashi-eval/env"; set +a; TEAM_TIMEZONE=Asia/Kolkata pnpm exec tsx bench/asr/bakeoff/notes.ts --transcript "$tr" --meeting "$call" --out "$out") > "$out.log" 2>&1
rc=$?
[ -f "$out/USAGE_LIMIT" ] && { echo "USAGE_LIMIT reached: stop all paid calls"; exit 3; }
[ $rc = 0 ] || { echo "notes failed ($rc): $(tail -3 "$out.log")"; exit $rc; }
cost=$(python3 -c "import json; print(round(json.load(open('$out/usage.json'))['total']['costUsd'], 4))")
new=$(python3 -c "print(round($total + $cost, 4))")
echo "| $((n + 1)) | notes $call | $setup | $cost | $new |" >> "$SPEND"
echo "notes $setup $call: \$$cost, total \$$new"
