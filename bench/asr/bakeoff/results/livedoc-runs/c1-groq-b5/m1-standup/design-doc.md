# Kurama team standup: Linear sync from Kakashi

Team standup covering Kurama work, including syncing Kakashi action items to Linear tickets.

> **Status at 00:05:59:** 2 decisions (1 tentative) · 0 open questions · 7 action items

## Summary

Kurama's webhook handler receives GitHub pull request events, retries failed processing, and has its retry logic merged. The Vercel-hosted meeting notes share page is finished and renders correctly on mobile. Kakashi bot joins Discord calls and leaves based on human count rather than silence, but a silence-timeout bug is still open and gates the Friday release.

## Requirements and constraints

**Context**

- Retry logic for GitHub pull request events in the Kurama webhook handler is finished and merged. _(00:00:21)_
- The share page for meeting notes is finished and runs on Vercel; it is what the public link points to. _(00:01:09)_
- Found in testing in a real Discord channel with 3 people: if nobody speaks for 2 minutes, Kakashi leaves the call even though participants are still present. _(00:02:00)_
- The regression suite has 37 tests and all pass except one flaky Docker Compose test. _(00:02:53)_
- With the turbo model on six threads on hp-4, faster-whisper gets a Hindi WER of about 35%, much of it spelling variants (words heard correctly but written differently). When another job is running on hp-4, transcription is about 14% slower than real time, so the live transcript lags. _(00:03:15, updated 00:03:57)_

## Architecture

```mermaid
flowchart LR
  n_cmp_github(["GitHub"])
  n_cmp_kurama_webhook_handler["Kurama webhook handler"]
  n_cmp_meeting_notes_share_page["Meeting notes share page (Vercel)"]
  n_cmp_discord(["Discord"])
  n_cmp_kakashi["Kakashi bot"]
  n_cmp_github -->|"send pull request event"| n_cmp_kurama_webhook_handler
  n_cmp_kakashi -->|"join voice call"| n_cmp_discord
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
  classDef existing stroke:#5b7083,color:#2f3f4e,fill:#eef2f6;
  class n_cmp_github existing;
  class n_cmp_kurama_webhook_handler existing;
  class n_cmp_meeting_notes_share_page existing;
  class n_cmp_discord existing;
```

- **GitHub** (exists today): Source of pull request events sent to the webhook handler.
- **Kurama webhook handler** (exists today): Receives GitHub pull request events and retries failed processing.
- **Meeting notes share page (Vercel)** (exists today): Public share page for meeting notes, hosted on Vercel.
- **Discord** (exists today): Voice channels where Kakashi joins meeting calls.
- **Kakashi bot**: Bot that joins Discord calls and leaves based on human count, not silence.

## Decisions

### Webhook handler · context

- Action: **Aarav**: Aarav grants Priya admin access to the GitHub app settings today, after standup. (due today, after standup)
- Settled: Aarav will grant Priya admin access to the GitHub app settings so she can rotate the webhook secret. _(00:00:49, updated 00:00:59)_

### Share page · context

- Note: The share page now displays correctly on mobile; the table overflow is fixed. _(00:01:20)_
- Action: **Rohan**: Rohan adds dark mode and a button to copy the transcript (requested by Sneha) to the share page, and opens one pull request with both. The copied transcript includes timestamps and speaker names. (due Wednesday)

### Kakashi silence timeout · decided

**Kakashi leaves call based on human count, not silence.** Kakashi's empty-call timeout is triggered by the number of humans in the call, not by silence. _(00:02:20, updated 00:02:28)_

- Action: **Sneha**: Sneha creates a Linear ticket for the Kakashi silence-timeout bug today, attaches the saved logs, and assigns it to Kabir, pending Kabir's OK. (due today)
- Action: **Kabir**: Kabir takes the Linear ticket for the silence-timeout bug and investigates and fixes it. He will try to finish by Thursday evening but cannot guarantee it. (due Thursday evening (not guaranteed))

### Whisper benchmark · context

- Note: The container currently uses around 3GB of memory; Kabir will check memory usage after the timeout bug. _(00:03:57)_
- Action: **Aarav**: Aarav grants Kabir access to the Maritime box today, together with Priya's GitHub app access. (due today)
- Settled: Aarav will grant Kabir access to the Maritime box today for benchmark comparison. _(00:04:17, updated 00:04:30)_

### Other decisions

- **Release on Friday, Monday if the silence-timeout bug is not fixed** _(tentative)_: The release is planned for Friday, provided the Kakashi silence-timeout bug is fixed by then; otherwise it moves to Monday. Sneha will block the release if the bug is not fixed. _(00:04:55, updated 00:05:04)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Priya | Build sync so that an action item Kakashi creates in notes becomes a Linear ticket with the owner set. | — | 00:00:21 |
| Aarav | Aarav grants Priya admin access to the GitHub app settings today, after standup. | today, after standup | 00:00:59 |
| Rohan | Rohan adds dark mode and a button to copy the transcript (requested by Sneha) to the share page, and opens one pull request with both. The copied transcript includes timestamps and speaker names. | Wednesday | 00:01:20 |
| Sneha | Sneha creates a Linear ticket for the Kakashi silence-timeout bug today, attaches the saved logs, and assigns it to Kabir, pending Kabir's OK. | today | 00:02:31 |
| Kabir | Kabir takes the Linear ticket for the silence-timeout bug and investigates and fixes it. He will try to finish by Thursday evening but cannot guarantee it. | Thursday evening (not guaranteed) | 00:02:49 |
| Aarav | Aarav grants Kabir access to the Maritime box today, together with Priya's GitHub app access. | today | 00:04:30 |
| Aarav | Aarav writes the release notes today. | today | 00:04:30 |

## Changelog

- `00:00:59` Updated "Admin access to GitHub app settings for Priya" (detail: "Priya needs admin access to the GitHub app settings to rotate the webhook secret. Only Aarav has it today; who grants access is not yet settled." → "Aarav will grant Priya admin access to the GitHub app settings so she can rotate the webhook secret."; status: open → resolved). Reason: Aarav committed to granting access today
- `00:01:44` Updated "Share page: dark mode and transcript copy button" (detail: "Rohan adds dark mode and a button to copy the transcript (requested by Sneha) to the share page, and opens one pull request with both." → "Rohan adds dark mode and a button to copy the transcript (requested by Sneha) to the share page, and opens one pull request with both. The copied transcript includes timestamps and speaker names."). Reason: Confirmed copy button output includes timestamps and speaker names
- `00:02:28` Updated "Kakashi leaves call based on human count, not silence" (detail: "The empty-call timeout should be triggered by the number of humans in the call, not by silence." → "Kakashi's empty-call timeout is triggered by the number of humans in the call, not by silence."; status: proposed → accepted). Reason: Sneha endorsed Kabir's proposal
- `00:03:26` Updated "faster-whisper on hp-4: Hindi WER 35%, lag when busy" (title: faster-whisper benchmark rerun on hp-4 → faster-whisper on hp-4: Hindi WER 35%, lag when busy; detail: "Kabir reran the faster-whisper benchmark on hp-4 yesterday; results not yet stated." → "With the turbo model on six threads on hp-4, faster-whisper gets a Hindi WER of about 35%, much of it spelling variants (words heard correctly but written differently). When hp-4 is busy, the live transcript lags by up to 14 (unit unclear, said as "14%")."). Reason: Kabir gave benchmark results
- `00:03:57` Updated "faster-whisper on hp-4: Hindi WER 35%, lag when busy" (detail: "With the turbo model on six threads on hp-4, faster-whisper gets a Hindi WER of about 35%, much of it spelling variants (words heard correctly but written differently). When hp-4 is busy, the live transcript lags by up to 14 (unit unclear, said as "14%")." → "With the turbo model on six threads on hp-4, faster-whisper gets a Hindi WER of about 35%, much of it spelling variants (words heard correctly but written differently). When another job is running on hp-4, transcription is about 14% slower than real time, so the live transcript lags."; confidence: low → high). Reason: Kabir clarified the lag is 14% slower than real time under load
- `00:04:26` Updated "Maritime box access for Kabir" (detail: "Kabir needs access to the Maritime box for benchmark comparison; who grants it is not yet settled." → "Kabir needs access to the Maritime box for benchmark comparison; access likely goes through Aarav's account, not yet confirmed."). Reason: Kabir asked whether it goes through Aarav's account; awaiting answer
- `00:04:30` Updated "Maritime box access for Kabir" (detail: "Kabir needs access to the Maritime box for benchmark comparison; access likely goes through Aarav's account, not yet confirmed." → "Aarav will grant Kabir access to the Maritime box today for benchmark comparison."; status: open → resolved). Reason: Aarav committed to granting access today
- `00:05:04` Updated "Release on Friday, Monday if the silence-timeout bug is not fixed" (detail: "The release is planned for Friday, provided the Kakashi silence-timeout bug is fixed by then; otherwise it moves to Monday." → "The release is planned for Friday, provided the Kakashi silence-timeout bug is fixed by then; otherwise it moves to Monday. Sneha will block the release if the bug is not fixed."). Reason: Sneha stated she will block the release if the bug is unfixed
- `00:05:17` Updated "Fix Kakashi silence-timeout bug" (detail: "Kabir takes the Linear ticket for the silence-timeout bug and investigates and fixes it." → "Kabir takes the Linear ticket for the silence-timeout bug and investigates and fixes it. He will try to finish by Thursday evening but cannot guarantee it."; due: — → Thursday evening (not guaranteed)). Reason: Aarav asked for Thursday evening; Kabir will try
