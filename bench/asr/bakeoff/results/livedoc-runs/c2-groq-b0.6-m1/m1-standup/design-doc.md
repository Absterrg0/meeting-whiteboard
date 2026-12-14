# Kurama and Kakashi: standup and Linear sync

Team standup covering Kurama's GitHub webhook handling and the Kakashi-to-Linear action item sync.

> **Status at 00:05:59:** 2 decisions (1 tentative) · 0 open questions · 8 action items

## Summary

Kurama's webhook handler receives GitHub pull request events and retries them via merged logic. Kakashi, the Discord bot, will leave calls by human count instead of silence, fixing a serious bug; faster-whisper transcription runs on hp-4. The Vercel-hosted share page gains a transcript copy button; Friday's release is tentative, pending the Kakashi fix.

## Requirements and constraints

**Context**

- The regression suite has 37 tests and all pass except one flaky test, the Docker Compose one. _(00:02:53)_

## Architecture

```mermaid
flowchart LR
  n_cmp_github(["GitHub"])
  n_cmp_kurama_webhook_handler["Kurama webhook handler"]
  n_cmp_meeting_notes_share_page["Meeting notes share page"]
  n_cmp_kakashi["Kakashi bot"]
  n_cmp_discord(["Discord"])
  n_cmp_hp_4_transcriber["faster-whisper transcriber on hp-4"]
  n_cmp_github -->|"send pull request event"| n_cmp_kurama_webhook_handler
  n_cmp_kakashi -->|"join and leave call"| n_cmp_discord
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
  classDef existing stroke:#5b7083,color:#2f3f4e,fill:#eef2f6;
  class n_cmp_github existing;
  class n_cmp_kurama_webhook_handler existing;
  class n_cmp_discord existing;
  class n_cmp_hp_4_transcriber existing;
```

- **GitHub** (exists today): Source of pull request events sent to Kurama.
- **Kurama webhook handler** (exists today): Receives GitHub pull request events and retries them on failure.
- **Meeting notes share page**: Public share page for meeting notes on Vercel, with transcript copy.
- **Kakashi bot**: Discord bot that joins calls and leaves when no humans remain.
- **Discord** (exists today): Voice channels where Kakashi joins calls with participants.
- **faster-whisper transcriber on hp-4** (exists today): Live transcription with faster-whisper on hp-4, slowed when hp-4 is busy.

## Decisions

### Current architecture · context

_How does the system work today?_

- Note: Kurama's webhook handler receives pull request events from GitHub and has retry logic for them; the retry logic is merged. _(00:00:21)_
- Note: The meeting notes share page, which is the public link, is built and runs on Vercel. _(00:01:09)_

### Webhook secret rotation · context

_How is the GitHub webhook secret rotated and who has admin access?_

- Action: **Aarav**: Give Priya admin access to the GitHub app settings so she can rotate the webhook secret. (due today, after standup)
- Settled: Aarav will grant Priya admin access to the GitHub app settings today, after standup, so she can rotate the webhook secret. _(00:00:49, updated 00:00:59)_

### Transcript copy button · context

_What does the share page's transcript copy button include?_

- Note: The share page's copy button copies the transcript with timestamps and speaker names. _(00:01:44)_

### Kakashi silence timeout · decided

**Kakashi leaves based on human count, not silence.** Kakashi's empty-call timeout is based on the number of humans in the call, not on silence. _(00:02:20, updated 00:02:28)_

- Note: Found testing in a real Discord channel with 3 people: if nobody speaks for 2 minutes, Kakashi leaves the call even though participants are still present. Considered a serious bug. _(00:02:00)_
- Action: **Sneha**: Create a Linear ticket for the bug where Kakashi leaves on silence, attach the saved logs, and assign it to Kabir (pending Kabir's okay). (due today)
- Action: **Kabir**: Kabir takes the ticket and will fix the bug so Kakashi's timeout is based on human count rather than silence. He will try to finish by Thursday evening but cannot promise it. (due Thursday evening (best effort))

### Transcription benchmark · context

_How does faster-whisper perform on hp-4?_

- Note: The faster-whisper benchmark on hp-4 with the Turbo model on six threads gives a Hindi WER of 35%, much of it spelling variants where the word was heard correctly but written differently. _(00:03:26)_
- Note: When another job is running on hp-4, the live transcript runs 14% slower than real time. _(00:03:26, updated 00:03:57)_
- Action: **Aarav**: Give Kabir access to the Maritime box for the comparison benchmark, along with Priya's GitHub app access. (due today)
- Settled: Aarav will grant Kabir access to the Maritime box today, together with Priya's GitHub app access. _(00:04:17, updated 00:04:30)_

### Release date · tentative

**Release on Friday, contingent on silence-leave bug fix.** Release is planned for Friday if the Kakashi silence-leave bug is fixed by then; otherwise it moves to Monday. _(00:04:55)_

- Note: The release is blocked until the Kakashi silence-leave bug is fixed; Sneha will block it otherwise. _(00:05:04)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Priya | Build the sync so that when Kakashi creates an action item in the notes, a Linear ticket is created with the owner set. Priya starts today; she has one blocker. | today | 00:00:21 |
| Aarav | Give Priya admin access to the GitHub app settings so she can rotate the webhook secret. | today, after standup | 00:00:59 |
| Rohan | Add dark mode and a button to copy the transcript (requested by Sneha) to the share page; both go in one pull request. | Wednesday | 00:01:20 |
| Sneha | Create a Linear ticket for the bug where Kakashi leaves on silence, attach the saved logs, and assign it to Kabir (pending Kabir's okay). | today | 00:02:31 |
| Kabir | Kabir takes the ticket and will fix the bug so Kakashi's timeout is based on human count rather than silence. He will try to finish by Thursday evening but cannot promise it. | Thursday evening (best effort) | 00:02:49 |
| Kabir | After the empty-timeout bug, check memory usage; the container is currently around 3GB. | today | 00:03:57 |
| Aarav | Give Kabir access to the Maritime box for the comparison benchmark, along with Priya's GitHub app access. | today | 00:04:30 |
| Aarav | Aarav writes the release notes today. | today | 00:04:30 |

## Changelog

- `00:00:59` Updated "Admin access to GitHub app settings for Priya" (detail: "Priya needs admin access to the GitHub app settings to rotate the webhook secret. Only Aarav has it today; who grants it is not yet settled." → "Aarav will grant Priya admin access to the GitHub app settings today, after standup, so she can rotate the webhook secret."; status: open → resolved). Reason: Aarav committed to grant access today
- `00:02:28` Updated "Kakashi leaves based on human count, not silence" (detail: "The empty-call timeout should be triggered by the number of humans in the call, not by silence." → "Kakashi's empty-call timeout is based on the number of humans in the call, not on silence."; status: proposed → accepted). Reason: Sneha endorsed Kabir's proposal
- `00:03:57` Updated "Live transcript runs 14% slower than real time when hp-4 is busy" (title: Live transcript lags up to 14% when hp-4 is busy → Live transcript runs 14% slower than real time when hp-4 is busy; detail: "When hp-4 is busy, the live transcript falls behind by up to 14%." → "When another job is running on hp-4, the live transcript runs 14% slower than real time."). Reason: Clarified what the 14% refers to
- `00:04:26` Updated "Maritime access for Kabir" (detail: "Kabir needs access to the Maritime box to run a comparison benchmark. Who grants it is not yet settled." → "Kabir needs access to the Maritime box for a comparison benchmark. It appears to be tied to Aarav's account; Aarav has not yet confirmed granting access."). Reason: Kabir asked Aarav about it; no answer yet
- `00:04:30` Updated "Maritime access for Kabir" (detail: "Kabir needs access to the Maritime box for a comparison benchmark. It appears to be tied to Aarav's account; Aarav has not yet confirmed granting access." → "Aarav will grant Kabir access to the Maritime box today, together with Priya's GitHub app access."; status: open → resolved). Reason: Aarav committed to grant access today
- `00:05:17` Updated "Fix Kakashi leaving on silence" (detail: "Kabir takes the ticket and will fix the bug so Kakashi's timeout is based on human count rather than silence." → "Kabir takes the ticket and will fix the bug so Kakashi's timeout is based on human count rather than silence. He will try to finish by Thursday evening but cannot promise it."; due: — → Thursday evening (best effort); confidence: high → low). Reason: Aarav asked for Thursday evening; Kabir will try, not committed
- `00:05:17` Confirmed "Fix Kakashi leaving on silence".
