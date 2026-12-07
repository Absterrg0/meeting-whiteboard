# Kakashi V2: scope and ownership

Planning what goes into Kakashi V2 (Hindi transcript download, Linear integration for action items, Slack support), who owns each, and by when.

> **Status at 00:09:03:** 5 decisions (1 tentative) · 1 open question · 7 action items

## Summary

Kakashi V2 ships on 22 December with a Devanagari-only Hindi transcript download on the Notes page, plus a security review and India-region data hosting for the January pilot. The bot stays on Discord and audio retention drops to 7 days. Still open: the Roman transliteration approach, the Linear integration in release 2.1 in early January, and revisiting Slack and the pricing page in January.

## Requirements and constraints

**Context**

- Audio recordings are currently kept for 30 days. _(00:04:59)_

## Architecture

```mermaid
flowchart LR
  n_cmp_kakashi_bot["Kakashi bot"]
  n_cmp_notes_page(["Notes page"])
  n_cmp_discord(["Discord"])
  n_cmp_notes_page -->|"download Devanagari transcript"| n_cmp_kakashi_bot
  n_cmp_kakashi_bot -->|"post and receive messages"| n_cmp_discord
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
```

- **Kakashi bot**: Meeting bot that stays on Discord and serves Kakashi V2 features.
- **Notes page**: Web page where users download the Devanagari transcript via a button.
- **Discord**: Chat platform where the bot runs and all users are.

## Decisions

### Hindi transcript download · decided

**Hindi transcript download: Devanagari only first.** The Notes page download button initially provides the transcript as-is in Devanagari. Roman transliteration comes later. Why: Keep scope small. _(00:02:00)_

- Open: Indic Transliteration is a Python library but the stack is Node.js; Rohan will check, possibly running a small script at build time. Deferred past the first version. _(00:01:48)_
- Action: **Rohan**: Rohan builds the Notes page Hindi transcript download button. (due 18 December)

### Linear integration · context

- Action: **Priya**: Priya owns the full Linear integration including UI; webhook side already started. Proper start depends on getting GitHub app access today. Rohan declined to take it due to other work (share page mobile fix, dark mode, download). (due 23rd December)
- Action: **Rohan**: Rohan gives Priya one day for a design review of the Linear integration.

### Security review · context

- Note: The pilot customer requires a security checklist and that data is hosted in the India region before the pilot. _(00:04:30)_

### Audio retention · decided

**Audio retention: 7 days.** Audio is retained for 7 days; this is a config change that must be verified and documented. Why: Old audio is not used; notes and transcripts remain. _(00:06:24)_

- Action: **Priya**: Priya changes the audio retention config to 7 days (about a 5-minute change). (due Tuesday)

### Pricing page · context

- Note: The pilot customer was given a non-final estimate of 1200 rupees per seat per month; they have 40 seats. API cost is around 12 cents per meeting (notes call). _(00:07:21)_
- Action: **Aarav**: Aarav does the pricing calculation and sends the pilot proposal to the customer. (due Wednesday)

### Other decisions

- **Slack support deferred; stay on Discord** _(tentative)_: Slack support is not part of Kakashi V2. The bot stays on Discord for now and the decision is revisited in January. Why: All users are on Discord, and Slack has no proper public API for huddles; a bot cannot join a huddle. _(00:00:58)_
- **V2 release on 22 December (with Hindi download; Linear in 2.1)**: V2 is released on Tuesday 22 December, including the Hindi transcript download (due 18 December) and the security review. The Linear integration ships in a separate 2.1 release in the first week of January. Why: Security review needs about a week; the customer pilot is in January. _(00:04:11, updated 00:05:50)_
- **No website pricing page until January**: The website does not show a pricing page for now; revisit in January. Why: Only one paying customer so far, which is effectively a pilot. _(00:07:40)_

## Open questions

- **Roman transliteration approach** (Hindi transcript download): Indic Transliteration is a Python library but the stack is Node.js; Rohan will check, possibly running a small script at build time. Deferred past the first version. _(00:01:48)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Rohan | Rohan builds the Notes page Hindi transcript download button. | 18 December | 00:02:11 |
| Priya | Priya owns the full Linear integration including UI; webhook side already started. Proper start depends on getting GitHub app access today. Rohan declined to take it due to other work (share page mobile fix, dark mode, download). | 23rd December | 00:03:20 |
| Rohan | Rohan gives Priya one day for a design review of the Linear integration. | — | 00:03:12 |
| Sneha | Sneha sends a draft security checklist (audio retention, encryption, access logs) by Friday 11th December, then spends the rest of the week verifying. The pilot customer requires the checklist and data in the India region. | Friday 11th December | 00:06:13 |
| Priya | Priya changes the audio retention config to 7 days (about a 5-minute change). | Tuesday | 00:06:47 |
| Aarav | Aarav does the pricing calculation and sends the pilot proposal to the customer. | Wednesday | 00:07:40 |
| Unassigned | Add "Kakashi" to the vocabulary file so notes spell it consistently instead of "Kakashi bot". | — | 00:08:14 |

## Changelog

- `00:05:50` Updated "V2 release on 22 December (with Hindi download; Linear in 2.1)" (title: V2 release on 15 December (bug fixes; Linear in 2.1) → V2 release on 22 December (with Hindi download; Linear in 2.1); detail: "V2 is released on Tuesday 15 December with bug fixes only. The Hindi transcript download (due 18 December) ships after it, and the Linear integration goes in a separate 2.1 release." → "V2 is released on Tuesday 22 December, including the Hindi transcript download (due 18 December) and the security review. The Linear integration ships in a separate 2.1 release in the first week of January."; confidence: low → high; reason: Customer pilot is in January, so this leaves a two-week buffer. → Security review needs about a week; the customer pilot is in January.). Reason: Security review cannot finish by 15 December, so release moved to 22 December
- `00:06:40` Confirmed "Audio retention: 7 days".
- `00:08:14` Confirmed "Add Kakashi to vocabulary file".
- `00:08:28` Updated "Build Linear integration for action items (incl. UI)" (topic: — → top-linear-integration). Reason: Belongs to Linear integration topic
