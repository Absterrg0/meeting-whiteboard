# Local transcription benchmark

What it costs to transcribe KNOWIDEA's calls locally on hp-4, and how well it works on English, Hindi and mixed Hindi-English speech. Measured before the Discord part was built, then again after fixes to the engine. The tables below are from the final run of the code in this branch.

<!-- RESULTS -->

## Setup

- Machine: hp-4, `Intel(R) Xeon(R) Processor @ 3.20GHz`, 16 vCPUs with AVX2 but no AVX-512 or VNNI, 31 GB RAM. Every run is pinned to 6 cores (`taskset -c 0-5`), with `cpu_threads=6`, like the container (`cpus: 6`). Nothing else heavy ran on the machine during the final run.
- faster-whisper 1.2.1, CTranslate2 4.9.2 (MKL, AVX2 path), onnxruntime 1.32 (Silero VAD v6).
- Models: `large-v3-turbo` = [mobiuslabsgmbh/faster-whisper-large-v3-turbo](https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo) (faster-whisper's own alias), `small` = [Systran/faster-whisper-small](https://huggingface.co/Systran/faster-whisper-small). Both loaded with `compute_type=int8`.
- The engine is the service's own code (`asr/meeting_asr/engine.py`) with the service's presets (`asr/meeting_asr/presets.py`) and the team vocabulary (`config/vocabulary.txt`).

### Data

30 clips per set, chosen with fixed seeds by `bench/asr/prepare.py`. Each clip's source is in `refs.jsonl`.

| Set | Source | Clips | Audio |
|---|---|---|---|
| english | [FLEURS](https://huggingface.co/datasets/google/fleurs) `en_us` dev split (`data/en_us/audio/dev.tar.gz`), CC BY 4.0. Read Wikipedia sentences. One recording per sentence. | 30 | 4.8 min |
| hindi | FLEURS `hi_in` dev split, same. | 30 | 5.6 min |
| mixed | MUCS 2021 Hindi-English code-switching test set, as mirrored at [dianavdavidson/MUCS-Hinglish](https://huggingface.co/datasets/dianavdavidson/MUCS-Hinglish) (`data/test-00000-of-00002.parquet`), CC BY 4.0. Spoken-tutorial lectures: Hindi with English technical terms. Clips with 15% to 60% English words, at most 3 per speaker. | 30 | 3.2 min |

The mixed set is the closest public match to a KNOWIDEA call: Hindi sentences carrying English technical words. Its references write Hindi in Devanagari and most English words in Latin script, but not consistently ("प्रेजैटेशन" next to "impress"). Some clips also start or end a few words away from their reference. Its WER is therefore inflated for every configuration alike. Compare configurations on it, and don't read the absolute number as the error rate.

### Metrics

- **RTF** (real-time factor): processing time divided by audio length, for the whole set. Below 1 is faster than real time. Live: each clip on its own, as the service transcribes one utterance at a time. Final: all 30 clips of a set as one speaker's track, 2 s apart, as the final pass sees a speaker.
- **Per-utterance time**: live only. Seconds from handing a clip to the engine to getting text back. This is the delay a line adds after its speaker pauses, when nothing else is queued.
- **WER / CER**: word and character error rate over the whole set as one text. Normalisation: lowercase, Unicode punctuation and symbols removed. Devanagari vowel signs are kept, since dropping them, as Whisper's own normaliser does, would hide Hindi errors.
- **English terms kept** (mixed set): of the reference's Latin-script words of 3+ letters, the share that appears in the output in Latin script. This measures whether "deploy", "pipeline" or "Kurama" survive as written, which is what the doc needs.
- **Script of output words**: share of output words in Latin, Devanagari or Arabic script.
- **Peak RSS**: `ru_maxrss` of the process (model, VAD, all buffers).

## Re-running

```bash
# Python env for the benchmark (the service's Docker image installs the same faster-whisper)
uv venv .venv && . .venv/bin/activate
uv pip install "faster-whisper==1.2.1" jiwer soundfile pyarrow huggingface_hub

# Models into ./models (free, no account)
python -c "from huggingface_hub import snapshot_download as d; [d(r, cache_dir='models') for r in ['mobiuslabsgmbh/faster-whisper-large-v3-turbo','Systran/faster-whisper-small']]"

# Data: downloads ~860 MB of FLEURS and MUCS into ./raw, writes ./samples
python -I bench/asr/prepare.py --raw raw --out samples --per-set 30

# The whole matrix, one process per configuration, pinned to 6 cores (about 75 minutes on hp-4)
PYTHON=$PWD/.venv/bin/python bench/asr/run_all.sh samples models results

# Tables
python -I bench/asr/report.py results/results.jsonl

# One configuration
taskset -c 0-5 python -I bench/asr/run.py --samples samples --model-dir models --model large-v3-turbo \
  --set mixed --preset live --vocab config/vocabulary.txt --hyps /tmp/mixed-live.jsonl
```

`run.py` options for the variants: `--no-trim` (pad every window to 30 s), `--pad-features`, `--languages auto|hi|en,hi`, no `--vocab`.
