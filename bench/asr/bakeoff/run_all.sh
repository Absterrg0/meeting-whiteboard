#!/bin/bash
# The bake-off's runs on kakashi-2, one at a time, in order of what the report needs first.
# Resumable: a step whose output exists is skipped. Steps:
#   p2 <candidate> [gaps]  the four fabricated calls through the service flow (replay.ts);
#                          "gaps" skips the full final pass (FINAL_ASR=gaps), into runs/<candidate>-gaps
#   p1 <candidate> <mode> <part>  part a, b or c (10 recordings each) of the MUCS subset (part1.py), live or final
#
#   BAKE=~/bake bench/asr/bakeoff/run_all.sh "p2 today" "p1 today live" ...
#   BAKEOFF_CALLS="m1-standup m2-planning" limits p2 to those calls; REPO is the checkout to run from.
set -u
BAKE=${BAKE:-$HOME/bake}
REPO=${REPO:-$BAKE/repo}
PY=$BAKE/.venv/bin/python
export BAKEOFF_MODELS=$BAKE/models BAKEOFF_PY=$PY ASR_THREADS=${ASR_THREADS:-8} OMP_NUM_THREADS=${ASR_THREADS:-8} HF_HUB_OFFLINE=1
mkdir -p "$BAKE/results/p1" "$BAKE/runs" "$BAKE/logs"
cd "$REPO" || exit 1

steal() { tail -n "$1" "$BAKE/logs/vmstat.log" | awk '{s+=$(NF-1); n++} END {if (n) printf "%.0f", s/n; else print "?"}'; }

for step in "$@"; do
  set -- $step
  t0=$(date +%s)
  case $1 in
    p2)
      for m in ${BAKEOFF_CALLS:-m1-standup m2-planning m3-customer m4-technical}; do
        mode=${3:-full}
        out=$BAKE/runs/$2$([ "$mode" = gaps ] && echo -gaps)/$m
        [ -f "$out/timing.json" ] && continue
        echo "$(date +%T) start p2 $2 $m"
        s0=$(date +%s)
        BAKEOFF_FINAL=$mode BAKEOFF_CANDIDATE=$2 pnpm exec tsx bench/asr/bakeoff/replay.ts --call "$BAKE/calls/$m" --out "$out" > "$BAKE/logs/p2-$2-$mode-$m.log" 2>&1
        echo "$(date +%T) done p2 $2 $m exit $? in $(( $(date +%s) - s0 )) s, mean steal $(steal $(( ($(date +%s) - s0) / 5 + 1 )))%"
        tail -1 "$BAKE/logs/p2-$2-$mode-$m.log" | cut -c1-600
      done
      ;;
    p1)
      out=$BAKE/results/p1/$2-$3-$4.jsonl
      [ -f "$out" ] && continue
      echo "$(date +%T) start p1 $2 $3 $4"
      $PY -I bench/asr/bakeoff/part1.py run --subset "$BAKE/part1/subset-$4.jsonl" --candidate "$2" --mode "$3" --models "$BAKE/models" --threads "$ASR_THREADS" --out "$out.tmp" > "$BAKE/logs/p1-$2-$3-$4.log" 2>&1 && mv "$out.tmp" "$out"
      echo "$(date +%T) done p1 $2 $3 $4 in $(( $(date +%s) - t0 )) s, mean steal $(steal $(( ($(date +%s) - t0) / 5 + 1 )))%"
      tail -1 "$BAKE/logs/p1-$2-$3-$4.log" | cut -c1-400
      ;;
  esac
done
echo "$(date +%T) QUEUE_DONE"
