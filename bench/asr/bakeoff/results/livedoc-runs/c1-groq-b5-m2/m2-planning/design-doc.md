# Kakashi V2: scope, owners and timeline

Planning what goes into Kakashi V2, who builds each feature, and by when. Three features are on the list.

> **Status at 00:09:03:** 6 decisions (1 tentative) · 0 open questions · 7 action items · 2 to confirm

## Summary

Kakashi V2 extends the existing Node.js Kakashi service with a Devanagari-only Hindi transcript download on the Notes page, releasing 22 December after the security review. Audio is kept 7 days while notes and transcripts persist. Linear action items follow in release 2.1 in January, and the Python transliteration approach is still being checked by Rohan for later use.

## Requirements and constraints

**Goals**

- The Notes page must let users download the Hindi transcript. It is the first of the candidate Kakashi V2 features. _(to confirm)_ _(00:00:01, updated 00:02:18)_
- Action items integrate with Linear. It ships in release 2.1 in the first week of January, not in the 22 December V2 release (Linear work is due 23 December). _(00:00:20, updated 00:05:50)_
- The learning team requires Kakashi's security checklist before the customer pilot. _(00:04:30)_
- The learning team requires data to be in the India region. _(00:04:30)_

**Context**

- All Kakashi users are currently on Discord. _(00:00:31)_
- Slack's voice feature (Huddles) has no proper public API, so voice capture there is not feasible today. _(00:00:31)_
- A bot cannot join a Slack huddle (verified last month by Rohan). _(00:00:47)_
- Priya said in stand-up that she is already working on Linear sync. _(to confirm)_ _(00:02:49)_

## Architecture

```mermaid
flowchart LR
  n_cmp_notes_page(["Notes page"])
  n_cmp_linear(["Linear"])
  n_cmp_discord(["Discord"])
  n_cmp_kakashi_service["Kakashi service"]
  n_cmp_transliteration_script["Indic Transliteration script"]
  n_cmp_notes_page -->|"request Hindi transcript download"| n_cmp_kakashi_service
  n_cmp_discord -->|"relay chat messages"| n_cmp_kakashi_service
  n_cmp_kakashi_service -->|"create action items"| n_cmp_linear
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
  classDef existing stroke:#5b7083,color:#2f3f4e,fill:#eef2f6;
  class n_cmp_discord existing;
```

- **Notes page**: User-facing page where users download the Devanagari Hindi transcript.
- **Linear**: External issue tracker that receives action items, shipping in release 2.1.
- **Discord** (exists today): External chat platform where all current Kakashi users are.
- **Kakashi service**: Existing Node.js service that Kakashi V2 features extend.
- **Indic Transliteration script**: Python script using the Indic Transliteration library, run at build time.

## Decisions

### Hindi transcript download · decided

**Transcript download: Devanagari only first.** The first version of the download contains only the Devanagari transcript, as transcribed. Roman script (transliteration) is deferred to a later iteration. Why: Keeps scope small. _(00:01:32, updated 00:02:00)_

### Transliteration approach · tentative

**Transliteration via Indic Transliteration library run as a small script.** Use the Python Indic Transliteration library, possibly run as a small script at build time, since the stack is Node.js. Rohan is still checking. _(00:01:48, updated 00:02:00)_

### Current architecture · context

_How does the system work today?_

- Note: The Kakashi codebase runs on Node.js; the Indic Transliteration library is Python. _(00:01:48)_

### Release date · decided

**Kakashi V2 release on 22 December.** Release Kakashi V2 on Tuesday 22 December, including the Hindi transcript download (due 18 December) and the completed security review. Why: Leaves time for the download and the security review; customer pilot is in January. _(00:03:33, updated 00:05:28)_

- Note: The customer pilot is scheduled for January. _(00:03:33)_
- Settled: Resolved: the Hindi download (due 18 December) ships in the 22 December release. _(00:03:57, updated 00:05:28)_
- Settled: New release date is 22 December. _(00:05:18, updated 00:05:28)_

### Audio retention · decided

**Audio retention: 7 days.** Audio is retained for 7 days; notes and transcripts are kept beyond that. Why: Nobody listens to old audio; notes and transcripts remain. _(00:06:17, updated 00:06:24)_

- Note: Audio was retained for 30 days before the move to the 7-day retention. _(00:04:59, updated 00:06:33)_
- Note: Changing audio retention to 7 days is only a config change, but verifying and documenting it takes time. _(00:05:11)_
- Action: **Priya**: Priya changes the audio retention config to 7 days; a five-minute change. (due Tuesday)
- Settled: Resolved: audio retention is set to 7 days, matching what the learning team wants. _(00:04:59, updated 00:06:33)_

### Pricing page · decided

**Pricing page on website: after January.** Do not show a pricing page on the website now; revisit after January. Why: Only one paying customer so far, effectively the pilot. _(00:07:01, updated 00:07:40)_

- Note: There is currently only one paying customer, effectively the pilot. _(00:07:01)_
- Note: Aarav gave the learning team a rough estimate of 1200 rupees per seat per month. It is not final pricing. _(00:07:21)_
- Note: The API cost per meeting (notes call) is around 12 cents. Priya raised it as a concern that 1200 rupees per seat per month may be low. _(00:07:30)_
- Note: The pilot customer has 40 seats, and not everyone makes a call every day. _(00:07:40)_
- Action: **Aarav**: Aarav calculates pricing and sends the pilot proposal to the learning team. (due Wednesday)

### Name in Notes · decided

**Use one consistent name "Kakashi" in Notes.** Make the name consistent in Notes by adding it to the vocabulary file. _(00:08:05, updated 00:08:14)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Unassigned | Re-evaluate Slack support in January so it is not forgotten. | January | 00:01:12 |
| Rohan | Rohan builds the frontend for the Hindi transcript download on the Notes page. | 18 December | 00:01:32 |
| Priya | Priya owns the full Linear integration including UI (webhook side already started). Rohan declined it; she needs one day of Rohan's time for design review. | 23rd December | 00:02:33 |
| Rohan | Priya needs one day of Rohan's time for a design review of the Linear integration. | — | 00:02:57 |
| Sneha | Sneha will check audio retention, encryption and access logs and send the draft security checklist by Friday 11 December. | Friday, 11th December | 00:04:44 |
| Priya | Priya changes the audio retention config to 7 days; a five-minute change. | Tuesday | 00:06:47 |
| Aarav | Aarav calculates pricing and sends the pilot proposal to the learning team. | Wednesday | 00:07:40 |

## Changelog

- `00:00:47` Updated "Slack support" (status: proposed → dropped). Reason: Not in V2: bots cannot join Slack huddles and all users are on Discord
- `00:00:58` Updated "Slack support" (detail: "Kakashi supports Slack, requested by the learning team. Third of three candidate Kakashi V2 features." → "Slack support is out of scope for Kakashi V2; Kakashi stays Discord-only for now and Slack will be revisited in January."; confidence: low → high). Reason: Aarav made the call: no Slack for now, revisit in January
- `00:01:12` Updated "Hindi transcript download on Notes page" (detail: "The Notes page must let users download the Hindi transcript. This is the first of three candidate Kakashi V2 features." → "The Notes page must let users download the Hindi transcript. It is the first of the candidate Kakashi V2 features."). Reason: Reworded: Slack was dropped, so "three features" no longer holds
- `00:01:12` Updated "Linear integration for action items" (detail: "Action items integrate with Linear. Second of three candidate Kakashi V2 features." → "Action items integrate with Linear. It is a candidate Kakashi V2 feature."). Reason: Reworded: Slack was dropped, so "three features" no longer holds
- `00:02:00` Updated "Transcript download: Devanagari only first" (title: Transcript file in Devanagari and Roman scripts → Transcript download: Devanagari only first; detail: "The downloaded transcript file contains both Devanagari and Roman script, if transliteration is added." → "The first version of the download contains only the Devanagari transcript, as transcribed. Roman script (transliteration) is deferred to a later iteration."; status: tentative → accepted; confidence: low → high; reason: — → Keeps scope small). Reason: Aarav narrowed scope to Devanagari first
- `00:02:00` Updated "Transliteration via Indic Transliteration library run as a small script" (status: proposed → tentative). Reason: Roman output deferred past the first version; approach is only a candidate for later
- `00:02:11` Updated "Build Hindi transcript download (frontend)" (due: — → 18 December). Reason: Rohan committed to a due date
- `00:02:18` Updated "Hindi transcript download on Notes page" (status: proposed → accepted). Reason: Included in V2 with owner Rohan and 18 December deadline
- `00:02:57` Updated "Build Linear integration for action items" (detail: "Build the Linear integration (backend and UI work). Rohan declined as he is already loaded with the Share page mobile fix, dark mode and the download; unassigned." → "Priya owns the full Linear integration including UI (webhook side already started). Rohan declined it; she needs one day of Rohan's time for design review."; owner: — → Priya). Reason: Priya took the item after Rohan declined
- `00:02:57` Updated "Linear integration for action items" (status: proposed → accepted). Reason: Taken on by Priya for V2
- `00:03:12` Confirmed "Design review for Linear integration UI".
- `00:03:20` Updated "Build Linear integration for action items" (due: — → 23rd December). Reason: Priya gave deadline; depends on GitHub app access arriving today
- `00:03:57` Updated "Kakashi V2 release on 15 December" (detail: "Release Kakashi V2 on Tuesday 15 December." → "Release Kakashi V2 on Tuesday 15 December, containing only the Hindi transcript download and bug fixes."). Reason: Scope of the 15 December release clarified
- `00:03:57` Updated "Linear integration for action items" (detail: "Action items integrate with Linear. It is a candidate Kakashi V2 feature." → "Action items integrate with Linear. This ships in a separate 2.1 release, not in the 15 December V2 release."). Reason: Linear moved to release 2.1
- `00:04:11` Updated "Kakashi V2 release on 15 December" (detail: "Release Kakashi V2 on Tuesday 15 December, containing only the Hindi transcript download and bug fixes." → "Release Kakashi V2 on Tuesday 15 December with whatever is ready (bug fixes); the Hindi transcript download ships afterwards, around 18 December."; status: proposed → accepted). Reason: Aarav made the call after the download date conflict
- `00:04:11` Updated "Download due 18 December is after 15 December release" (detail: "Rohan's Hindi download deadline (18 December) falls after the proposed 15 December release that is meant to include it; dates need reconciling." → "Release goes out 15 December with what is ready; the download follows after, on its 18 December date."; status: open → resolved). Reason: Download will ship after the 15 December release
- `00:05:23` Updated "Kakashi V2 release on 15 December" (status: accepted → tentative). Reason: Sneha cannot finish the security review by 15 December; release date is being changed
- `00:05:28` Updated "Kakashi V2 release on 22 December" (title: Kakashi V2 release on 15 December → Kakashi V2 release on 22 December; detail: "Release Kakashi V2 on Tuesday 15 December with whatever is ready (bug fixes); the Hindi transcript download ships afterwards, around 18 December." → "Release Kakashi V2 on Tuesday 22 December, including the Hindi transcript download (due 18 December) and the completed security review."; status: tentative → accepted; reason: Customer pilot is in January, so this leaves a two-week buffer → Leaves time for the download and the security review; customer pilot is in January). Reason: Aarav moved release from 15 to 22 December
- `00:05:28` Updated "New release date after security review delay" (detail: "Sneha cannot complete the security review by 15 December, so the release date must change; new date not yet chosen." → "New release date is 22 December."; status: open → resolved). Reason: Aarav chose 22 December
- `00:05:42` Updated "Linear integration for action items" (detail: "Action items integrate with Linear. This ships in a separate 2.1 release, not in the 15 December V2 release." → "Action items integrate with Linear. It ships in a separate 2.1 release, not in the 22 December V2 release (Linear work is due 23 December)."). Reason: Reworded for new release date of 22 December
- `00:05:50` Updated "Linear integration for action items" (detail: "Action items integrate with Linear. It ships in a separate 2.1 release, not in the 22 December V2 release (Linear work is due 23 December)." → "Action items integrate with Linear. It ships in release 2.1 in the first week of January, not in the 22 December V2 release (Linear work is due 23 December)."). Reason: Aarav set Linear for V2.1 in first week of January
- `00:06:02` Updated "Prepare security review and checklist" (detail: "Sneha will check audio retention period, encryption and access logs for the security checklist; this takes at least one week." → "Sneha will check audio retention, encryption and access logs and send the draft security checklist by Friday 11 December."; due: — → Friday, 11th December; confidence: low → high). Reason: Sneha committed to a draft date
- `00:06:24` Updated "Audio retention: 7 days" (detail: "Reduce audio retention from 30 days to 7 days." → "Audio is retained for 7 days; notes and transcripts are kept beyond that."; status: proposed → accepted; confidence: high → low; reason: — → Nobody listens to old audio; notes and transcripts remain). Reason: Priya endorsed; no objection yet
- `00:06:33` Confirmed "Audio retention: 7 days".
- `00:06:33` Updated "Audio retention period for pilot" (detail: "Whether to reduce audio retention from 30 days to 7 days as the learning team will probably want." → "Resolved: audio retention is set to 7 days, matching what the learning team wants."; status: open → resolved). Reason: Team agreed on 7 days
- `00:06:33` Updated "Audio retained for 30 days today" (detail: "Audio is currently retained for 30 days. The learning team may want 7 days." → "Audio was retained for 30 days before the move to the 7-day retention."). Reason: Reworded: retention now being changed to 7 days
- `00:07:40` Updated "Pricing page on website: after January" (status: proposed → accepted). Reason: Aarav confirmed: no pricing page now, January.
- `00:08:14` Updated "Use one consistent name "Kakashi" in Notes" (detail: "Notes sometimes show "Kakashi bot" and sometimes "Kakashi"; make the name consistent." → "Make the name consistent in Notes by adding it to the vocabulary file."; status: proposed → accepted; confidence: low → high). Reason: Aarav agreed: put it in the vocabulary file.
- `00:05:50` Updated "Linear integration for action items" (confidence: low → high). Reason: Confirmed in recap
- `00:01:20` Updated "Revisit Slack support in January" (confidence: low → high). Reason: Clear from transcript
- `00:05:28` Updated "Download due 18 December vs release date" (title: Download due 18 December is after 15 December release → Download due 18 December vs release date; detail: "Release goes out 15 December with what is ready; the download follows after, on its 18 December date." → "Resolved: the Hindi download (due 18 December) ships in the 22 December release."; confidence: low → high). Reason: Release moved to 22 December, which includes the download
