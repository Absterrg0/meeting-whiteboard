#!/usr/bin/env bash
# Runs the benchmark matrix in docs/asr-benchmark.md, one process per configuration, pinned to
# 6 cores (the container gets cpus: 6). Results: $OUT/results.jsonl, hypotheses: $OUT/hyps/.
#
#   PYTHON=/path/to/venv/bin/python bench/asr/run_all.sh <samples dir> <model dir> <out dir>
set -euo pipefail
SAMPLES=$1 MODELS=$2 OUT=$3
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
VOCAB="$REPO/config/vocabulary.txt"
mkdir -p "$OUT/hyps"
export HF_HUB_OFFLINE=1
run() { # label, then run.py args
  local label=$1; shift
  echo "== $label" >&2
  taskset -c 0-5 "${PYTHON:-python3}" -I "$HERE/run.py" --samples "$SAMPLES" --model-dir "$MODELS" --label "$label" \
    --hyps "$OUT/hyps/$label.jsonl" "$@" 2>>"$OUT/stderr.log" | tail -1 >> "$OUT/results.jsonl"
}
for model in large-v3-turbo small; do
  for set in english hindi mixed; do
    run "$model-$set-live"  --model $model --set $set --preset live  --vocab "$VOCAB"
    run "$model-$set-final" --model $model --set $set --preset final --vocab "$VOCAB"
  done
done
# What each choice in the live path buys (turbo only).
for set in english mixed; do
  run "large-v3-turbo-$set-live-fullwindow" --model large-v3-turbo --set $set --preset live --vocab "$VOCAB" --no-trim
done
for set in hindi mixed; do
  run "large-v3-turbo-$set-live-autolang" --model large-v3-turbo --set $set --preset live --vocab "$VOCAB" --languages auto
done
for set in english hindi mixed; do
  run "large-v3-turbo-$set-final-context" --model large-v3-turbo --set $set --preset final --vocab "$VOCAB" --context
done
run "large-v3-turbo-mixed-live-padfeatures" --model large-v3-turbo --set mixed --preset live --vocab "$VOCAB" --pad-features
run "large-v3-turbo-mixed-live-novocab" --model large-v3-turbo --set mixed --preset live
run "large-v3-turbo-mixed-live-hi-only" --model large-v3-turbo --set mixed --preset live --vocab "$VOCAB" --languages hi
