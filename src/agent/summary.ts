/**
 * The notes of a meeting, written after it ends: one model call from the transcript (and the
 * live doc, for a meeting that had one). Plain English whatever language the call was in.
 *
 * The model returns a draft; code then checks it against the transcript (groundSummary):
 *  - every decision and action item cites a transcript line by timestamp and quote, and the quote
 *    is looked up with the same matcher the live scribe's operations go through (core/grounding);
 *    an item whose quote is not found stays in the notes, marked as unverified (evidence: null);
 *  - an action item's owner must be a speaker or a name said in the call;
 *  - a due date must have been said, and is resolved to a calendar date when the words name one day;
 *  - a decision's reason cites its own line, and is dropped (the decision stays) when that quote is
 *    not found;
 *  - a decision whose text or quote says it holds "for now", "not yet" or is to be revisited is
 *    tentative, whatever status the model gave it.
 *
 * Whether someone took a task on or turned it down is the model's judgment: it reads the whole
 * call, in whatever language it was held. Code does not second-guess it with word lists; it checks
 * the facts behind it, which hold in any language: the quote is in the transcript, and who spoke
 * the line it is in (each speaker is a separate Discord user). When the facts do not back the
 * judgment, the item falls to the safe side, a task that is not confirmed:
 *  - an owner is confirmed (committed) when the cited line, the one the model is told to pick
 *    where the owner takes the task on, is found and is the owner's own;
 *  - a declined task is shown as declined when the quote is found in a line of the person who
 *    declined, and the model did not also make them the owner of a task on the same words;
 *    otherwise it is an action item of theirs, not confirmed. An action item is never removed.
 *
 * The stored summary (summary.json) is version 2. The fields of version 1 keep their names and
 * types, because readers parse them by name: tldr, topics, decisions (strings), actionItems
 * ({task, owner, due}), openQuestions, nextSteps. Everything new is in new fields.
 */
import { resolve } from "node:path";
import { generateText, Output } from "ai";
import { z } from "zod";
import { ground, normalize } from "../core/grounding.js";
import { coverageNote, kindLabel, UNCONFIRMED, UNVERIFIED } from "../core/notesLabels.js";
import { toMarkdown } from "../core/render.js";
import type { DocState, Utterance } from "../core/types.js";
import { isTimeZone, localDate, resolveDue, weekdayOf } from "./dates.js";
import { addUsage, emptyUsage, languageModel, parseModel, providerOptions, type Effort, type Usage } from "./llm.js";
import { loadVocabulary, vocabularyPrompt } from "./vocab.js";

export const MEETING_KINDS = ["design", "standup", "customer", "planning", "general"] as const;
export type MeetingKind = (typeof MEETING_KINDS)[number];

const Evidence = z.object({
  ts: z.string().describe("The timestamp (hh:mm:ss) of the one transcript line that supports this."),
  quote: z.string().describe("3 to 15 consecutive words copied exactly from that line, in the transcript's own language and script. Never translated, corrected or tidied."),
});

/** What the model writes. Lists come before the TL;DR so that it is written from them. */
export const SummarySchema = z.object({
  kind: z.enum(MEETING_KINDS).describe("What kind of call this was."),
  topics: z
    .array(
      z.object({
        heading: z.string().describe("A short topic heading, 1 to 5 words. In a standup: the person's name."),
        points: z.array(z.string()).describe("Key points under this topic, one short sentence each."),
      }),
    )
    .describe("Key points grouped under short headings, in the order they came up."),
  decisions: z
    .array(
      z.object({
        text: z.string().describe("The decision as it stood at the end of the call, one sentence."),
        reason: z
          .object({ text: z.string(), evidence: Evidence })
          .nullable()
          .describe("Why, as given in the call, with the line where the reason was said; null if nobody gave a reason."),
        status: z.enum(["firm", "tentative"]).describe("tentative: agreed for now, pending something, or to revisit."),
        rejected: z.array(z.string()).describe("Options that were considered and turned down or replaced, each with its reason in a few words."),
        evidence: Evidence,
      }),
    )
    .describe("What was decided. Empty if nothing was decided."),
  actionItems: z
    .array(
      z.object({
        task: z.string(),
        owner: z.string().nullable().describe("Who is to do it, exactly as named in the transcript; null if nobody was named."),
        due: z.string().nullable().describe('The day or date as said, in English ("Friday", "tomorrow", "12 December"); null if none was said. Not a computed date.'),
        dueSaid: z.string().nullable().describe("The words for the due date copied from the transcript in its own language and script; null if none was said."),
        evidence: Evidence,
      }),
    )
    .describe("What people are to do after the call, including agreed tasks that nobody took."),
  declined: z
    .array(
      z.object({
        task: z.string(),
        by: z.string().describe("Who turned it down, exactly as named in the transcript."),
        evidence: Evidence,
      }),
    )
    .default([])
    .describe("Tasks someone was asked or offered to take and turned down: one entry per person who declined, whether or not someone else took the task later."),
  openQuestions: z.array(z.string()).describe("Questions left open."),
  tldr: z.string().describe("What the call was about and what came out of it."),
});
export type SummaryDraft = z.infer<typeof SummarySchema>;

/** A transcript line that supports an item, found in the transcript by code. */
export interface SummaryEvidence {
  /** hh:mm:ss of the line (the line the quote was found in, which can differ from the one the model cited). */
  ts: string;
  speaker: string;
  quote: string;
}

export interface DecisionDetail {
  text: string;
  /** null when nobody gave a reason, or when the quote for the reason was not found in the transcript. */
  reason: string | null;
  /** The line the reason was said in. Absent in notes written before reasons were checked. */
  reasonEvidence?: SummaryEvidence | null;
  status: "firm" | "tentative";
  rejected: string[];
  /** null: the cited quote was not found in the transcript. */
  evidence: SummaryEvidence | null;
}

export interface ActionItem {
  task: string;
  owner: string | null;
  /** The due date as said ("Friday"). */
  due: string | null;
  /** The due date as a calendar date (YYYY-MM-DD) when the words name one day; else null. */
  dueDate: string | null;
  /** True when the owner took the task on in their own words (see ownerTookItOn). False: someone else gave it to them and they never said yes, or nobody owns it. */
  committed: boolean;
  /** null: the cited quote was not found in the transcript. */
  evidence: SummaryEvidence | null;
  /** The owner's Discord user id, set by the meeting service when the owner is a speaker it knows. */
  ownerId?: string | null;
}

/** A task someone was asked or offered to take and turned down. Not an action item of theirs. */
export interface DeclinedTask {
  task: string;
  by: string;
  /** null: the cited quote was not found in the transcript. */
  evidence: SummaryEvidence | null;
}

/** How much of the call the transcript covers. */
export interface SummaryCoverage {
  lines: number;
  /** Stretches of speech that could not be transcribed. */
  failedUtterances: number;
  /** final: the final transcription pass. live: the lines transcribed during the call. */
  transcript: "final" | "live";
}

export interface MeetingSummary {
  version: 2;
  kind: MeetingKind;
  tldr: string;
  topics: { heading: string; points: string[] }[];
  /** The decisions as sentences (version 1's field). decisionDetails has the same decisions in the same order. */
  decisions: string[];
  decisionDetails: DecisionDetail[];
  actionItems: ActionItem[];
  /** Tasks people turned down. Someone else may own the same task in actionItems. */
  declined: DeclinedTask[];
  openQuestions: string[];
  /** Always empty in version 2: an agreed follow-up nobody took is an action item without an owner. Kept for readers of version 1. */
  nextSteps: string[];
  /** The day of the call (YYYY-MM-DD) that due dates were resolved from; null if unknown. */
  date: string | null;
  attendees: string[];
  durationSec: number | null;
  coverage: SummaryCoverage;
}

export const SUMMARY_PROMPT = `You write the notes of a team call for people who were not in it, and for a bot that turns the action items into tasks. You get the call's transcript from speech recognition (in Hindi, English or both mixed; names of people and products may be misheard). For some calls you also get the notes a live note-taker made during the call.

Write in plain, clear English, even when the call was in Hindi or mixed: translate what was said. Be concrete: name the systems, products, numbers and people. The transcript is the authority. Live notes, when given, help with structure and spelling, but they can be wrong: where they disagree with the transcript, follow the transcript.

## Kind of call
Decide what kind of call it was and shape the key points for it:
- design: a technical or product discussion that weighs options. Key points follow the subjects discussed.
- standup: people report in turn. One topic per person with the person's name as the heading. Start each point with "Done:", "Next:" or "Blocked:". A blocker that needs someone else is also an action item or an open question.
- customer: a call with a customer, partner or vendor. Use the topics "What they asked for" and "What we committed to", then others as needed (their situation, objections, commercial terms). A commitment by either side is an action item with its owner. Say when a figure was an estimate and not an offer.
- planning: priorities, scope, dates and who does what.
- general: anything else.

## Decisions
- A decision is a choice the people in the call made or agreed to. How something works today is a key point, not a decision. An idea nobody picked up is not a decision. An example or a joke is not a proposal.
- text: the decision as it stood at the end of the call. When it changed during the call, give only the final version.
- reason: why, as given in the call, with the evidence for the reason itself (the line where someone said why). null if nobody gave a reason. Code keeps a reason only when its quote is found in the transcript.
- status: "tentative" when it was agreed for now, not yet, pending something, or to revisit ("keep reads on the primary for now", "do not add it yet"). Otherwise "firm".
- rejected: the options that were considered and turned down, or decided and later replaced, each with its reason in a few words. Empty if there were none.

## Action items
- A task for after the call. Include a task that was agreed but that nobody took, with owner null.
- owner: the person's name exactly as it appears in the transcript. Only who the transcript says: never guess. When someone declined a task, they are not its owner.
- When one person suggests that someone else do a task ("you could ask them...", "maybe you should..."), the owner is the person addressed, never the person who suggested it. If it is unclear who was addressed, owner null.
- due: the day or date as it was said, in English ("Friday", "tomorrow", "12 December", "end of next week"). null if none was said. Do not turn it into a calendar date; code does that.
- dueSaid: the same words copied from the transcript in its own language and script. null if none.
- One entry per task.
- declined: each time someone was asked or offered to take a task and said no: the task, who declined, and the line where they said it. List it also when someone else took the task afterwards. A declined task that nobody took is not an action item.

## Evidence, for every decision, reason, action item and declined task
- ts: the timestamp of the one transcript line that best supports it. For an action item, prefer the line where the owner takes it on ("I'll do it"). If they never did, the line where it was given to them. For a declined task, the line where the person said no.
- quote: 3 to 15 consecutive words copied exactly from that line, in the transcript's own language and script, mishearings included. Do not translate, correct or shorten the words. Code looks the quote up in the transcript, and an item whose quote is not found is shown as unverified.

## Open questions
What was asked and not answered, or explicitly left undecided. Not a question that was answered in the call.

## Key points
- Short headings (1 to 5 words), in the order they came up. 1 to 6 points each, one sentence per point.
- They carry the context around the decisions and action items. Do not repeat those word for word.
- Say what became of a proposal: accepted (and for what, such as "for the pilot"), turned down, replaced, or left open. Once a change was accepted, do not call it a proposal.
- The message says how long the call was and how many topics fit it.

## TL;DR
What the call was about and what came out of it, in the number of sentences the message gives.

## Rules
- Ground everything in the transcript. Add nothing that was not said or clearly implied.
- Leave small talk out.
- Leave a list empty when the call had none of it. Never write filler such as "No decisions were made".
- No preamble, no narration ("The speaker said..."), no praise.`;

export interface SummaryConfig {
  model: string;
  effort: Effort;
  /** Team vocabulary block (canonical spellings); "" for none. */
  vocabulary?: string;
  /** IANA time zone the day of the call is taken in (TEAM_TIMEZONE); default UTC. */
  timeZone?: string;
}

export interface SummaryInput {
  title: string;
  transcript: Pick<Utterance, "t" | "ts" | "speaker" | "text">[];
  /** The live doc, for a meeting that had one; null otherwise. */
  state: DocState | null;
  signal?: AbortSignal;
  /** When the call started (ISO). The day of the call is taken from it in the configured time zone. */
  startedAt?: string;
  /** The day of the call (YYYY-MM-DD), when it is known directly. Wins over startedAt. */
  date?: string;
  /** Default: the time of the last line. */
  durationSec?: number;
  /** Default: the speakers, in the order they first spoke. */
  attendees?: string[];
  /** Default: every line counted, nothing failed, live transcript. */
  coverage?: SummaryCoverage;
}

export interface SummaryResult {
  summary: MeetingSummary;
  markdown: string;
  usage: Usage;
  model: string;
  /** What the model answered before code checked it: the notes call, and the follow-up call for left-out speakers (null when it was not made or failed). */
  raw?: { draft: SummaryDraft; speakers: SpeakerPoints | null };
}

/** What code knows about the call besides the transcript. */
export interface SummaryContext {
  date: string | null;
  attendees: string[];
  durationSec: number | null;
  coverage: SummaryCoverage;
}

export function summaryContext(input: SummaryInput, timeZone = "UTC"): SummaryContext {
  const speakers: string[] = [];
  for (const u of input.transcript) if (!speakers.includes(u.speaker)) speakers.push(u.speaker);
  const last = input.transcript.at(-1);
  return {
    date: input.date ?? (input.startedAt ? localDate(input.startedAt, timeZone) : null),
    attendees: input.attendees ?? speakers,
    durationSec: input.durationSec ?? (last ? Math.round(last.t) : null),
    coverage: input.coverage ?? { lines: input.transcript.length, failedUtterances: 0, transcript: "live" },
  };
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();

/** "Tamsin" for the speaker "Tamsin Hale", and the other way round (both normalized). */
const sameName = (a: string, b: string) => a === b || a.split(" ").includes(b) || b.split(" ").includes(a);

const flat = (text: string) => text.replace(/[’‘]/g, "'");

/**
 * Words that make a decision itself provisional: "keep reads on primary for now", "do not add it yet".
 * Not "temporary" or "pending", which more often describe a thing ("the temporary bundle-diff service", "pending jobs").
 */
const HEDGE = /\b(for now|for the time being|not yet|revisit|tentative(ly)?|provisionally|temporarily|until further notice|abhi ke liye|filhaal)\b|\b(not|n't|no)\b[^.;!?]{0,60}\byet\b|फ़िलहाल|फिलहाल|अभी के लिए|अभी नहीं/i;
const hedged = (text: string | null | undefined) => !!text && HEDGE.test(flat(text));

/** Whether two quotes found in the same line take in some of the same words; when either cannot be placed exactly, assume they do. */
function sameWords(a: string, b: string, line: string): boolean {
  const text = normalize(line);
  const span = (q: string): [number, number] | null => {
    const n = normalize(q);
    const i = n ? text.indexOf(n) : -1;
    return i < 0 ? null : [i, i + n.length];
  };
  const x = span(a);
  const y = span(b);
  return !x || !y || (x[0] < y[1] && y[0] < x[1]);
}

/**
 * The draft checked against the transcript: evidence looked up, owners and due dates that the
 * transcript does not support cleared, due dates resolved, empty entries dropped.
 */
export function groundSummary(draft: SummaryDraft, transcript: SummaryInput["transcript"], ctx: SummaryContext = summaryContext({ title: "", transcript, state: null })): MeetingSummary {
  const lines: Utterance[] = transcript.map((u, idx) => ({ ...u, idx }));
  const said = ` ${norm(lines.map((u) => u.text).join(" "))} `;
  const speakers = new Set(lines.map((u) => norm(u.speaker)));
  const isSpeaker = (owner: string) => [...speakers].some((sp) => sameName(sp, owner));
  const wasSaid = (phrase: string | null | undefined) => {
    const p = norm(phrase ?? "");
    return !!p && said.includes(` ${p} `);
  };
  const clean = (xs: string[]) => xs.map((x) => x.trim()).filter(Boolean);
  const evidenceFor = (e: { ts: string; quote: string }): { evidence: SummaryEvidence | null; line: Utterance | null } => {
    const quote = e.quote.trim().replace(/^["“”']+|["“”']+$/g, "");
    const g = ground(e.ts.trim().replace(/^\[|\]$/g, ""), quote, lines);
    return g.ok && g.utterance ? { evidence: { ts: g.utterance.ts, speaker: g.utterance.speaker, quote }, line: g.utterance } : { evidence: null, line: null };
  };

  const decisionDetails: DecisionDetail[] = draft.decisions
    .filter((d) => d.text.trim())
    .map((d) => {
      const evidence = evidenceFor(d.evidence).evidence;
      // The model sometimes calls a "for now" decision firm; the words it wrote or quoted say otherwise.
      const status = d.status === "tentative" || hedged(d.text) || hedged(evidence?.quote) ? "tentative" : "firm";
      // A reason stays only when its quote is found: one run gave a reason nobody said. The decision stays either way.
      const why = d.reason?.text.trim() ? evidenceFor(d.reason.evidence).evidence : null;
      return { text: d.text.trim(), reason: why ? d.reason!.text.trim() : null, reasonEvidence: why, status, rejected: clean(d.rejected), evidence };
    });

  // Whether a line is the person's own: decided by its speaker, never by its words.
  const saidBy = (line: Utterance | null, person: string | null) => !!line && !!person && sameName(norm(line.speaker), norm(person));

  const items = draft.actionItems
    .filter((a) => a.task.trim())
    .map((a) => {
      const { evidence, line } = evidenceFor(a.evidence);
      const name = norm(a.owner ?? "");
      // A name in Latin script cannot be looked up in a line written in another script: there the verified line stands in for it.
      const unreadable = !!line && !/[a-z]/i.test(line.text);
      const owner = name && (isSpeaker(name) || wasSaid(name) || unreadable) ? a.owner!.trim() : null;
      const due = a.due?.trim() && (wasSaid(a.dueSaid) || wasSaid(a.due)) ? a.due.trim() : null;
      const item: ActionItem = { task: a.task.trim(), owner, due, dueDate: due && ctx.date ? resolveDue(due, ctx.date) : null, committed: saidBy(line, owner), evidence };
      return { item, line };
    });

  const declined: DeclinedTask[] = [];
  for (const d of draft.declined) {
    const task = d.task.trim();
    if (!task) continue;
    const { evidence, line } = evidenceFor(d.evidence);
    const name = norm(d.by ?? "");
    const by = name && (isSpeaker(name) || wasSaid(name)) ? d.by.trim() : null;
    if (!line || !evidence || !saidBy(line, by)) {
      // Not said by them, or not found: not shown as a refusal. A task of theirs, not confirmed.
      items.push({ item: { task, owner: by, due: null, dueDate: null, committed: false, evidence }, line });
      continue;
    }
    // The model also made them the owner of a task on the same words. It cannot be both: the task stays, not confirmed.
    const both = items.filter((x) => x.line === line && x.item.evidence && saidBy(line, x.item.owner) && sameWords(x.item.evidence.quote, evidence.quote, line.text));
    for (const x of both) x.item.committed = false;
    if (!both.length && !declined.some((x) => sameName(norm(x.by), norm(by!)) && norm(x.task) === norm(task))) declined.push({ task, by: by!, evidence });
  }
  const actionItems = items.map((x) => x.item);

  return {
    version: 2,
    kind: draft.kind,
    tldr: draft.tldr.trim(),
    topics: draft.topics.map((t) => ({ heading: t.heading.trim(), points: clean(t.points) })).filter((t) => t.heading && t.points.length),
    decisions: decisionDetails.map((d) => d.text),
    decisionDetails,
    actionItems,
    declined,
    openQuestions: clean(draft.openQuestions),
    nextSteps: [],
    date: ctx.date,
    attendees: ctx.attendees,
    durationSec: ctx.durationSec,
    coverage: ctx.coverage,
  };
}

/** A speaker of a standup who has no topic of their own, with their share of the words said. */
export interface MissingSpeaker {
  name: string;
  share: number;
}

/**
 * Speakers of a standup who said a real share of the call and have no topic of their own. The
 * prompt asks a standup for one topic per person headed by the name, so a missing heading is a
 * fact code can see. Other kinds of call are written by subject, and their notes rightly name
 * nobody (in the stored eval notes, a design call's main speaker with half the words is never
 * named), so they are not checked. A real share is at least half of an equal share, 1 / (2 x
 * speakers): in the test standup the quietest of four speakers has 17% of the words, and someone
 * who only says hello stays far under 12.5%.
 */
export function missingSpeakers(s: Pick<MeetingSummary, "kind" | "topics">, transcript: SummaryInput["transcript"]): MissingSpeaker[] {
  if (s.kind !== "standup") return [];
  const words = new Map<string, number>();
  let total = 0;
  for (const u of transcript) {
    const n = u.text.split(/\s+/).filter(Boolean).length;
    words.set(u.speaker, (words.get(u.speaker) ?? 0) + n);
    total += n;
  }
  const headings = s.topics.map((t) => norm(t.heading));
  return [...words]
    .filter(([name, n]) => total > 0 && n / total >= 1 / (2 * words.size) && !headings.some((h) => sameName(h, norm(name))))
    .map(([name, n]) => ({ name, share: n / total }));
}

/** What the follow-up call returns for the speakers the notes left out. */
export const SpeakerPointsSchema = z.object({
  people: z.array(
    z.object({
      name: z.string(),
      points: z.array(z.object({ text: z.string().describe('One sentence, starting with "Done:", "Next:" or "Blocked:".'), evidence: Evidence })),
    }),
  ),
});
export type SpeakerPoints = z.infer<typeof SpeakerPointsSchema>;

export const SPEAKER_PROMPT = `The notes of a standup left out some people. You get only their lines from the call's transcript. For each person, write their own update in plain English, at most 6 points, one sentence each, starting with "Done:", "Next:" or "Blocked:" and then the update itself, with no name or pronoun for the person. Ground every point in one of that person's lines: ts is its timestamp, quote is 3 to 15 consecutive words copied exactly from it. Leave out small talk and running the call. Give a person no points when they gave no update of their own.`;

/** The user message of the follow-up call: the left-out speakers' own lines, nothing else. */
export function speakerRequest(missing: MissingSpeaker[], transcript: SummaryInput["transcript"]): string {
  return missing.map((m) => [`<person name="${m.name}">`, ...transcript.filter((u) => u.speaker === m.name).map((u) => `[${u.ts}] ${u.text}`), "</person>"].join("\n")).join("\n\n");
}

/**
 * The notes with a topic for each left-out speaker: the follow-up call's points whose quote is
 * found in that speaker's own lines, or, when none are (the call failed or returned nothing),
 * a line saying the person spoke and the notes have nothing from them.
 */
export function withSpeakers(s: MeetingSummary, transcript: SummaryInput["transcript"], missing: MissingSpeaker[], answer: SpeakerPoints | null): MeetingSummary {
  const topics = [...s.topics];
  for (const m of missing) {
    const theirs: Utterance[] = transcript.flatMap((u, idx) => (u.speaker === m.name ? [{ ...u, idx }] : []));
    const got = answer?.people.find((p) => sameName(norm(p.name), norm(m.name)));
    const points = (got?.points ?? [])
      .filter((p) => p.text.trim() && ground(p.evidence.ts.trim().replace(/^\[|\]$/g, ""), p.evidence.quote.trim().replace(/^["“”']+|["“”']+$/g, ""), theirs).ok)
      .map((p) => p.text.trim());
    topics.push({ heading: m.name, points: points.length ? points : [`${m.name} spoke for ${Math.round(m.share * 100)}% of the words, and these notes have nothing from them. See the transcript.`] });
  }
  return { ...s, topics };
}

/** Items whose cited quote was not found in the transcript. */
export function unverifiedCount(s: Pick<MeetingSummary, "decisionDetails" | "actionItems">): number {
  return s.decisionDetails.filter((d) => !d.evidence).length + s.actionItems.filter((a) => !a.evidence).length;
}

/** The notes as markdown. Order: what a reader acts on first (action items, what was declined, decisions), then the open questions, then the key points. */
export function summaryMarkdown(title: string, s: MeetingSummary): string {
  const meta = [kindLabel(s.kind), s.date, s.durationSec ? `${Math.max(1, Math.round(s.durationSec / 60))} min` : null, s.attendees.length ? s.attendees.join(", ") : null].filter(Boolean).join(" · ");
  const out: string[] = [`# ${title}`, "", meta, "", "## TL;DR", "", s.tldr, ""];
  const cite = (e: SummaryEvidence | null) => (e ? ` \`${e.ts}\`` : ` (${UNVERIFIED})`);
  if (s.actionItems.length) {
    out.push("## Action items", "");
    for (const a of s.actionItems) {
      const who = a.owner ? `**${a.owner}**${a.committed ? "" : ` (${UNCONFIRMED})`}: ` : "";
      const due = a.due ? ` (due ${a.due}${a.dueDate ? `, ${a.dueDate}` : ""})` : "";
      out.push(`- [ ] ${who}${a.task}${due}${cite(a.evidence)}`);
    }
    out.push("");
  }
  if (s.declined.length) {
    out.push("## Declined", "");
    for (const d of s.declined) out.push(`- **${d.by}** declined: ${d.task}${cite(d.evidence)}`);
    out.push("");
  }
  if (s.decisionDetails.length) {
    out.push("## Decisions", "");
    for (const d of s.decisionDetails) {
      out.push(`- ${d.text}${d.status === "tentative" ? " (tentative)" : ""}${cite(d.evidence)}`);
      if (d.reason) out.push(`  - Why: ${d.reason}${d.reasonEvidence ? ` \`${d.reasonEvidence.ts}\`` : ""}`);
      for (const r of d.rejected) out.push(`  - Not chosen: ${r}`);
    }
    out.push("");
  }
  if (s.openQuestions.length) out.push("## Open questions", "", ...s.openQuestions.map((q) => `- ${q}`), "");
  if (s.topics.length) {
    out.push("## Key points", "");
    for (const t of s.topics) out.push(`### ${t.heading}`, "", ...t.points.map((p) => `- ${p}`), "");
  }
  const note = coverageNote(s.coverage);
  if (note) out.push(`_${note}_`, "");
  return out.join("\n");
}

/** The notes as the summary model sees them: the rendered doc without the diagram source and the changelog. */
function notesFor(state: DocState): string {
  return toMarkdown(state)
    .replace(/```mermaid[\s\S]*?```\n*/g, "")
    .trim();
}

/** How much to write for a call of this length. */
export function sizeFor(durationSec: number | null): { topics: number; tldr: string } {
  const min = (durationSec ?? 0) / 60;
  if (min < 10) return { topics: 3, tldr: "1 to 2" };
  if (min < 30) return { topics: 5, tldr: "2 to 3" };
  if (min < 60) return { topics: 7, tldr: "2 to 3" };
  if (min < 90) return { topics: 9, tldr: "3 to 4" };
  return { topics: 12, tldr: "3 to 5" };
}

/** The system prompt and the user message of the summary call. */
export function summaryRequest(config: SummaryConfig, input: SummaryInput): { system: string; prompt: string } {
  const ctx = summaryContext(input, config.timeZone);
  const size = sizeFor(ctx.durationSec);
  const transcript = input.transcript.map((u) => `[${u.ts}] ${u.speaker}: ${u.text}`).join("\n");
  const about = [
    ctx.date ? `The call was on ${weekdayOf(ctx.date)} ${ctx.date}.` : null,
    ctx.durationSec ? `It ran about ${Math.max(1, Math.round(ctx.durationSec / 60))} minutes, ${input.transcript.length} transcript lines.` : `${input.transcript.length} transcript lines.`,
    ctx.attendees.length ? `Speakers: ${ctx.attendees.join(", ")}.` : null,
    `Write at most ${size.topics} topics (a standup has one per person, however many) and a TL;DR of ${size.tldr} sentences.`,
  ];
  const notes = input.state ? ["<live_notes>", notesFor(input.state), "</live_notes>", ""] : [];
  return {
    system: config.vocabulary ? `${SUMMARY_PROMPT}\n\n${config.vocabulary}` : SUMMARY_PROMPT,
    prompt: [`<title>${input.title}</title>`, "", "<call>", about.filter(Boolean).join(" "), "</call>", "", ...notes, "<transcript>", transcript, "</transcript>"].join("\n"),
  };
}

export class Summarizer {
  constructor(public config: SummaryConfig) {}

  async run(input: SummaryInput): Promise<SummaryResult> {
    const ref = parseModel(this.config.model);
    const usage = emptyUsage();
    const req = summaryRequest(this.config, input);
    const res = await generateText({
      model: languageModel(ref),
      instructions: { role: "system", content: req.system },
      prompt: req.prompt,
      output: Output.object({ schema: SummarySchema }),
      // One call per meeting: nothing would read a cache entry of it.
      providerOptions: providerOptions(ref, this.config.effort, { cache: false }),
      maxOutputTokens: 16000,
      abortSignal: input.signal,
    });
    addUsage(usage, res.usage, ref);
    let summary = groundSummary(res.output, input.transcript, summaryContext(input, this.config.timeZone));
    // At most one more call, and only when a standup left someone out.
    const missing = missingSpeakers(summary, input.transcript);
    let speakers: SpeakerPoints | null = null;
    if (missing.length) {
      try {
        const more = await generateText({
          model: languageModel(ref),
          instructions: { role: "system", content: SPEAKER_PROMPT },
          prompt: speakerRequest(missing, input.transcript),
          output: Output.object({ schema: SpeakerPointsSchema }),
          providerOptions: providerOptions(ref, this.config.effort, { cache: false }),
          maxOutputTokens: 4000,
          abortSignal: input.signal,
        });
        addUsage(usage, more.usage, ref);
        speakers = more.output;
      } catch (e) {
        // The notes stand without it: withSpeakers writes the visible line instead.
        if (input.signal?.aborted) throw e;
      }
      summary = withSpeakers(summary, input.transcript, missing, speakers);
    }
    return { summary, markdown: summaryMarkdown(input.title, summary), usage, model: ref.spec, raw: { draft: res.output, speakers } };
  }
}

export type Summarize = (input: SummaryInput) => Promise<SummaryResult>;

export interface SummaryRetry {
  /** Tries of the main model before the fallback. */
  attempts: number;
  /** Wait before try 2, try 3, ... (the last value repeats). */
  backoffMs: number[];
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export const DEFAULT_SUMMARY_RETRY: SummaryRetry = { attempts: 3, backoffMs: [3000, 15_000] };

/**
 * The notes call must not be lost to a bad minute at the provider: the main model is tried
 * `attempts` times with a wait in between (on top of the SDK's own retries of a single request),
 * then the fallback model once. Throws the last error only when all of that failed.
 */
export function summarizeWithRetry(main: Summarize, fallback: Summarize | null, retry: SummaryRetry = DEFAULT_SUMMARY_RETRY): Summarize {
  const sleep = retry.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async (input) => {
    let last: unknown;
    for (let i = 0; i < retry.attempts; i++) {
      if (i > 0) await sleep(retry.backoffMs[Math.min(i - 1, retry.backoffMs.length - 1)] ?? 0);
      try {
        return await main(input);
      } catch (e) {
        if (input.signal?.aborted) throw e;
        last = e;
        retry.log?.(`summary attempt ${i + 1} of ${retry.attempts} failed: ${(e as Error).message}`);
      }
    }
    if (!fallback) throw last;
    try {
      return await fallback(input);
    } catch (e) {
      retry.log?.(`summary fallback failed: ${(e as Error).message}`);
      throw new Error(`${(last as Error).message}; fallback: ${(e as Error).message}`);
    }
  };
}

/**
 * SUMMARY_FALLBACK_MODEL, or the small model of the main model's provider, which needs no extra
 * key. Null with SUMMARY_FALLBACK_MODEL=off, or when the fallback would be the main model again.
 */
export function summaryFallbackModel(main: string, env: string | undefined = process.env.SUMMARY_FALLBACK_MODEL): string | null {
  const v = env?.trim();
  if (v === "off") return null;
  const ref = parseModel(main);
  const fallback = parseModel(v || (ref.provider === "anthropic" ? "anthropic/claude-haiku-5-5" : "openai/gpt-6-luna")).spec;
  return fallback === ref.spec ? null : fallback;
}

/**
 * The notes call as the service makes it, and as the eval measures it: SUMMARY_MODEL (default
 * Sonnet 5.5), SUMMARY_EFFORT (default medium: this one call is the product), TEAM_TIMEZONE
 * (default UTC; an unknown zone falls back to UTC) and the team vocabulary (VOCAB, then
 * ASR_VOCAB_FILE or config/vocabulary.txt).
 */
export function summaryConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SummaryConfig {
  const e = env.SUMMARY_EFFORT;
  const tz = env.TEAM_TIMEZONE?.trim();
  return {
    model: env.SUMMARY_MODEL?.trim() || "anthropic/claude-sonnet-5-5",
    effort: e === "low" || e === "high" ? e : "medium",
    vocabulary: vocabularyPrompt(loadVocabulary(env, resolve("config/vocabulary.txt"))),
    timeZone: tz && isTimeZone(tz) ? tz : "UTC",
  };
}

export { coverageNote, kindLabel };
