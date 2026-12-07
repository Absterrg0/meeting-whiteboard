# Kakashi V2: scope, owners and timeline

Planning what goes into Kakashi V2, who builds each feature, and by when. Three features are on the list.

> **Status at 00:09:03:** 8 decisions (2 tentative) · 0 open questions · 8 action items

## Summary

Kakashi V2 releases on 22 December, adding a Devanagari-only Hindi transcript download on the Notes page, served by the existing Discord-based Kakashi bot. The Linear action-item integration ships in V2.1 in the first week of January. Slack support is deferred to a January review, and the security checklist is required before the pilot.

## Requirements and constraints

**Goals**

- The Notes page must let users download the Hindi transcript. It is the first of three features on the Kakashi V2 list. _(00:00:01, updated 00:02:18)_
- Action items must integrate with Linear. Second of three Kakashi V2 features. _(00:00:20, updated 00:02:57)_
- The learning team requires Kakashi's security checklist before the customer pilot. _(00:04:30)_
- The learning team requires that data be stored in an India region. _(00:04:30)_

**Context**

- Priya said in stand-up that she is already working on Linear sync. _(00:02:49)_
- Priya expects to get GitHub app access today; the Linear integration can start properly once she has it. _(00:03:20)_

## Architecture

```mermaid
flowchart LR
  n_cmp_notes_page(["Notes page"])
  n_cmp_linear(["Linear"])
  n_cmp_discord(["Discord"])
  n_cmp_kakashi_service["Kakashi service"]
  n_cmp_discord -->|"relay chat and transcripts"| n_cmp_kakashi_service
  n_cmp_kakashi_service -->|"serve Hindi transcript download"| n_cmp_notes_page
  n_cmp_kakashi_service -->|"send action items"| n_cmp_linear
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
```

- **Notes page**: User-facing Notes page where users download the Devanagari Hindi transcript.
- **Linear**: External issue tracker that will receive Kakashi action items in V2.1.
- **Discord**: Chat platform where all current Kakashi users are located.
- **Kakashi service**: Existing Kakashi bot that serves Discord users and adds V2 features.

## Decisions

### Slack support scope · tentative

**Defer Slack support beyond V2.** No Slack support in Kakashi V2; Kakashi stays Discord-only for now and the decision is revisited in January. Why: A bot cannot join a Slack huddle, so the work would be engineering effort with no result. _(00:00:31, updated 00:00:58)_

- Note: All current Kakashi users are on Discord. _(00:00:31)_
- Note: Slack's voice feature (Huddles) has no proper public API. _(00:00:31)_
- Note: A bot cannot join a Slack huddle (checked by Rohan last month). _(00:00:47)_
- Action: **Unassigned**: Revisit the decision to defer Slack support in January. No owner was named. (due January)

### Hindi transcript download · decided

**Transcript file in Devanagari only (Roman later).** The first version of the download contains only Devanagari, exactly as transcribed. Roman script (transliteration) is deferred to a later iteration. Why: Keeps the scope small. _(00:01:32, updated 00:02:00)_

### Transliteration approach · tentative

**Transliteration via Python Indic Transliteration library.** For the later Roman-script output, use the Python Indic Transliteration library, possibly via a small build-time script, since the stack is Node.js. Not part of the first version. _(00:01:48, updated 00:02:00)_

- Action: **Rohan**: Rohan checks how to use Indic Transliteration (a Python library) from the Node.js stack.

### Release date · decided

**Kakashi V2 release on 22 December.** Release Kakashi V2 on Tuesday, 22 December, with the Hindi transcript download (due 18 December) and the security review, without the Linear integration. Why: Gives time for the download and the security review. _(00:05:28, updated 00:05:50)_

- Settled: The new release date is 22 December. _(00:05:23, updated 00:05:28)_
- Replaced: ~~Kakashi V2 release on 15 December~~ by "Kakashi V2 release on 22 December" at 00:05:28: Gives time for the download and the security review.

### Linear release vehicle · decided

**Linear integration ships in V2.1 (first week of January).** The Linear integration is not in the 22 December V2 release; it ships in a separate V2.1 release in the first week of January. _(00:03:57, updated 00:05:50)_

### Audio retention · decided

**Audio retention: 7 days.** Audio is retained for 7 days. Notes and transcripts are kept. Why: Nobody listens to old audio; notes and transcripts remain. _(00:06:17, updated 00:06:24)_

- Note: Audio is currently retained for 30 days; the learning team probably wants 7 days. _(00:04:59)_
- Note: Changing audio retention to 7 days is only a config change, but verifying and documenting it takes time. _(00:05:11)_
- Action: **Priya**: Priya changes the audio retention config to 7 days. (due Tuesday)
- Settled: Audio retention is 7 days, which will also be communicated to the customer. _(00:04:59, updated 00:06:33)_

### Pricing page · decided

**Pricing page after January.** Do not show pricing on the website now; add a pricing page after January. Why: Only one paying customer so far, effectively a pilot. _(00:07:01, updated 00:07:40)_

- Note: Kakashi currently has only one paying customer, effectively a pilot. _(00:07:01)_
- Note: Aarav gave the learning team a rough estimate of 1200 rupees per seat per month. It is not final pricing, only an estimate. _(00:07:21)_
- Note: The API cost for notes per meeting (call) is around 12 cents. _(00:07:30)_
- Note: The pilot customer has 40 seats, and not everyone makes a call every day. _(00:07:40)_
- Action: **Aarav**: Aarav does the pricing calculation and sends the pilot proposal to the customer. (due Wednesday)

### Bot name in Notes · decided

**Kakashi name via vocabulary file.** Make the bot's name consistent ("Kakashi") in Notes by adding it to the vocabulary file. _(00:08:05, updated 00:08:14)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Unassigned | Revisit the decision to defer Slack support in January. No owner was named. | January | 00:01:12 |
| Rohan | Rohan builds the frontend for Hindi transcript download on the Notes page: a download button and the file. | 18 December | 00:01:32 |
| Rohan | Rohan checks how to use Indic Transliteration (a Python library) from the Node.js stack. | — | 00:01:48 |
| Priya | Priya owns the full Linear integration for action items, including the UI. Rohan declined it earlier. She has started the webhook side and needs one day of Rohan's time for a design review. | 23rd December | 00:02:33 |
| Rohan | Rohan gives Priya one day to review the design of the Linear integration. | — | 00:03:12 |
| Sneha | Sneha sends a draft of the security review checklist by Friday, 11 December. It covers audio retention, encryption and access logs; the full review takes at least one week. | Friday, 11th December | 00:04:44 |
| Priya | Priya changes the audio retention config to 7 days. | Tuesday | 00:06:47 |
| Aarav | Aarav does the pricing calculation and sends the pilot proposal to the customer. | Wednesday | 00:07:40 |

## Changelog

- `00:00:47` Updated "Defer Slack support beyond V2" (detail: "Proposal to not build Slack support now." → "Slack support is not built in Kakashi V2; it is deferred."; status: proposed → accepted; reason: All users are on Discord and Slack Huddles has no proper public API → A bot cannot join a Slack huddle, so the work would be engineering effort with no result.). Reason: Rohan agreed with Priya's proposal
- `00:00:58` Updated "Defer Slack support beyond V2" (detail: "Slack support is not built in Kakashi V2; it is deferred." → "No Slack support in Kakashi V2; Kakashi stays Discord-only for now and the decision is revisited in January."; status: accepted → tentative). Reason: Aarav made the call, with a revisit in January
- `00:02:00` Updated "Transcript file in Devanagari only (Roman later)" (title: Transcript file in Devanagari and Roman scripts → Transcript file in Devanagari only (Roman later); detail: "The downloaded file contains both Devanagari and Roman script, if transliteration is added." → "The first version of the download contains only Devanagari, exactly as transcribed. Roman script (transliteration) is deferred to a later iteration."; status: tentative → accepted; reason: — → Keeps the scope small.). Reason: Aarav narrowed scope to Devanagari only
- `00:02:00` Updated "Transliteration via Python Indic Transliteration library" (detail: "Use the Python Indic Transliteration library, possibly through a small script run at build time, since the stack is Node.js. Rohan will investigate." → "For the later Roman-script output, use the Python Indic Transliteration library, possibly via a small build-time script, since the stack is Node.js. Not part of the first version."; status: proposed → tentative). Reason: Roman output deferred past the first version
- `00:02:11` Updated "Build Hindi transcript download (frontend)" (due: — → 18 December). Reason: Rohan gave the deadline
- `00:02:18` Updated "Hindi transcript download on Notes page" (status: proposed → accepted). Reason: Scoped, owned and dated in the meeting
- `00:02:57` Updated "Build Linear integration for action items" (detail: "Build the Linear integration for action items. Rohan declined (already has the Share Page mobile fix, dark mode and the download work); unassigned." → "Priya owns the full Linear integration for action items, including the UI. Rohan declined it earlier. She has started the webhook side and needs one day of Rohan's time for a design review."; owner: — → Priya). Reason: Priya took it after Rohan declined
- `00:02:57` Confirmed "Priya already working on Linear sync".
- `00:02:57` Updated "Linear integration for action items" (status: proposed → accepted). Reason: Owner taken; included in V2
- `00:03:20` Updated "Build Linear integration for action items" (due: — → 23rd December). Reason: Priya gave the deadline
- `00:03:57` Updated "Kakashi V2 release on 15 December" (detail: "Release Kakashi V2 on Tuesday, 15 December." → "Release Kakashi V2 on Tuesday, 15 December, containing only the Hindi transcript download and bug fixes. Note: the download's due date (18 December) is after this release date."; confidence: high → low; reason: Customer pilot is in January, so this leaves a two-week buffer → Customer pilot is in January, so this leaves a two-week buffer.). Reason: Release scoped to download and bug fixes; no explicit agreement yet
- `00:04:11` Updated "Kakashi V2 release on 15 December" (detail: "Release Kakashi V2 on Tuesday, 15 December, containing only the Hindi transcript download and bug fixes. Note: the download's due date (18 December) is after this release date." → "Release Kakashi V2 on Tuesday, 15 December with what is ready (bug fixes). The Hindi transcript download, due 18 December, ships after the release."; status: proposed → accepted; confidence: low → high). Reason: Aarav confirmed release on 15th; download follows after
- `00:05:23` Updated "Kakashi V2 release on 15 December" (detail: "Release Kakashi V2 on Tuesday, 15 December with what is ready (bug fixes). The Hindi transcript download, due 18 December, ships after the release." → "The 15 December release date is being changed because the security review cannot be done by then; the new date is not yet set."; status: accepted → tentative; confidence: high → low). Reason: Sneha cannot finish the security review by the 15th, so the date will change
- `00:05:28` Updated "New Kakashi V2 release date" (detail: "What is the new release date, given the security review takes at least a week and cannot be done by 15 December?" → "The new release date is 22 December."; status: open → resolved). Reason: Aarav set 22 December
- `00:05:42` Updated "Linear integration ships in 2.1" (detail: "The Linear integration is not in the 15 December release; it ships in a separate 2.1 release." → "The Linear integration (due 23 December) is not in the 22 December release; it ships in a separate 2.1 release."; confidence: low → high). Reason: Release date moved to 22 December; Linear is still due 23 December, after it
- `00:05:50` Updated "Kakashi V2 release on 22 December" (detail: "Release Kakashi V2 on Tuesday, 22 December, including the Hindi transcript download (due 18 December) and the security review." → "Release Kakashi V2 on Tuesday, 22 December, with the Hindi transcript download (due 18 December) and the security review, without the Linear integration."; reason: Gives time for the download and the security review → Gives time for the download and the security review.). Reason: Final scope confirmed
- `00:05:50` Updated "Linear integration ships in V2.1 (first week of January)" (title: Linear integration ships in 2.1 → Linear integration ships in V2.1 (first week of January); detail: "The Linear integration (due 23 December) is not in the 22 December release; it ships in a separate 2.1 release." → "The Linear integration is not in the 22 December V2 release; it ships in a separate V2.1 release in the first week of January."). Reason: Aarav confirmed V2.1 timing: first week of January
- `00:06:02` Updated "Security review and checklist" (detail: "Sneha prepares the security review and checklist, checking audio retention (how many days audio is kept), encryption and access logs. It takes at least one week." → "Sneha sends a draft of the security review checklist by Friday, 11 December. It covers audio retention, encryption and access logs; the full review takes at least one week."; due: — → Friday, 11th December; confidence: low → high). Reason: Sneha committed to a draft date
- `00:06:24` Updated "Audio retention: 7 days" (detail: "Reduce audio retention from 30 days to 7 days." → "Audio is retained for 7 days. Notes and transcripts are kept."; status: proposed → accepted; confidence: high → low; reason: — → Nobody listens to old audio; notes and transcripts remain.). Reason: Priya endorsed; no objection so far
- `00:06:33` Confirmed "Audio retention: 7 days".
- `00:06:33` Updated "Audio retention period for the pilot" (detail: "Should audio retention drop from 30 days to 7 days, which the learning team probably wants?" → "Audio retention is 7 days, which will also be communicated to the customer."; status: open → resolved). Reason: Team agreed on 7 days
- `00:06:33` Updated "Audio retention setting before the change" (title: Audio retained for 30 days today → Audio retention setting before the change; detail: "Kakashi currently retains audio for 30 days. The learning team may want 7 days." → "Before the change to 7 days, audio retention was a config setting; moving to 7 days is a config change that still needs verification and documentation."). Reason: Reworded because retention is now 7 days
- `00:07:40` Updated "Pricing page after January" (status: proposed → accepted). Reason: Aarav confirmed no pricing page now, January instead
- `00:08:14` Updated "Kakashi name via vocabulary file" (title: Use "Kakashi" consistently in Notes → Kakashi name via vocabulary file; detail: "The bot's name appears sometimes as "Kakashi bot" and sometimes as "Kakashi" in Notes; make it consistent." → "Make the bot's name consistent ("Kakashi") in Notes by adding it to the vocabulary file."; status: proposed → accepted; confidence: low → high). Reason: Aarav agreed: put it in the vocabulary file
- `00:00:01` Confirmed "Hindi transcript download on Notes page".
- `00:00:20` Confirmed "Linear integration for action items".
- `00:01:20` Confirmed "Revisit Slack support in January".
- `00:04:59` Updated "Audio retention currently 30 days" (title: Audio retention setting before the change → Audio retention currently 30 days; detail: "Before the change to 7 days, audio retention was a config setting; moving to 7 days is a config change that still needs verification and documentation." → "Audio is currently retained for 30 days; the learning team probably wants 7 days."). Reason: Final transcript states 30 days
- `00:00:58` Updated "Slack support" (status: proposed → dropped; confidence: low → high). Reason: Slack support deferred beyond V2
