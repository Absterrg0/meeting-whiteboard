/**
 * The notes of a meeting, written after it ends: one model call from the transcript (and the
 * live doc, for a meeting that had one). Plain English whatever language the call was in.
 *
 * The model returns a draft; code then checks it against the transcript (groundSummary):
 *  - every decision and action item cites a transcript line by timestamp and quote, and the quote
 *    is looked up with the same matcher the live scribe's operations go through (core/grounding);
 *    an item whose quote is not found stays in the notes, marked as unverified (evidence: null);
 *  - an action item's owner must be a speaker or a name said in the call, and counts as having
 *    committed when they took the task on in their own words (ownerTookItOn): the cited line is
 *    theirs, or they said an acceptance next to it or one about the same task elsewhere;
 *  - a due date must have been said, and is resolved to a calendar date when the words name one day;
 *  - a decision whose text or quote says it holds "for now", "not yet" or is to be revisited is
 *    tentative, whatever status the model gave it;
 *  - a task someone turned down is listed as declined, by whom; an "action item" whose cited line
 *    is a refusal by its owner, or by anyone when it has no owner, is moved there.
 *
 * The stored summary (summary.json) is version 2. The fields of version 1 keep their names and
 * types, because readers parse them by name: tldr, topics, decisions (strings), actionItems
 * ({task, owner, due}), openQuestions, nextSteps. Everything new is in new fields.
 */
import { generateText, Output } from "ai";
import { z } from "zod";
import { ground } from "../core/grounding.js";
import { coverageNote, kindLabel, UNCONFIRMED, UNVERIFIED } from "../core/notesLabels.js";
import { toMarkdown } from "../core/render.js";
import type { DocState, Utterance } from "../core/types.js";
import { isTimeZone, localDate, resolveDue, weekdayOf } from "./dates.js";
import { addUsage, emptyUsage, languageModel, parseModel, providerOptions, type Effort, type Usage } from "./llm.js";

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
        reason: z.string().nullable().describe("Why, as given in the call; null if no reason was given."),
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
  reason: string | null;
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
- reason: why, as given in the call. null if nobody gave a reason.
- status: "tentative" when it was agreed for now, not yet, pending something, or to revisit ("keep reads on the primary for now", "do not add it yet"). Otherwise "firm".
- rejected: the options that were considered and turned down, or decided and later replaced, each with its reason in a few words. Empty if there were none.

## Action items
- A task for after the call. Include a task that was agreed but that nobody took, with owner null.
- owner: the person's name exactly as it appears in the transcript. Only who the transcript says: never guess. When someone declined a task, they are not its owner.
- due: the day or date as it was said, in English ("Friday", "tomorrow", "12 December", "end of next week"). null if none was said. Do not turn it into a calendar date; code does that.
- dueSaid: the same words copied from the transcript in its own language and script. null if none.
- One entry per task.
- declined: each time someone was asked or offered to take a task and said no: the task, who declined, and the line where they said it. List it also when someone else took the task afterwards. A declined task that nobody took is not an action item.

## Evidence, for every decision, action item and declined task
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

/** A line where the speaker takes something on: "I'll do it", "I can do benchmark instead", "yep next Tuesday", "मैं कर दूँगी". */
const ACCEPTS = /\b(i'?ll|i will|i can|i own|i'?ve got|i take|will do|on it|mine|yes|yep|yeah|sure|okay|ok|fine|haan|theek hai|thik hai|karunga|karungi|kar dunga|kar dungi|kar lunga|kar lungi)\b|हाँ|हां|ठीक है|करूँगा|करूँगी|करूंगा|करूंगी|दूँगा|दूँगी|दूंगा|दूंगी|लूँगा|लूँगी/i;
/** A line where the speaker turns something down: "I will not take ...", "No, I cannot take another action". */
const DECLINES = /\b(i|i'm|i am|me)\b[^.;!?]{0,40}\b(not|cannot|can't|won't|unable|don't)\b|\b(main|mai|mujhse)\b[^.;!?]{0,40}\b(nahi|nahin|nahi hoga)\b|(मैं|मुझसे)[^।.;!?]{0,40}नहीं/i;
const flat = (text: string) => text.replace(/[’‘]/g, "'");
const acceptsTask = (text: string) => ACCEPTS.test(flat(text)) && !declinesTask(text);
const declinesTask = (text: string) => DECLINES.test(flat(text));

/** Words that say nothing about which task a line is about. */
const FILLER = new Set(
  "about after also before could does done from have here into just like need next okay owns should take takes task than that their them then there they this today tomorrow week what when which will with would yeah your monday tuesday wednesday thursday friday saturday sunday month".split(" "),
);
/** Content words of a text, cut to five letters so "encrypted" meets "encryption" and "bridges" meets "bridge". */
function stems(text: string, skip: Set<string>): Set<string> {
  return new Set(
    norm(text)
      .split(" ")
      .filter((w) => w.length >= 4 && !FILLER.has(w) && !skip.has(w))
      .map((w) => w.slice(0, 5)),
  );
}
/**
 * Words that make a decision itself provisional: "keep reads on primary for now", "do not add it yet".
 * Not "temporary" or "pending", which more often describe a thing ("the temporary bundle-diff service", "pending jobs").
 */
const HEDGE = /\b(for now|for the time being|not yet|revisit|tentative(ly)?|provisionally|temporarily|until further notice|abhi ke liye|filhaal)\b|\b(not|n't|no)\b[^.;!?]{0,60}\byet\b|फ़िलहाल|फिलहाल|अभी के लिए|अभी नहीं/i;
const hedged = (text: string | null | undefined) => !!text && HEDGE.test(flat(text));

const shared = (a: Set<string>, b: Set<string>) => [...a].filter((w) => b.has(w)).length;

/** How close a line has to be to the cited line to count as part of the same exchange. */
const NEAR_LINES = 3;
const NEAR_SEC = 90;

/**
 * Whether `owner` took the task on in their own words. Decided from the transcript, not from
 * which line the model happened to quote:
 *  - the cited line is the owner's, and it is not a refusal;
 *  - or the owner said an acceptance within a few lines of the cited line that is about this task
 *    (shares a word with it) or about nothing else ("yep next Tuesday", "I can do it by next Monday");
 *  - or the owner said an acceptance anywhere in the call that shares two content words with the
 *    task and the cited line ("I will check bridge disk encryption by Friday" eight minutes before
 *    "Encryption stays open ... Ivo owns follow-up by Friday").
 */
function ownerTookItOn(owner: string, task: string, cited: Utterance | null, lines: Utterance[]): boolean {
  const name = norm(owner);
  if (!name) return false;
  const isOwner = (u: Utterance) => sameName(norm(u.speaker), name);
  if (cited && isOwner(cited)) return !declinesTask(cited.text);
  const names = new Set(lines.flatMap((u) => norm(u.speaker).split(" ")));
  const about = stems(`${task} ${cited?.text ?? ""}`, names);
  return lines.some((u) => {
    if (!isOwner(u) || !acceptsTask(u.text)) return false;
    const words = stems(u.text, names);
    const near = !!cited && Math.abs(u.idx - cited.idx) <= NEAR_LINES && Math.abs(u.t - cited.t) <= NEAR_SEC;
    if (near && (shared(words, about) >= 1 || words.size === 0)) return true;
    return shared(words, about) >= 2;
  });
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
      return { text: d.text.trim(), reason: d.reason?.trim() || null, status, rejected: clean(d.rejected), evidence };
    });

  const declined: DeclinedTask[] = [];
  const addDeclined = (d: DeclinedTask) => {
    const by = norm(d.by);
    if (!declined.some((x) => sameName(norm(x.by), by) && (norm(x.task) === norm(d.task) || (!!x.evidence && x.evidence.ts === d.evidence?.ts)))) declined.push(d);
  };
  for (const d of draft.declined) {
    const by = norm(d.by ?? "");
    if (!d.task.trim() || !by || !(isSpeaker(by) || wasSaid(by))) continue;
    addDeclined({ task: d.task.trim(), by: d.by.trim(), evidence: evidenceFor(d.evidence).evidence });
  }

  const actionItems: ActionItem[] = draft.actionItems
    .filter((a) => a.task.trim())
    .flatMap((a) => {
      const { evidence, line } = evidenceFor(a.evidence);
      const name = norm(a.owner ?? "");
      // A name in Latin script cannot be looked up in a line written in another script: there the verified line stands in for it.
      const unreadable = !!line && !/[a-z]/i.test(line.text);
      const owner = name && (isSpeaker(name) || wasSaid(name) || unreadable) ? a.owner!.trim() : null;
      const due = a.due?.trim() && (wasSaid(a.dueSaid) || wasSaid(a.due)) ? a.due.trim() : null;
      // The cited line is a refusal by the owner, or by someone when nobody owns it: a declined task, not one to do.
      if (line && declinesTask(line.text) && (!owner || sameName(norm(line.speaker), norm(owner)))) {
        addDeclined({ task: a.task.trim(), by: line.speaker, evidence });
        return [];
      }
      return [{
        task: a.task.trim(),
        owner,
        due,
        dueDate: due && ctx.date ? resolveDue(due, ctx.date) : null,
        committed: !!owner && ownerTookItOn(owner, a.task, line, lines),
        evidence,
      }];
    });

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
      if (d.reason) out.push(`  - Why: ${d.reason}`);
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
    const summary = groundSummary(res.output, input.transcript, summaryContext(input, this.config.timeZone));
    return { summary, markdown: summaryMarkdown(input.title, summary), usage, model: ref.spec };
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
 * SUMMARY_MODEL (default Sonnet 5.5), SUMMARY_EFFORT (default medium: this one call is the
 * product) and TEAM_TIMEZONE (default UTC; an unknown zone falls back to UTC).
 */
export function summaryConfigFromEnv(vocabulary = ""): SummaryConfig {
  const e = process.env.SUMMARY_EFFORT;
  const tz = process.env.TEAM_TIMEZONE?.trim();
  return {
    model: process.env.SUMMARY_MODEL?.trim() || "anthropic/claude-sonnet-5-5",
    effort: e === "low" || e === "high" ? e : "medium",
    vocabulary,
    timeZone: tz && isTimeZone(tz) ? tz : "UTC",
  };
}

export { coverageNote, kindLabel };
