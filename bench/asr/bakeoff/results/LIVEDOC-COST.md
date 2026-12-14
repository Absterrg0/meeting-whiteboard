# What the live doc costs on a Discord call, and what Groq clips and a longer batch change

Measured on hp-5 on 7 December 2026 with paid replays of the service's own doc agent (Sonnet 5.5
scribe at medium effort, Haiku 5.5 editor, Sonnet consolidation and final correction at low
effort, decision layer off), on the fabricated calls m1 and m2, and with model-free dry runs on
all four calls (m1 to m4, 51.4 minutes). Follows `GROQ-BUDGET.md` Part B, items 3 to 6.

## The answer

On Groq packed clips (the recommended policy) the live doc costs about **$2.2 per call-hour**
while the call runs: $2.07 to $2.10 for the scribe and $0.13 for the editor. Consolidation and
the end-of-call passes add an estimated $0.25 to $0.45 to a 60-minute call, so about **$2.5 to
$2.7 for a 60-minute call**. Today's local per-utterance lines would cost about **$4.6 per
call-hour** live (an estimate: twice the scribe turns at the same cost per turn), about $4.9 to
$5.1 for a 60-minute call. A scribe turn costs $0.0066 to $0.0070, as `GROQ-BUDGET.md`
estimated, not the $0.002 the README's meetings suggest.

**Keep `LIVE_BATCH_SECONDS` at 0.6 with Groq clips.** Packed clips already arrive about 10 s
apart with one line per speaker, so a 5 s batch merges few of them: 4% fewer scribe turns (5.18
against 5.37 a minute on m1 to m4), and each turn then carries more lines and costs more, so it
saves nothing measurable ($2.10 against $2.07 per call-hour for the scribe, within noise). It
costs 4.6 s more doc lag at the median (7.5 s against 2.8 s), and that run lost one action item on m1. On today's local lines a 5 s batch
would cut turns by 43% (11.35 to 6.47 a minute, an estimated $1.5 to $1.9 per call-hour, less
than the turn count alone says because fuller turns cost more), so it is worth setting only if
the service stays on local per-utterance ASR.

## Results

Configurations 1 and 2 ran paid on m1 and m2 (15.2 minutes, matched pairs). Configuration 3 was
not run: the cap did not leave room for it. Its turn count is from the dry run of the batching,
and its cost is that count times configuration 2's measured cost per turn; it is an estimate.
Per call-hour costs are the measured cost divided by the call time. "m1-m4" turns come from the
dry runs, which use a 2.5 s scribe turn (the measured mean) and reproduce the paid runs' turn
counts exactly on m1 and m2 (28 and 48 turns at 5 s, 31 and 48 at 0.6).

| Configuration | Scribe turns / min (m1+m2; m1-m4) | Cost / scribe turn | Scribe / call-h | Editor / call-h | Live doc / call-h | Doc lag p50 / p90 | Speech end to doc p50 / p90 | Checks passed | Facts in the doc |
|---|---|---|---|---|---|---|---|---|---|
| 1. Groq packed clips, `LIVE_BATCH_SECONDS=5` | 5.01; 5.18 | $0.0070 | $2.10 | $0.13 | **$2.23** | 7.5 / 9.2 s | 10.1 / 18.1 s | 20/21 | 38/43 |
| 2. Groq packed clips, 0.6 (default) | 5.21; 5.37 | $0.0066 | $2.07 | $0.13 | **$2.20** | 2.8 / 5.0 s | 5.5 / 13.6 s | 21/21 | 38/43 |
| 3. Local per-utterance lines, 0.6 (today), estimate | (not run); 11.35 | $0.0066 (from 2) | about $4.5 | about $0.13 | **about $4.6** | about 3.1 / 4.6 s (dry run) | | not run | not run |
| Local lines, 5, estimate | (not run); 6.47 | $0.0066 (from 2) | about $2.6 | about $0.13 | about $2.7 | about 7.5 / 9.1 s (dry run) | | not run | not run |

Projected on m1 to m4 at the dry-run turn rates, the scribe costs $2.17 per call-hour for
configuration 1 and $2.13 for configuration 2.

**Not reached on these calls.** Consolidation runs every 10 minutes of call time and m1 and m2
are 6 and 9 minutes long, so none ran. Estimated from the final correction's measured size (about
850 to 900 uncached input tokens per call-minute per round): a pass over its 16-minute window
costs about $0.03, so about **$0.15 to $0.30 per call-hour** with 5 or 6 passes. That is more than
the $0.06 `GROQ-BUDGET.md` item 8 estimated.

**End of call** (the session's finish, then the correction against the final transcript, then
the editor), measured: $0.035 to $0.038 per call on these 6- and 9-minute calls. For a 60-minute
call the correction reads about 36k uncached tokens a round: about $0.08 a round, and it took two
rounds in all four runs (below), so **$0.08 to $0.17 per call**.

Grading is free and in code (`livedoc_grade.py`, no judge). Checks are the answer key's notes
checks read against the doc's items (actions with owner and due date, decisions, no wrong
decision, a declined task, regexes on the doc; the `kind` check has no doc equivalent and is left
out). A fact is in the doc when one item holds all its evidence words. Both configurations hold
the same 38 of 43 facts (40 of 43 anywhere in the doc). Configuration 1's one failed check is a
real miss: on m1 it never recorded Kabir's container memory check as an action item.

**Notes on the packed-clip transcript.** One notes call on m4 (the longest call, 28 minutes):
15,584 input and 3,781 output tokens, $0.069, and 15 of 15 of the key's notes checks, the same as
the script itself, today's transcript and the 10 s clips.

## Where a scribe turn's money goes

Configuration 2, per scribe API call (configuration 1 is within 10%): 4 uncached input tokens,
16,776 cache-read tokens ($0.0017), 584 cache-write tokens ($0.0015), and 339 output tokens
($0.0034). Output is half the cost; thinking is rare at medium effort (270 to 1,000 thinking
tokens in a whole call). Cache reads grow by about 600 tokens a turn until the conversation restarts
from a snapshot after 40 turns.

## Does the cache work as intended

Yes. Every scribe turn sends 4 uncached input tokens; 96% of each turn's input is read from the
cache on average (token-weighted 96 to 97%), and the lowest share in any warm turn other than
the restart is 0.85. The
conversation is append-only as designed: each turn writes only its new lines and the previous
reply (about 600 tokens) to the cache.

- **Snapshot restart** (m2, turn 41, both configurations, triggered by the 40-turn limit; the
  60k-token limit was never close, the conversation reached 31k): the system prompt and tools
  (7,206 tokens) were still read from the cache, and the snapshot wrote 4,200 to 4,500 tokens.
  That turn cost $0.014 to $0.015 against about $0.007, and it cut the next turns' cache reads
  from 31k to 11k tokens, so the restart pays for itself within two turns.
- **Cold start.** The first turn of a meeting writes the 7,471-token prefix when no meeting has
  used it in the last 5 minutes: $0.019 once per meeting (m1, configuration 1). In the other
  runs the prefix was still warm from the run before.
- **Nothing else broke the cache.** No warm turn read less than the turn before it except at the
  restart.
- **Where caching is off on purpose**: one-off passes (consolidation, final correction) send
  `cache: false`, so only their system prompt is cached. That is right for one request, but the
  final correction had a second round in all four runs, and that round paid the whole uncached
  input again (below).

## Two things worth fixing (not changed here)

1. **The final correction always ran two rounds.** With `FINAL_ASR=gaps` and nothing re-sent,
   the final transcript is the live one, yet the correction tried updates that changed nothing
   ("update_item on 'fact-benchmark-rerun' changes nothing") or used an invalid status. Each
   failed validation sends a second, uncached round of the whole transcript. On m1 in
   configuration 1 it then changed nothing at all, and in configuration 2 it confirmed one item. Skipping the correction when nothing was re-transcribed
   (`GROQ-BUDGET.md` item 6) saves $0.08 to $0.17 per 60-minute call and 20 to 60 s before the
   notes; failing that, a no-op update could be accepted silently instead of counting as an
   error.
2. **Scribe output is half of each turn.** `FAST_THINKING` does not help much here (thinking is
   already rare); the output is the tool calls themselves. A Haiku scribe is the remaining big
   lever (README: $0.15 against $0.51 per eval meeting, 94.8% against 96.1% of checks) and needs
   its own paid eval on these calls.

## How it was measured

- `livedoc_lines.py` (no model): the live lines with the time the service would have each one.
  Groq packed clips: the clips rebuilt with the recommended policy
  (`pack:max=28,wait=10,pause=1,min=5,tw=20,ctx=1`), sent on the ledger's pacing and answered
  after each clip's measured latency; all of a clip's lines arrive with it. Local lines: 0.8 s
  after the utterance ends, plus 1.5 s for the local model on a quiet host. Under CPU steal, local
  lines arrive later and in bursts, which batches more of them into a turn, so configuration 3's
  turn rate is an upper bound.
- `livedoc.ts`: the service's doc agent (`agentSetup`, so the team vocabulary too) on a simulated
  clock. A scribe turn starts `LIVE_BATCH_SECONDS` after the first pending line, and again after
  a busy turn (the session's `schedule()` waits the same debounce again; `runHeadless` does not,
  so it was not used), and takes as long as the model call really took. Consolidation and the
  editor run as in `runHeadless`. At the end, `finish()` with `reviewOnFinish: false` as the
  service sets it, then `correctFromFinal` with the live lines as the final transcript. Every
  model call's input, output, cache-read and cache-write tokens are taken from the API's usage
  block and priced at list price (Sonnet 5.5 $2 / $10 / $0.10 / $2.50 per million, Haiku 5.5
  $0.10 / $0.50 / $0.01 / $0.125). The ledger (`calls.jsonl`) is written call by call, and a run
  stops at its budget or at the first usage-limit or billing error.
- Doc lag is from a line reaching the service to the end of the scribe turn that handled it;
  "speech end to doc" adds the transcription time.
- `livedoc_report.py` builds `livedoc.json` (all the numbers above) from the runs and dry runs.
- Spend: $1.3355 of the $1.50 cap (`spend.md`): four replays ($1.2665) and one notes call
  ($0.069). No usage-limit or billing error occurred.
