# Vidyut Learning pilot: requirements discovery

Discovery call to understand what Vidyut Learning needs for the pilot, ahead of sending a formal proposal.

> **Status at 00:04:43:** 7 decisions (1 tentative) · 2 open questions · 5 action items

## Summary

Vidyut Learning is piloting Kakashi, a bot that joins Discord teacher training calls, transcribes mixed Hindi-English speech, and writes notes with action owners to a session notes store hosted in Mumbai. Google single sign-on serves coordinators, and audio is deleted after 7 days. Still open: transcript access, storage technology, and final pricing.

## Requirements and constraints

**Goals**

- Sessions are mostly mixed Hindi and English; transcription must handle Hindi, English, and mixed Hindi-English. Tamil (spoken by some trainers) is not committed for the pilot. _(00:01:40, updated 00:01:52)_
- Sessions are at fixed times, so a failure of the bot to join means the notes are lost; Vidyut wants an uptime commitment. _(00:06:34)_

**Non-goals**

- Tamil is not supported; no commitment for the pilot. _(00:01:52)_
- Microsoft single sign-on will not be available by the pilot; no commitment. _(00:03:56)_

**Context**

- Around 40 trainers run teacher training sessions on Discord. Each day has roughly 15-20 sessions, each about 1 hour and sometimes 2 hours. _(00:00:46)_
- No notes are taken for the training sessions at present; this is the problem the pilot addresses. _(00:00:46)_
- After sessions, coordinators must ask trainers what was covered and who owns which follow-up, since trainers are busy teaching. _(00:01:10)_

## Architecture

```mermaid
flowchart LR
  n_cmp_discord(["Discord"])
  n_cmp_kakashi["Kakashi notes bot"]
  n_cmp_session_notes_store[("Session notes store")]
  n_cmp_coordinators(["Coordinators"])
  n_cmp_google_workspace(["Google Workspace identity provider"])
  n_cmp_audio_store[("Audio store")]
  n_cmp_discord -->|"stream call audio"| n_cmp_kakashi
  n_cmp_kakashi -->|"write notes"| n_cmp_session_notes_store
  n_cmp_session_notes_store -->|"share notes"| n_cmp_coordinators
  n_cmp_google_workspace -->|"single sign-on"| n_cmp_coordinators
  n_cmp_kakashi -->|"retain audio 7 days"| n_cmp_audio_store
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
  classDef existing stroke:#5b7083,color:#2f3f4e,fill:#eef2f6;
  class n_cmp_discord existing;
```

- **Discord** (exists today): Platform where about 40 trainers run daily teacher training sessions today.
- **Kakashi notes bot**: Joins Discord calls, transcribes Hindi-English speech, and writes post-call notes with action owners.
- **Session notes store**: Stores generated session notes in India; technology still open.
- **Coordinators**: Vidyut staff who read session notes and follow up on trainer action items.
- **Google Workspace identity provider**: Google sign-in providing single sign-on; Microsoft SSO not in pilot.
- **Audio store**: Holds call audio for 7 days, then deletes it; technology still open.

## Decisions

### Security and data handling · decided

**Audio retention: 7 days.** Audio is deleted after 7 days; only notes and transcripts are kept. _(00:02:30)_

- Open: Vidyut's IT team will ask who has access to transcripts. _(00:02:05)_
- Note: All data must be stored in India; this is a hard requirement from Vidyut's board. _(00:02:46)_
- Note: Vidyut's IT team wants single sign-on for access. _(00:03:26)_
- Note: Vidyut uses Google Workspace for everything; some regional centers use Microsoft. Google is the main identity provider. _(00:03:33)_
- Action: **Sneha**: Sneha will record Mumbai-region hosting in the security checklist and send it to Meera by Friday, the 11th of December, ahead of Vidyut's IT review on the 15th. (due Friday, the 11th of December)
- Settled: Audio is retained for 7 days, then deleted; notes and transcripts are kept. _(00:02:05, updated 00:02:30)_

### Hosting region · decided

**Hosting: Mumbai region.** The pilot is hosted in the Mumbai region so data stays in India. _(00:02:57, updated 00:03:06)_

### SSO provider · decided

**SSO: Google sign-in for the pilot.** Google single sign-on will be delivered for the pilot, targeted by January; about half the work is done. Microsoft SSO is not committed for the pilot. _(00:03:56)_

- Action: **Meera**: Meera will connect Sneha with Arjun Mehta, Vidyut's IT lead, by email today to work on the SSO setup. (due today)
- Action: **Sneha**: Sneha will set up a call with Arjun Mehta this week, possibly Thursday. (due this week, maybe Thursday)

### Pilot timeline · decided

**Pilot runs six weeks from 5 January.** The pilot starts on the 5th of January and runs for six weeks, with 40 seats. _(00:04:24, updated 00:04:43)_

- Note: Version 2 is released on the 22nd of December, and the pilot will run on the new version. _(00:04:50)_

### Pricing · tentative

**Pricing: about 1200 rupees per seat per month.** Rough estimate of around 1200 rupees per seat per month; not yet agreed. _(00:05:05, updated 00:05:21)_

- Open: The 1200 rupees per seat per month figure is an estimate, not an offer; the proposal will carry the final number. _(00:05:13)_
- Action: **Aarav**: Aarav will send Meera the pilot proposal, including final pricing, by Wednesday, the 9th. (due Wednesday, the 9th)

### Session notes solution · decided

**Kakashi joins Discord calls and produces notes.** Kakashi joins the Discord call, transcribes each speaker, and after the call writes notes, decisions, and action items with owners. _(00:01:22, updated 00:07:33)_

- Note: Vidyut must provide the list of pilot trainers with their Discord user IDs so Kakashi can attribute the right names in notes. _(00:05:46)_
- Action: **Meera**: Meera will send the list of 40 trainers with their Discord IDs by Monday, the 14th. (due Monday, the 14th)

### Uptime · decided

**Uptime: 99.5% target, no formal SLA.** The pilot has no formal SLA; the target is 99.5% uptime, and Vidyut is told the same day if the bot misses a session. _(00:06:46)_

- Note: The no-SLA arrangement is acceptable for the pilot only; the full contract will need a written SLA. _(00:07:00)_
- Settled: No formal SLA for the pilot; target is 99.5% uptime, and any missed session is reported to Vidyut the same day. _(00:06:34, updated 00:06:46)_

## Open questions

- **Who can see the transcripts?** (Security and data handling): Vidyut's IT team will ask who has access to transcripts. _(00:02:05)_
- **Final pricing to be set in the proposal** (Pricing): The 1200 rupees per seat per month figure is an estimate, not an offer; the proposal will carry the final number. _(00:05:13)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Sneha | Sneha will record Mumbai-region hosting in the security checklist and send it to Meera by Friday, the 11th of December, ahead of Vidyut's IT review on the 15th. | Friday, the 11th of December | 00:02:57 |
| Aarav | Aarav will send Meera the pilot proposal, including final pricing, by Wednesday, the 9th. | Wednesday, the 9th | 00:05:31 |
| Meera | Meera will send the list of 40 trainers with their Discord IDs by Monday, the 14th. | Monday, the 14th | 00:06:01 |
| Meera | Meera will connect Sneha with Arjun Mehta, Vidyut's IT lead, by email today to work on the SSO setup. | today | 00:06:19 |
| Sneha | Sneha will set up a call with Arjun Mehta this week, possibly Thursday. | this week, maybe Thursday | 00:06:27 |

## Changelog

- `00:01:52` Updated "Support Hindi, English, and mixed Hindi-English speech" (title: Support mixed Hindi-English speech and some Tamil → Support Hindi, English, and mixed Hindi-English speech; detail: "Sessions are mostly mixed Hindi and English, with some Tamil from trainers from Chennai. Transcription must handle these languages." → "Sessions are mostly mixed Hindi and English; transcription must handle Hindi, English, and mixed Hindi-English. Tamil (spoken by some trainers) is not committed for the pilot."; confidence: low → high). Reason: Tamil not supported for pilot
- `00:02:30` Updated "How long is audio retained?" (detail: "Vidyut's IT team will ask how long audio is kept." → "Audio is retained for 7 days, then deleted; notes and transcripts are kept."; status: open → resolved). Reason: Answered by Sneha
- `00:02:57` Updated "Where is session data stored?" (detail: "Vidyut's IT team will ask where the data is stored." → "The pilot will be hosted in the Mumbai region, satisfying the India data requirement."; status: open → resolved). Reason: Sneha confirmed Mumbai hosting
- `00:03:06` Updated "Add Mumbai hosting to security checklist" (detail: "Sneha will record Mumbai-region hosting in the security checklist." → "Sneha will record Mumbai-region hosting in the security checklist and send it to Meera before Vidyut's IT review on the 15th."; due: — → before the IT review on the 15th; confidence: high → low). Reason: Meera asked for the checklist before the IT review
- `00:03:15` Updated "Add Mumbai hosting to security checklist" (detail: "Sneha will record Mumbai-region hosting in the security checklist and send it to Meera before Vidyut's IT review on the 15th." → "Sneha will record Mumbai-region hosting in the security checklist and send it to Meera by Friday, the 11th of December, ahead of Vidyut's IT review on the 15th."; due: before the IT review on the 15th → Friday, the 11th of December; confidence: low → high). Reason: Sneha committed to a date
- `00:03:06` Updated "Hosting: Mumbai region" (status: proposed → accepted; topic: top-security-and-data-handling → top-hosting-region). Reason: Separate choice from audio retention; Meera accepted Mumbai hosting
- `00:04:43` Updated "Pilot runs six weeks from 5 January" (detail: "Vidyut proposes the pilot start on the 5th of January and run for six weeks; feasibility is awaiting confirmation." → "The pilot starts on the 5th of January and runs for six weeks, with 40 seats."; status: proposed → accepted). Reason: Aarav confirmed feasibility
- `00:06:46` Updated "What uptime is committed?" (detail: "Meera asked what uptime will be provided; no answer yet." → "No formal SLA for the pilot; target is 99.5% uptime, and any missed session is reported to Vidyut the same day."; status: open → resolved). Reason: Answered by Aarav
- `00:03:26` Confirmed "Single sign-on requested by Vidyut IT".
- `00:07:33` Updated "Kakashi joins Discord calls and produces notes" (status: proposed → accepted; topic: — → top-session-notes-solution). Reason: Meera accepted the approach and the pilot proceeds with it
- `00:05:21` Updated "Pricing: about 1200 rupees per seat per month" (status: proposed → tentative). Reason: Estimate within Vidyut's range; final number comes in the proposal
- `00:04:43` Updated "Pilot runs six weeks from 5 January" (topic: — → top-pilot-timeline). Reason: Belongs to the timeline topic
