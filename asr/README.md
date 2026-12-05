# meeting_asr

The local transcription worker used by the Discord meeting service. Node starts it as a child process (`src/voice/asrClient.ts`); it listens on 127.0.0.1 only.

```bash
uv venv .venv && . .venv/bin/activate && uv pip install -e '.[test]'
python -m pytest            # offline: a fake engine, no model needed
ASR_MODEL_DIR=/path/to/models python -m meeting_asr   # serves on 127.0.0.1:8791
```

Settings, live and final presets, and the measured speed and accuracy: see `docs/asr-benchmark.md` and `docs/discord-voice-plan.md`.
