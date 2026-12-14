# Kakashi pilot for Vidyut Learning: requirements

Discovery call to understand what Vidyut Learning needs from a Kakashi pilot for auto-generated notes of Discord teacher-training sessions, ahead of a proposal.

> **Status at 00:07:11:** 6 decisions · 0 open questions · 5 action items

## Summary

Kakashi is being piloted for Vidyut Learning to join Discord teacher-training calls, transcribe Hindi, English and mixed speech, and write notes with owned action items after each session. It runs in the Mumbai region on Google Workspace single sign-on from 5 January for six weeks with 40 seats; audio is deleted after 7 days and Tamil is excluded. Open: the IT review on the 15th and a written SLA for the full contract.

## Requirements and constraints

**Goals**

- Kakashi joins the Discord call, transcribes each speaker, and after the call writes notes, decisions and action items with owners. _(00:01:22)_
- Sessions are mostly mixed Hindi and English, with some Tamil from trainers from Chennai. _(00:01:40)_
- All data must be hosted in India, a hard requirement from Vidyut Learning's board. _(00:02:46)_
- Vidyut Learning IT requires single sign-on; Google Workspace is the main identity provider, with some regional centers on Microsoft. _(00:03:26)_
- Vidyut Learning must supply trainers' names with Discord user IDs so notes carry the right names. _(00:05:46)_

**Context**

- Vidyut Learning has around 40 trainers who run teacher training sessions on Discord. _(00:00:46)_
- There are roughly 15-20 sessions every day, each about 1 hour and sometimes 2 hours. _(00:00:46)_
- Trainers are busy teaching and no notes are taken, so coordinators must ask trainers afterwards what was covered and who owns which follow-up. _(00:01:10)_
- Vidyut Learning's IT review is on the 15th and will ask about data location, audio retention and transcript access. _(00:03:06)_

## Architecture

```mermaid
flowchart LR
  n_cmp_trainers(["Vidyut trainers"])
  n_cmp_discord(["Discord"])
  n_cmp_kakashi["Kakashi notes bot"]
  n_cmp_idp(["Identity provider (Google Workspace, Microsoft)"])
  n_cmp_trainers -->|"hold session"| n_cmp_discord
  n_cmp_discord -->|"stream call audio"| n_cmp_kakashi
  n_cmp_kakashi -->|"authenticate via SSO"| n_cmp_idp
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
  classDef existing stroke:#5b7083,color:#2f3f4e,fill:#eef2f6;
  class n_cmp_trainers existing;
```

- **Vidyut trainers** (exists today): About 40 trainers who run teacher-training sessions on Discord.
- **Discord**: Voice platform hosting the teacher-training session calls.
- **Kakashi notes bot**: Joins Discord calls, transcribes Hindi and English speakers, and writes notes with action items.
- **Identity provider (Google Workspace, Microsoft)**: Single sign-on identity provider for Vidyut staff; Google Workspace for the pilot.

## Decisions

### Language support · decided

**Tamil out of scope for pilot.** The pilot covers Hindi, English and mixed Hindi-English only; Tamil is excluded. Why: Most Tamil trainers speak English in sessions. _(00:02:05)_

### Audio retention · decided

**Audio retention: 7 days.** Audio is deleted after 7 days; only notes and transcripts are kept. _(00:02:30)_

### Hosting region · decided

**Host pilot in Mumbai region.** The pilot is hosted in the Mumbai region to meet the India data residency requirement. _(00:02:57)_

### Single sign-on · decided

**SSO: Google Workspace for the pilot.** Google Workspace single sign-on will be ready in time for the pilot; Microsoft sign-on comes after the pilot. Why: Google SSO is already about half done. _(00:04:13)_

- Action: **Meera**: Connect Sneha with Arjun Mehta, Vidyut Learning's IT lead, by email today. (due today)
- Action: **Sneha**: Set up a call with Arjun Mehta this week, maybe Thursday, on the SSO and security setup. (due this week, maybe Thursday)

### Pilot timeline · decided

**Pilot: 5 January start, six weeks, 40 seats.** The pilot starts on 5 January and runs for six weeks with 40 seats. _(00:04:43)_

- Note: Kakashi version 2 is released on the 22nd of December, so the pilot runs on the new version. _(00:04:50)_

### Pricing · context

_What does the pilot cost?_

- Note: Rough estimate of about 1200 rupees per seat per month, not an offer; the proposal will state the final number. Meera said it is within their range. _(00:05:05)_
- Action: **Aarav**: Send Vidyut Learning the pilot proposal including final pricing. (due Wednesday, the 9th)

### Uptime and SLA · decided

**Pilot uptime: 99.5% target, no formal SLA.** No formal SLA for the pilot; target is 99.5% uptime, and any missed session is reported to the customer the same day. A written SLA is needed for the full contract. Why: Acceptable to Vidyut Learning for a pilot. _(00:06:46)_

- Proposed: **Written SLA to be provided in the full contract**: Kakashi will put an SLA in writing for the full contract. _(00:07:11)_
- Note: The full contract needs an SLA in writing because sessions are fixed and notes are lost if the bot fails to join. _(00:07:00)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Sneha | Send Vidyut Learning the security checklist (including Mumbai hosting) before their IT review on the 15th. | Friday, the 11th of December | 00:03:15 |
| Aarav | Send Vidyut Learning the pilot proposal including final pricing. | Wednesday, the 9th | 00:05:31 |
| Meera | Send the list of 40 trainers with their Discord user IDs so Kakashi can put the right names on notes. | Monday, the 14th | 00:06:01 |
| Meera | Connect Sneha with Arjun Mehta, Vidyut Learning's IT lead, by email today. | today | 00:06:19 |
| Sneha | Set up a call with Arjun Mehta this week, maybe Thursday, on the SSO and security setup. | this week, maybe Thursday | 00:06:27 |

## Changelog

- `00:01:52` Updated "Does Kakashi handle Tamil?" (detail: "Meera asked whether Kakashi can handle Tamil speech; not yet answered." → "Tamil is not supported; Kakashi supports Hindi, English and mixed Hindi-English. Tamil cannot be committed for the pilot."; status: open → resolved). Reason: Answered by Aarav
