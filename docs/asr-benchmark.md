# Local transcription benchmark

What it costs to transcribe KNOWIDEA's calls locally on hp-4, and how well it works on English, Hindi and mixed Hindi-English speech. Measured before the Discord part was built, then again after fixes to the engine. The tables below are from the final run of the code in this branch.

## Summary

- **Turbo keeps up in real time on 6 threads, with room to spare.** The live pass runs at RTF 0.27 to 0.32, so about 3 times faster than speech. An utterance's text is ready 1.7 to 3.3 s (median) after its speaker pauses, at most 6.6 s.
- **Memory is far under budget.** The worker peaks at 1.8 to 2.2 GB. The whole container (worker, Node, bot, session) peaked at **2.06 GB** of its 5 GB limit in the end-to-end run below.
- **This only holds because the engine does not pad short utterances to 30 s.** Whisper's encoder always sees a 30 s window, and on this CPU (AVX2, no AVX-512) one turbo window costs about 12 s at 6 threads. Padded the standard way, the live pass runs at RTF 0.58 to 0.87, and every 3 s utterance costs 12 s. The engine encodes the utterance plus 3 s of real silence instead, and uses that one encoding for language detection and decoding.
- **Accuracy:** English is good (WER 7%). Hindi gets most words right but spells many differently (WER 35%, CER 17%). On code-mixed speech, 73% of English terms come out in Latin script with the team vocabulary prompt, and 50% without it. Details in "Where turbo struggles".
- **The final pass costs RTF 0.34 to 0.54 and gains little over live on this data.** WER changes 7.0 to 8.1% on English, 34.7 to 34.5% on Hindi, and 49.3 to 45.5% on mixed. Differences of about 2 points are within run-to-run noise. It is still worth running: it covers utterances the live pass skipped or failed, and costs a few minutes after a call.
- **small is not a fallback for these calls.** It is not faster here (final RTF 0.75 to 0.83, beam search on its 12-layer decoder), and on Hindi and mixed speech its WER is 56 to 84%. With the Hindi prompt it even writes Devanagari over English audio (live English WER 63%).
- **Recommendation:** large-v3-turbo int8 for both passes, as built. If hp-4 gets busier, the first thing to cut is the final pass (RTF about 0.5), not the live model.

## Results

All numbers are for the code in this branch. Rows marked "context" are the earlier final-pass setting (each chunk prompted with the previous chunk's text), kept for comparison. The small model's final rows were measured with that setting too.

| Model | Set | Pass | Audio | RTF (6 threads) | Per-utterance time p50 / max | WER | CER | English terms kept | Script of output words | Peak RSS |
|---|---|---|---|---|---|---|---|---|---|---|
| large-v3-turbo | english | live | 4.8 min | 0.29 | 2.37 s / 5.32 s | 7.0% | 2.7% |  | latin 98%, other 2% | 1.90 GB |
| large-v3-turbo | english | final | 4.8 min | 0.54 |  | 8.1% | 3.5% |  | latin 98%, other 2% | 2.17 GB |
| large-v3-turbo | hindi | live | 5.6 min | 0.32 | 3.27 s / 6.59 s | 34.7% | 16.9% |  | devanagari 90%, arabic 5%, latin 2%, other 2% | 1.97 GB |
| large-v3-turbo | hindi | final | 5.6 min | 0.47 |  | 34.5% | 19.4% |  | devanagari 94%, latin 4%, other 2% | 2.05 GB |
| large-v3-turbo | mixed | live | 3.2 min | 0.27 | 1.67 s / 4.34 s | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | 1.82 GB |
| large-v3-turbo | mixed | final | 3.2 min | 0.34 |  | 45.5% | 34.1% | 63.2% | devanagari 70%, latin 28%, other 2% | 2.04 GB |
| small | english | live | 4.8 min | 0.22 | 1.4 s / 5.92 s | 62.8% | 53.2% |  | latin 59%, devanagari 40%, other 1% | 0.70 GB |
| small | english | final | 4.8 min | 0.12 |  | 11.9% | 6.1% |  | latin 99%, other 1% | 0.86 GB |
| small | hindi | live | 5.6 min | 0.19 | 1.88 s / 6.27 s | 56.4% | 27.8% |  | devanagari 100% | 0.79 GB |
| small | hindi | final | 5.6 min | 0.75 |  | 77.7% | 56.5% |  | devanagari 58%, latin 41%, other 1% | 1.26 GB |
| small | mixed | live | 3.2 min | 0.26 | 1.38 s / 3.78 s | 81.8% | 66.7% | 4.3% | devanagari 96%, latin 2%, other 2% | 0.70 GB |
| small | mixed | final | 3.2 min | 0.83 |  | 84.3% | 68.1% | 37.6% | latin 63%, devanagari 34%, other 3% | 1.26 GB |

### What each choice buys (turbo)

"default" is the service's setting. "fullwindow": every utterance padded to Whisper's 30 s window. "padfeatures": padding the log-mel features with zeros (faster-whisper's own way) instead of the audio with silence. "autolang": Whisper's language detection over all languages. "hi-only": language forced to Hindi. "novocab": no vocabulary prompt or hotwords. "context": final pass with the previous chunk as the prompt.

| Variant (turbo) | Set | RTF | WER | CER | English terms kept | Script of output words | Detected |
|---|---|---|---|---|---|---|---|
| live: default | english | 0.29 | 7.0% | 2.7% |  | latin 98%, other 2% | en 30 |
| live: fullwindow | english | 0.58 | 11.7% | 6.0% |  | latin 94%, devanagari 4%, other 2% | en 30 |
| live: default | mixed | 0.27 | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | hi 30 |
| live: fullwindow | mixed | 0.87 | 45.7% | 33.7% | 75.2% | devanagari 68%, latin 29%, other 2% | hi 30 |
| live: default | hindi | 0.32 | 34.7% | 16.9% |  | devanagari 90%, arabic 5%, latin 2%, other 2% | hi 30 |
| live: autolang | hindi | 0.25 | 34.7% | 17.0% |  | devanagari 90%, arabic 5%, latin 2%, other 2% | hi 22, ur 8 |
| live: default | mixed | 0.27 | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | hi 30 |
| live: autolang | mixed | 0.27 | 48.8% | 35.5% | 73.5% | devanagari 64%, latin 33%, other 2%, arabic 1% | hi 23, ur 7 |
| live: default | mixed | 0.27 | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | hi 30 |
| live: padfeatures | mixed | 0.29 | 57.3% | 42.9% | 73.5% | devanagari 65%, latin 32%, other 2% | hi 29, en 1 |
| live: default | mixed | 0.27 | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | hi 30 |
| live: novocab | mixed | 0.27 | 56.5% | 40.9% | 50.4% | devanagari 74%, latin 23%, other 3% | hi 30 |
| live: default | mixed | 0.27 | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | hi 30 |
| live: hi-only | mixed | 0.27 | 50.4% | 36.5% | 73.5% | devanagari 65%, latin 33%, other 2% | hi 30 |
| final: default | english | 0.54 | 8.1% | 3.5% |  | latin 98%, other 2% | en 30 |
| final: context | english | 0.57 | 8.3% | 3.8% |  | latin 98%, other 2% | en 30 |
| final: default | hindi | 0.47 | 34.5% | 19.4% |  | devanagari 94%, latin 4%, other 2% | hi 29, None 1 |
| final: context | hindi | 0.52 | 36.7% | 20.9% |  | devanagari 95%, latin 3%, other 2% | hi 29, None 1 |
| final: default | mixed | 0.34 | 45.5% | 34.1% | 63.2% | devanagari 70%, latin 28%, other 2% | None 16, hi 14 |
| final: context | mixed | 0.34 | 47.9% | 36.1% | 65.0% | devanagari 70%, latin 28%, other 2% | hi 16, None 14 |

### End to end, in the container

`scripts/voice-offline-demo.ts`, run inside the Docker image with `mem_limit: 5g` and `cpus: 6`. Three speakers (Hindi, English and code-mixed clips from the sets above) take 12 turns at real speed: 130 s of call, through the segmenter, live ASR, session, checkpoints, empty-channel stop and final pass. Full output: `bench/asr/results/container-demo.txt`.

| Measure | Value |
|---|---|
| Live: last line ready after the last word | 2.2 s |
| Final pass for 130 s of call | 49.5 s (RTF 0.38) |
| Lines, live / final | 12 / 12, each on the right speaker and turn |
| Rough WER (both passes) | 31.5% |
| cgroup `memory.peak` (everything in the container) | 2064 MB of 5120 MB |
| Worker / Node RSS at peak | 2059 MB / 96 MB |

**hp-4 is a shared VM.** Two other runs of the same demo happened while the hypervisor was taking 21 to 28% of the VM's CPU (`st` in vmstat). The container then got about 1.3 CPUs instead of 6. Live transcription fell 185 to 208 s behind, and the final pass took 540 to 750 s. No line was lost: the queue only grew. The numbers above and in the tables were measured with steal near 0. If calls happen while the host is busy, expect lines to arrive late. `GET /meetings/:id` shows the lag as `live.lagSec`.

## Where turbo struggles (English and Hindi mixed)

From the hypotheses in `bench/asr/results/hyps/`:

- **Hindi spelling.** CER (17%) is half the WER (35%): most words are heard right but spelled differently. Examples: उप्योग for उपयोग, लडाई for लड़ाई, missing nuktas and chandrabindus, and इस्थान for स्थान. A reader understands them, but word matching does not.
- **English terms in Hindi sentences.** With the vocabulary prompt, about 3 in 4 English terms stay in Latin script ("text box", "online test pass", "Synaptic", though "package" was heard as "Packet"). The rest are written in Devanagari (टेक्स for text) or misheard (Impress questions). Without the prompt it is 1 in 2. The final pass's beam search keeps fewer in Latin (63%) than the live pass (73%).
- **Proper nouns and rare words.** "Javanese" becomes "Japanese", "Gingrich" becomes "Grinkich", "Bachmann" becomes "Batch Man". Team names belong in `config/vocabulary.txt`.
- **Urdu script.** Whisper's own detection labels Hindi as Urdu for 8 of 30 Hindi clips and 7 of 30 mixed clips. Detection is limited to en and hi, but one Hindi clip still came out entirely in Urdu script with the language set to Hindi. The LLM that writes the doc reads it; a person reading the transcript may not.
- **Prompt leakage.** When an utterance starts unclearly, Whisper sometimes copies the start of the vocabulary prompt ("आज हम") into the line. The small model does this badly. Keep the prompt short and in the calls' own style.
- **Loops on short unclear clips.** A phrase can repeat until the token limit ("text को एक text box बनाए, ..."). Repeats are cut to one copy in code, and the repetition threshold is set for Devanagari (see the plan), but a sentence can still be repeated once.
- **Reference noise.** The mixed set's references don't always match the audio (some clips start or end a few words away), so its WER overstates the errors. The English set, read Wikipedia sentences, is easier than a real call. Expect worse numbers on cross-talk, laptop microphones and Discord's Opus compression, which this benchmark did not include.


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

# Tables (the run in this branch is in bench/asr/results/)
python -I bench/asr/report.py results/results.jsonl

# One configuration
taskset -c 0-5 python -I bench/asr/run.py --samples samples --model-dir models --model large-v3-turbo \
  --set mixed --preset live --vocab config/vocabulary.txt --hyps /tmp/mixed-live.jsonl
```

`run.py` options for the variants: `--no-trim` (pad every window to 30 s), `--pad-features`, `--languages auto|hi|en,hi`, `--context` (final pass), no `--vocab`.

The end-to-end run in the container (needs the samples and the models from above):

```bash
docker compose -f docker-compose.yml -f docker-compose.host-network.yml run --rm -e HF_HUB_OFFLINE=1 \
  -v $PWD/samples:/samples:ro -v $PWD/models:/models:ro kakashi \
  node dist-voice/scripts/voice-offline-demo.mjs --samples /samples --turns 12
```
