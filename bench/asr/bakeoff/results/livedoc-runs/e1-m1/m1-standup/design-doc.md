# Team standup: Kurama, Kakashi and share page status

Daily standup covering the Kurama webhook handler, Linear sync for Kakashi action items, and the Vercel meeting-notes share page.

> **Status at 00:06:05:** 1 decision (1 tentative) · 0 open questions · 8 action items

## Summary

The team maintains the Kurama webhook handler, which receives GitHub pull request events and retries failed deliveries, and the Vercel meeting-notes share page, now working on mobile. Kakashi bot joins Discord calls and should count humans rather than silence for its empty-call timeout; live transcription runs faster-whisper on hp-4. Open: the empty-timeout bug gates the Friday release, and the Hindi transcription error rate is about 35%.

## Requirements and constraints

**Context**

- Retry logic for GitHub pull request events in the Kurama webhook handler is finished and merged. _(00:00:21)_
- In a real Discord channel with 3 people, Kakashi leaves the call when nobody speaks for 2 minutes, even though people are present. The empty timeout should count humans, not silence. _(00:02:00)_
- The regression suite has 37 tests, all passing except one flaky Docker Compose test. _(00:02:53)_
- Benchmark of faster-whisper turbo model on hp-4 with six threads gives about 35% Hindi error rate, much of it spelling variants of correctly heard words. _(00:03:26)_

## Architecture

```mermaid
flowchart LR
  n_cmp_kurama_webhook_handler["Kurama webhook handler"]
  n_cmp_github(["GitHub"])
  n_cmp_vercel_share_page(["Vercel meeting-notes share page"])
  n_cmp_kakashi["Kakashi bot"]
  n_cmp_discord(["Discord"])
  n_cmp_faster_whisper_hp4["faster-whisper on hp-4"]
  n_cmp_github -->|"send pull request event"| n_cmp_kurama_webhook_handler
  n_cmp_kakashi -->|"join and leave call"| n_cmp_discord
  n_cmp_kakashi -->|"send audio for transcript"| n_cmp_faster_whisper_hp4
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
  classDef existing stroke:#5b7083,color:#2f3f4e,fill:#eef2f6;
  class n_cmp_kurama_webhook_handler existing;
  class n_cmp_github existing;
  class n_cmp_vercel_share_page existing;
  class n_cmp_discord existing;
  class n_cmp_faster_whisper_hp4 existing;
```

- **Kurama webhook handler** (exists today): Receives GitHub pull request events and retries failed deliveries.
- **GitHub** (exists today): Source of pull request events sent to the webhook handler.
- **Vercel meeting-notes share page** (exists today): Public share page for meeting notes, now displaying correctly on mobile.
- **Kakashi bot**: Meeting bot that joins Discord calls and leaves when no humans remain.
- **Discord** (exists today): Voice channel where Kakashi joins and leaves meeting calls.
- **faster-whisper on hp-4** (exists today): Live transcription running on hp-4, slowed when other jobs share the host.

## Decisions

### Webhook handler · context

- Action: **Aarav**: Priya needs admin access to the GitHub app settings to rotate the webhook secret; only Aarav has it now. (due today, after standup)

### Share page · context

- Note: The meeting notes share page on Vercel now displays correctly on mobile; table overflow is fixed. _(00:01:20)_

### Empty call timeout bug · context

- Note: Kakashi's empty-call timeout must be based on the number of humans in the call, not on silence. _(00:02:20)_
- Action: **Sneha**: Create a Linear ticket for the silence-timeout bug, attach the saved logs, and assign it to Kabir. (due today)
- Action: **Kabir**: Kabir takes the empty-timeout bug and will try to fix it by Thursday evening, after reviewing the logs; not guaranteed. (due Thursday evening)

### Transcription performance · context

- Note: When another job runs on hp-4, the live transcript falls up to 14% slower than real time. _(00:03:57)_
- Action: **Kabir**: Check memory usage of the container, which is currently around 3GB. (due today)

### Other decisions

- **Release on Friday, Monday if bug not fixed** _(tentative)_: Release is planned for Friday if the empty-timeout bug is fixed by then; otherwise it moves to Monday. Sneha will block the release if the bug is unfixed. _(00:04:55)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Priya | Create a Linear ticket with owner whenever Kakashi creates an action item in notes. | — | 00:00:21 |
| Aarav | Priya needs admin access to the GitHub app settings to rotate the webhook secret; only Aarav has it now. | today, after standup | 00:00:59 |
| Rohan | Add dark mode and a transcript copy button (with timestamps and speaker names) to the Vercel share page, in one pull request. | Wednesday | 00:01:20 |
| Sneha | Create a Linear ticket for the silence-timeout bug, attach the saved logs, and assign it to Kabir. | today | 00:02:31 |
| Kabir | Kabir takes the empty-timeout bug and will try to fix it by Thursday evening, after reviewing the logs; not guaranteed. | Thursday evening | 00:03:57 |
| Kabir | Check memory usage of the container, which is currently around 3GB. | today | 00:03:57 |
| Aarav | Grant Kabir access to the Maritime box for the comparison, together with Priya's GitHub access. | today | 00:04:30 |
| Aarav | Aarav writes the release notes today. | today | 00:04:30 |

## Changelog

- `00:05:17` Updated "Investigate empty timeout bug" (detail: "Kabir takes the empty-timeout bug and will look into it today." → "Kabir takes the empty-timeout bug and will try to fix it by Thursday evening, after reviewing the logs; not guaranteed."; due: today → Thursday evening). Reason: Kabir tried to commit to Thursday
