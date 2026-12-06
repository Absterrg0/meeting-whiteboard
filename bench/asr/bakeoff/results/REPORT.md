# ASR bake-off: speech-to-text for Kakashi on Hindi-English calls

Measured on kakashi-2 (8 vCPU, 32 GB, Intel Xeon with AVX2 and no AVX-512), 6 December 2026.
Today's production setup is the baseline: faster-whisper large-v3-turbo, int8, 6 threads, Silero
VAD, the vocabulary prompt and hotwords, language detection limited to en and hi, and the full
final pass after the call.

## The answer

The best setup is Groq's hosted whisper-large-v3-turbo with `language=en` and the service's
vocabulary prompt, sent as clips of about 10 s of speech during the call. Its live transcript keeps
97 of 99 answer-key facts at a mean WER of 13.3%. Today's live transcript keeps 89 of 99 at 21.7%.
Notes written by Claude straight from that live transcript passed all 50 notes checks, the same as
today's notes from today's full final pass. Its final pass through the service's own code (24 s
chunks) is also slightly better than today's: 96 of 99 facts at 12.4% WER against 96 of 99 at
14.0%, with Hindi CER 11.9% against 16.8%.

Groq needs almost no local compute (0.005 CPU-s per audio second for VAD and encoding, about 150 MB
for the worker), so a 2 vCPU / 4 GB box is enough. On the free tier it carries one call at a time,
for about 4.3 hours of calls a day.

Today's local setup is real time on this box only when the host is quiet. With 0% steal it ran at
RTF 0.33 live and 0.36 final. Under the 27% steal of one measured window, 8 busy processes got 1.9
CPUs, and it ran at 3.6 and 2.7, falling behind the call. Steal was at least 20% in 92% of the
5-second samples from 14:12 to 19:50 (mean 46%), and 0% after 19:52.

## Main table

WER is code-mixed word error rate on each call's whole transcript, per speaker. Hindi CER is the
character error rate on the Devanagari words only. Facts are answer-key facts kept in the
transcript. Notes checks grade the Claude notes (Sonnet 5.5, effort medium, the eval harness's
settings) written from that setup's final transcript. RTFs are wall time over audio time on this
box at 6 threads: "quiet" with 0% steal and 8 effective CPUs, "steal" with the steal shown.

Final transcript (the one the notes are written from), WER / Hindi CER in %:

| Setup | m1 standup | m2 planning | m3 customer | m4 technical | Facts kept | Notes checks | Live RTF | Final RTF |
|---|---|---|---|---|---|---|---|---|
| Today: local turbo, full final pass | 20.3 / 26.2 | 13.6 / 12.2 | 7.3 / (53.3) | 14.9 / 12.1 | 96/99 | 50/50 | 0.33 quiet, 3.60 at 27% steal | 0.36 quiet, 2.71 at 27% steal |
| Memory (today + per-speaker language memory) | not run | not run | not run | not run | | | as today | as today |
| Local large-v3 int8 | 25.4 / 35.3 | 19.1 / 23.1 | not run | not run | 39/43 | 22/23 | 0.86 quiet | 1.35 quiet |
| Local Hinglish (Trelis, CT2 int8) | 14.4 / 18.0 | 10.8 / 12.9 | 11.3 / (138) | not run | 60/62 | 34/35 | 0.71 quiet | 1.13 quiet |
| Local IndicConformer Hindi route | 43.6 / 79.2 | 42.8 / 92.0 | 16.7 / (127) | not run | 52/62 | 22/23 | 1.15 at 33% steal | 0.50 at 23% steal |
| **Groq turbo, en + vocab, 10 s live clips as the transcript** | 17.4 / 20.3 | 13.8 / 10.9 | 5.9 / 4.2 | 16.1 / 11.0 | **97/99** | **50/50** | 0.03 | none needed |
| Groq turbo, en + vocab, service final pass (24 s chunks) | 16.2 / 17.9 | 12.0 / 7.9 | 6.2 / 10.8 | 15.0 / 9.9 * | 96/99 | 49/50 | 0.03 | 0.16 to 0.37 |
| Groq large-v3, hi + vocab, service flow | 18.4 / 28.2 | 13.1 / 14.9 | 27.2 / (424) | 17.5 / 20.7 | 90/99 | 47/50 | 0.09 per utterance | 0.13 to 0.18 |

Live transcript (what the whiteboard sees during the call), WER / Hindi CER in %:

| Setup | m1 | m2 | m3 | m4 | Facts kept | Lag from speech to text |
|---|---|---|---|---|---|---|
| Today: local turbo, per utterance | 26.7 / 25.9 | 22.5 / 19.9 | 14.4 / (43.3) | 23.3 / 18.9 | 89/99 | 1.5 s p50, 2.7 s p90 after each utterance quiet; 15 s p50, 29 s p90 under steal, growing through the call |
| Local Hinglish, per utterance | 14.4 / 18.0 | 10.8 / 12.9 | 11.3 / (138) | not run | 60/62 | 34 s p50, 59 s p90 under steal |
| Groq turbo, 10 s clips | 17.4 / 20.3 | 13.8 / 10.9 | 5.9 / 4.2 | 16.1 / 11.0 | 97/99 | 5.4 s p50, 9.5 s p90 per second of speech |
| Groq turbo, 20 s clips | 14.7 / 14.4 | 12.5 / 8.6 | 5.5 / 5.0 | 16.3 / 11.2 | 97/99 | 12.5 s p50, 19.2 s p90 |
| Groq turbo, 30 s clips | 19.3 / 20.4 | 12.0 / 8.8 | 6.0 / 14.2 | 15.6 / 10.9 | 97/99 | 19.8 s p50, 29.0 s p90 |
| Groq large-v3, per utterance (service as is) | 23.6 / 39.3 | 17.6 / 26.7 | 21.6 / (276) | 20.8 / 26.5 | 86/99 | not measured in real time |

Notes on the tables:
- Hindi CER in brackets is not meaningful: m3 has only 29 Hindi words (Meera speaks English), so
  one script choice swings it past 100%. Means of Hindi CER below leave m3 out.
- Local large-v3, Hinglish and the conformer route ran with FINAL_ASR=gaps, so their final
  transcript is their live transcript. Today's final row is the full final pass.
- \* Groq turbo's m4 final went through the service's own final-pass code
  (`Engine.transcribe_track`) with VAD segments as the utterances, not through the full replay,
  to fit the free daily audio limit. On m1 the two ways agree: 20/21 facts at 17.2% WER against
  20/21 at 16.2%.
- Calls marked "not run" were dropped for time: under the steal of the afternoon, one Hinglish
  call took about 50 minutes per 6 minutes of audio, and m4 would have taken about 8 hours.
- Notes checks from the scripts themselves (the ceiling, measured on hp-5) were 49/50.

Script-neutral means: the consonant-skeleton WER (the `key` normalisation in `score.py`, which
gives "deploy" and "डिप्लॉय" the same key) counts a word as right in either script. Over the calls
each setup finished:

| Setup | Calls | Final facts | Mean final WER | Script-neutral WER | Mean Hindi CER (m1, m2, m4) | Live facts | Mean live WER | Script-neutral live WER |
|---|---|---|---|---|---|---|---|---|
| Today | m1 to m4 | 96/99 | 14.0 | 7.9 | 16.8 | 89/99 | 21.7 | 15.6 |
| Groq turbo, service final pass | m1 to m4 | 96/99 | 12.4 | 7.8 | 11.9 | | | |
| Groq turbo, 10 s live clips | m1 to m4 | 97/99 | 13.3 | 8.3 | 14.1 | 97/99 | 13.3 | 8.3 |
| Today | m1 to m3 | 61/62 | 13.8 | 7.2 | 19.2 (m1, m2) | 58/62 | 21.2 | 15.3 |
| Local Hinglish | m1 to m3 | 60/62 | 12.1 | 6.0 | 15.5 (m1, m2) | 60/62 | 12.1 | 6.0 |
| Groq turbo, service final pass | m1 to m3 | 61/62 | 11.5 | 6.7 | 12.9 (m1, m2) | | | |

The per-call tables with every metric (raw, transliterated and script-neutral WER and CER) are in
`results/tables.md`, generated from `results/part2.json`.

## Groq

Groq was run through the same audio (each speaker's track rebuilt from the Discord bursts, Silero
VAD with the service's presets) and graded by the same code. `groq_asr.py` keeps a per-model ledger
that paces requests under the free limits, logs every request and its `x-ratelimit-*` headers to
`~/bake/groq/requests.jsonl`, and waits and retries on a 429.

**Can Kakashi run on Groq alone, within the free limits?** Yes for one call at a time, and for
about 4 hours of calls a day.
- Live with 10 s clips uses about 465 requests and 4,800 billed audio seconds per hour of call.
  That is under the hourly cap of 7,200 s and averages 7.8 requests a minute, under 20.
- The daily caps then allow 2,000 / 465 = 4.3 call-hours by requests, or 28,800 / 4,800 = 6 by
  audio. Requests bind first.
- Two calls at once do not fit at any clip size: 2 x 4,800 = 9,600 s an hour at 10 s, 2 x 3,877 =
  7,754 at 20 s, and 2 x 3,702 = 7,404 at 30 s, all over 7,200. A second concurrent call needs
  the other model's separate budget (large-v3, which is less accurate) or a paid tier.
- A separate final pass on the same model adds about 200 requests and 3,950 billed seconds per
  call-hour, which cuts the day to about 3 call-hours and pushes a one-hour call past the hourly
  cap. It is not needed: the notes from the 10 s live transcript passed 50/50.
- The service's current live design (one request per utterance) does not fit. Each short
  utterance is billed as 10 s, which gave about 8,900 billed seconds and 720 requests per
  call-hour on m1.

**Accuracy against the best local setup.** The most accurate local model is the Hinglish
fine-tune: on m1 to m3 its transcript has a mean WER of 12.1% (6.0% script-neutral) and keeps 60
of 62 facts. Groq turbo's final pass is level with it: 11.5% (6.7% script-neutral), 61 of 62 facts.
Its 10 s live transcript is close behind at about 12.4% on those calls. But the Hinglish model
needs 3.1 to 6 CPU-s per audio second, so it is not real time on this box under steal, and its
final pass is slower than real time even on a quiet host. Against today, Groq's live pass is the
clear gain: 97 of 99 facts against 89, and 13.3% WER against 21.7%. On real human speech (Part 1),
Groq turbo's final pass scored 29.6% WER (14.8% script-neutral) against today's 35.0% (20.4%).

**Which settings worked best.** These were swept on m1 (Hindi-heavy) and m3 (an English-only
customer), in after-call mode:

| Model | language | prompt | m1 WER | m1 facts | m3 WER | Latin share of words on m1 |
|---|---|---|---|---|---|---|
| turbo | unset | none | 26.9 | 21/21 | | 16% |
| turbo | hi | none | 26.9 | 21/21 | | 16% |
| turbo | en | none | 79.7 | 10/21 | | 97% (translated) |
| turbo | unset | vocab | 16.5 | 21/21 | 11.1 | 28% |
| turbo | hi | vocab | 15.7 | 21/21 | 9.4 | 29% |
| **turbo** | **en** | **vocab** | **15.1** | **21/21** | **8.7** | 31% |
| large-v3 | unset or hi | none | 26.9 | 17/21 | | 15% |
| large-v3 | hi | vocab | 18.5 | 20/21 | 7.1 | 23% |
| large-v3 | en | vocab | 66.0 (14.2 script-neutral) | 21/21 | | 93% (romanised) |

- The prompt is the service's own `prompt:` line from `config/vocabulary.txt` (a code-mixed
  sentence) plus `Terms: <hotwords>`. It is what keeps English terms in Latin script. Without it
  Groq writes them in Devanagari ("री ट्राइ लॉजिक"), and with it "retry logic".
- `language=en` without a prompt translates the Hindi into English, and facts are lost. With the
  code-mixed prompt it keeps Hindi in Devanagari and English in Latin, and it was the best of the
  six settings on both calls.
- `language=hi` is unsafe for English speakers. With 24 s chunks, large-v3 wrote Meera's English in
  Devanagari (m3 Hindi CER 424%).
- Chunk length matters more than any setting. One request per speaker track (up to 9 minutes)
  dropped text. On m2, 99 of Aarav's 475 words were deleted, against 7 with 30 s clips. Keep every
  request at 30 s or less.

**Live clip size.** All runs used turbo, `en`, with the vocab prompt, on all four calls. A clip
closes at that much speech, or that long after its first word, whichever comes first. Lag is from
the moment each second of speech is said to its text arriving, with the measured request latency
and the 20-per-minute limit applied on the call's own timeline. Whiteboard rendering is not
included.

| Clip size | Requests per call-hour | Billed s per call-hour | Request latency p50 / p90 | Lag p50 / p90 | Lag of a phrase's end p50 / p90 | Live facts | Mean live WER | Script-neutral |
|---|---|---|---|---|---|---|---|---|
| 10 s | 465 | 4,794 | 0.33 / 0.37 s | 5.4 / 9.5 s | 3.7 / 8.7 s | 97/99 | 13.3 | 8.3 |
| 20 s | 313 | 3,877 | 0.35 / 0.42 s | 12.5 / 19.2 s | 12.0 / 18.9 s | 97/99 | 12.2 | 8.0 |
| 30 s | 246 | 3,702 | 0.34 / 0.42 s | 19.8 / 29.0 s | 19.3 / 28.4 s | 97/99 | 13.2 | 9.2 |

Accuracy does not change with clip size (97/99 facts in every case, WER 12.2 to 13.3%). Lag scales
with it, because the wait for the clip to fill is almost all of the lag; Groq answers in about a
third of a second. Recommended: 10 s clips. They give a 5 s median lag, fit the hourly limit for
one call, and cost 1.5 times the requests of 30 s clips. The next step for lower lag at no extra
cost is to close a clip at a pause of a second or more as well as at 10 s. That was planned but
not measured here.

Groq usage in this run, all within the per-model daily caps (2,000 requests, 28,800 s). Requests
include the attempts that got a 429:

| Model | Requests | Audio seconds sent | Billed seconds | 429s |
|---|---|---|---|---|
| whisper-large-v3-turbo | 1,434 | 21,138 | 25,435 | 10 |
| whisper-large-v3 | 1,239 | 15,064 | 20,257 | 70 |

All 429s were per-minute request limits. Groq counts bursts more tightly than a sliding minute, so
the ledger now also spaces requests 3.1 s apart. Each 429 waited the 3 s Groq asked for and
resumed. The rate-limit headers report requests only, not audio seconds.

## Speed on this box

Part 1 clips (the first 15 segments, 96 s), run one at a time with nothing else running. The
effective CPUs are from `cpuprobe.py` (8 busy processes for 12 s) just before and after each run.

| Setup | Threads | Live RTF | Final RTF | CPU-s per audio s, live / final | Steal | Effective CPUs | Peak RSS |
|---|---|---|---|---|---|---|---|
| Today (run 1) | 6 | 3.60 | 2.71 | 2.01 / 2.25 | 27% | 1.9 to 3.4 | 2.0 GB |
| Conformer route | 6 | 1.15 | 0.50 | 2.03 / 1.45 | 33%, 23% | 3.2 to 7.9 | 3.0 GB |
| Large-v3 | 6 | 0.86 | 1.35 | 3.74 / 5.86 | 0% | 7.8 to 8.0 | 4.4 GB |
| Hinglish | 6 | 0.71 | 1.13 | 3.09 / 4.88 | 0% | 8.0 | 4.3 GB |
| Today (run 2) | 6 | 0.33 | 0.36 | 1.48 / 1.64 | 0% | 8.0 | 2.0 GB |
| Today | 2 | 0.41 | 0.49 | 0.83 / 0.96 | 0% | 8.0 | 2.0 GB |
| Groq turbo | 1 | 0.03 | 0.16 to 0.37 | 0.005 | any | any | 0.15 GB worker |

Today through the whole service flow on m1 at 6 threads, quiet host: each live utterance took
1.5 s at p50 and 2.7 s at p90 (max 6.4 s), and the final pass took 137 s for the 6-minute call
(0.38 of its length). Under the afternoon's steal (2 threads, with 4 other jobs running), the same
call took 15 s at p50 and 29 s at p90 per utterance, and the final pass took 1,493 s (4.1 times
the call). On m4, utterances waited up to 102 s, and the final pass took 8,788 s for a 28-minute
call.

**Real time on 8 vCPU?** Today's setup needs 1.5 to 2.0 CPU-s per second of speech at 6 threads,
or 0.83 at 2 threads. With the host quiet it is three times faster than real time. With the steal
seen for most of the day it gets about 2 CPUs across the whole box, and a single 6-thread process
got about 0.5 CPU, because its lock-step threads wait on descheduled vCPUs. It then falls behind
during the call, and its live lag grows. So it is not reliably real time on this box. The local
alternatives need 3 to 6 CPU-s per audio second and are worse. Groq's speed does not depend on
the box.

## Part 1: real human speech (MUCS 2021, part a, 10 recordings, 12.1 min)

| Setup | Mode | WER | CER | Script-neutral WER | English terms kept |
|---|---|---|---|---|---|
| Groq turbo, en + vocab | final | 29.6 | 19.6 | 14.8 | 92.5% |
| Groq large-v3, hi + vocab | final | 33.2 | 27.2 | 19.7 | 87.2% |
| Today | final | 35.0 | 24.0 | 20.4 | 93.0% |
| Memory | final | 34.9 | 23.9 | 20.4 | 93.0% |
| Local Hinglish | live | 41.3 | 36.4 | 31.2 | 86.1% |
| Groq large-v3, hi + vocab | live | 48.4 | 39.1 | 35.4 | 71.7% |
| Local large-v3 | live | 54.6 | 44.6 | 41.8 | 73.3% |
| Today | live | 55.7 | 43.0 | 41.3 | 79.9% |
| Conformer route | live | 67.9 | 60.2 | 55.9 | 33.2% |

Live is scored per segment, and final per recording, because the final pass glues segments
(trap 3). Compare setups within a mode, not live against final. Groq turbo live on Part 1 was left
out to keep turbo's daily audio budget for the live clip sizes.

## What the free fixes buy

Two of the three are already on in the service: the vocabulary prompt and hotwords, and language
detection limited to en and hi. The third, per-speaker language memory in the final pass, adds
nothing measurable: on real speech the final WER was 34.9% with it and 35.0% without. It was not
run on the calls. The vocabulary prompt matters a lot for Groq, where it is not on by default: m1
WER 26.9% without it and 15.1% with it.

## Fixes made on the way

- **The Hinglish model's empty output.** The handover's fix (suppressing `<|mixedcode|>`) did not
  work: all three test clips came back empty. CTranslate2 echoes the prompt tokens after the
  language token into the result, so 51866 came back as the first output id, was read as a 30.02 s
  timestamp, and the text was dropped as past the end of the audio. `engines.py` now removes the
  token from the result. Tested on three clips before queueing, and they came back as clean
  Hinglish.
- **Part 1 final scoring.** The final pass glues a recording's segments, so per-segment scoring
  reported 83 empty segments and a WER of 136%. Final mode is now scored per recording.
- **Grader.** `grade.py transcript` now reports CER, script-neutral CER, and Hindi CER (Devanagari
  words only), as well as WER.

## How the scores were made

The four calls are the fabricated Discord calls built on hp-5 (51.4 minutes, edge-tts hi-IN
voices, Opus round trip, room and keyboard noise, three overlaps in m1 and one in m4). m1 and m2
are shorter than their targets: 6.0 and 9.1 minutes, against 8 and 12. Transcripts are aligned to
the script by words per speaker, not by time. Raw WER and CER count a word in the other script as
wrong. The transliterated scores map Devanagari to ISO 15919 and fold to ASCII. The script-neutral
scores compare consonant skeletons, so "deploy" and "डिप्लॉय" match. Hindi CER keeps only the
Devanagari words of the script and of the transcript.

## Spend

Anthropic notes calls: $1.2184 of the $2.00 cap, 27 calls in all (4 on hp-5 for $0.1682, 23 here
for $1.0502). Each call is logged in `results/spend.md`. No usage limit was hit. Groq Whisper calls
are free-tier, with the usage above. Calls to Groq's gpt-oss-120b made before the scope change cost
$0 and are not reported.

## Limits of the test

- The calls are synthetic: two TTS voices with pitch shifts, read at an even pace. Real speakers
  are harder, which is why Part 1 matters. On Part 1 every setup's WER is about twice its WER on
  the calls.
- Hinglish, local large-v3 and the conformer route have no m4. Memory has no calls. Groq turbo's
  service flow has no m4 through the full replay.
- Speed varies with the host. The same run went from RTF 3.6 to 0.33 within 20 minutes as steal
  went from 27% to 0%. The quiet numbers are the best case.
- The live lag for Groq is computed from measured request latencies on the call's own timeline. It
  was not a wall-clock replay at real speed, and it does not include the whiteboard agent's own
  time.
- The Groq free-tier limits are the ones the owner read from the console. Whether the daily window
  rolls or resets at a fixed hour was not checked; the ledger assumed a rolling 24 hours.

## Recommendation

Move the speech-to-text to Groq whisper-large-v3-turbo, keep the 2 vCPU / 4 GB box, and keep the
notes on Claude.
- Live: per speaker, close a clip at 10 s of speech or 10 s after its first word, and send it with
  `language=en` and the vocabulary prompt (`prompt:` line plus `Terms:`).
- After the call: use the live transcript (FINAL_ASR=gaps) for the notes. The notes from it passed
  50/50 checks, and a second pass would cut the free tier to about 3 call-hours a day.
- If a final pass is wanted on a paid tier, use the service's 24 s chunks, never long chunks.
- Keep the local turbo engine as a fallback for a 429 that will not clear, or for a second
  concurrent call. It is real time on a quiet host only, and on 2 vCPUs only at 2 threads with no
  steal.
- Before switching, run one real call through it. Sending call audio to Groq makes Groq a
  processor of the calls, which the owner should accept knowingly.

The change, described and not deployed:
- `asr/meeting_asr/engine.py`: add a Groq backend. It is a subclass whose `decode_window` sends the
  window to `/openai/v1/audio/transcriptions` (`verbose_json`, `temperature=0`, the language and
  prompt above, at most 30 s per request), as `GroqEngine` in `bench/asr/bakeoff/engines.py` does.
  Add a shared rate ledger (`groq_asr.Ledger`), and select it with `ASR_BACKEND=groq`.
- The Node live queue: batch a speaker's utterances into 10 s clips before calling the worker.
  Today it sends one request per utterance, which Groq bills at 10 s minimum each.

## Files

`bench/asr/bakeoff/`:
- `groq_asr.py`: Groq live, after-call, service final pass, plan, relag, usage.
- `engines.py`: adds `GroqEngine` and the Hinglish fix.
- `table.py`, `report_tables.py`: aggregation.
- `speed.sh`, `cpuprobe.py`: speed.
- `run_notes.sh`: notes calls with the spend cap.
- `results/`: this report, the tables, the graded JSON and the spend log.

Transcripts, audio, models and Part 1 outputs stay on kakashi-2 under `~/bake`.
