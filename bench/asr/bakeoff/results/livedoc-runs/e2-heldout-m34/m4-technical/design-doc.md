# Kakashi hosting and speech recognition (ASR): design

Deciding where to host Kakashi and how to run speech recognition, based on benchmark results for faster-whisper on HP-4.

> **Status at 00:28:16:** 13 decisions (1 tentative) · 4 open questions · 9 action items · 4 to confirm

## Summary

Kakashi's Voice Service moves to a dedicated 8 vCPU Maritime box in Mumbai for India data residency, running faster-whisper for the live pass and a gaps-mode final pass that re-transcribes only missed utterances. Notes publish through a private GitHub repo and a password-protected Vercel site linked in Discord, and committed action items become Linear tickets. Still open: measuring code-mixed meaning loss and the memory limit if large-v3 is adopted.

## Requirements and constraints

**Goals**

- Hard customer requirement: data must be hosted in India, in the Mumbai region. _(00:23:31)_
- Customer audio must be deleted within 7 days. _(00:23:38)_

## Architecture

```mermaid
flowchart LR
  n_cmp_faster_whisper_asr["faster-whisper ASR (TBD)"]
  n_cmp_hp4_host{{"HP-4 host"}}
  n_cmp_maritime_voice_box{{"Maritime voice box (Mumbai)"}}
  n_cmp_discord_channel(["Discord channel"])
  n_cmp_github_meetings_repo(["GitHub Meetings repo"])
  n_cmp_vercel_notes_site["Vercel notes site"]
  n_cmp_kurama_linear_bot["Kurama action-item bot"]
  n_cmp_linear(["Linear"])
  n_cmp_kurama_jobs[["kurama-jobs scheduler"]]
  n_cmp_data_volume[("Data volume")]
  n_cmp_kakashi_api["Kakashi API"]
  n_cmp_discord_channel -.->|"stream per-speaker audio"| n_cmp_faster_whisper_asr
  n_cmp_github_meetings_repo -->|"build static site"| n_cmp_vercel_notes_site
  n_cmp_vercel_notes_site -->|"post notes link"| n_cmp_discord_channel
  n_cmp_github_meetings_repo -->|"read notes"| n_cmp_kurama_linear_bot
  n_cmp_kurama_linear_bot -->|"create ticket"| n_cmp_linear
  n_cmp_kurama_jobs -.->|"health check every 60 s"| n_cmp_faster_whisper_asr
  n_cmp_faster_whisper_asr -.->|"runs on"| n_cmp_maritime_voice_box
  n_cmp_faster_whisper_asr -.->|"write checkpoint every 2 min"| n_cmp_data_volume
  n_cmp_faster_whisper_asr -.->|"report live lag"| n_cmp_kakashi_api
  n_cmp_kurama_jobs -->|"runs on"| n_cmp_hp4_host
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
  classDef existing stroke:#5b7083,color:#2f3f4e,fill:#eef2f6;
  class n_cmp_faster_whisper_asr tbd;
  class n_cmp_hp4_host existing;
  class n_cmp_discord_channel existing;
  class n_cmp_github_meetings_repo existing;
```

- **faster-whisper ASR** (TBD): Runs live pass and gaps-mode final pass for Kakashi on the Maritime box.
- **HP-4 host** (exists today): Shared host running Kurama jobs, including the health watcher.
- **Maritime voice box (Mumbai)**: Dedicated Mumbai box hosting the whole Voice Service; pauses when idle.
- **Discord channel** (exists today): Source of per-speaker call audio and destination for the notes link.
- **GitHub Meetings repo** (exists today): Private repo receiving the pushed notes after each call.
- **Vercel notes site**: Builds the static notes site, protected by password for the pilot.
- **Kurama action-item bot**: Reads notes and creates Linear tickets for committed action items.
- **Linear**: Issue tracker receiving one ticket per committed action item.
- **kurama-jobs scheduler**: Existing job scheduler on HP-4 that runs the health watcher every 60 seconds.
- **Data volume**: Disk holding checkpoints of transcript, audio index and manifest.
- **Kakashi API**: Serves the get-meetings response, including the live lag field.

## Decisions

### ASR benchmark · open

_How fast and accurate is ASR on the current host?_

- Open: The ~20% meaning loss is only a guess and must be measured before deciding anything based on it. _(00:02:36)_
- Open: large-v3 may push worker RAM to about 4 GB against the 5 GB container limit, which would be tight. If adopted, raise the limit, e.g. a 32 GB box; to be revisited after the model comparison. _(00:22:37)_
- Note: Benchmark ran on HP-4 with faster-whisper, large-v3-turbo model, INT8, six threads. Container memory limit is 5GB. _(00:00:30)_
- Note: The live pass transcribes each utterance during the call with RTF 0.3, so 1 minute of audio takes about 18 seconds. _(00:01:00)_
- Note: The final pass re-transcribes the whole call after it ends, with beam search, at RTF 0.5. A one-hour call takes roughly 30 minutes if nothing else runs on the box. _(00:01:25)_
- Note: Word error rate for English is 7%. _(00:01:40)_
- Note: Users want to see notes as soon as the call ends, so the final pass delay is a problem. _(00:01:31)_
- Note: Word error rate is 35% for Hindi and 49% for code-mixed speech. Hindi CER is 17%, so characters are mostly right but spelling differs. _(00:01:49)_
- Note: In code-mixed speech the model writes many English words in Devanagari (e.g. deploy), so words do not match the reference. Real meaning loss is guessed at about 20% but has not been measured. _(00:02:16)_
- Note: Worker peak memory was reported as 0.1 GB out of the 5 GB limit; no memory issue. _(00:02:47)_
- Note: After a speaker stops, the line appears with a median delay of 2.4 seconds, which is acceptable for the live view. _(00:02:53)_
- Action: **Kabir**: Compare turbo with full large-v3 on Hindi and mixed speech, including CPU time. (due Friday, 11 December)

### Hosting · decided

**Voice Service on dedicated Maritime box, Mumbai, 8 vCPU.** Move the whole Voice Service (live and final pass) to a dedicated Maritime box in the Mumbai region with 8 vCPU, 16 GB, about 9 cents/hour awake. It pauses when idle; a 60-second keep-alive ping while a meeting is active keeps it awake; first wake-up takes about 8-10 seconds. Why: Covers the India data residency requirement. _(00:04:22, updated 00:25:30)_

- Open: Encryption and access for audio moving between HP-4 and hp-5 need review; the network is private via Tailscale. _(00:07:19)_
- Note: HP-4, the benchmark host, is shared with other workloads. _(00:03:20)_
- Note: kurama-jobs also run on HP-4. When OpenClaw jobs run, hypervisor steal rises to 25%. _(00:03:26)_
- Note: In last week's test call the live transcript fell 200 seconds behind. The final pass took 12 minutes for a 20-minute call, versus 5-6 minutes normally. _(00:03:57)_
- Note: The bottleneck is CPU, and HP-4's CPU cannot be relied on because the host is shared. _(00:04:07)_
- Note: A keep-alive added by Aarav health-pings every 60 seconds while a meeting is active, keeping the box awake. _(00:06:06)_
- Note: hp-5 has 16 cores and nobody uses it currently. _(00:07:15)_
- Note: Both HP-4 and hp-5 are inside Tailscale, so the network is private; Redis is there too. _(00:07:28)_
- Note: The 200-second lag was in the live pass, not the final pass. Steal is caused by the hypervisor, so moving the final pass off HP-4 will not reduce it, though it removes that load. _(00:08:01)_
- Note: hp-5 is located in Frankfurt, Europe, and will be decommissioned at the end of January when its contract ends. _(00:24:17)_
- Note: Running gaps mode on three recorded calls, only 4% of words differed between live and final transcripts, so the full final pass adds little. _(00:24:37)_
- Action: **Priya**: Migrate the Voice Service to the Maritime box in Mumbai; must be ready before the release on 22. (due 18 December, Friday)
- Settled: Resolved: the whole Voice Service moves to a Maritime box in Mumbai and the final pass switches to gaps mode. _(00:24:59, updated 00:25:04)_
- Considered: ~~Final pass on hp-5 via Redis queue~~, rejected at 00:24:59: hp-5 is in Frankfurt, which breaks the India data residency requirement, and it is decommissioned end of January; the final pass gains little from a separate box.

### Live lag display · context

_How do users learn that live lines are late?_

- Note: If lines arrive late, the user should see it in the live view, e.g. a small badge such as 'lines are 30 seconds behind'. _(00:10:05)_
- Note: The API's get-meetings response already includes a live lag field. _(00:10:17)_
- Action: **Rohan**: Show a small live lag badge in the live view using the API's live lag field. (due Thursday, 10 December)

### Restart recovery · decided

**Accept audio gap on container restart.** The roughly 40-second audio gap after a restart is accepted, since restarts are rare. _(00:11:49)_

- Note: Every 2 minutes the transcript, audio index and manifest are written to disk in the data volume. After a container restart Kakashi rejoins and continues the same meeting. _(00:10:56)_
- Note: In a test where the container was killed, the bot returned in 40 seconds. Audio from that gap is lost; the notes Coverage section shows how many utterances failed. _(00:11:20)_

### Speaker names · decided

**Map real names via customer trainer list with Discord user IDs.** Get a trainer list from the customer including Discord user IDs, so real names can be mapped to speakers. _(to confirm)_ _(00:12:37)_

- Note: The pilot will have 40 trainers, and their Discord display names are often odd. _(00:12:03)_
- Note: Discord provides a separate audio stream per speaker with a user ID, so who is speaking is always correct. _(00:12:09)_
- Note: The name used is the display name set in the Discord server. Problem only when a nickname differs from what people call the person, so notes would show the nickname as owner. _(00:12:20)_
- Action: **Snehaha**: Snehaha already requested the trainer list from the customer; expected by Monday. (due Monday)

### Notes publishing · decided

**Vercel password protection for pilot.** Turn on Vercel password protection for the notes site for the pilot; it must be in place before the pilot. _(00:13:45)_

- Note: After the call, notes are pushed to a private GitHub Meetings repo, Vercel builds a static site, and the link is posted in the Discord channel. This takes about 90 seconds on average if the final pass is short; the Vercel build alone is 40 seconds. _(00:12:59)_
- Note: The link is public and contains the full customer transcript. It has a 32-character random slug, but anyone with the link can open it. _(00:13:31)_
- Action: **Rohan**: Turn on Vercel password protection and test it properly. (due Monday, 14 December)

### Linear integration · decided

**Kurama creates Linear tickets from committed action items (v2.1, January).** In v2.1 (January), Kurama reads the notes and creates one Linear ticket per action item with its owner. Owner-to-Linear-user mapping is manual for now. _(00:14:11)_

### ASR vocabulary · context

_How is the ASR vocabulary handled, including prompt leakage?_

- Note: A vocabulary file (config vocabulary txt) lists team names such as OpenClaw, Kurama, Kakashi, T3 Code, Claude Code, Codex and Maritime. _(00:15:42)_
- Note: The vocabulary goes to Whisper as hot words and prompt. Hot words are limited to 300 characters; anything beyond is cut, so important names go first. _(00:16:42)_
- Note: When an utterance is unclear, Whisper copies the start of the prompt into the line (e.g. 'Kurama bot' appearing with nobody speaking). A strip-leak function in code removes most but not all of it. _(00:15:59)_
- Action: **Kabir**: Add the learning person's name and the customer name Meera to the vocabulary, with important names at the top within the 300-character limit. (due today)

### Linear ticket filter · decided

**Only committed items become Linear tickets.** Only action items with the committed flag (true only when the owner said yes themselves) become tickets. Others are posted in Discord as a question asking whose task it is. This rule is to be written into the Linear ticket. _(00:14:40, updated 00:14:49)_

### Audio quality · decided

**No change to Discord bitrate.** Leave the Discord audio bitrate at 64 kbps; it is not expected to affect WER much. _(00:18:15)_

- Note: Discord sends Opus at 64 kbps, 48 kHz stereo by default; the server is not boosted so it stays 64 kbps (boost allows 96 or 128). The bot decodes and converts to 16 kHz mono for Whisper. 64 kbps is fine for speech. _(00:17:16)_
- Note: Crisp noise suppression is on by default in the Discord desktop app, reducing keyboard noise; it is not available in the browser. _(00:18:04)_

### Segmentation · decided

**Keep 800 ms silence threshold.** Keep the 800 ms silence threshold for now; change it only based on data. _(00:19:24)_

- Note: An utterance ends after 800 ms of silence; after 20 seconds it is cut at a 300 ms pause; hard limit is 28 seconds. The final pass joins utterances into 24-second chunks so Whisper gets full sentences. _(00:18:25)_

### Notes cost · decided

**Live Doc off by default; notes only.** Live Doc stays off by default and only notes are generated. Live Doc adds scribe and editor calls, raising cost to about 60 cents per hour. _(00:20:00)_

- Note: With Sonnet 5.5 at medium effort, notes cost about 12 cents for a one-hour call and 6-7 cents for a 30-minute call. _(00:19:32)_
- Note: For a 40-seat pilot with 20 one-hour calls a day at 12 cents each, notes cost roughly $2.40 per day. Machine cost is not included. _(00:20:00)_

### Disk size · decided

**Disk: 40 GB.** Use a 40 GB disk; 20 GB would work but with very little margin. _(to confirm)_ _(00:21:07)_

- Note: The turbo model is about 1.6 GB on disk; large-v3 is about 3 GB. One hour of 16 kHz mono audio is about 115 MB, so 7 days of audio at 20 one-hour calls a day is about 16 GB. _(00:20:25)_

### Crash monitoring · decided

**Health watcher as a job in kurama-jobs.** Add the health watcher as a job in the existing kurama-jobs scheduler, running every 60 seconds, instead of a new service. _(00:21:47)_

- Note: The /health endpoint reports ASR worker status including queue and memory. _(00:21:21)_
- Action: **Rohan**: Add a job to kurama-jobs that checks /health every 60 seconds and posts a Discord message in the ops channel on failure. (due 15 December, Tuesday)

### Code review · open

_Which tool reviews pull requests?_

- Open: Pull requests use Codex Review, which is good but noisy on small things. Priya prefers a T3 Code setup that takes review from both Codex and Claude Code. Deferred to a separate discussion. _(00:23:13)_

### Final pass mode · decided

**Final pass in gaps mode.** Switch to gaps mode: after the call only utterances missed or failed in the live pass are re-transcribed. Benchmarks showed little accuracy gain from the full beam-search pass (code-mixed WER 49% to 45%, about 2 points of noise; only 4% of words differ). Why: The full final pass adds little accuracy. _(00:04:48, updated 00:25:04)_

- Action: **Kabir**: Make gaps mode the default and re-verify it on 3 recorded calls. (due Wednesday, 16 December)

### ASR model · tentative

**ASR model: large-v3-turbo for now.** Keep the turbo model until Kabir's large-v3 comparison is available. _(00:27:22)_

## Open questions

- **Real meaning loss on code-mixed speech** (ASR benchmark): The ~20% meaning loss is only a guess and must be measured before deciding anything based on it. _(00:02:36)_
- **Security of audio moving between boxes** (Hosting): Encryption and access for audio moving between HP-4 and hp-5 need review; the network is private via Tailscale. _(00:07:19)_
- **Memory limit if large-v3 is adopted** (ASR benchmark): large-v3 may push worker RAM to about 4 GB against the 5 GB container limit, which would be tight. If adopted, raise the limit, e.g. a 32 GB box; to be revisited after the model comparison. _(00:22:37)_
- **Code review tooling: Codex Review vs T3 Code setup** (Code review): Pull requests use Codex Review, which is good but noisy on small things. Priya prefers a T3 Code setup that takes review from both Codex and Claude Code. Deferred to a separate discussion. _(00:23:13)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Kabir | Compare turbo with full large-v3 on Hindi and mixed speech, including CPU time. | Friday, 11 December | 00:09:54 |
| Rohan | Show a small live lag badge in the live view using the API's live lag field. | Thursday, 10 December | 00:10:17 |
| Snehaha | Snehaha already requested the trainer list from the customer; expected by Monday. | Monday | 00:12:46 |
| Rohan | Turn on Vercel password protection and test it properly. | Monday, 14 December | 00:13:52 |
| Kabir | Add the learning person's name and the customer name Meera to the vocabulary, with important names at the top within the 300-character limit. | today | 00:17:05 |
| Rohan | Add a job to kurama-jobs that checks /health every 60 seconds and posts a Discord message in the ops channel on failure. | 15 December, Tuesday | 00:21:21 |
| Priya | Migrate the Voice Service to the Maritime box in Mumbai; must be ready before the release on 22. | 18 December, Friday | 00:25:55 |
| Kabir | Make gaps mode the default and re-verify it on 3 recorded calls. | Wednesday, 16 December | 00:26:18 |
| Sneha | Write the Mumbai region and 7-day retention requirements into the security checklist. | 11 December | 00:26:30 |

## Changelog

- `00:05:20` Updated "Shrink final pass with final-ASR gaps mode" (detail: "Option: use the gaps mode so that after the call only utterances missed or failed in the live pass are re-transcribed; other live lines stay. This loses the beam-search accuracy gain, which benchmarks showed to be very small (almost zero for Hindi)." → "Option: use the gaps mode so that after the call only utterances missed or failed in the live pass are re-transcribed; other live lines stay. This loses the beam-search gain, which was small: Hindi almost zero, code-mixed WER 49% to 45% (about 2 points of run-to-run noise)."). Reason: Benchmark numbers for accuracy gain given
- `00:05:44` Updated "Move whole Voice Service to a separate box (e.g. Maritime)" (detail: "Option: move the entire Voice Service to its own box such as a Maritime box." → "Option: move the entire Voice Service to its own Maritime box (8 vCPU, 16 GB, about 9 cents/hour while awake, pauses when idle so no all-day charge). A keep-alive health ping every 60 seconds while a meeting is active keeps the box awake; first wake-up takes about 8-10 seconds (gateway reconnect, then ready)."; reason: — → Idle pause avoids all-day charges; 8 seconds wake-up judged acceptable.). Reason: Cost and wake-up details discussed
- `00:06:58` Updated "Run final pass separately on hp-5 with a queue" (detail: "Option: split only the final pass out to hp-5, fed by a queue." → "Option: keep the live pass on HP-4 (it is light) and move the final pass to hp-5, which is almost idle. HP-4 uploads audio to a Redis queue, hp-5 picks it up, transcribes and sends the result back."; reason: — → Live pass is light; hp-5 is almost idle.). Reason: Priya detailed the design
- `00:08:46` Updated "Final pass on hp-5 via Redis queue" (title: Run final pass separately on hp-5 with a queue → Final pass on hp-5 via Redis queue; detail: "Option: keep the live pass on HP-4 (it is light) and move the final pass to hp-5, which is almost idle. HP-4 uploads audio to a Redis queue, hp-5 picks it up, transcribes and sends the result back." → "The live pass stays on HP-4. The final pass moves to hp-5: HP-4 uploads audio to a Redis queue, hp-5 picks it up, transcribes and returns the result."; status: proposed → accepted; confidence: high → low; reason: Live pass is light; hp-5 is almost idle. → hp-5 is free and the live pass is unaffected.). Reason: Agreed by Aarav, Rohan and Kabir (Kabir not fully sure, will try)
- `00:14:49` Updated "Only committed items become Linear tickets" (status: proposed → accepted; topic: top-linear → top-linear-filter). Reason: Separate choice from how tickets are created; agreed by Priya and Aarav
- `00:22:03` Updated "Write health watcher posting to ops channel" (detail: "Write a small watcher that checks /health every minute and posts a Discord message in the ops channel on failure." → "Add a job to kurama-jobs that checks /health every 60 seconds and posts a Discord message in the ops channel on failure."; due: — → 15 December, Tuesday; confidence: low → high). Reason: Rohan confirmed and gave a due date
- `00:24:59` Updated "Final pass on hp-5 via Redis queue" (status: accepted → rejected). Reason: hp-5 is in Frankfurt, which breaks the India data residency requirement, and it is decommissioned end of January; the final pass gains little from a separate box
- `00:25:04` Updated "Final pass in gaps mode" (title: Shrink final pass with final-ASR gaps mode → Final pass in gaps mode; detail: "Option: use the gaps mode so that after the call only utterances missed or failed in the live pass are re-transcribed; other live lines stay. This loses the beam-search gain, which was small: Hindi almost zero, code-mixed WER 49% to 45% (about 2 points of run-to-run noise)." → "Switch to gaps mode: after the call only utterances missed or failed in the live pass are re-transcribed. Benchmarks showed little accuracy gain from the full beam-search pass (code-mixed WER 49% to 45%, about 2 points of noise; only 4% of words differ)."; status: proposed → accepted; topic: top-hosting → top-final-pass-mode; reason: — → The full final pass adds little accuracy.). Reason: Agreed as the new decision after hp-5 was dropped
- `00:25:30` Updated "Voice Service on dedicated Maritime box, Mumbai, 8 vCPU" (title: Move whole Voice Service to a separate box (e.g. Maritime) → Voice Service on dedicated Maritime box, Mumbai, 8 vCPU; detail: "Option: move the entire Voice Service to its own Maritime box (8 vCPU, 16 GB, about 9 cents/hour while awake, pauses when idle so no all-day charge). A keep-alive health ping every 60 seconds while a meeting is active keeps the box awake; first wake-up takes about 8-10 seconds (gateway reconnect, then ready)." → "Move the whole Voice Service (live and final pass) to a dedicated Maritime box in the Mumbai region with 8 vCPU, 16 GB, about 9 cents/hour awake. It pauses when idle; a 60-second keep-alive ping while a meeting is active keeps it awake; first wake-up takes about 8-10 seconds."; status: proposed → accepted; reason: Idle pause avoids all-day charges; 8 seconds wake-up judged acceptable. → Covers the India data residency requirement.). Reason: Agreed by the team
- `00:25:04` Updated "Where does the final pass run now?" (detail: "With hp-5 rejected, the final pass hosting is open again: options remain the Maritime box for the whole Voice Service (region to check against the Mumbai requirement) or the shorter gaps-mode final pass on HP-4." → "Resolved: the whole Voice Service moves to a Maritime box in Mumbai and the final pass switches to gaps mode."; status: open → resolved). Reason: New decisions made
- `00:25:41` Updated "Build Redis queue for final pass" (status: open → dropped). Reason: hp-5 plan cancelled, so no Redis queue
- `00:25:41` Updated "Docker Compose file for hp-5 setup" (status: open → dropped). Reason: Compose file for hp-5 no longer needed
- `00:27:50` Updated "Add Mumbai region and 7-day retention to security checklist" (due: Friday → 11 December). Reason: Aarav's recap gave the date as 11 December
