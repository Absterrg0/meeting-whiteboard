# Discord voice notes: setup

How to run the meeting service on hp-4 (or any Linux box with Docker) and connect Kurama's watcher to it. The design is in [discord-voice-plan.md](discord-voice-plan.md).

## 1. The bot: Kakashi

Kakashi is a separate Discord application from Kurama, so its voice connection and permissions are its own.

- Application ID: `1578717717664633023` (not secret).
- Invited to KNOWIDEA Technologies Ltd (guild `1454227059818762292`) with View Channels and Connect only (permissions `1049600`). It cannot send messages: Kurama posts the consent notice and the links. Re-invite link if needed:

  ```
  https://discord.com/oauth2/authorize?client_id=1578717717664633023&scope=bot&permissions=1049600
  ```

- No privileged intents. The code asks for Guilds and Guild Voice States only.
- It joins muted, never speaks, and may join any voice channel of the guild except the AFK channel, which it reads from the server settings at runtime. `VOICE_CHANNEL_ALLOW` and `VOICE_CHANNEL_DENY` narrow that further; both are empty by default.
- The token goes in `.env` as `DISCORD_BOT_TOKEN` (the file is gitignored). Without it the service starts, logs an error, `/health` says `DISCORD_BOT_TOKEN is not set`, and `/meetings/start` answers 503.

## 2. Configure

```bash
cd meeting-whiteboard
cp .env.example .env
```

Edit `.env`:

```bash
MEETING_SECRET=<openssl rand -hex 32>        # the watcher sends this in X-Meeting-Secret
DISCORD_BOT_TOKEN=<Kakashi's bot token>
DISCORD_GUILD_ID=1454227059818762292
VOICE_BIND_ADDR=<hp-4's private address>     # e.g. its Tailscale IP; 127.0.0.1 if the watcher is on hp-4
# For the doc (optional): a real key, or delete the placeholder line. Without a key the service
# still records, transcribes and writes the transcript; the doc fields say why they are empty.
ANTHROPIC_API_KEY=sk-ant-...
```

Everything else has defaults (`.env.example`, section "Discord voice notes"). The team vocabulary is `config/vocabulary.txt`. Edit it, then restart.

## 3. Start

```bash
docker compose up -d --build        # ~5 minutes the first time
docker compose logs -f kakashi
```

The first start downloads large-v3-turbo (about 1.6 GB) from Hugging Face into the `voice-models` volume. It is free and needs no account. Later starts load it from the volume in about 10 seconds. The service is ready when the log says `ASR worker ready` and `discord: logged in as Kakashi#...`:

```bash
curl -s http://<VOICE_BIND_ADDR>:8790/health | jq
```

The container is limited to `mem_limit: 5g` and `cpus: 6`. Port 8790 only; 8787 is kurama-jobs.

**If the container won't start** with an iptables error ("can't initialize iptables table `raw`"), Docker's bridge network doesn't work on that host. That is the case on this Maritime VM. Use host networking instead, and set `VOICE_HOST` in `.env` to the address the watcher should reach (127.0.0.1 if it runs on the same machine):

```bash
docker compose -f docker-compose.yml -f docker-compose.host-network.yml up -d --build
```

Every `docker compose` command below then needs the same two `-f` options.

## 4. Check transcription without Discord

This plays recorded English, Hindi and code-mixed speakers through the whole pipeline inside the container, and prints the live and final transcripts, the lag and the memory peak of the container:

```bash
python3 -m venv /tmp/bench && /tmp/bench/bin/pip install soundfile numpy pyarrow
/tmp/bench/bin/python -I bench/asr/prepare.py --raw /tmp/asr-raw --out ./data/asr-samples --per-set 30   # ~900 MB download
docker compose run --rm -v "$PWD/data/asr-samples:/samples:ro" kakashi \
  node dist-voice/scripts/voice-offline-demo.mjs --samples /samples
```

## 5. Connect Kurama's watcher

The watcher runs on the other machine. When two or more people have been in a voice channel for 30 seconds, it posts the consent notice and calls:

```bash
curl -s -X POST http://<hp-4>:8790/meetings/start \
  -H "X-Meeting-Secret: $MEETING_SECRET" -H "Content-Type: application/json" \
  -d '{"guildId":"<guild id>","channelId":"<voice channel id>","requestedBy":"<user id>"}'
```

Or start in whatever voice channel a user is in. Kakashi reads that from its gateway voice states, which Kurama can't see. `guildId` defaults to `DISCORD_GUILD_ID`:

```bash
curl -s -X POST http://<hp-4>:8790/meetings/start \
  -H "X-Meeting-Secret: $MEETING_SECRET" -H "Content-Type: application/json" \
  -d '{"userId":"<user id>","requestedBy":"<display name>"}'
```

That answers like the channel form, plus `404` if the user is not in a voice channel of the guild. The answer has `channelId` and `channelName` of the channel it resolved.

- `201` with the meeting (`id`, `status: "recording"`) once the bot has joined. Joining can take up to 30 s, so use a client timeout of 45 s or more.
- `200` with the same meeting if it is already recording in that channel. Retrying is safe.
- `409` if the guild already has a meeting in another channel (a bot has one voice connection per guild).
- `503` if Discord or the transcription worker is not ready, or two meetings are already recording.

- `403` if the channel is not allowed: another guild, the AFK channel, a stage channel, or the allow/deny lists.

Then, optionally:

```bash
curl -s http://<hp-4>:8790/meetings/<id> -H "X-Meeting-Secret: $MEETING_SECRET"            # status, lag, outputs
curl -s -X POST http://<hp-4>:8790/meetings/<id>/stop -H "X-Meeting-Secret: $MEETING_SECRET"  # end it now
```

The bot leaves by itself 2 minutes after the last person leaves. It then runs the final pass. The status goes `recording` → `finalizing` → `done`. `GET /meetings/:id` then lists the output paths:

| Output | Path in the container |
|---|---|
| Final transcript (JSONL and Markdown) | `/data/meetings/<id>/final/transcript.jsonl`, `transcript.md` |
| Final doc, state, events, diagram | `/data/meetings/<id>/final/design-doc.md`, `state.json`, `events.jsonl`, `diagram.mmd` |
| Live transcript and doc | `/data/meetings/<id>/transcript.jsonl`, `design-doc.md` |
| Checkpoints | `/data/checkpoints/<id>/` |

Copy them out with `docker compose cp kakashi:/data/meetings/<id> ./`. The doc is also at `GET /meetings/<id>/doc`.

## 6. A paused sandbox: waking and keepalive

On Maritime the sandbox pauses after a few idle minutes, and processes and memory survive the pause. Kurama wakes it by calling the service's private port URL; a paused sandbox wakes on such a request in about 1 s.

- **Waking.** After a pause the gateway websocket is usually dead while discord.js still says it is ready. A 2 s timer notices the wake when a tick arrives more than 10 s late. The service then asks Discord for a heartbeat ack. If neither the ack nor a fresh READY/RESUMED arrives within 5 s, it drops the socket so discord.js resumes or identifies again. A start request that arrives during this waits up to 30 s for a live gateway, then answers `503` if it never comes. Joins and rejoins wait the same way. `/health` shows `discord.lastEventAt` (the last gateway event, heartbeat acks included) and `discord.resumedAt` (the last wake; `null` if none).
- **Keepalive.** During a meeting nothing outside calls in, so the sandbox would pause mid-call. Set `KEEPALIVE_URL` in `.env` to the sandbox's own private port URL, for example `https://8790-sbx-<id>.sb.mtm.sh/?token=<token>`. While a meeting is active or finalizing, the service GETs the same origin and query with the path `/health` every 60 s, with a 20 s timeout, and stops when no meeting is left. The URL holds a token, so the service never logs it: a failure is logged as `keepalive failed: HTTP <status>` or `keepalive failed: <error class>`. `/health` shows `keepalive: {enabled, running, lastOkAt, lastError}`. Restart after setting it: `docker compose up -d`.

## 7. First real call: what to check

These parts are untested because they need a real bot token and a call:

1. The bot joins a channel and `GET /meetings/:id` shows `source.packets` growing while people talk. If `source.decodeErrors` or `source.resubscribes` keep growing, DAVE decryption is failing. Note it, and try the `@discordjs/voice` `1.0.0-dev` build (see the plan's risks).
2. Each line has the right person's name. Test with two people talking in turn.
3. Lines appear within a few seconds of each pause (`live.lagSec` stays low).
4. Everyone leaves: 2 minutes later the bot leaves and the status goes to `finalizing`, then `done`.
5. `docker compose restart kakashi` during a call: the meeting resumes (`resumes: 1`) and the bot rejoins.

## 8. Publishing the notes to the meetings site

With `PUBLISH_GIT_REMOTE` set, the service pushes each meeting to a private GitHub repo, and Vercel deploys that repo as a static site. Every push is a Vercel deploy (Hobby allows about 100 a day), so there are two pushes per meeting: a "recording in progress" page when recording starts, and the final notes when the final pass is done. Checkpoints stay local (`SINK_DIR`).

Each meeting gets a slug: the date plus 24 random characters, for example `2026-12-05-u30pjqalhtzslefivdog544f`. Its page is `<PUBLIC_MEETINGS_BASE_URL>/m/<slug>/`. The production URL is public, so the link is the only protection. The root page lists nothing.

`.env`:

```bash
PUBLISH_GIT_REMOTE=git@github-meetings:<owner>/meetings.git
PUBLISH_SSH_KEY=/home/user/.ssh/meetings_deploy     # host path; mounted read-only at /run/publish-ssh/key
PUBLIC_MEETINGS_BASE_URL=https://<project>.vercel.app
# PUBLISH_GIT_NAME / PUBLISH_GIT_EMAIL: the commit author (default Kakashi <kakashi@meeting-notes.invalid>)
```

How the container pushes: the image has git, openssh-client, an ssh config (`docker/publish-ssh.conf`) and GitHub's host keys (`docker/github_known_hosts`, fingerprints checked against GitHub's published ones). Compose mounts only the deploy key, read-only. The key has write access to the meetings repo and nothing else. The service keeps its clone at `/data/publish/meetings` on the data volume.

What a meeting's directory holds: `meta.json` (title, channel name, start and end, speakers' display names, duration, models, the meeting's total model cost), `doc.md`, `state.json`, `events.json` (without the raw operation inputs), `diagram.mmd`, `transcript.json`, `transcript.md`, and, once the summary is written, `summary.md` and `summary.json`. Never audio, Discord IDs, tokens or server paths; an ID or a path that shows up in what people said is replaced with `[id]` or `[path]`.

Each push runs in the background, one at a time: fetch, reset to `origin/main`, write `meetings/<slug>/` and the site kit, commit, `pull --rebase`, push. A failed attempt is retried after 2 s, 10 s, 30 s, 2 min, 5 min and 10 min; then the error goes into the meeting's `published.lastError`. A recording never waits for a push. After a restart, finished meetings of the last 7 days whose final notes were not pushed are pushed again.

`GET /meetings/:id` and the start answer have `shareUrl` (null without `PUBLIC_MEETINGS_BASE_URL`) and `published: {startedAt, finalAt, lastError}`. `/health` has `publish: {enabled, remote, branch, baseUrl, siteKit, queued, running, pushes, failures, lastOkAt, lastError}`.

The site: `share/` in this repo is the site kit. `pnpm share:build` bundles the viewer (`web/src/share`, the whiteboard's own Doc and Diagram components, read-only) and assembles `dist-share/kit/`. The publisher copies the kit into the meetings repo on each push, in the same commit, so a new image updates the site with the next meeting. In the meetings repo, `npm run build` runs `site/build.mjs`, which has no dependencies and writes `dist/`.

The page has three tabs: Summary, Whiteboard and Transcript. Summary is the default once the notes are final and a summary exists; during a call the page opens on the whiteboard.

Vercel project settings: Framework Preset "Other", Root Directory empty (the repo root), Build Command `npm run build`, Output Directory `dist`, Install Command `npm install`, Node.js 22.x. `vercel.json` in the repo sets the same, plus `cleanUrls`, `trailingSlash` and the `X-Robots-Tag: noindex, nofollow` and `Referrer-Policy: no-referrer` headers.

To try it without a call: `pnpm share:build && pnpm publish:fixture -- --remote <remote> --clone /tmp/meetings-clone` pushes a fixture meeting titled "Test meeting, safe to delete". To remove a meeting, delete `meetings/<slug>/` in the repo and push.

## 9. Live view on the meetings site

While a call runs, the meeting page can show the whiteboard and the transcript as they grow. The page polls the site's own function at `/api/live/<slug>.json` every 3 s. The `.json` matters: `trailingSlash` in `vercel.json` redirects a path without an extension to `<path>/`, and Vercel's route for the function does not match that. The function asks the service for `GET /live/<slug>` through the sandbox's private port URL. The service answers only while that meeting is joining, recording or finalizing; any other slug gets `404`. The page stops polling when the meeting ends, or after 4 hours, and reloads once the final notes are deployed.

The function and the service share a secret that is separate from `MEETING_SECRET`. With it, the site can read live notes and nothing else: it cannot start, stop or list meetings.

1. Generate the secret: `openssl rand -hex 32`.
2. In the sandbox's `.env`, add `LIVE_SECRET=<value>`, then `sudo docker compose up -d`. `/health` shows `live: {enabled: true}`.
3. In the Vercel project (Settings, Environment Variables, Production), add:
   - `KAKASHI_LIVE_URL`: the sandbox's private port URL for 8790 with its token, for example `https://8790-sbx-<id>.sb.mtm.sh/?token=<token>`. The function keeps the query and sets the path to `/live/<slug>`.
   - `KAKASHI_LIVE_SECRET`: the same value as `LIVE_SECRET`.
4. Redeploy the site, or wait for the next meeting's push.

Without these, the function answers `503` and the page shows the "recording in progress" page as before. A request to the private port URL wakes a paused sandbox, so a viewer's page keeps the sandbox awake during the call, like the keepalive.

What the function does: it accepts only `GET` and a slug of the form `YYYY-MM-DD-` plus 24 lowercase letters or digits. It forwards `X-Live-Secret` and a valid `If-None-Match`, waits at most 20 s, follows at most two redirects on the same origin, and answers with `Cache-Control: no-store`. Its errors are generic (`502 live view unavailable`, `504`), so neither the URL nor the secret reaches the browser.

What the service returns: `{version, status, title, channel, startedAt, elapsedSec, speakers, state, events, transcript}`, with speakers' display names only and the same redaction as the published files. No Discord IDs, audio or server paths. `version` changes whenever the doc or the transcript does; an unchanged meeting answers `304`.

## 10. Summary, vocabulary and cost

**Notes after the call.** This is what a meeting gets by default. When the call ends, one call to `SUMMARY_MODEL` (default `anthropic/claude-sonnet-5-5`, effort `SUMMARY_EFFORT=medium`) writes the notes from the transcript: a TL;DR, action items, decisions with their reasons, open questions, and key points under topic headings. It is in plain English even when the call was in Hindi or mixed. The prompt handles a design discussion, a standup, a customer call and a planning call differently.

Every decision and action item cites a transcript line: timestamp, speaker and a short quote. Code looks the quote up in the transcript. An item whose quote is not there is kept and marked "quote not found in the transcript" on the page. An owner who neither spoke nor was named is dropped, and so is a due date that was never said. Whether someone took a task on or turned it down is the model's judgment, made from the whole call in whatever language it was held; code checks the facts behind it, which hold in any language: the quote is in the transcript, and whose line it is. An owner is confirmed when the line the model cites for the task is the owner's own; otherwise the task is marked "assigned, not confirmed". A task someone turned down is listed under "Declined" only when the quote is in a line that person said. Anything less certain stays an action item, marked "assigned, not confirmed": code never removes an action item. "Friday" becomes a date from the day of the call in `TEAM_TIMEZONE`.

The notes are not lost to one failure. If the transcription pass after the call fails, they are written from the live lines. The model call is tried three times, then once on `SUMMARY_FALLBACK_MODEL`. If that fails too, the transcript is still published, `outputs.summaryError` says why, and `POST /meetings/:id/summarize` writes the notes later. `SUMMARY_MODEL=off` turns the notes off.

**The live doc** is the whiteboard and diagram written during the call. It is most of a meeting's model cost (on the nine eval transcripts: $4.29 measured for the live pipeline, against an estimated $0.65 for the notes calls alone), so it is per meeting: a start request with `"doc": "live"`. `VOICE_DOC=live` gives it to every meeting. `LIVE_BATCH_SECONDS` and `LIVE_CONSOLIDATE_SECONDS` set how often its model calls run. With Groq packed clips, `LIVE_BATCH_SECONDS=100 LIVE_CONSOLIDATE_SECONDS=0 SCRIBE_PROMPT=batch SCRIBE_TOOLS=batched FINAL_CORRECTION=retranscribed` gives one scribe turn about every 110 s for about $0.62 per call-hour instead of $2.20, at the same checks, with the doc finished within 25 s of the call ending; the doc then lags speech by about a minute (`bench/asr/bakeoff/results/LIVEDOC-BATCH.md`). `FINAL_CORRECTION=retranscribed` skips the correction after the call when `FINAL_ASR=gaps` transcribed nothing again.

**After the call.** `FINAL_ASR=full` transcribes the whole call again and replaces the live lines. `FINAL_ASR=gaps` keeps the live lines and transcribes only the utterances that have no live line, so the notes are written minutes sooner. `final.source` in `GET /meetings/:id` says which happened.

**Vocabulary.** `config/vocabulary.txt` lists the team's names, one per line, with the forms Whisper tends to produce: `OpenClaw = open-claw | open claw`. `VOCAB` in `.env` adds terms ahead of the file's, separated by commas or semicolons. Whisper gets the terms as hotwords. The scribe, the editor and the summary get them as canonical spellings, with the misheard forms. Whisper sometimes copies the prompt into its output on silence; the worker removes a leading run of three or more vocabulary terms from a line.

**Cost.** Each meeting records its model spend per role: `scribe`, `editor`, `consolidation`, `review` (the final correction pass), `decider` and `summary`. `GET /meetings/:id` has it as `usage: {byRole, total}`, each with `calls`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens` and `costUsd`. The manifest in the sink has the same, and the published `meta.json` has the total.

