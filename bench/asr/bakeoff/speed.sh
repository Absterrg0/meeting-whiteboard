#!/bin/bash
# Speed on this box, one job at a time, nothing else running. For each setup: the live pass
# (LIVE preset, one utterance at a time) and the final pass (FINAL preset, a speaker's track) on
# the first N Part 1 segments, at the service's thread count. Around each run: cpuprobe.py (how
# many CPUs 8 busy processes actually get) and the mean steal from the vmstat log.
#
#   BAKE=~/bake THREADS=6 LIMIT=20 bench/asr/bakeoff/speed.sh today large-v3 hinglish conformer
#
# Writes $BAKE/results/speed/<setup>-<mode>-t<threads>.jsonl (part1.py output) and appends one
# JSON line per run to $BAKE/results/speed/speed.jsonl.
set -u
BAKE=${BAKE:-$HOME/bake}
THREADS=${THREADS:-6}
LIMIT=${LIMIT:-20}
PY=$BAKE/.venv/bin/python
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=$BAKE/results/speed
mkdir -p "$OUT"
export HF_HUB_OFFLINE=1 OMP_NUM_THREADS=$THREADS

steal_since() {  # mean steal and user % in the vmstat log since HH:MM:SS
  awk -v t="$1" '$1 >= t {s += $(NF-1); u += $(NF-5); n++} END {if (n) printf "{\"steal\": %.0f, \"user\": %.0f, \"samples\": %d}", s/n, u/n, n; else print "null"}' "$BAKE/logs/vmstat.log"
}
probe() { python3 "$HERE/cpuprobe.py" 8 | awk '{print $(NF-1)}'; }

for setup in "$@"; do
  for mode in live final; do
    f=$OUT/$setup-$mode-t$THREADS.jsonl
    [ -s "$f" ] && continue
    before=$(probe)
    t0=$(date +%T)
    "$PY" -I "$HERE/part1.py" run --subset "$BAKE/part1/subset.jsonl" --candidate "$setup" --mode "$mode" \
      --models "$BAKE/models" --threads "$THREADS" --limit "$LIMIT" --out "$f" > "$OUT/$setup-$mode-t$THREADS.log" 2>&1
    vm=$(steal_since "$t0")
    after=$(probe)
    meta=$(head -1 "$f")
    echo "{\"setup\": \"$setup\", \"mode\": \"$mode\", \"start\": \"$t0\", \"end\": \"$(date +%T)\", \"cpus_before\": $before, \"cpus_after\": $after, \"vmstat\": $vm, \"run\": $meta}" | tee -a "$OUT/speed.jsonl"
  done
done
