# meeting_asr

The local transcription worker used by the Discord meeting service. Node starts it as a child process (`src/voice/asrClient.ts`); it listens on 127.0.0.1 only.

```bash
uv venv .venv && . .venv/bin/activate && uv pip install -e '.[test]'
python -m pytest            # offline: a fake engine, no model needed
ASR_MODEL_DIR=/path/to/models python -m meeting_asr   # serves on 127.0.0.1:8791
```

Settings, live and final presets, and the measured speed and accuracy: see `docs/asr-benchmark.md` and `docs/discord-voice-plan.md`.

## Groq (ASR_BACKEND=groq)

With `ASR_BACKEND=groq` the worker sends the speech to Groq's hosted Whisper instead of running a model (`meeting_asr/groq.py`, `meeting_asr/backend.py`). Silero VAD still runs here, so only speech is sent and billed. Requests go to whisper-large-v3-turbo with `language=en` and the vocabulary prompt (its `prompt:` line plus `Terms:`), then to whisper-large-v3 when turbo's free budget is used up, then to the local model, which is loaded only when it is first needed (`ASR_FALLBACK=local`).

`RateLedger` keeps the free tier's per-model buckets in one JSON file under a lock (`ASR_GROQ_LEDGER`): 2,000 requests and 28,800 audio seconds a day, refilled continuously, 7,200 audio seconds an hour, 20 requests a minute and at least 3.1 s between requests, with each request billed as at least 10 s. Every reply's `x-ratelimit-remaining-requests` and every 429's message correct it. `/health` reports the budget left and the clip stretch it implies.

`POST /v1/clip` takes several stored utterances, of one speaker or of several, and sends them as one request: each speaker's speech together, 1 s of silence between speakers, split back by word timestamps. Node's clip batcher (`src/voice/clipper.ts`, `LIVE_CLIP`) decides what goes into a clip. Measurements and the recommended settings: `bench/asr/bakeoff/results/GROQ-BUDGET.md`.
