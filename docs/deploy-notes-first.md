# Rolling out notes-first

This is the rollout of branch `kurama/notes-first` on the Kakashi sandbox, the way back, and the measurements that say whether it worked. Nothing here has been run on the sandbox. Every dollar figure says where it comes from.

## What changes for a call

| | Before | After, with no new setting |
|---|---|---|
| Notes | Live doc during the call, corrected after it, plus a summary. With `VOICE_DOC=off`: transcript only, no summary. | Notes written after the call from the transcript. No live doc unless the start request has `"doc": "live"`. |
| Model calls per call | A scribe turn per line or two, editor and consolidation passes, a correction pass, one summary call. | One notes call. |
| Notes format | Six fields, nothing checkable. | The same six fields with the same types, plus evidence, reasons, dates, owner ids. |
| A failed transcription pass after the call | Meeting `failed`, no notes. | Notes from the live lines. |
| A failed summary call | No summary, no retry. | Three attempts, then a fallback model, then `POST /meetings/:id/summarize`. |

One default flips. `VOICE_DOC` unset used to mean "live doc when there is a model key". It now means off. Set `VOICE_DOC=live` to keep the old behaviour for every meeting.

## Before the rollout

Run these on a machine that has `ANTHROPIC_API_KEY`. The first two decide whether notes without the live doc are good enough, so run them before changing the sandbox.

| # | What | Command | Cost |
|---|---|---|---|
| 1 | The plan of measurement 2, no model call | `pnpm eval:notes --dry-run --arms transcript,state --state-dir <dir with the stored eval runs>` | $0 |
| 2 | Notes from the transcript alone against notes with the stored live doc, on the nine eval transcripts, plus a standup, a customer call and the unseen meeting from the transcript alone | `pnpm eval:notes --arms transcript,state --state-dir <dir with the stored eval runs>` | About $1.96: 21 notes calls $1.19, 21 judge calls $0.77. An estimate from request sizes at four characters a token. Hindi text costs more per word. |
| 3 | The stored real call through the new code, on the sandbox, with the whole call transcribed again | See "Replay" below, `--doc off --final-asr full` | One notes call, $0.03 to $0.06 by the same estimate, plus about $0.015 of sandbox time (the audit's figure). |

To grade notes an earlier run already wrote, with no notes call, pass its report: `pnpm eval:notes --from out/eval-notes-<stamp>.json[,<another>.json] [--dry-run]`. The stored notes go through today's checks in code again. Code checks are free. The judge runs only for notes that came out different from what was judged, or that were never judged; the others keep their stored verdicts. Use it after a change to `groundSummary` or the markdown. Reports written since this round keep each notes call's raw answer, so `--from` reruns the checks on what the model wrote, not on notes the checks already changed. A standup speaker left out of the notes gets the stored follow-up answer, or the visible line when none was stored. Add `--rejudge` to call the judge on every stored note, changed or not: the same notes judged twice give the judge's own noise. After a prompt change, write the notes again: run without `--from`, naming only the cases the change is about.

`<dir with the stored eval runs>` is the folder that holds `eval-<stamp>.json` and the `eval-<name>-<stamp>-r1/state.json` folders of the last `pnpm eval` run. It is not in the repo.

What to read in the output of 2:

- The last lines compare the arms over the nine transcripts both ran on. The bar is the audit's: the transcript arm passes at most 3 checks fewer than the state arm. If it does, the live doc adds nothing the notes need.
- `unsupported claims` per arm: statements in the notes that the transcript does not back. Lower is better. More in the state arm means the live doc feeds errors into the notes.
- `quotes found in the transcript`: how many decisions and action items carry a quote that code found. Anything well under 90% means the prompt or the matcher needs work before the page marks real items as unverified.
- For scale: the live pipeline cost $4.29 in model calls for the same nine transcripts (measured, from the stored eval).

What to read in the output of 3: `status done`, the summary with a timestamp on each action item and decision, `cost per role` with only `summary` above zero, and the line `live against final transcript: N of M words differ`. That last number is the measurement for `FINAL_ASR=gaps` below.

## Rollout

On the sandbox, in `~/work/meeting-whiteboard`. The compose commands use the host-network file, as the setup doc says this VM needs.

1. Check that no call is running: `curl -s -H "X-Meeting-Secret: $MEETING_SECRET" http://127.0.0.1:8790/meetings`, with `MEETING_SECRET` from `.env`, shows no meeting with status `joining`, `recording` or `finalizing`.
2. Note what runs now, for the way back: `git rev-parse HEAD` and `grep -E '^(VOICE_DOC|SUMMARY_|EMPTY_TIMEOUT|FINAL_ASR|VOCAB|TEAM_TIMEZONE|LIVE_)' .env`.
3. Get the code: `git fetch origin kurama/notes-first && git checkout --detach origin/kurama/notes-first`. Once the pull request is merged, use `kurama/discord-voice` instead. If `origin` is still the bundle from the first setup, add the GitHub remote first: `git remote add github https://github.com/<owner>/meeting-whiteboard.git` and fetch from `github`.
4. Edit `.env`. The first block is the rollout. The second is optional and each line stands alone.

   ```bash
   # required for the notes: a model key, if the file has none yet
   ANTHROPIC_API_KEY=...
   # remove any VOICE_DOC line, or set it explicitly
   VOICE_DOC=off
   # the team's time zone, so that "Friday" resolves to the right date
   TEAM_TIMEZONE=Asia/Kolkata
   ```

   ```bash
   # notes 75 s sooner; someone who drops for a minute has to ask again
   EMPTY_TIMEOUT_SECONDS=45
   # the team's first names, for the transcription. Only here: the repo is public
   VOCAB=<first names, comma-separated>
   # only after measurement 3 says the two transcripts are close
   FINAL_ASR=gaps
   ```

5. Build and start: `sudo docker compose -f docker-compose.yml -f docker-compose.host-network.yml up -d --build`.
6. Check: `curl -s http://127.0.0.1:8790/health | jq .doc` shows `"default": "off"` and a `summaryModel`. If `summaryModel` is null the key is missing or `SUMMARY_MODEL=off` is set, and calls will get a transcript and no notes.

The meetings site updates by itself. The image carries the page's code, and the publisher copies it into the meetings repo with the next meeting's push. Pages published earlier keep working: the new page renders old notes, and the old page renders new notes.

Kurama needs no change for this to work. It reads the same fields as before. Its side of the improvements (owner ids, the notes from the API, asking for the live doc) is listed in the pull request.

## After the rollout

| # | What | How | Cost |
|---|---|---|---|
| 4 | The first real call | `GET /meetings/<id>` after it ends | The call's own cost. Expected under $0.10 in model calls for a 60-minute call: one notes call (inferred from the estimate above; the audit's figure is $0.05). |
| 5 | Notes when the summary call fails | `POST /meetings/<id>/summarize` on that same finished call | One more notes call, $0.03 to $0.06 (estimate). |
| 6 | `FINAL_ASR=gaps` on the stored call | Replay with `--final-asr gaps` and `SUMMARY_MODEL=off` | No model call. Sandbox time only, about $0.015. |

What to read in 4:

- `usage.byRole`: only `summary` has calls. `usage.total.costUsd` is the model cost of the call. Before, the same field held the scribe, editor, consolidation and review as well.
- `final.startedAt` to `final.finishedAt`: how long the notes took after the call ended. With `FINAL_ASR=full` most of it is transcription.
- `summary.actionItems`: each has `evidence` and, for a speaker, `ownerId`. `summary.coverage.failedUtterances` is 0.
- On the page: action items first, a timestamp and quote under each item, and no item marked "quote not found in the transcript" that a person can find in the transcript by hand. One such item is a matcher bug worth reporting.

### Replay

The replay plays a stored meeting's audio through the service's own code with nothing published. `<id>` is a meeting directory under `/data/meetings` in the container.

```bash
sudo docker compose -f docker-compose.yml -f docker-compose.host-network.yml run --rm kakashi \
  node dist-voice/scripts/voice-replay.mjs --meeting /data/meetings/<id> --speed 2 --doc off --final-asr full
```

It prints the transcript source, how many utterances were transcribed again, the seconds from the end of the call to the notes, the word difference between the live and the final transcript, the notes, and the cost per role. Add `-e SUMMARY_MODEL=off` after `run --rm` for a run with no model call. `--doc live` replays with the live doc and costs what a live call costs: about $0.08 for the stored call by the brief's figure, which nobody has broken down.

When to set `FINAL_ASR=gaps`: when measurement 3 shows that few words differ between the two transcripts on real Discord audio. The repo's benchmark has the two passes within noise of each other on recorded speech (7.0% against 8.1% word error rate in English), and nobody has compared them on a real call. Under 10% of words differing means the second pass is not buying accuracy, and `gaps` then saves its whole run time: 15 to 24 minutes after a 60-minute call by the audit's estimate.

### The live doc at lower cost

For meetings that ask for the live doc. Not measured as a whole: the Haiku scribe is measured in the README, the 20-second batch is not.

```bash
MODEL=anthropic/claude-haiku-5-5
REVIEW_MODEL=anthropic/claude-sonnet-5-5
LIVE_BATCH_SECONDS=20
LIVE_CONSOLIDATE_SECONDS=0
```

Measure it with a replay of the stored call, `--doc live`, with these four set through `-e`. Cost: under the $0.08 of a default live replay. Compare `cost per role` and the doc with a default `--doc live` replay before using it on real calls.

## Rollback

Each step undoes one thing. Use the smallest one that fixes the problem.

| Problem | Undo |
|---|---|
| The team wants the live doc back on every call | `VOICE_DOC=live` in `.env`, then `sudo docker compose -f docker-compose.yml -f docker-compose.host-network.yml up -d`. No rebuild. |
| Notes arrive with holes after `FINAL_ASR=gaps` | Remove the line or set `FINAL_ASR=full`, then `up -d`. |
| The bot leaves too early | Remove `EMPTY_TIMEOUT_SECONDS` or set it to `120`, then `up -d`. |
| Discord ids must not be on the page | `PUBLISH_OWNER_IDS=off`, then `up -d`. Pages already published keep theirs until their meeting is published again with `POST /meetings/<id>/summarize`. |
| One meeting's notes are wrong or missing | `POST /meetings/<id>/summarize`. One notes call. |
| Anything else | The old code: `git checkout --detach <the commit noted in step 2>`, put the `.env` lines noted in step 2 back, then `up -d --build`. |

Going back to the old code is safe for stored meetings. The manifest only gained fields, and the old code ignores them. Notes written by the new code stay readable by the old page and by Kurama, because the six original fields kept their names and types. Do it when no call is running: the old code ignores a meeting's `doc` setting, so a call it resumes gets the live doc whatever was asked for.
