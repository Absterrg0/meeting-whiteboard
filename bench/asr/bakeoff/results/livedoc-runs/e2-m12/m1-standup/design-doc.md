# Daily standup: Kurama, Kakashi and share page work

Standup covering webhook handling, Linear sync of Kakashi action items, and the Vercel-hosted meeting notes share page.

> **Status at 00:06:02:** 2 decisions · 0 open questions · 8 action items · 1 to confirm

## Summary

The team is building the Kurama webhook handler, which receives GitHub pull request events and retries failed deliveries, plus the Vercel-hosted meeting notes share page, which now works on mobile. Kakashi bot will end empty Discord calls based on human count rather than silence, a fix needed before the Friday release. Still open: Priya needs admin access to the GitHub app, held only by Aarav, to rotate the webhook secret.

## Requirements and constraints

**Context**

- Retry logic for GitHub pull request events in the Kurama webhook handler is finished and merged. _(00:00:21)_
- The meeting notes share page on Vercel, reached via the public link, now renders correctly on mobile; table overflow is fixed. _(00:01:20)_
- In a real Discord channel with 3 people, Kakashi leaves the call when nobody speaks for 2 minutes, even though people are still present. Logs are saved. _(00:02:00)_
- The regression suite has 37 tests, all passing except one flaky Docker Compose test. _(00:02:53)_
- Turbo model with six threads on hp-4 gives about 35% Hindi WER, much of it spelling variance (correct words written differently). When hp-4 is busy with another job, live transcript lags 14% behind real time. _(00:03:26)_

## Architecture

```mermaid
flowchart LR
  n_cmp_github(["GitHub"])
  n_cmp_kurama_webhook_handler["Kurama webhook handler"]
  n_cmp_share_page["Vercel meeting notes share page"]
  n_cmp_kakashi["Kakashi bot"]
  n_cmp_discord(["Discord"])
  n_cmp_github -->|"send pull request events"| n_cmp_kurama_webhook_handler
  n_cmp_kakashi -->|"join call and track participants"| n_cmp_discord
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
  classDef existing stroke:#5b7083,color:#2f3f4e,fill:#eef2f6;
  class n_cmp_github existing;
  class n_cmp_kurama_webhook_handler existing;
  class n_cmp_share_page existing;
  class n_cmp_discord existing;
```

- **GitHub** (exists today): Source of pull request events sent to the webhook handler.
- **Kurama webhook handler** (exists today): Receives GitHub pull request events and retries them when delivery fails.
- **Vercel meeting notes share page** (exists today): Public page on Vercel that displays meeting notes and renders on mobile.
- **Kakashi bot**: Bot in Discord calls; empty timeout to be based on human count.
- **Discord** (exists today): Voice channel where Kakashi joins and tracks participants.

## Decisions

### Kurama webhook handler · context

- Note: Only Aarav has admin access to the GitHub app settings; Priya needs it to rotate the webhook secret. _(00:00:49)_
- Action: **Aarav**: Give Priya admin access to the GitHub app settings today after standup. (due today)

### Share page · context

- Action: **Rohan**: Build dark mode and a transcript copy button for the share page, in one pull request. The copy button includes timestamps and speaker names. (due Wednesday)

### Kakashi empty timeout · decided

**Empty timeout based on human count, not silence.** Kakashi's empty timeout should trigger on the number of humans in the call, not on silence. Why: Sneha agreed. _(00:02:20)_

- Action: **Sneha**: Create a Linear ticket with logs for the silence-triggered leave bug and assign it to Kabir. (due today)
- Action: **Kabir**: Investigate and fix Kakashi leaving on silence; aim for Thursday evening, not guaranteed until logs are reviewed. (due Thursday)

### Transcription benchmark · context

- Note: The container currently uses around 3GB of memory. _(00:03:57)_
- Action: **Kabir**: Check memory usage after looking at the empty timeout bug. (due today)

### Other decisions

- **Release Friday, Monday if bug unfixed**: Release on Friday if the silence timeout bug is fixed by then; otherwise release on Monday. Sneha will block the release if the bug is not fixed. _(00:04:55)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Priya | Create a Linear ticket with owner whenever Kakashi creates an action item in the notes. | — | 00:00:21 |
| Aarav | Give Priya admin access to the GitHub app settings today after standup. | today | 00:00:59 |
| Rohan | Build dark mode and a transcript copy button for the share page, in one pull request. The copy button includes timestamps and speaker names. | Wednesday | 00:01:20 |
| Sneha | Create a Linear ticket with logs for the silence-triggered leave bug and assign it to Kabir. | today | 00:02:31 |
| Kabir | Investigate and fix Kakashi leaving on silence; aim for Thursday evening, not guaranteed until logs are reviewed. (to confirm) | Thursday | 00:02:49 |
| Kabir | Check memory usage after looking at the empty timeout bug. | today | 00:03:57 |
| Aarav | Grant Kabir access to the Maritime box for comparison, together with Priya's GitHub access. | today | 00:04:30 |
| Aarav | Write the release notes today. | today | 00:04:30 |

## Changelog

- `00:01:44` Updated "Dark mode and transcript copy button" (detail: "Build dark mode and a transcript copy button for the share page, in one pull request." → "Build dark mode and a transcript copy button for the share page, in one pull request. The copy button includes timestamps and speaker names."). Reason: Rohan confirmed copy contents
- `00:05:17` Updated "Fix silence timeout bug" (detail: "Investigate and fix Kakashi leaving on silence." → "Investigate and fix Kakashi leaving on silence; aim for Thursday evening, not guaranteed until logs are reviewed."; due: — → Thursday; confidence: high → low). Reason: Kabir will try for Thursday
