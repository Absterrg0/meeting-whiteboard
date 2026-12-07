# Kakashi V2: scope, owners and timeline

Planning which features go into Kakashi V2, who builds them and by when. Candidates: Hindi transcript download, Linear integration for action items, Slack support.

> **Status at 00:09:16:** 6 decisions · 1 open question · 8 action items · 1 to confirm

## Summary

Kakashi V2, released on 22 December, adds a Hindi transcript download on the Notes page with Devanagari text only, and stays on Discord because Slack huddles have no public bot API. Audio retention drops to 7 days, and the Linear integration ships in V2.1 in early January. Still open: whether Roman transliteration uses a library or a model.

## Requirements and constraints

**Goals**

- Action items can be synced to Linear, including the UI. Priya has started on the webhook side. _(00:00:20, updated 00:02:57)_

**Context**

- Priya can properly start the Linear integration once she gets the GitHub app access, expected today. _(00:03:20)_
- A customer pilot (for the learning customer) is planned for January. _(00:03:33)_

## Architecture

```mermaid
flowchart LR
  n_cmp_kakashi_bot["Kakashi bot"]
  n_cmp_discord(["Discord"])
  n_cmp_notes_page(["Notes page"])
  n_cmp_linear(["Linear"])
  n_cmp_kakashi_bot -->|"join meetings in channel"| n_cmp_discord
  n_cmp_notes_page -->|"download Hindi transcript"| n_cmp_kakashi_bot
  n_cmp_kakashi_bot -->|"send action items"| n_cmp_linear
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
```

- **Kakashi bot**: Kakashi meeting bot that runs in Discord, produces transcripts and notes, and sends action items.
- **Discord**: Chat platform where all current users meet and where the bot runs.
- **Notes page**: Web page where users view notes and download transcripts, including Hindi.
- **Linear**: Issue tracker that receives action items from Kakashi.

## Decisions

### Hindi transcript download · decided

**Roman transliteration deferred to later.** Roman transliteration is not in the first Hindi download; it follows later. _(00:02:00)_

- Open: The Indic Transliteration library is Python-only while the stack is Node.js. Rohan will look at running a small script at build time. _(00:01:42, updated 00:01:48)_
- Note: The Notes page offers a Hindi transcript download button. First version contains Devanagari text only, as in the transcript; Roman transliteration comes later. _(00:01:32, updated 00:02:00)_
- Action: **Rohan**: Rohan builds the frontend for the Hindi transcript download. (due 18 December)

### Slack support · decided

**Slack support deferred; stay on Discord.** Slack support is not part of Kakashi V2; the product stays on Discord for now and will be revisited in January. Why: All users are on Discord, and Slack huddles have no proper public API so a bot cannot join them. _(00:00:58)_

- Note: Slack's huddle voice API is not properly public, and a bot cannot join a huddle (checked last month). _(00:00:47)_
- Note: All current users are on Discord. _(00:00:31)_
- Action: **Unassigned**: Revisit the Slack support decision in January.

### Release date · decided

**V2 release on 22 December.** Kakashi V2 is released on Tuesday 22 December with the Hindi transcript download and the security review done; Linear is not included. _(00:05:50, updated 00:05:40)_

- Settled: V2 release date set to 22 December. _(00:05:23, updated 00:05:40)_
- Considered: ~~V2 release on 15 December~~, rejected at 00:05:23: Security review needs at least a week and Sneha cannot finish it by 15 December.

### Security review · decided

**Audio retention: 7 days.** Audio recordings are kept for 7 days; notes and transcripts are kept. Why: Nobody listens to old audio; notes and transcripts remain. _(00:06:40)_

- Note: The pilot customer needs Kakashi's security checklist before the pilot, and data must be hosted in the India region. _(00:04:30)_
- Note: The security review (audio retention, encryption, access logs) takes at least one full week. _(00:04:47)_
- Note: Audio is currently kept for 30 days; the customer probably needs 7 days. Changing it is a small config change, but verifying and documenting it takes time. _(00:04:59)_
- Action: **Sneha**: Sneha sends a draft of the security review checklist by Friday 11 December, then spends the rest of the week verifying (audio retention, encryption, access logs). (due Friday 11th December)
- Action: **Priya**: Priya makes the config change setting audio retention to 7 days; about a 5-minute job. (due Tuesday)

### Pricing page · decided

**Pricing page after January.** No pricing page on the website for now; revisit in January. _(00:07:01, updated 00:07:40)_

- Note: There is currently only one paying customer, effectively the pilot. _(00:07:01)_
- Note: Aarav gave the pilot customer a rough, non-final estimate of 1200 rupees per seat per month; the customer has 40 seats and not everyone calls daily. _(00:07:21)_
- Note: The API cost per meeting (notes call) is around 12 cents. _(00:07:30)_
- Action: **Aarav**: Aarav does the pricing calculation and sends the pilot proposal to the pilot customer. (due Wednesday)

### Linear release timing · decided

**Linear integration ships in V2.1 (first week of January).** The Linear integration ships in V2.1 in the first week of January, not in the 22 December V2 release. _(00:03:57, updated 00:05:50)_

## Open questions

- **Transliteration: library or model?** (Hindi transcript download): The Indic Transliteration library is Python-only while the stack is Node.js. Rohan will look at running a small script at build time. _(00:01:42, updated 00:01:48)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Unassigned | Revisit the Slack support decision in January. | — | 00:01:20 |
| Rohan | Rohan builds the frontend for the Hindi transcript download. | 18 December | 00:01:32 |
| Priya | Priya builds the full Linear integration, including UI. Rohan declined to take it; Priya took it. | 23rd December | 00:03:20 |
| Rohan | Rohan gives Priya one day for a design review of the Linear integration. | — | 00:03:12 |
| Sneha | Sneha sends a draft of the security review checklist by Friday 11 December, then spends the rest of the week verifying (audio retention, encryption, access logs). | Friday 11th December | 00:04:44 |
| Priya | Priya makes the config change setting audio retention to 7 days; about a 5-minute job. | Tuesday | 00:06:47 |
| Aarav | Aarav does the pricing calculation and sends the pilot proposal to the pilot customer. | Wednesday | 00:07:40 |
| Unassigned | Add the name Kakashi to the vocabulary file so Notes spell it consistently (not 'Kakashi bot'). (to confirm) | — | 00:08:14 |

## Changelog

- `00:02:00` Updated "Hindi transcript download on Notes page" (detail: "The Notes page offers a Hindi transcript download button; the file contains Devanagari text and, if transliteration is added, Roman text too." → "The Notes page offers a Hindi transcript download button. First version contains Devanagari text only, as in the transcript; Roman transliteration comes later."; reason: — → Keeps scope small for the first release.). Reason: scope kept small
- `00:01:48` Updated "Transliteration: library or model?" (detail: "Is there a library for Devanagari to Roman transliteration, or does a model need to be used?" → "The Indic Transliteration library is Python-only while the stack is Node.js. Rohan will look at running a small script at build time."). Reason: partial answer, still being investigated
- `00:02:18` Updated "Build Hindi transcript download frontend" (due: — → 18 December). Reason: deadline agreed
- `00:02:57` Updated "Linear integration for action items" (detail: "Kakashi V2 candidate feature: send action items to Linear." → "Action items can be synced to Linear, including the UI. Priya has started on the webhook side."; status: proposed → accepted). Reason: Feature taken on with owner and deadline
- `00:05:40` Updated "New V2 release date" (detail: "The release date must move later than 15 December because of the security review; the new date is not yet set." → "V2 release date set to 22 December."; status: open → resolved). Reason: 22 December agreed
- `00:06:13` Updated "Run security review" (detail: "Sneha checks audio retention, encryption and access logs for the security checklist; she cannot complete it by 15 December." → "Sneha sends a draft of the security review checklist by Friday 11 December, then spends the rest of the week verifying (audio retention, encryption, access logs)."; due: — → Friday 11th December; confidence: low → high). Reason: draft date agreed
- `00:05:50` Updated "Linear integration ships in V2.1 (first week of January)" (title: Linear integration ships in 2.1 → Linear integration ships in V2.1 (first week of January); detail: "The Linear integration goes into a separate 2.1 release, not the main V2 release." → "The Linear integration ships in V2.1 in the first week of January, not in the 22 December V2 release."). Reason: release date and timing clarified
- `00:05:50` Updated "Linear integration ships in V2.1 (first week of January)" (topic: top-release-date → top-linear-release). Reason: separate choice from the V2 release date
- `00:05:40` Updated "V2 release on 22 December" (status: proposed → accepted). Reason: agreed by the team
- `00:07:40` Updated "Pricing page after January" (title: Public pricing page after January → Pricing page after January; detail: "Pricing page on the website is proposed for after January." → "No pricing page on the website for now; revisit in January."; status: proposed → accepted). Reason: Only one paying customer so far, effectively a pilot
