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

What a meeting's directory holds: `meta.json` (title, channel name, start and end, speakers' display names, duration, models), `doc.md`, `state.json`, `events.json` (without the raw operation inputs), `diagram.mmd`, `transcript.json` and `transcript.md`. Never audio, Discord IDs, tokens or server paths; an ID or a path that shows up in what people said is replaced with `[id]` or `[path]`.

Each push runs in the background, one at a time: fetch, reset to `origin/main`, write `meetings/<slug>/` and the site kit, commit, `pull --rebase`, push. A failed attempt is retried after 2 s, 10 s, 30 s, 2 min, 5 min and 10 min; then the error goes into the meeting's `published.lastError`. A recording never waits for a push. After a restart, finished meetings of the last 7 days whose final notes were not pushed are pushed again.

`GET /meetings/:id` and the start answer have `shareUrl` (null without `PUBLIC_MEETINGS_BASE_URL`) and `published: {startedAt, finalAt, lastError}`. `/health` has `publish: {enabled, remote, branch, baseUrl, siteKit, queued, running, pushes, failures, lastOkAt, lastError}`.

The site: `share/` in this repo is the site kit. `pnpm share:build` bundles the viewer (`web/src/share`, the whiteboard's own Doc and Diagram components, read-only) and assembles `dist-share/kit/`. The publisher copies the kit into the meetings repo on each push, in the same commit, so a new image updates the site with the next meeting. In the meetings repo, `npm run build` runs `site/build.mjs`, which has no dependencies and writes `dist/`.

Vercel project settings: Framework Preset "Other", Root Directory empty (the repo root), Build Command `npm run build`, Output Directory `dist`, Install Command `npm install`, Node.js 22.x. `vercel.json` in the repo sets the same, plus `cleanUrls`, `trailingSlash` and the `X-Robots-Tag: noindex, nofollow` and `Referrer-Policy: no-referrer` headers.

To try it without a call: `pnpm share:build && pnpm publish:fixture -- --remote <remote> --clone /tmp/meetings-clone` pushes a fixture meeting titled "Test meeting, safe to delete". To remove a meeting, delete `meetings/<slug>/` in the repo and push.
