# Groq's free tier: more call-hours a day, and where the live pipeline spends

Measured on kakashi-2, 7 December 2026, on the four fabricated calls (m1 to m4, 51.4 minutes) and
graded with the bake-off's own code (`grade.py`). Follows `REPORT.md`. The harness is
`groq_policy.py`; the change it measured is on branch `kurama/groq-asr`, off by default.

## The answer

Pack every speaker's pending speech into one request, close a clip at a 1 s pause once it holds
5 s of speech, stretch the clip wait as the day's budget runs low, and let whisper-large-v3 take
over when turbo's budget is gone. On turbo alone that sustains **8 call-hours a day** (6 at fixed
10 s clips), against 4.3 in `REPORT.md`, at the same accuracy: 95 to 98 of 99 facts and 12.4 to
13.0% WER in every turbo setting measured, against 97/99 and 13.3% for per-speaker 10 s clips.
Median lag is 6.6 s while the budget is healthy, rising to about 9 to 11 s when it stretches.
With large-v3 behind it, the free tier carries about **18 call-hours a day**, but past about 8
hours a growing share of the calls runs on large-v3, which keeps only 92 of 99 facts.

Recommended default (all behind flags; production is unchanged until they are set):

```
ASR_BACKEND=groq  GROQ_API_KEY=...  ASR_GROQ_MODELS=turbo,large-v3  ASR_GROQ_LANGUAGE=en
ASR_FALLBACK=local  ASR_GROQ_STRETCH=0.5:1,0.25:1.5,0:2
LIVE_CLIP=pack  (wait 10 s, max 28 s, close at a 1 s pause with 5 s of speech, tiny clips wait 20 s)
LIVE_CLIP_CONTEXT=on  FINAL_ASR=gaps  MAX_CONCURRENT_MEETINGS=1
```

## What the free tier really is

The daily request limit is not a 24-hour window. It is a bucket of 2,000 that refills
continuously: every reply's `x-ratelimit-reset-requests` grows by exactly 43.2 s per request
(86,400 / 2,000), and a model of a bucket refilled at that rate predicts all 2,673 logged values
of `x-ratelimit-remaining-requests` within two requests. So a heavy day borrows from the next
one, a quiet night refills it, and the sustained rate is 2,000 requests a day per model. The
headers say nothing about audio seconds; the ledger treats the audio limits as buckets too (a 429
on them would correct it, and none was hit). Two models, whisper-large-v3-turbo and
whisper-large-v3, each have their own buckets.

The bake-off's ledger assumed a rolling 24-hour window, so it would have refused requests the
service was still allowed. The new `RateLedger` (`asr/meeting_asr/groq.py`) keeps the buckets
in one file under a lock, takes the remaining requests from every reply, and parses a 429's
"Limit N, Used M" for the audio limits.

## How the clips were measured

The unit is the utterance as Node's segmenter makes it (speech until 0.8 s of silence, at most
28 s), rebuilt from each speaker's Silero VAD spans; Node has it 0.8 s after it ends. A policy
decides which utterances go into one request and when it is sent. `groq_policy.py plan` counts
requests and billed seconds (each request billed at least 10 s) and simulates lag: a clip is sent
when it is due, at least 3.1 s after the previous request and within 20 a minute, and answered
after its measured latency (0.35 s where none was measured). Lag is from each second of speech to
its text arriving, pooled over all four calls, p50 and p90. `run` sends the clips to Groq,
`grade` and `table` grade them. Call-hours a day is the lower of 2,000 / requests per call-hour
and 28,800 / billed seconds per call-hour, one call at a time.

This simulator is stricter than the one in `REPORT.md` (0.8 s to detect the end of speech
instead of 0.5 s, and the 3.1 s spacing), so the report's 10 s clips measure 7.3 s p50 and
12.9 s p90 here instead of 5.4 and 9.5, and 423 requests per call-hour instead of 465.

Policies: `spk` is one clip per speaker; `pack` is one clip for everyone, each speaker's speech
together and 1 s of silence between speakers, split back by word timestamps. `wait` is the most
time after a clip's first word, `max` the most audio, `pause` closes a clip at that much silence
once it has `min` seconds of speech, and a clip with less than `min` waits up to `tw` instead.

## Part A results

Turbo, `language=en`, vocabulary prompt, unless the row says otherwise. Requests, billed seconds,
call-hours a day and lag come from the policy on all four calls (lag with each clip's measured
latency). Facts, WER (mean of the four calls), script-neutral WER and Hindi CER (m1, m2, m4) are
from the Groq transcripts. Misattributed words are words in the right place under the wrong
speaker (all speakers aligned in time order); a few come from line timing alone, as the
per-speaker rows show, where one speaker's track cannot hold another's words.

| Setup | Requests / call-h | Billed s / call-h | Call-h a day (turbo) | Lag p50 / p90 (s) | Facts | WER | Script-neutral WER | Hindi CER | Misattributed |
|---|---|---|---|---|---|---|---|---|---|
| Per speaker, 10 s clips (REPORT.md's setup) | 423 | 4,702 | 4.7 | 7.3 / 12.9 | 97/99 | 13.3 | 8.3 | 14.1 | 5 / 5,185 |
| Per speaker, 20 s clips (REPORT.md) | 335 | 3,987 | 6.0 | 14.4 / 19.3 | 97/99 | 12.2 | 8.0 | 11.4 | 12 / 4,855 |
| Per speaker, 30 s clips (REPORT.md) | 277 | 3,780 | 7.2 | 22.7 / 28.4 | 97/99 | 13.2 | 9.2 | 13.4 | 17 / 4,602 |
| 1. Packed, 10 s wait | 388 | 4,352 | 5.2 | 6.9 / 12.8 | 97/99 | 12.9 | 8.3 | 13.0 | 1 / 5,219 |
| 2. Per speaker, 10 s, 1 s pause, tiny clips (under 3 s) wait 20 s | 407 | 4,546 | 4.9 | 5.6 / 14.6 | 97/99 | 12.8 | 8.3 | 12.8 | 2 / 5,190 |
| 1+2. Packed, 10 s, 1 s pause, 5 s minimum, tiny wait 20 s | 322 | 3,805 | 6.2 | 6.6 / 14.1 | 95/99 | 12.9 | 8.2 | 12.8 | 3 / 5,208 |
| 1+2+5. The same, previous text in the prompt | 322 | 3,805 | 6.2 | 6.6 / 14.0 | 96/99 | 13.0 | 7.8 | 13.4 | 3 / 5,235 |
| 3. Stretched 1.5x: 15 s, 8 s minimum, tiny wait 25 s | 242 | 3,404 | 8.3 | 9.2 / 16.8 | 98/99 | 12.4 | 8.1 | 11.7 | 6 / 5,204 |
| 3. Stretched 2x: 20 s, 10 s minimum, tiny wait 40 s (plan only) | 196 | 3,388 | 8.5 (audio binds) | 11.4 / 19.4 | | | | | |
| 3. Adaptive (1x above 50% of the day's budget, 1.5x above 25%, else 2x), turbo only | 196 to 322 | 3,388 to 3,805 | **8** sustained | 6.6 / 14.1 while healthy | as the rows above | | | | |
| 4. large-v3 overflow, `language=en`, 1+2 setup | 322 | 3,805 | +6.2 on its own budget | 6.8 / 14.3 | 92/99 | 47.9 | 22.1 | 84.1 | 23 / 4,506 |
| 4. large-v3 overflow, language detected, 1+2 setup | 322 | 3,805 | | 6.9 / 14.4 | 88/99 | 17.1 | 9.6 | 30.3 | 2 / 5,140 |
| 3+4. Adaptive turbo, then large-v3 (`en`) | | | **18** sustained (half on large-v3 at that load) | | 92 to 98/99 by model | | | | |
| 6. Local turbo, per utterance (today, REPORT.md) | | | no limit | 1.5 / 2.7 per utterance quiet; 15 / 29 under steal | 89/99 | 21.7 | 15.6 | | 0 |
| Service end to end (Node clips + worker on Groq), m1 only | 39 requests for m1 | | | | 19/21 | 21.7 | 12.3 | 24.0 | 0 / 593 |

What each idea did:

1. **Packing speakers** costs nothing in accuracy (97/99, 12.9% WER) and almost nothing in
   attribution: 1 word in 5,219 went to the wrong speaker. It saves only 8% of requests at a 10 s
   wait, because most 10 s windows hold one speaker. Its real value is that the request count no
   longer grows with the number of speakers, which is what lets the pause rule and the stretch
   cut requests.
2. **Closing at a pause** gives the best median lag (5.6 s per speaker), but on its own it adds
   requests; it pays only together with the minimum (a clip closes at a pause once it has 5 s of
   speech) and with tiny clips waiting for more. With packing: 322 requests per call-hour, 24%
   fewer than per-speaker 10 s clips, and 3,805 billed seconds, 19% fewer, at a lower median lag
   (6.6 s against 7.3 s) and a slightly higher p90 (14.1 s against 12.9 s). Facts were 95/99. The
   two facts it lost on m4 against the per-speaker run are transcription variance at clip
   boundaries ("peak two point one GB" comes out "peak to 0.1 GB" in every run; the per-speaker
   run only got credit through the grader's window), and the 1.5x stretched run of the same rules
   kept 98/99.
3. **Adaptive clips.** Past 2x the audio limit binds (about 3,390 billed s per call-hour), so the
   stretch stops at 2x. In a simulation of seven days of back-to-back one-hour calls from 09:00
   against the refilling buckets (`groq_policy.py day`), fixed 10 s packed clips sustain 6
   call-hours a day without touching the local fallback, and the adaptive stretch sustains 8: at
   8 hours a day, 30% of call time runs at 1x, 39% at 1.5x and 31% at 2x. The stretch also
   raises the speech a clip needs before a pause may close it; without that, pauses keep the
   requests as frequent as before. The `x-ratelimit-*` headers give only requests; the ledger
   tracks audio itself.
4. **large-v3 as overflow** is clearly worse than turbo but still better than the local fallback
   on facts, and far faster under steal. With `language=en` it keeps 92/99 facts but romanises or
   translates much of the Hindi (script-neutral WER 22.1%); with detection it keeps Hindi in
   Devanagari (9.6%) but loses 11 facts, 8 of them on m4. The `en` setting is the default because
   facts matter most for the notes. In the 18-hour day, half the call time is on large-v3.
5. **Previous text in the prompt** (vocabulary first, then up to about 64 tokens of the last
   clip's text, inside the 224-token limit): 96/99 against 95/99 and 7.8% script-neutral WER
   against 8.2%, raw WER 13.0 against 12.9. Whisper did not copy the prompt: 2 of 276 clips begin
   by repeating the previous clip's end, with or without it. A small gain, no harm seen.
6. **Local turbo** stays the last resort, loaded only when Groq cannot take a request (both
   budgets spent, or a 429 that does not clear within 15 s). The day simulation never reached it
   below 18 call-hours a day.

Budget used for these measurements: turbo about 1,480 requests and 17,500 billed seconds, large-v3
about 560 requests and 6,600 billed seconds (`~/bake/groq/requests.jsonl`, plus 40 requests from
the end-to-end runs), all on the free tier, with no 429 at all.

## Part B: where time, CPU and money go

Ranked by expected gain. Measured where marked; the rest is estimated from the code. No paid
call was made. The scribe and notes token counts are estimates: no Discord call with the live doc
has a usage log.

1. **Local Whisper live plus the full final pass** (the move this branch makes). Measured under the
   steal seen most of 6 December: about 21,000 CPU-s per call-hour (10,100 to 11,200 live and 9,600
   to 12,200 for the final pass at 2 threads), close to 6 cores for the whole call; 9,250 on a quiet
   host. Live text came 15 to 18 s p50 after speech under steal, and the notes waited 0.4 to 5
   call-lengths for the final pass. On Groq with clips and `FINAL_ASR=gaps`: about 60 CPU-s per
   call-hour, text 6.6 s p50 after speech whatever the steal, and the notes start when the call ends.
2. **Gaps bookkeeping when a line covers several utterances** (fixed here). A live line kept one
   audio reference, and `FINAL_ASR=gaps` re-sends every utterance no line points at. With 10 s clips
   about 34% of utterances (209 of 607 on the four calls) would have looked missed: about 1,000 s of
   speech re-sent per call-hour, and duplicate lines in the transcript and the notes. Lines now carry
   every utterance they cover (`audioRefs`), and a clip that came back empty counts as heard.
   Verified end to end: the m1 replay on Groq re-sent nothing.
3. **Scribe turns per call-minute.** Now measured with paid replays: see `LIVEDOC-COST.md`. The
   scribe costs $0.0066 to $0.0070 a turn, so the estimate below was right on the cost of a turn,
   and a larger `LIVE_BATCH_SECONDS` saves little on packed clips (4% fewer turns). The original
   estimate follows.
   **Scribe turns per call-minute** (only meetings with the live doc). Today about 11 lines and 9 to
   11 scribe turns a minute, three to four times the eval transcripts' rate, an estimated $2.7 to
   $4.1 per call-hour (Sonnet 5.5, about $0.006 a turn). Clips alone cut that to about 7.7 turns a
   minute with per-speaker clips, about $1.9 to $2.9. Packed clips give one line per speaker per
   clip, about 5.4 clips a minute, so fewer again. Setting `LIVE_BATCH_SECONDS` to 5 to 10 would
   save another $0.5 to $1.0 per call-hour for 4 to 9 s more doc lag; worth one paid replay to
   confirm.
4. **Scribe thinking and output tokens** (live doc). `FAST_THINKING` is off; output and thinking are
   a third to a half of a turn's cost. Turning it on, or a Haiku scribe, could save 15 to 30% or
   more of scribe cost, but needs a paid eval run first.
5. **Sonnet 5.5 cache reads** (corrected 7 December 2026). This item said the code books them at
   half the list price. It does not: the pricing page lists Sonnet 5.5 cache hits at $0.10 per
   million (0.05 times the input price, as for Opus 5.5), which is what `src/agent/llm.ts` has.
   The recorded costs were right.
6. **The end of a live-doc call does the work twice.** With `gaps`, the final correction re-reads a
   transcript identical to the live one (one Sonnet pass of about 31k tokens, $0.08 to $0.10 per
   call, and two Haiku editor runs), and the notes wait 20 to 60 s for it. Skip it when nothing was
   re-transcribed.
7. **The local model is loaded at start** (2.0 to 2.3 GB RSS, a 36 s load, 6 threads). In Groq mode
   it now loads only when first needed; that is what sets the box size. Its 3 s padding of every
   window costs about 1.9 times the encoder work on short utterances; with clips, 1.3 times.
8. **Consolidation reads 16 minutes of transcript every 10** (the README says 8): about $0.06 per
   call-hour to trim. Low.
9. **Node audio path**, measured: Opus decode and the 48 to 16 kHz downsampler, about 40 CPU-s per
   call-hour (1% of a core). Decoding straight to 16 kHz mono saves 25 to 30 CPU-s. Small.
10. **Silero VAD in the worker**, measured: about 15 CPU-s per call-hour and 143 MB. No change.
11. **Notes**, measured from the bake-off's usage logs: one Sonnet call per meeting, $0.03 to $0.07
    on these calls, about $0.12 for a 60-minute call, 30 to 90 s. Nothing to cut.

Model calls per call-minute: notes, one per call. Live doc (on Groq clips, defaults): scribe about
5 to 8 turns a minute, editor up to 3 (5 s debounce, only after item changes), consolidation 0.1,
plus 3 calls at the end; an estimated $2.4 to $3.6 per 60-minute call, against $3.2 to $4.8 today,
and about $0.12 without the live doc.

**Box size after the change.** What still runs locally is under 0.03 of a core per call (Node's
audio path and VAD). The Groq worker measured 100 to 120 MB peak RSS. A 2 vCPU / 4 GB box is right:
2 GB of it is for the local fallback model, loaded only if Groq cannot take a request; without the
fallback (`ASR_FALLBACK=none`) 2 vCPU / 2 GB would do. The compose limits (5 GB, 6 CPUs) and
`ASR_THREADS=6` should come down to about 3.5 GB, 2 CPUs and 2 threads when the switch is made.

## Part C: what was built

Branch `kurama/groq-asr`, off `kurama/asr-bakeoff`. Everything is behind flags; with none set the
service behaves as today (one local request per utterance, full final pass).

- `asr/meeting_asr/groq.py`: `RateLedger` (per-model token buckets in a locked JSON file, synced
  from `x-ratelimit-remaining-requests` and from a 429's "Limit, Used" message, 3.1 s spacing),
  `GroqClient` (WAV upload, `verbose_json`, word and segment timestamps, waits out a 429 within
  `ASR_GROQ_MAX_WAIT`, else gives up so the next backend can try), `pack` and `split_words`, and the
  prompt with the previous text inside the 224-token limit (a conservative token estimate fitted
  against Whisper's tokenizer; a 400 retries once without the context).
- `asr/meeting_asr/backend.py`: `GroqEngine` (the service's Engine with Groq decoding, so
  `/v1/utterance` and the final pass work too), the chain turbo, large-v3, then the local model
  loaded on first need and run on the worker's one work queue, `transcribe_clip`, and the budget
  level and stretch.
- `asr/meeting_asr/server.py`: `ASR_BACKEND=groq`, `POST /v1/clip` (stored utterances by path,
  inside the data directory only), `/health` with the budget.
- `src/voice/clipper.ts`: the clip batcher (pack or per speaker, wait, max, pause with minimum,
  tiny clips, stretch). `src/voice/meeting.ts`: the live queue sends clips, a line per speaker per
  clip, `audioRefs` for gaps mode, the stretch from each answer, the context per clip.
  `src/voice/main.ts`: `LIVE_CLIP*` and `LIVE_CLIP_CONTEXT`, the ledger file under `DATA_DIR`.
- Docs: `.env.example`, `README.md`, `asr/README.md`. Bench: `groq_policy.py` (plan, run, grade,
  table, day), and `replay.ts` can now run the service's own worker with clips.

Tests: `asr/tests` 36 passed, 19 of them new in `test_groq.py` (offline: the ledger, packing and
splitting, the client against a fake Groq, the fallback chain, the clip route and its path check,
backend selection); `pnpm test` 38 files, 350 tests passed, including the 12 new in
`test/voice-clip.test.ts` (the batcher rules, a meeting with clips, a failed clip re-sent after
the call, clips off by default); `tsc --noEmit` clean. End to end on real Groq: the worker's `/v1/clip` with four speakers in one
request, and m1 through the real Node flow and worker (39 requests, 19/21 facts, nothing re-sent
after the call).

## For the owner to decide

1. **Whether to send call audio to Groq at all.** It makes Groq a processor of the calls.
2. **Whether large-v3 may take the overflow.** It doubles the free day (8 to 18 call-hours) but
   keeps 92/99 facts against turbo's 95 to 98, and with `language=en` writes much of the Hindi in
   Latin script or English. `ASR_GROQ_MODELS=turbo` keeps every call on turbo and sends the hours
   past 8 a day to the local model (89/99, and slow under steal).
3. **How much lag to trade for hours.** The stretch table `0.5:1,0.25:1.5,0:2` keeps 10 s clips
   (6.6 s p50 lag) until half the day's budget is gone. A table that never stretches gives 6
   call-hours a day at that lag.
4. **One call at a time.** Two concurrent calls pass turbo's hourly audio cap; the second would
   overflow to large-v3. `MAX_CONCURRENT_MEETINGS=1` (default 2) avoids that.
5. **One real call first.** These calls are synthetic TTS. A real call, and one paid notes check on
   a packed-clip transcript (about $0.05 per call, not run here because it costs money), would
   confirm what the transcript grades suggest.
6. **The Sonnet cache-read price**: no change needed; the code matches the list price (item 5).
7. **The audio limits' accounting.** Only the request bucket was observed in headers; if Groq's
   audio limits reset at a fixed hour instead of refilling, the ledger corrects itself from the
   first 429, but the day could hold fewer hours than simulated.
