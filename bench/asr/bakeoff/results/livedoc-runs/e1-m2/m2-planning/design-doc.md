# Kakashi V2 scope and ownership

Planning which features go into Kakashi V2, who builds them, and by when.

> **Status at 00:08:58:** 6 decisions (1 tentative) · 1 open question · 8 action items · 1 to confirm

## Summary

Kakashi V2 releases on 22 December with a Hindi transcript download on the Notes page, Devanagari only, and audio retention cut to 7 days. Kakashi stays on Discord, and Linear action item sync follows in release 2.1 in early January. Open items: the Roman transliteration approach, the security checklist and India data region before the January pilot, and revisiting Slack in January.

## Requirements and constraints

**Goals**

- The pilot customer requires a security checklist and data stored in the India region before the January pilot. _(00:04:30)_

**Context**

- A customer pilot is scheduled for January. _(00:03:33)_

## Architecture

```mermaid
flowchart LR
  n_cmp_notes_page(["Notes page"])
  n_cmp_discord(["Discord"])
  n_cmp_linear(["Linear"])
  n_cmp_kakashi_bot["Kakashi bot"]
  n_cmp_notes_page -->|"download transcript"| n_cmp_kakashi_bot
  n_cmp_kakashi_bot -->|"sync action items"| n_cmp_linear
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
```

- **Notes page**: Web page offering the Hindi transcript download in Devanagari.
- **Discord**: Platform where all users are; Kakashi stays on it for now.
- **Linear**: Receives synced action items from Kakashi, shipping in release 2.1.
- **Kakashi bot**: Kakashi service that records meetings and serves transcripts; stays on Discord.

## Decisions

### Hindi transcript download · decided

**Transcript download: Devanagari only first.** V1 of the download provides the transcript in Devanagari as-is; Roman transliteration comes later. _(00:02:00)_

- Open: Indic Transliteration is a Python library but the stack is Node; maybe run a small script at build time. Not settled. _(00:01:48)_
- Note: The Notes page offers a download button for the Hindi transcript. _(00:00:01)_
- Action: **Rohan**: Frontend work for the download button and file. (due 18 December)

### Linear integration · decided

**Linear integration ships in V2.1, first week of January.** Linear integration ships in V2.1 in the first week of January, not in the V2 release. _(00:03:57, updated 00:05:50)_

- Note: Action items sync to Linear, including the UI. _(00:00:20, updated 00:08:28)_
- Action: **Priya**: Priya owns the full Linear integration including UI; Rohan declined due to workload (Share Page mobile fix, dark mode, download). Webhook side already started; needs GitHub app access. (due 23rd December)
- Action: **Rohan**: Rohan gives Priya a day to review the Linear integration design.

### Slack support · tentative

**Slack support deferred; stay on Discord.** Slack support is not built in V2; the product stays on Discord for now and will be revisited in January. Why: All users are on Discord, and Slack has no public API for huddles so a bot cannot join them. _(00:00:58)_

- Note: Slack has no proper public voice API for huddles, and a bot cannot join a huddle. _(00:00:47)_
- Action: **Unassigned**: Re-evaluate Slack support in January. (due January)

### Security review · decided

**Audio retention: 7 days.** Audio is retained for 7 days (a config change); notes and transcripts are kept. The change must be verified and documented. Why: Old audio is not used; notes and transcript remain. _(00:06:24)_

- Note: Audio is currently kept for 30 days; the pilot customer likely wants 7 days. _(00:04:59)_
- Action: **Sneha**: Send the draft security checklist, then spend the rest of the week verifying (audio retention, encryption, access logs). (due Friday 11th December)
- Action: **Priya**: Apply the config change setting audio retention to 7 days. (due Tuesday)

### Pricing page · context

- Note: A rough, non-final estimate of 1200 rupees per seat per month was given to the pilot customer, who has 40 seats. _(00:07:21)_
- Note: The API cost of a notes call is around 12 cents per meeting. _(00:07:30)_
- Action: **Aarav**: Compute pricing and send the pilot proposal to the pilot customer. (due Wednesday)

### Other decisions

- **V2 release on 22 December**: V2 releases Tuesday 22 December with the Hindi transcript download (due 18 December) and the security review; Linear is not included. Why: Leaves buffer before the January customer pilot and fits the security review. _(00:04:11, updated 00:05:28)_
- **No website pricing page until after January**: No pricing page on the website now; revisit after January. Why: Only one paying customer so far, effectively a pilot. _(00:07:40)_

## Open questions

- **Transliteration approach for Roman output** (Hindi transcript download): Indic Transliteration is a Python library but the stack is Node; maybe run a small script at build time. Not settled. _(00:01:48)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Unassigned | Re-evaluate Slack support in January. | January | 00:01:12 |
| Rohan | Frontend work for the download button and file. | 18 December | 00:02:11 |
| Priya | Priya owns the full Linear integration including UI; Rohan declined due to workload (Share Page mobile fix, dark mode, download). Webhook side already started; needs GitHub app access. | 23rd December | 00:03:20 |
| Rohan | Rohan gives Priya a day to review the Linear integration design. | — | 00:03:12 |
| Sneha | Send the draft security checklist, then spend the rest of the week verifying (audio retention, encryption, access logs). | Friday 11th December | 00:06:02 |
| Priya | Apply the config change setting audio retention to 7 days. | Tuesday | 00:06:47 |
| Aarav | Compute pricing and send the pilot proposal to the pilot customer. | Wednesday | 00:07:40 |
| Unassigned | Add the name Kakashi to the vocabulary file so Notes spell it consistently (not 'Kakashi bot'). (to confirm) | — | 00:08:14 |

## Changelog

- `00:02:57` Updated "Linear integration for action items" (detail: "Action items can be sent to Linear." → "Action items sync to Linear, including the UI; ships in release 2.1."; status: proposed → accepted). Reason: Priya took ownership of the full integration
- `00:05:28` Updated "V2 release on 22 December" (title: V2 release on 15 December → V2 release on 22 December; detail: "V2 releases Tuesday 15 December with bug fixes only; the Hindi transcript download follows after it is ready (18 December)." → "V2 releases Tuesday 22 December with the Hindi transcript download (due 18 December) and the security review; Linear is not included."; reason: Gives a two-week buffer before the customer pilot in January → Leaves buffer before the January customer pilot and fits the security review). Reason: Security review needs a full week and cannot finish by 15 December
- `00:05:50` Updated "Linear integration ships in V2.1, first week of January" (title: Linear integration ships in release 2.1 → Linear integration ships in V2.1, first week of January; detail: "Linear integration goes out in a separate 2.1 release, not the 15 December release." → "Linear integration ships in V2.1 in the first week of January, not in the V2 release."). Reason: Linear is due 23 December, after the V2 release date
- `00:08:28` Updated "Linear integration for action items" (detail: "Action items sync to Linear, including the UI; ships in release 2.1." → "Action items sync to Linear, including the UI."). Reason: Release placement is tracked in the Linear release decision
- `00:06:40` Confirmed "Audio retention: 7 days".
