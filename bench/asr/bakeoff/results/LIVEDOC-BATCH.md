# One scribe turn every two minutes: a cheaper live doc at the same quality

Measured on hp-5 on 7 December 2026 with paid replays of the service's own doc agent (the same
harness, models and Groq packed-clip lines as `LIVEDOC-COST.md`; decision layer off), graded in
code with no judge. Follows `LIVEDOC-COST.md`.

## The answer

Plain `LIVE_BATCH_SECONDS=120` is cheaper ($0.75 instead of $2.20 per call-hour of live doc on m1
and m2), but mostly because the scribe then records half as much: it merged separate
commitments, dropped findings and numbers, lost one action item and got one due date wrong. The
checks only fell from 21/21 to 20/21 and the facts from 38/43 to 37/43, but the doc held 28 items
where today's holds 55.

Three changes fix the causes, and a fourth makes the end of the call cheaper:

1. **A batch prompt** (`SCRIBE_PROMPT=batch`): work through the lines in order, one item per
   thing said, never merge two commitments, record where a discussion ended up within the batch,
   keep options turned down within the batch as rejected items, and take the owner and due date
   from the person who commits and the last date agreed.
2. **A batched-operations tool** (`SCRIBE_TOOLS=batched`): one `apply_ops` call per turn, its
   operations as compact JSON lines. Counted with the token-counting endpoint, a separate tool
   call costs about 310 output tokens per operation, most of it per-parameter framing; JSON lines
   cost about 150. Measured in the replays: 312 output tokens per operation today, 173 with it.
3. **`LIVE_BATCH_SECONDS=100`** instead of 120, so the doc is updated at least every 2 minutes
   (the batch opens when the previous turn ends, so 120 s gives about 130 s between updates).
4. **`FINAL_CORRECTION=retranscribed`**: skip the correction pass after the call when
   `FINAL_ASR=gaps` transcribed nothing again, and consolidation off (`LIVE_CONSOLIDATE_SECONDS=0`).

With all of it (setup E2) the live doc costs **$0.62 per call-hour on the Hinglish Discord calls
(m1 to m4) instead of $2.20**, and $0.24 on the English eval meetings. On every meeting that has a
0.6 baseline it is within one check and one fact of it: equal on m1, m2, adv-flipflop and
adv-interleaved, one fact short on m3. The doc is finished 6 to 24 s after the call ends, and
updated at most 111 s apart while there is something to update. What it gives up is the live
feel: a line reaches the doc after about a minute at the median (38 to 61 s) and at most about
two minutes later, against 3 s today.

Recommended setup, all behind settings whose defaults are today's behaviour:

```
LIVE_BATCH_SECONDS=100  LIVE_CONSOLIDATE_SECONDS=0
SCRIBE_PROMPT=batch  SCRIBE_TOOLS=batched  FINAL_CORRECTION=retranscribed
(with FINAL_ASR=gaps and Groq packed clips, as GROQ-BUDGET.md recommends)
```

## Step 1: plain `LIVE_BATCH_SECONDS=120`

m1 and m2, nothing else changed, $0.2362 for both runs.

| Meeting | Scribe turns | Live doc / call-h | Checks | Facts in the doc | Items | Doc lag p50 / p90 / max | To the finished doc |
|---|---|---|---|---|---|---|---|
| m1, today (0.6) | 31 | $1.79 | 10/10 | 18/21 | 20 | 3 / 4 / 8 s | 18 s |
| m1, 120 | 3 | $0.84 | 9/10 | 18/21 | 12 | 62 / 103 / 131 s | 16 s |
| m2, today (0.6) | 48 | $2.48 | 11/11 | 20/22 | 35 | 3 / 5 / 7 s | 20 s |
| m2, 120 | 5 | $0.68 | 11/11 | 19/22 | 16 | 68 / 124 / 138 s | 16 s |

Together: $0.75 per call-hour of live doc against $2.20, 20/21 checks against 21/21, 37/43 facts
against 38/43, and doc lag 62 to 68 s at the median against 3 s.

How quality failed, from the two docs side by side:

- **Under-recording.** 28 items against 55. A turn of 12 to 17 lines made 3 to 8 changes; the
  prompt says "most turns need zero to three tool calls", which suits 0.6 s batches, not two
  minutes.
- **Merged items.** Aarav's two grants (GitHub admin for Priya, Maritime for Kabir) became one
  action; the new release date and "Linear ships in V2.1" became one decision.
- **Dropped content.** Kabir's container memory check (the action the batch-5 run lost too), the
  decision that Kakashi leaves based on the human count, the requirement that copied transcripts
  carry timestamps, the numbers in findings (Hindi WER 35%, live transcript 14% slower), and on m2
  the Slack Huddles API finding, the 12-cents-per-meeting cost and the 40 seats.
- **Wrong due date.** Kabir's bug fix came out due "today" instead of "Thursday evening": the
  failed check (`act-bug`).
- **Intermediate states folded away.** The first proposed release date (15 December) survived
  only as a revised value in the changelog, not as an item (`release-15-proposed`).
- No reversal was lost and no owner was wrong on these two calls.

Why it was still cheap: it recorded less. Output per operation did not change (338 tokens against
312), so cost tracks the number of operations, not the number of turns. Per call-hour the scribe's
output fell from $1.07 to $0.44, its cache reads from $0.53 to $0.03 and its cache writes from
$0.46 to $0.26.

## What was changed, and what each change did

| Change | Setting (default first) | Measured effect |
|---|---|---|
| Batch prompt | `SCRIBE_PROMPT=turn` / `batch` | With the batched tool (E1) the items came back (16 and 23 against 12 and 16), and with them Kabir's memory check, his "Thursday evening" due date and the separate grants: m1 10/10. Not run on its own (the budget). |
| Batched-operations tool | `SCRIBE_TOOLS=separate` / `batched` | Output per operation 312 → 161 to 173 tokens. Lines are applied in order; a line the reducer refuses goes back to the model in a correction round, alone. 10 lines were refused in the 78 E1 and E2 turns (mostly an old value left in a title), and every turn settled them within its three rounds. Operations land when the call is complete, not one by one; turns take 2 to 11 s. |
| Batch length | `LIVE_BATCH_SECONDS=0.6` / `100` | Against 120 s: the longest wait for an update 131 → 107 to 111 s, the longest line lag 128 to 140 → 106 to 118 s, 15 to 20% more turns at no measurable cost ($0.152 and $0.156 live for m1 and m2). |
| No correction pass when nothing was transcribed again | `FINAL_CORRECTION=always` / `retranscribed` | End of call $0.021 to $0.045 → about $0.001 (the editor's last run), and the finished doc 18 to 33 s → 6 to 24 s after the call. On a 60-minute call it saves the $0.08 to $0.17 `LIVEDOC-COST.md` measured. E2 matched the baseline's checks without it. |
| Consolidation off | `LIVE_CONSOLIDATE_SECONDS=600` / `0` | Saves $0.032 to $0.066 per 25 to 30 minutes of call ($0.11 per call-hour at 0.6). E1 and E2 ran without it and matched the baseline's checks on adv-flipflop and adv-interleaved, where the baseline ran it twice. Not isolated from the other changes. |
| Close a batch at a natural break | `LIVE_BATCH_PAUSE_SECONDS`, `LIVE_BATCH_MIN_SECONDS` (off) | Dry runs only (m1 to m4, 100 s batches): a 10 s pause after at least 45 s doubles the turns (about one a minute) and brings the median lag from about 60 s to about 44 s; 15 s after 60 s adds about 20% turns and barely moves it. Not recommended: the 2-minute cadence is met without it, and its quality effect was not measured. |
| Editor once per batch | (no change needed) | The editor is debounced on item changes, so with 100 s turns it already runs about once per turn that changed the design: 3 to 16 runs per meeting against 16 to 49, $0.02 to $0.04 per call-hour against $0.11 to $0.13. |
| More reasoning per turn | not tried | At medium effort the scribe thought for 0 to 1,100 tokens per meeting. No failed check pointed at reasoning, so the money was not spent on testing high effort. |
| A cheap fast model for a live feel between turns | not tried | It would make a second writer whose items the Sonnet turn must reconcile, the churn the batches remove. The transcript already shows each line within seconds. Not tested; it would cost about $0.2 per call-hour on Haiku. |

Where E2's money goes, per call-hour on m1 to m4: scribe $0.58 (output $0.35, cache writes $0.17,
cache reads $0.06), editor $0.04. Each turn still writes its new lines and the previous reply to
the cache; the first turn of a meeting writes the prefix (system prompt and the one tool, 6,527 tokens against 7,206 with six tools) once, $0.016, when it is cold.
The scribe made 203 operations per call-hour against 344 at 0.6: with a whole batch in view it
records most things once, in their final state, instead of recording a proposal and then
accepting or revising it.

## Results

Dev set: m1, m2, adv-flipflop (tuned on). Held-out: m3, m4, adv-interleaved, long-60 (run once,
with E2, at the end). E1 is E2 at 120 s. Live doc per call-hour is every model call made while the
call ran (scribe, editor, consolidation) over the call's length. End of call is the calls after
it. Doc lag is from a line reaching the service to the end of the turn that handled it, p50 / p90 /
max. "To the finished doc" is from the last word of the call to the end of the last end-of-call
pass; on m3 it includes 18 s for the last clip to come back from Groq.

| Meeting | Set | Setup | Turns | Live doc / call-h | End of call | Checks | Facts | Doc lag | To the finished doc |
|---|---|---|---|---|---|---|---|---|---|
| m1-standup | dev | 0.6 (today) | 31 | $1.79 | $0.031 | 10/10 | 18/21 | 3 / 4 / 8 s | 18 s |
| m1-standup | dev | plain 120 | 3 | $0.84 | $0.014 | 9/10 | 18/21 | 62 / 103 / 131 s | 16 s |
| m1-standup | dev | E1 (120 s) | 3 | $0.63 | $0.001 | 10/10 | 18/21 | 57 / 101 / 128 s | 10 s |
| m1-standup | dev | **E2 (100 s)** | 4 | $0.53 | $0.001 | 10/10 | 18/21 | 38 / 101 / 112 s | 6 s |
| m2-planning | dev | 0.6 (today) | 48 | $2.48 | $0.045 | 11/11 | 20/22 | 3 / 5 / 7 s | 20 s |
| m2-planning | dev | plain 120 | 5 | $0.68 | $0.034 | 11/11 | 19/22 | 68 / 124 / 138 s | 16 s |
| m2-planning | dev | E1 (120 s) | 5 | $0.58 | $0.001 | 11/11 | 18/22 | 69 / 125 / 140 s | 6 s |
| m2-planning | dev | **E2 (100 s)** | 5 | $0.67 | $0.001 | 11/11 | 20/22 | 61 / 103 / 114 s | 14 s |
| adv-flipflop | dev | 0.6 (today) | 70 | $1.31 | $0.040 | 26/27 | (no facts key) | 3 / 4 / 6 s | 20 s |
| adv-flipflop | dev | E1 (120 s) | 10 | $0.31 | $0.001 | 25/27 | | 74 / 126 / 134 s | 9 s |
| adv-flipflop | dev | **E2 (100 s)** | 12 | $0.30 | $0.001 | 26/27 | | 61 / 104 / 113 s | 8 s |
| m3-customer | held-out | 0.6 (today) | 45 | $1.95 | $0.021 | 11/11 | 18/19 | 3 / 4 / 5 s | 33 s |
| m3-customer | held-out | **E2 (100 s)** | 5 | $0.52 | $0.001 | 11/11 | 17/19 | 54 / 97 / 107 s | 24 s |
| m4-technical | held-out | **E2 (100 s)** | 16 | $0.65 | $0.002 | 14/14 | 34/37 | 61 / 106 / 113 s | 13 s |
| adv-interleaved | held-out | 0.6 (today) | 77 | $1.03 | $0.038 | 23/27 | (no facts key) | 3 / 4 / 5 s | 21 s |
| adv-interleaved | held-out | **E2 (100 s)** | 15 | $0.28 | $0.001 | 23/27 | | 59 / 104 / 106 s | 7 s |
| long-60 | held-out | **E2 (100 s)** | 32 | $0.19 | $0.001 | 20/23 | (no facts key) | 56 / 101 / 107 s | 7 s |

Totals for E2: $0.62 per call-hour on m1 to m4 (51 minutes) against $2.20 today (measured on m1
and m2; $1.95 on m3), and $0.24 on the three English eval meetings against $1.16 on adv-flipflop
and adv-interleaved today. The English meetings are cheaper because their lines are short and
sparse (one line every 20 s or so).

The longest gap between updates while something was waiting for one was 107 to 111 s with E2 in
every run (about 5 s today). With 120 s it was about 130 s.

### Against the targets

| Target | E2 |
|---|---|
| Within one check and one fact of the 0.6 baseline on every meeting | Met where a baseline exists: equal on m1, m2, adv-flipflop, adv-interleaved; m3 one fact short. m4 and long-60 have no baseline (below). |
| Live doc at or under about $0.70 per call-hour | Met: $0.62 on the Discord calls (the highest single call $0.67, m2), $0.24 on English meetings. |
| Doc finished within about 30 s of the call ending | Met: 6 to 24 s. |
| Doc updated at least every 2 minutes | Met: at most 111 s between updates; no line waited more than 118 s. |

### Held-out meetings without a baseline

A 0.6 baseline was estimated at $1.25 for m4 and $1.60 for long-60, and the cap did not allow
either after the dev and held-out runs. So they are compared with their answer keys and the
README's published results.

- **m4-technical**: all 14 checks, 34 of 37 facts. The missing three are the WER numbers (7, 35
  and 49 percent in one item), the worker's 2.1 GB peak memory, and the list of three options
  for the final pass. `LIVEDOC-COST.md` has no doc run on m4; its notes call on m4 had 15/15 of
  the notes checks (a different grading, of the notes, not the doc).
- **long-60**: 20 of 23. One is a diagram check (`writer-diag`: the editor drew the ingest API
  writing to TimescaleDB with no batch-writer component). The README's final judged run passed
  225 of 231 checks with 5 failures on adv-interleaved, so it very likely passed this one. The
  other two are my structured checks: `k-no-legend` is a real minor miss (a "fix the legend
  typo" action recorded from repeated small talk), and `k-partitions` reads the 24 partitions as
  a live decision while the scribe rejected them with the Kafka topic they belonged to when the
  team removed Kafka, which is arguably right.

### How it was graded (no judge)

- m1 to m4: `livedoc_grade.py`, the answer keys' checks and facts, as in `LIVEDOC-COST.md`.
- The eval meetings: `livedoc_eval_grade.ts`, the deterministic checks in `expected/<meeting>.json`
  exactly as `pnpm eval` grades them, plus structured stand-ins for some of the `llm` checks in
  `keys/eval/<meeting>.json`, written before any replay of these meetings. Four of those
  stand-ins turned out to be wrong readings, and they fail for the baseline and E2 alike:
  `k-smalltalk` (adv-flipflop: the decline item mentions Omar's incident rotation as his reason),
  `k-replica-open` ("keep reads on primary for now" is a tentative decision by the scribe's own
  rules), `k-no-fairness-action` (the scribe keeps a declined action unassigned by design) and
  arguably `k-partitions`. They were left as registered.
- The eval transcripts are text with start times only. `livedoc_eval_lines.py` gives each line a
  length from its word count and an arrival 3 s after it ends, about what a packed Groq clip
  takes.

### How much to trust a single run

One run per setup and meeting. E1 and E2 differ only in the batch length (120 s against 100 s)
and their results differ by 2 facts on m2 and 1 check on adv-flipflop, in opposite directions to
what the batch length would explain. That is about the run-to-run noise, the same size as the
target's tolerance. E2 matching the baseline exactly on four meetings is partly luck; the honest
claim is that it is within that noise everywhere it was measured.

## What the recommended setup gives up

- **The live feel.** The doc changes about every 110 s, in jumps of several items, and a line
  takes about a minute to show at the median. The transcript still shows each line as it comes.
- **Operation-by-operation updates within a turn.** With `apply_ops`, a turn's operations land
  together when its one call completes (2 to 11 s per turn here).
- **The mid-call consolidation pass and the end-of-call correction.** Neither changed a check in
  these runs; `LIVEDOC-COST.md` saw the correction change at most one item on m1 and m2. On a call
  where `FINAL_ASR=gaps` does transcribe something again, the correction still runs.
- **Evidence.** m4 and long-60 have no 0.6 baseline, and the long-60 diagram check that failed
  probably passed in the README's run.

## Reproducing

```
# lines: the Groq packed-clip lines of LIVEDOC-COST.md, and the eval meetings
python3 -I livedoc_eval_lines.py <repo>/transcripts ~/bake/livedoc/lines-eval adv-flipflop adv-interleaved long-60
# a replay (paid; stops at --budget or at the first usage-limit or billing error)
LIVE_CONSOLIDATE_SECONDS=0 SCRIBE_PROMPT=batch SCRIBE_TOOLS=batched FINAL_CORRECTION=retranscribed \
  pnpm exec tsx bench/asr/bakeoff/livedoc.ts --lines ~/bake/livedoc/lines-groq --batch 100 \
  --calls m1-standup,m2-planning --budget 0.35 --out ~/bake/livedoc/runs/e2-m12
# grading (no model)
python -I livedoc_grade.py ~/bake/livedoc/runs/e2-m12            # m1 to m4
pnpm exec tsx bench/asr/bakeoff/livedoc_eval_grade.ts ~/bake/livedoc/runs/e2-flipflop
python3 -I livedoc_batch_report.py ~/bake/livedoc/runs > results/livedoc-batch.json
```

The replay harness now models the end of a call as the service does (pending lines go into a
turn at once when the call ends, instead of waiting out the batch), uses the session's own
batching rule (`batchDueAt`), and records the time to the finished doc and the longest wait for an
update. `--dry <sec>` counts turns with no model. The runs' calls, summaries, grades and docs are
in `results/livedoc-runs/`; every number above is in `results/livedoc-batch.json`.

Spend: **$2.9398** of the $4.00 cap, in twelve runs (`spend.md`): step 1 $0.2362, three 0.6
baselines $1.4217 (adv-flipflop, adv-interleaved, m3), E1 and E2 on the dev set $0.5698, and the
held-out run $0.7121. The token counts behind the 310-against-150 comparison came from the
token-counting endpoint, which is free. No call failed with a usage-limit or billing error.
