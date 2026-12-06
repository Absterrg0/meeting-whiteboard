#!/bin/sh
# Stands in for `python -m meeting_asr` (AsrSupervisor runs "$ASR_PYTHON -m meeting_asr").
exec "$BAKEOFF_PY" "$(dirname "$0")/worker.py"
