# Kurama/Kakashi team standup

Standup covering Kurama webhook handling, Linear sync of Kakashi action items, and the Vercel meeting-notes share page.

> **Status at 00:03:57:** 1 decision (1 tentative) · 0 open questions · 6 action items

## Summary

Kurama's webhook handler receives GitHub pull request events and retries failed processing; it is merged. The meeting notes share page, hosted on Vercel, renders correctly on mobile. Kakashi, a Discord bot, leaves calls after two minutes of silence; fixing this is tentatively required for a Friday release, otherwise the release moves to Monday.

## Requirements and constraints

**Context**

- The regression suite has 37 tests, all passing except one flaky Docker Compose test. _(00:02:53)_
- faster-whisper Turbo model on hp-4 with six threads gives about 35% Hindi error rate, much of it spelling variants (word heard correctly but written differently). When hp-4 is busy with another job, the live transcript runs up to 14% slower than real time. The container uses around 3GB of memory. _(00:03:26, updated 00:03:57)_

## Architecture

```mermaid
flowchart LR
  n_cmp_kurama_webhook_handler["Kurama webhook handler"]
  n_cmp_github(["GitHub"])
  n_cmp_share_page_vercel(["Vercel meeting notes share page"])
  n_cmp_kakashi_bot["Kakashi bot"]
  n_cmp_discord(["Discord"])
  n_cmp_github -->|"send pull request event"| n_cmp_kurama_webhook_handler
  n_cmp_kakashi_bot -->|"join voice call"| n_cmp_discord
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
  classDef existing stroke:#5b7083,color:#2f3f4e,fill:#eef2f6;
  class n_cmp_kurama_webhook_handler existing;
  class n_cmp_github existing;
  class n_cmp_share_page_vercel existing;
  class n_cmp_kakashi_bot existing;
  class n_cmp_discord existing;
```

- **Kurama webhook handler** (exists today): Receives GitHub pull request events and retries failed processing.
- **GitHub** (exists today): Source of pull request webhook events.
- **Vercel meeting notes share page** (exists today): Public meeting notes page hosted on Vercel, renders on mobile.
- **Kakashi bot** (exists today): Discord bot that joins voice calls; currently leaves after silence.
- **Discord** (exists today): Voice channel platform where Kakashi joins calls with participants.

## Decisions

### Current architecture · context

_How does the system work today?_

- Note: Kurama's webhook handler receives GitHub pull request events and now has retry logic; it is merged. _(00:00:21)_
- Note: The meeting notes page served via a public link is hosted on Vercel and now renders correctly on mobile. _(00:01:09)_
- Note: In a real Discord channel with 3 people present, Kakashi leaves the call if nobody speaks for 2 minutes. The empty timeout should be based on human count, not silence. _(00:02:00)_

### Release timing · tentative

**Release on Friday, Monday if bug not fixed.** Release is planned for Friday if the empty-timeout bug is fixed by then; otherwise Monday. Sneha will block the release if the bug is not fixed. Kabir will try to fix by Thursday evening, unconfirmed. _(00:04:55)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Priya | Create a Linear ticket with owner whenever Kakashi creates an action item in the notes. | — | 00:00:21 |
| Aarav | Give Priya admin access to the GitHub app settings (to rotate the webhook secret) and Kabir access to the Maritime box for comparison; both today. | today, after standup | 00:00:59 |
| Rohan | Add dark mode and a transcript copy button (with timestamps and speaker names); pull request for both together. | Wednesday | 00:01:20 |
| Sneha | Create a Linear ticket for the Kakashi empty-timeout bug with saved logs, assigned to Kabir. | today | 00:02:31 |
| Kabir | Investigate and fix the empty timeout so it counts humans rather than silence, then check container memory (around 3GB). | today | 00:03:57 |
| Aarav | Write the release notes for the Friday release. | today | 00:04:30 |

## Changelog

- `00:04:30` Updated "Grant Priya and Kabir access (GitHub app admin, Maritime box)" (title: Grant Priya admin access to GitHub app settings → Grant Priya and Kabir access (GitHub app admin, Maritime box); detail: "Give Priya admin access to the GitHub app settings so she can rotate the webhook secret; only Aarav has it now." → "Give Priya admin access to the GitHub app settings (to rotate the webhook secret) and Kabir access to the Maritime box for comparison; both today."). Reason: Kabir also needs Maritime box access; Aarav will do both today
- `00:03:57` Updated "faster-whisper benchmark on hp-4" (detail: "faster-whisper Turbo model on hp-4 with six threads gives about 35% Hindi error rate, much of it spelling variants. When hp-4 is busy with another job, the live transcript lags up to 14% slower than real time. The container uses around 3GB of memory." → "faster-whisper Turbo model on hp-4 with six threads gives about 35% Hindi error rate, much of it spelling variants (word heard correctly but written differently). When hp-4 is busy with another job, the live transcript runs up to 14% slower than real time. The container uses around 3GB of memory."). Reason: Canonical spelling hp-4 and wording per final transcript
