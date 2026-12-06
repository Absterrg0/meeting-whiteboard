# Discord voice notes: plan

Goal: meeting-whiteboard takes notes on KNOWIDEA's Discord voice calls. Transcription runs locally. The service runs on hp-4, and Kurama's watcher starts it.

This plan covers the architecture, the modules added or changed, the API contract, and the risks. Measured speed and memory are in [asr-benchmark.md](asr-benchmark.md).

## Flow

1. Kurama's watcher, on another always-on machine, sees two or more people in a voice channel for 30 seconds. It posts a consent notice in the text channel and calls `POST /meetings/start {guildId, channelId, requestedBy}`.
2. The service logs in as Kakashi, a separate Discord application (ID 1578717717664633023) with View Channels and Connect only. It listens and never sends messages; Kurama posts the consent notice and the links. It joins the channel muted but not deafened. Allowed channels: every voice channel of the KNOWIDEA guild (1454227059818762292) except its AFK channel, read at runtime from `guild.afkChannelId`, with optional allow and deny lists. It receives each speaker's Opus stream separately, keyed by Discord user ID.
3. Each stream is decoded, resampled to 16 kHz mono and cut into utterances at pauses. Each utterance goes to the local ASR worker. The text comes back as a line `{speaker: display name, userId, t, text}`. The line goes into the existing `MeetingSession`, so the scribe, editor and reducer build the doc live.
4. Every 2 minutes the service writes a checkpoint to a sink: the transcript, the event log, the state, the rendered doc, and the audio captured since the last checkpoint.
5. The meeting ends when the channel has had no humans for 2 minutes, or on `POST /meetings/:id/stop`. The bot leaves. The ASR worker re-transcribes every speaker's full audio with the final-pass settings. The service then corrects the live doc against that transcript: it loads the live event log, swaps in the final transcript, and runs one correction pass (the review model) that fixes misheard names and values and adds what the live pass missed. Live items are kept; a correction must quote the final transcript. The editor then updates the diagram. Only when the live pass recorded nothing (no model during the call, or live transcription failed) does it build the doc from scratch with a headless run. If the correction fails, the live doc is written as the final one. Then one call writes the summary (`final/summary.md`, `final/summary.json`), and the service writes the outputs.
6. If the service restarts during a meeting, it finds the unfinished meeting in the sink, restores it from the last checkpoint, rejoins the channel and carries on. A meeting that was finalizing is finalized again.

## Architecture

```
                         hp-4: one container (mem_limit 5g, cpus 6)
 watcher (other machine)  ┌─────────────────────────────────────────────────────────────────┐
 POST /meetings/start ───▶│ Node: meeting service (src/voice/), port 8790                    │
 X-Meeting-Secret         │   API (Hono) ── MeetingManager ── Meeting (one per call)         │
                          │                                   │                              │
 Discord voice (DAVE) ───▶│   DiscordVoiceSource ── per-user Opus ── decode ── 48k→16k ──┐   │
 Kakashi bot              │   (@discordjs/voice 0.19.2)                                  │   │
                          │   Segmenter (per speaker): utterances at 0.8 s pauses ◀───────┘   │
                          │     │ audio appended to audio/<userId>/<seq>.pcm                  │
                          │     ▼                                                             │
                          │   AsrClient ──HTTP 127.0.0.1:8791──▶ Python ASR worker (child)    │
                          │     │                                 one faster-whisper model,   │
                          │     │                                 one queue: live first,      │
                          │     │                                 final-pass chunks after     │
                          │     ▼                                 Silero VAD before Whisper   │
                          │   MeetingSession (existing) ── scribe / editor / reducer          │
                          │     │                                                             │
                          │   Checkpointer every 2 min ──▶ MeetingSink (LocalDirSink now,     │
                          │                                 GitSink later)                    │
                          │   Finalizer: final ASR job ── runHeadless() ── final/ outputs     │
                          └─────────────────────────────────────────────────────────────────┘
                            volumes: /data (meetings, checkpoints), /models (Whisper weights)
```

Why one container with two processes: the memory and CPU limits apply to the whole stack. With one container, `mem_limit: 5g` and `cpus: 6` cover the bot, the ASR and the server together, which is exactly the constraint. Node spawns the Python worker and restarts it if it dies. Python is needed because faster-whisper and Silero VAD are Python libraries. Node is needed because the existing session, scribe, editor and reducer are TypeScript, and because the only voice library with working DAVE receive is in Node (next section).

### Discord voice library under DAVE

Discord requires DAVE end-to-end encryption on non-stage voice calls since early March 2026 ([Discord support article](https://support.discord.com/hc/de/articles/38749827197591-A-V-E2EE-Enforcement-for-Non-Stage-Voice-Calls), [Discord blog](https://discord.com/blog/every-voice-and-video-call-on-discord-is-now-end-to-end-encrypted)). A bot that offers DAVE version 0 is rejected with close code 4017.

| Library | DAVE receive | Source |
|---|---|---|
| **`@discordjs/voice` 0.19.2** (npm `latest`, 2026-03-17) | Yes. DAVE send and receive arrived in 0.19.0 ([PR #10921](https://github.com/discordjs/discord.js/pull/10921)). Since 0.19.1 `@snazzah/davey` is a normal dependency ([PR #11385](https://github.com/discordjs/discord.js/pull/11385)). 0.19.2 drops non-Opus packets and strips RTP padding before DAVE decrypt ([PR #11449](https://github.com/discordjs/discord.js/pull/11449)). | [CHANGELOG](https://github.com/discordjs/discord.js/blob/main/packages/voice/CHANGELOG.md) |
| `@discordjs/voice` `1.0.0-dev` builds | Yes, plus fixes not yet in a stable release: recovery after a failed transition 0 ([issue #11653](https://github.com/discordjs/discord.js/issues/11653), [PR #11676](https://github.com/discordjs/discord.js/pull/11676)). Breaking API change, Node 24.17+. | same |
| discord.py 2.7 | DAVE for sending only. No receive API. | [whats_new](https://github.com/Rapptz/discord.py/blob/master/docs/whats_new.rst) |
| discord-ext-voice-recv | No. Released before DAVE; issues #53 and #61 report corrupted Opus. | [repo](https://github.com/imayhaveborkedit/discord-ext-voice-recv) |
| py-cord 2.8.1 | Partial. The changelog claims DAVE for sending. The receive code calls `dave.decrypt`, but a maintainer calls it "not in a stable working state". | [reader.py](https://github.com/Pycord-Development/pycord/blob/v2.8.1/discord/voice/receive/reader.py) |

What the 0.19.2 package does, read from its published `dist/index.js` (checked in `node_modules` after install, see the test `test/voice-dave-lib.test.ts`):

- `VoiceReceiver.parsePacket` decrypts the transport layer first, then calls `daveSession.decrypt(packet, userId)` per user.
- Transport encryption uses Node's built-in `aes-256-gcm`, so no sodium package is needed.
- Identify sends `max_dave_protocol_version` from davey (protocol version 1).

Decision: `@discordjs/voice@0.19.2`, `@snazzah/davey` (pulled in by it), `@discordjs/opus` for decoding, `discord.js` 14 for the gateway, Node 22.12 or newer. The bot joins with `selfDeaf: false` (the default is deafened, which receives nothing). A known 0.19.2 problem: when decryption keeps failing, the library destroys that user's stream. The source handles this by subscribing again on that user's next "speaking" event, and counts the drops in the meeting status. If drops are frequent in the first real test, the fallback is a pinned `1.0.0-dev` build.

## Modules

New code is under `src/voice/` (Node) and `asr/` (Python). The existing session, agent, reducer and renderers are reused unchanged, except one small addition to `MeetingSession` for resume.

| Module | What it does |
|---|---|
| `asr/meeting_asr/engine.py` | One faster-whisper model. Silero VAD before Whisper. Each window is encoded once, for both language detection and decoding. Short utterances are encoded at their own length instead of a padded 30 s window. Language detection limited to en and hi. Continues past the token limit, cuts repetition loops. |
| `asr/meeting_asr/presets.py` | The live and final settings, shared with the benchmark. |
| `asr/meeting_asr/vocab.py` | Reads `config/vocabulary.txt`: an initial prompt and a list of terms passed as hotwords. |
| `asr/meeting_asr/jobs.py` | One worker thread, one priority queue. Live utterances go first. The final pass is split into chunks, so live work for another meeting can run in between. |
| `asr/meeting_asr/server.py` | HTTP on 127.0.0.1 inside the container: `POST /v1/utterance`, `POST /v1/jobs`, `GET /v1/jobs/:id`, `GET /health`. |
| `src/voice/audio.ts` | 48 kHz stereo to 16 kHz mono (low-pass FIR, then decimate by 3), PCM helpers. |
| `src/voice/segmenter.ts` | Per speaker: joins 20 ms frames into utterances. An utterance ends after 0.8 s without packets, or at 20 s at the next short pause (hard cut at 28 s). Gaps inside an utterance are filled with silence. |
| `src/voice/source.ts` | The `VoiceSource` interface: per-user audio frames plus presence (how many humans are in the channel). Tests use a fake source. |
| `src/voice/discord.ts` | `DiscordVoiceSource`: discord.js gateway, `@discordjs/voice` join and receive, Opus decode, display names from voice states, presence from voice state updates. Ignores bots and `IGNORE_USER_IDS`. |
| `src/voice/wake.ts` | Detects a wake from a sandbox pause (a 2 s timer tick more than 10 s late), then confirms the gateway with a heartbeat ack or a fresh READY/RESUMED, and drops the socket to force a reconnect if neither arrives within 5 s. |
| `src/voice/keepalive.ts` | Optional `KEEPALIVE_URL`: while a meeting is active or finalizing, GETs the sandbox's own `/health` through its private port URL every 60 s so the sandbox does not pause. |
| `src/voice/asrClient.ts` | HTTP client for the worker, and the supervisor that spawns and restarts it. |
| `src/voice/sink.ts` | The `MeetingSink` interface and `LocalDirSink`. |
| `src/voice/meeting.ts` | One call: source, segmenters, audio store, live ASR, the `MeetingSession`, checkpoints, the empty-channel timer, stop, finalize, resume. |
| `src/voice/manager.ts` | All meetings: start (one per guild), stop, status, resume on boot. |
| `src/voice/api.ts` | The HTTP API and the secret check. |
| `src/voice/policy.ts` | Which channels Kakashi may join: the configured guild, not its AFK channel, not stage channels, optional allow and deny lists. Only Guilds and GuildVoiceStates intents. |
| `src/voice/main.ts` | Entry point: config from env, worker, Discord login, API on 8790. |
| `src/session.ts` (changed) | `restoreLive()` loads a checkpoint (events, transcript, processed count) and restarts the live clock at the right meeting time. |
| `docker/`, `docker-compose.yml` | One image with Node 22 and Python 3.12. Volumes for `/data` and `/models`. |

## Storage and checkpoints

Working directory per meeting, `DATA_DIR/meetings/<id>/`:

```
meeting.json            manifest: ids, status, speakers, clock, checkpoint seq, outputs, error
transcript.jsonl        live lines {t, userId, speaker, text, language}
events.jsonl            the session's event log (the state is a fold over it)
state.json, design-doc.md
audio/<userId>/<seq>.pcm    16 kHz mono s16le, speech only, one file per checkpoint period
audio/<userId>/<seq>.jsonl  index: {start (meeting s), offset, bytes} per utterance
final/                  transcript.jsonl, transcript.md, design-doc.md, state.json, events.jsonl, diagram.mmd
```

The sink interface:

```ts
interface MeetingSink {
  readonly kind: string;                                    // "local", later "git"
  put(meetingId: string, files: SinkFile[], message: string): Promise<void>;
  get(meetingId: string): Promise<Map<string, Buffer> | null>;
  list(): Promise<{ id: string; manifest: MeetingManifest }[]>;
}
```

- `put` replaces the named files and leaves the rest. `meeting.json` is always written last, so it marks a complete checkpoint.
- Audio files are named by checkpoint period, so a checkpoint only adds new audio files. Text files are rewritten. That maps well onto git: each checkpoint is one commit, and audio is never rewritten.
- `LocalDirSink(root)` writes each file to a temp name and renames it. Point `SINK_DIR` at a different disk or a network mount to survive the loss of the data disk.
- Checkpoints are not pushed anywhere. Publishing (`src/voice/publish.ts`, setup section 8) is separate: it pushes a meeting's public files to the meetings repo twice, at the start and when the notes are final, because each push is a Vercel deploy.

Resume: on boot the manager lists the sink. A meeting with status `recording` is restored into the working directory, the session is rebuilt from its events and transcript, and the bot rejoins the channel. The meeting clock continues from wall time, so the restart shows as a gap. At most the 2 minutes since the last checkpoint are lost. A meeting with status `finalizing` runs its final pass again.

## API contract

All routes except `/health` and `/live/:slug` need `X-Meeting-Secret: <MEETING_SECRET>`. `/live/:slug` needs `X-Live-Secret: <LIVE_SECRET>` instead, a separate secret, compared the same way. The check hashes both values with SHA-256 and compares with `crypto.timingSafeEqual`, so neither the content nor the length leaks through timing. If `MEETING_SECRET` is not set, those routes answer 503: the service fails closed.

| Route | Body | Answer |
|---|---|---|
| `GET /health` | | `200 {ok, asr: {ready, model, queue}, discord: {ready, user, lastEventAt, resumedAt}, keepalive: {enabled, running, lastOkAt, lastError}, doc: {enabled, model, editorModel, summaryModel, vocabularyTerms}, live: {enabled}, publish: {enabled, remote, baseUrl, queued, running, pushes, failures, lastOkAt, lastError}}` |
| `POST /meetings/start` | `{guildId, channelId, requestedBy}`, or `{userId, requestedBy}` with optional `guildId` (default `DISCORD_GUILD_ID`) to start in the voice channel that user is in. IDs are Discord snowflakes as strings; `requestedBy` is a user ID or display name. Optional `doc`: `"live"` gives this meeting the live doc, `"off"` notes after the call only; default `VOICE_DOC`, which is off. Anything else is a `400`. | `201 {id, status, channelId, channelName, ...}` for a new meeting. `404 {error, userId, guildId}` if that user is in no voice channel of the guild. `200` with the existing meeting if one already runs in that channel. `409 {error, id}` if the guild already has a meeting in another channel (one voice connection per guild). `403` if the channel is not allowed (another guild, the AFK channel, a stage channel, the deny list, or not on the allow list). `400` on a bad body. `503` if Discord or the ASR worker is not ready, or the gateway is not live 30 s after a wake. |
| `POST /meetings/:id/stop` | none | `202 {id, status: "finalizing"}`. Idempotent. `404` if unknown. |
| `POST /meetings/:id/summarize` | none | Writes the notes again from the stored transcript and pushes the page again. For a finished meeting whose notes failed or should be redone. `200 {id, model, usage, publishing, summary}`. `404` unknown meeting, `409` still recording or finalizing, `503` no notes model configured, `422` nothing was said, `502` the model call failed again. One model call. |
| `GET /meetings/:id` | | `200` with `{id, guildId, channelId, requestedBy, doc, status, startedAt, endedAt, speakers: [{userId, name, label}], lines, live: {pendingUtterances, lagSec}, checkpoint: {seq, at}, final: {progress, source, retranscribed, asrError}, outputs: {transcript, doc, state, events, diagram, summary, summaryJson, summaryError, live: {...}}, usage: {byRole: {scribe, editor, consolidation, review, decider, summary}, total}, shareUrl, published: {startedAt, finalAt, lastError}, summary, error}`. `doc` is `"live"` or `"off"`. `summary` is the notes (the object under "Notes" below, with each action item's `ownerId`), or null while there are none. `final.source` says where the transcript's lines came from: `final`, `gaps` or `live`. Paths are absolute paths on the server. `usage` is the model spend so far, each entry `{calls, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd}`; it survives a restart. `shareUrl` is the meeting's page on the meetings site, or null when publishing is off (setup section 8). The start answer has the same fields. A meeting that finished before a restart answers from its stored files with the same `speakers` list, `summary` and `shareUrl`; the fields that describe a running meeting (`live`, `lines`) are absent. |
| `GET /live/:slug` | | For the meetings site's live view (setup section 9). `200 {version, status, title, channel, startedAt, elapsedSec, speakers, state, events, transcript}` while the meeting is joining, recording or finalizing, with `ETag: "<version>"`; `304` on a matching `If-None-Match`. Display names only, redacted like the published files: no IDs, audio or paths. `404` for any other slug or once the meeting is done. `401` on a wrong secret, `503` when `LIVE_SECRET` is not set. Always `Cache-Control: no-store`. |
| `GET /meetings` | | recent meetings, same shape without the large fields |

Status values: `joining`, `recording`, `finalizing`, `done`, `failed`.

### Notes

`summary` in `GET /meetings/:id`, `final/summary.json` on the server and `summary.json` on the meetings site are the same object (`MeetingSummary` in `src/agent/summary.ts`).

| Field | Type | |
|---|---|---|
| `tldr` | string | Version 1. |
| `topics` | `[{heading, points: string[]}]` | Version 1. |
| `decisions` | `string[]` | Version 1. One sentence each. |
| `actionItems` | `[{task, owner, due, ...}]` | Version 1: `task` string, `owner` string or null, `due` string or null, as it was said. |
| `openQuestions` | `string[]` | Version 1. |
| `nextSteps` | `string[]` | Version 1. Always empty since version 2: what is next is in the action items. |
| `version` | `2` | |
| `kind` | `design`, `standup`, `customer`, `planning` or `general` | What sort of call the notes were written as. |
| `decisionDetails` | `[{text, reason, status, rejected, evidence}]` | The decisions again in the same order. `reason` string or null, `status` `firm` or `tentative`, `rejected` the options that lost. |
| `actionItems[].dueDate` | `YYYY-MM-DD` or null | `due` resolved from the day of the call in `TEAM_TIMEZONE`, when the words name one day. |
| `actionItems[].committed` | boolean | True when the line cited for the task is the owner's own (the model is asked to cite where the owner takes it on). False when someone else gave it to them and they never said yes, or when that is not certain. |
| `declined` | `[{task, by, evidence}]` | Tasks someone turned down, and who. Not tasks to do; someone else may own the same task in `actionItems`. Absent before this field was added. |
| `actionItems[].ownerId` | string or null | The owner's Discord user id, when the owner is exactly one speaker of the call. |
| `evidence` | `{ts, speaker, quote}` or null | On each decision detail and action item: the transcript line behind it. The quote is looked up in the transcript in code. Null means it was not found there; the page marks the item. |
| `date`, `attendees`, `durationSec` | | The day of the call, the speakers, the length. |
| `coverage` | `{lines, failedUtterances, transcript}` | `failedUtterances` above 0 means part of the call has no transcript. |

The version 1 fields keep their names and types in every later version. Readers that parse the notes (Kurama) rely on them.

## Transcription settings

Defaults, all configurable in `.env`. Each choice below was measured; see [asr-benchmark.md](asr-benchmark.md).

- Model `large-v3-turbo` through faster-whisper, `compute_type=int8`, `cpu_threads=6`, one instance shared by every meeting through one queue (live utterances first).
- Silero VAD before Whisper in both passes. Utterances with less than 0.3 s of speech are dropped without calling Whisper.
- Each window is encoded once. That encoding gives both the language and the text.
- The encoder sees the utterance plus 3 s of real silence, not a padded 30 s window. That halves the cost of a short utterance and lowered the error rate.
- Language detection limited to English and Hindi (`ASR_LANGUAGES=en,hi`).
- `config/vocabulary.txt`: an initial prompt in the calls' code-mixed style, and team terms passed as hotwords. `VOCAB` adds terms ahead of the file's. A line that starts with a run of three or more terms, or with the prompt's first words, has that run removed: Whisper copies its prompt on near-silence.
- Live: greedy decoding, one temperature fallback.
- Final: beam 5, the full temperature fallback. A speaker's utterances are joined into chunks of up to 24 s. No carried context: prompting a chunk with the previous chunk's text made Whisper copy it.
- When a decode stops at the token limit (fast Hindi needs about 16 tokens a second), it continues from the last complete segment.
- Repetition loops are cut to one copy. The compression-ratio threshold is 3.0 instead of 2.4, because normal Devanagari text already scores 2.0 to 2.3.

## Risks

| Risk | Mitigation |
|---|---|
| DAVE receive in 0.19.2 is not officially supported by Discord, and has a known recovery bug. | Resubscribe on each speaking start. Count drops and show them in the status. Fallback: pin a `1.0.0-dev` build. Needs a real call to verify. |
| Turbo's encoder costs about 12 s per padded 30 s window on this CPU, which would be slower than real time. | Measured fix: encode each utterance at its own length (live RTF 0.27 to 0.32). Live work goes first in the queue. The final pass covers anything the live pass missed. |
| Hindi is detected as Urdu and written in Perso-Arabic script. | Detection limited to en and hi. |
| Code-mixed speech: English terms come out transliterated into Devanagari, or Hindi comes out translated. | The vocabulary prompt in the code-mixed style. Measured in the benchmark. |
| The LLM is not available on this machine (no API key). | Without a key the service still records, transcribes, checkpoints and writes the final transcript. The doc fields in the status say why they are missing. |
| Two people with the same display name. | The label gets the last 4 digits of the user ID. Lines always keep the user ID. |
| People who did not consent. | The watcher posts a notice. `IGNORE_USER_IDS` drops a user's audio before it is decoded. Bots are ignored. |
| Port 8790 is reachable from the network. | The shared secret on every route but `/health`. Run it on a private network (for example Tailscale) or behind TLS; the secret travels in a header. |
| Disk: speech-only audio is about 115 MB per speaker-hour (16 kHz s16le). | Fine for local disk. For a git sink, skip audio or compress it to Opus first. |
| A machine dies during finalize. | The manifest says `finalizing`; on restart the final pass runs again from the stored audio. |
| Memory creep over a long call. | Audio goes to disk, not memory. Node heap capped. The container limit is a hard stop; measured peak is in the benchmark. |
