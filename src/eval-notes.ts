/**
 * Notes evaluation: `pnpm eval:notes [names...] [--arms transcript,state] [--state-dir out]
 *                    [--model id] [--effort low|medium|high] [--concurrency 4] [--dry-run]`
 *
 * Grades the end-of-meeting notes (src/agent/summary.ts), which `pnpm eval` never looks at.
 * A case is a transcript with checks:
 *  - expected/<name>.json: its "llm" checks, written for the live design doc, read for notes
 *    by the judge (the regex checks there are about the doc and the diagram and are skipped);
 *  - expected-notes/<name>.json: checks written for notes (a standup, a customer call, ...).
 *
 * Arms say what the notes call gets beside the transcript:
 *  - transcript: nothing (notes after the call, no live doc);
 *  - state: the live doc state a stored `pnpm eval` run left in <state-dir>/eval-<name>-<stamp>-r<n>/state.json.
 * With both arms the run answers "do the notes get worse without the live doc?".
 *
 * Every case costs two model calls per arm (the notes, the judge). --dry-run makes no call: it
 * prints each call it would make with an estimate of its tokens and cost. Writes
 * out/eval-notes-<stamp>.json with the usage per role, and the notes next to it as markdown.
 *
 * --from out/eval-notes-<stamp>.json[,more.json] grades notes a run already wrote instead of
 * writing new ones: no notes call. The stored notes go through today's checks in code again
 * (groundSummary, the markdown), the code checks are graded for free, and the judge is called only
 * for notes that came out different from what was judged before, or that were never judged.
 * After a change to the checks in code, that is the whole cost of a rerun. After a prompt change
 * the notes must be written again: run without --from. A report keeps each notes call's raw answer
 * (`raw`, before the checks in code), and --from starts from it when it is there.
 * --rejudge (with --from) calls the judge on every stored note, changed or not: the same notes
 * judged twice show how much of a difference is the judge's own noise.
 */
import "dotenv/config";
import { generateText, Output } from "ai";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { addUsage, emptyUsage, estimateCostUsd, languageModel, mergeUsage, parseModel, providerOptions, type Usage } from "./agent/llm.js";
import { groundSummary, MEETING_KINDS, missingSpeakers, Summarizer, summaryConfigFromEnv, summaryContext, summaryMarkdown, summaryRequest, unverifiedCount, withSpeakers, type MeetingSummary, type SummaryConfig, type SummaryDraft, type SummaryInput, type SummaryResult } from "./agent/summary.js";
import type { DocState, Utterance } from "./core/types.js";
import { parseTranscript } from "./ingest/transcript.js";

// ---------- cases ----------

const LlmCheck = z.object({ type: z.literal("llm"), id: z.string(), desc: z.string(), expect: z.string() });
const NotesCheck = z.discriminatedUnion("type", [
  LlmCheck,
  // A regex over the notes as markdown.
  z.object({ type: z.enum(["notes_includes", "notes_excludes"]), id: z.string(), desc: z.string(), pattern: z.string() }),
  // An action item whose task matches `task`, with this owner (null: no owner), the due date as
  // said (a regex), the date it resolves to (exact), and whether the owner took it on themselves.
  z.object({
    type: z.literal("action"),
    id: z.string(),
    desc: z.string(),
    task: z.string(),
    owner: z.string().nullable().optional(),
    due: z.string().optional(),
    dueDate: z.string().nullable().optional(),
    committed: z.boolean().optional(),
  }),
  // The kind of meeting the notes were written as.
  z.object({ type: z.literal("kind"), id: z.string(), desc: z.string(), kind: z.enum(MEETING_KINDS) }),
]);
export type NotesCheck = z.infer<typeof NotesCheck>;
type LlmCheck = z.infer<typeof LlmCheck>;

const NotesExpected = z.object({
  /** Path of the transcript; default transcripts/<name>.<ext>. */
  transcript: z.string().optional(),
  title: z.string().optional(),
  /** The day of the call (YYYY-MM-DD), for due dates. */
  date: z.string().optional(),
  checks: z.array(NotesCheck),
});

export interface NotesCase {
  name: string;
  title: string;
  date: string | null;
  transcriptFile: string;
  transcript: Utterance[];
  checks: NotesCheck[];
}

export const ARMS = ["transcript", "state"] as const;
export type Arm = (typeof ARMS)[number];

function findTranscript(root: string, name: string): string | null {
  for (const ext of [".jsonl", ".json", ".txt", ".md"]) {
    const p = join(root, "transcripts", name + ext);
    if (existsSync(p)) return p;
  }
  return null;
}

function jsonNames(dir: string): string[] {
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".json"))
        .map((f) => f.replace(/\.json$/, ""))
        .sort()
    : [];
}

/** Every case under `root` (the repo), or only `names`. */
export function loadCases(root: string, names: string[] = []): NotesCase[] {
  const doc = jsonNames(join(root, "expected"));
  const notes = jsonNames(join(root, "expected-notes"));
  const all = [...new Set([...doc, ...notes])].sort();
  for (const n of names) if (!all.includes(n)) throw new Error(`no expected/${n}.json or expected-notes/${n}.json (available: ${all.join(", ")})`);
  return (names.length ? names : all).map((name) => {
    const checks: NotesCheck[] = [];
    let meta: z.infer<typeof NotesExpected> | null = null;
    if (doc.includes(name)) {
      const raw = JSON.parse(readFileSync(join(root, "expected", `${name}.json`), "utf8")) as { checks: { type: string }[] };
      checks.push(...raw.checks.filter((c) => c.type === "llm").map((c) => LlmCheck.parse(c)));
    }
    if (notes.includes(name)) {
      meta = NotesExpected.parse(JSON.parse(readFileSync(join(root, "expected-notes", `${name}.json`), "utf8")));
      checks.push(...meta.checks);
    }
    const ids = checks.map((c) => c.id);
    if (new Set(ids).size !== ids.length) throw new Error(`${name}: duplicate check ids`);
    const file = meta?.transcript ? join(root, meta.transcript) : findTranscript(root, name);
    if (!file || !existsSync(file)) throw new Error(`no transcript for '${name}'`);
    return { name, title: meta?.title ?? name, date: meta?.date ?? null, transcriptFile: file, transcript: parseTranscript(readFileSync(file, "utf8")), checks };
  });
}

/** The newest stored state of a `pnpm eval` run of this transcript, or null. */
export function findState(stateDir: string, name: string): string | null {
  if (!existsSync(stateDir)) return null;
  const prefix = `eval-${name}-`;
  const runs = readdirSync(stateDir)
    .filter((d) => d.startsWith(prefix) && /^\d{4}-\d{2}-\d{2}T/.test(d.slice(prefix.length)) && existsSync(join(stateDir, d, "state.json")))
    .sort();
  const last = runs.at(-1);
  return last ? join(stateDir, last, "state.json") : null;
}

/** What the live pipeline's agent cost for these transcripts in the newest stored eval, or null. */
export function storedLiveCost(stateDir: string, names: string[]): number | null {
  if (!existsSync(stateDir)) return null;
  const file = readdirSync(stateDir)
    .filter((f) => /^eval-\d{4}-.*\.json$/.test(f) && !f.includes("partial"))
    .sort()
    .at(-1);
  if (!file) return null;
  const reports = (JSON.parse(readFileSync(join(stateDir, file), "utf8")) as { reports?: { name: string; run: number; agentCostUsd: number }[] }).reports ?? [];
  const mine = reports.filter((r) => r.run === 1 && names.includes(r.name));
  return mine.length === names.length ? mine.reduce((a, r) => a + r.agentCostUsd, 0) : null;
}

// ---------- grading ----------

export interface CheckResult {
  id: string;
  type: NotesCheck["type"];
  desc: string;
  pass: boolean;
  reason: string;
}

export function gradeNotesCheck(check: Exclude<NotesCheck, { type: "llm" }>, summary: MeetingSummary, markdown: string): CheckResult {
  const out = (pass: boolean, reason: string): CheckResult => ({ id: check.id, type: check.type, desc: check.desc, pass, reason });
  if (check.type === "kind") return out(summary.kind === check.kind, `kind is ${summary.kind}, expected ${check.kind}`);
  if (check.type !== "action") {
    const re = new RegExp(check.pattern, "i");
    const line = markdown.split("\n").find((l) => re.test(l));
    const want = check.type === "notes_includes";
    return out(!!line === want, line ? `/${check.pattern}/ found: "${line.trim().slice(0, 140)}"` : `/${check.pattern}/ not found`);
  }
  const items = summary.actionItems.filter((a) => new RegExp(check.task, "i").test(a.task));
  if (!items.length) return out(false, `no action item matches /${check.task}/`);
  const fails: string[] = [];
  for (const a of items) {
    const why: string[] = [];
    if (check.owner === null && a.owner) why.push(`owner is ${a.owner}, expected none`);
    if (typeof check.owner === "string" && !(a.owner && new RegExp(check.owner, "i").test(a.owner))) why.push(`owner is ${a.owner ?? "none"}, expected /${check.owner}/`);
    if (check.due && !(a.due && new RegExp(check.due, "i").test(a.due))) why.push(`due is ${a.due ?? "none"}, expected /${check.due}/`);
    if (check.dueDate !== undefined && a.dueDate !== check.dueDate) why.push(`due date is ${a.dueDate ?? "none"}, expected ${check.dueDate ?? "none"}`);
    if (check.committed !== undefined && a.committed !== check.committed) why.push(check.committed ? "not marked as taken on by the owner" : "marked as taken on by the owner");
    if (!why.length) return out(true, `"${a.task.slice(0, 100)}" (${a.owner ?? "no owner"}${a.due ? `, due ${a.due}` : ""}${a.dueDate ? ` = ${a.dueDate}` : ""})`);
    fails.push(`"${a.task.slice(0, 60)}": ${why.join("; ")}`);
  }
  return out(false, fails.join(" | "));
}

const JudgeOutput = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      reason: z.string().describe("One line: the evidence, quoting the notes."),
      pass: z.boolean().describe("Whether the check's expectation is met, consistent with the reason."),
    }),
  ),
  unsupported: z
    .array(z.object({ claim: z.string().describe("The statement in the notes, quoted."), reason: z.string().describe("One line: what the transcript says instead, or that it says nothing.") }))
    .describe("Statements in the notes that the transcript does not support. Empty when there are none."),
});

export const NOTES_JUDGE_SYSTEM = `You grade the notes an AI wrote after a team call. You get the call's transcript, the notes (as JSON and as the page people read), and a list of checks.

Part 1, the checks. For each check decide pass or fail by the substance of its "expect" text. Judge the notes, not the transcript; use the transcript only to understand what was said. Some checks were written for a live design doc that kept a status on every item and drew a diagram. Read them for notes like this:
- "accepted", "current", "final": the notes state it as what was decided, or as how things stand at the end of the call.
- "tentative": the notes mark it as provisional, for now, or to revisit.
- "rejected", "superseded", "removed", "reversed", "only in history", "not current": the notes do not present it as the outcome. It may be left out, or mentioned as an option that was turned down or replaced. Where the expectation names a reason, the notes must give that reason.
- "open": the notes list it as an open question or say it was left undecided, and do not present it as decided.
- An action item "owned by X, due Y": the notes have that task with that owner and that due date, as said or as the date it resolves to.
- A check about diagram components: judge it on whether the notes describe the same parts as the design the call ended with, and present nothing the check forbids as part of it.
- "does not appear", "not captured", "ignored": the notes do not mention it, or for a decision, do not present it as decided.
Equivalent wording is fine. Extra detail is not a failure. Fail only when the substance is not met. Return exactly one result per check id: a one-line reason that quotes the notes, then the verdict that follows from it.

Part 2, support. List every statement in the notes (a decision, a reason, an owner, a due date, a number, a fact) that the transcript does not support or that it contradicts. Do not list things the notes left out. Return an empty list when everything is supported.`;

export interface JudgeInput {
  checks: LlmCheck[];
  transcript: Utterance[];
  summary: MeetingSummary;
  markdown: string;
}
export interface JudgeResult {
  results: CheckResult[];
  unsupported: { claim: string; reason: string }[];
  usage: Usage;
}

export function judgeRequest(input: JudgeInput): string {
  return [
    "<transcript>",
    input.transcript.map((u) => `[${u.ts}] ${u.speaker}: ${u.text}`).join("\n"),
    "</transcript>",
    "",
    "<notes_json>",
    JSON.stringify(input.summary, null, 1),
    "</notes_json>",
    "",
    "<notes_page>",
    input.markdown,
    "</notes_page>",
    "",
    "<checks>",
    JSON.stringify(input.checks.map((c) => ({ id: c.id, desc: c.desc, expect: c.expect })), null, 1),
    "</checks>",
  ].join("\n");
}

async function judgeWithModel(spec: string, input: JudgeInput): Promise<JudgeResult> {
  const ref = parseModel(spec);
  const res = await generateText({
    model: languageModel(ref),
    instructions: NOTES_JUDGE_SYSTEM,
    prompt: judgeRequest(input),
    output: Output.object({ schema: JudgeOutput }),
    providerOptions: providerOptions(ref, "low", { cache: false }),
    maxOutputTokens: 16000,
  });
  const usage = emptyUsage();
  addUsage(usage, res.usage, ref);
  const byId = new Map(res.output.results.map((r) => [r.id, r]));
  const results = input.checks.map((c): CheckResult => {
    const r = byId.get(c.id);
    return { id: c.id, type: "llm", desc: c.desc, pass: r?.pass ?? false, reason: r?.reason ?? "judge returned no verdict" };
  });
  return { results, unsupported: res.output.unsupported, usage };
}

// ---------- runner ----------

export interface NotesReport {
  name: string;
  arm: Arm;
  /** Where the arm's doc state came from; null in the transcript arm. */
  stateFile: string | null;
  results: CheckResult[];
  passed: number;
  total: number;
  unsupported: { claim: string; reason: string }[];
  /** Decisions and action items, and how many of their quotes were found in the transcript. */
  evidence: { items: number; verified: number };
  usage: { summary: Usage; judge: Usage };
  model: string;
  summary: MeetingSummary | null;
  markdown: string;
  /** The model's answers before the checks in code; absent in reports written before it was kept. */
  raw?: SummaryResult["raw"];
  /** Wall time of the notes call (and its follow-up), in milliseconds. */
  notesMs?: number;
  error?: string;
}

export interface ArmTotals {
  cases: number;
  passed: number;
  total: number;
  unsupported: number;
  evidence: { items: number; verified: number };
  usage: { summary: Usage; judge: Usage };
}

export interface NotesEvalDeps {
  summarize: (input: SummaryInput) => Promise<SummaryResult>;
  judge: (input: JudgeInput) => Promise<JudgeResult>;
  /** The stored doc state for the state arm; null = none stored for this case. */
  stateFor: (name: string) => { file: string; state: DocState } | null;
  concurrency?: number;
  onReport?: (r: NotesReport) => void;
}

function totals(reports: NotesReport[]): ArmTotals {
  return {
    cases: reports.length,
    passed: reports.reduce((a, r) => a + r.passed, 0),
    total: reports.reduce((a, r) => a + r.total, 0),
    unsupported: reports.reduce((a, r) => a + r.unsupported.length, 0),
    evidence: { items: reports.reduce((a, r) => a + r.evidence.items, 0), verified: reports.reduce((a, r) => a + r.evidence.verified, 0) },
    usage: {
      summary: reports.reduce((a, r) => mergeUsage(a, r.usage.summary), emptyUsage()),
      judge: reports.reduce((a, r) => mergeUsage(a, r.usage.judge), emptyUsage()),
    },
  };
}

async function evalCase(c: NotesCase, arm: Arm, deps: NotesEvalDeps): Promise<NotesReport | null> {
  const stored = arm === "state" ? deps.stateFor(c.name) : null;
  if (arm === "state" && !stored) return null;
  const base = { name: c.name, arm, stateFile: stored?.file ?? null, unsupported: [], evidence: { items: 0, verified: 0 }, usage: { summary: emptyUsage(), judge: emptyUsage() }, model: "", summary: null, markdown: "" };
  const failAll = (error: string, partial: Partial<NotesReport> = {}): NotesReport => ({
    ...base,
    ...partial,
    results: c.checks.map((k) => ({ id: k.id, type: k.type, desc: k.desc, pass: false, reason: error })),
    passed: 0,
    total: c.checks.length,
    error,
  });
  let notes: SummaryResult;
  const started = Date.now();
  try {
    notes = await deps.summarize({ title: c.title, transcript: c.transcript, state: stored?.state ?? null, date: c.date ?? undefined });
  } catch (e) {
    return failAll(`notes call failed: ${(e as Error).message}`);
  }
  const items = notes.summary.decisionDetails.length + notes.summary.actionItems.length;
  const done = { ...base, evidence: { items, verified: items - unverifiedCount(notes.summary) }, usage: { summary: notes.usage, judge: emptyUsage() }, model: notes.model, summary: notes.summary, markdown: notes.markdown, raw: notes.raw, notesMs: Date.now() - started };
  const llm = c.checks.filter((k): k is LlmCheck => k.type === "llm");
  let judged: JudgeResult = { results: [], unsupported: [], usage: emptyUsage() };
  if (llm.length) {
    try {
      judged = await deps.judge({ checks: llm, transcript: c.transcript, summary: notes.summary, markdown: notes.markdown });
    } catch (e) {
      return failAll(`judge call failed: ${(e as Error).message}`, done);
    }
  }
  const byId = new Map(judged.results.map((r) => [r.id, r]));
  const results = c.checks.map((k) => (k.type === "llm" ? (byId.get(k.id) ?? { id: k.id, type: k.type, desc: k.desc, pass: false, reason: "judge returned no verdict" }) : gradeNotesCheck(k, notes.summary, notes.markdown)));
  return { ...done, usage: { summary: notes.usage, judge: judged.usage }, results, passed: results.filter((r) => r.pass).length, total: results.length, unsupported: judged.unsupported };
}

/**
 * Transcript arm against state arm, over the cases that ran in both. `withinNoise` is the
 * audit's bar: the transcript arm passes at most `noise` checks fewer than the state arm.
 */
export function compareArms(reports: NotesReport[], noise = 3) {
  const names = [...new Set(reports.map((r) => r.name))].filter((n) => ARMS.every((a) => reports.some((r) => r.name === n && r.arm === a)));
  if (!names.length) return null;
  const of = (arm: Arm) => totals(reports.filter((r) => r.arm === arm && names.includes(r.name)));
  const transcript = of("transcript");
  const state = of("state");
  return { cases: names, transcript, state, delta: transcript.passed - state.passed, noise, withinNoise: transcript.passed >= state.passed - noise };
}

export async function runNotesEval(cases: NotesCase[], arms: Arm[], deps: NotesEvalDeps) {
  const jobs = cases.flatMap((c) => arms.map((arm) => ({ c, arm })));
  const reports: NotesReport[] = [];
  const skipped: { name: string; arm: Arm; reason: string }[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(deps.concurrency ?? 4, jobs.length)) }, async () => {
      while (next < jobs.length) {
        const { c, arm } = jobs[next++]!;
        const r = await evalCase(c, arm, deps);
        if (!r) skipped.push({ name: c.name, arm, reason: "no stored state" });
        else {
          reports.push(r);
          deps.onReport?.(r);
        }
      }
    }),
  );
  const order = (r: { name: string; arm: Arm }) => `${r.name} ${ARMS.indexOf(r.arm)}`;
  reports.sort((a, b) => order(a).localeCompare(order(b)));
  const byArm = Object.fromEntries(arms.map((a) => [a, totals(reports.filter((r) => r.arm === a))])) as Partial<Record<Arm, ArmTotals>>;
  return { reports, skipped, byArm, comparison: compareArms(reports) };
}

// ---------- dry run ----------

export interface PlannedCall {
  name: string;
  arm: Arm;
  role: "summary" | "judge";
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

/** Tokens from characters: about four characters a token for English. An estimate, not a count. */
const tok = (s: string) => Math.ceil(s.length / 4);

/**
 * The calls a run would make, with estimated sizes. Input is the real request text over four.
 * Output is a guess: 80 tokens per transcript line up to 3,500 for the notes plus 1,500 of
 * thinking, and 70 tokens per check plus 500 for the judge.
 */
export function planCalls(cases: NotesCase[], arms: Arm[], config: SummaryConfig, judgeModel: string, stateFor: NotesEvalDeps["stateFor"]): { calls: PlannedCall[]; skipped: { name: string; arm: Arm }[] } {
  const calls: PlannedCall[] = [];
  const skipped: { name: string; arm: Arm }[] = [];
  for (const c of cases) {
    for (const arm of arms) {
      const stored = arm === "state" ? stateFor(c.name) : null;
      if (arm === "state" && !stored) {
        skipped.push({ name: c.name, arm });
        continue;
      }
      const req = summaryRequest(config, { title: c.title, transcript: c.transcript, state: stored?.state ?? null, date: c.date ?? undefined });
      const notesOut = Math.min(3500, 400 + c.transcript.length * 80);
      const sIn = tok(req.system) + tok(req.prompt);
      calls.push({ name: c.name, arm, role: "summary", model: config.model, inputTokens: sIn, outputTokens: notesOut + 1500, costUsd: estimateCostUsd(config.model, sIn, notesOut + 1500) });
      const llm = c.checks.filter((k): k is LlmCheck => k.type === "llm");
      if (!llm.length) continue;
      // The judge reads the transcript, the notes twice (JSON and page) and the checks.
      const jIn = tok(NOTES_JUDGE_SYSTEM) + tok(c.transcript.map((u) => `[${u.ts}] ${u.speaker}: ${u.text}`).join("\n")) + notesOut * 2 + tok(JSON.stringify(llm));
      const jOut = 500 + llm.length * 70;
      calls.push({ name: c.name, arm, role: "judge", model: judgeModel, inputTokens: jIn, outputTokens: jOut, costUsd: estimateCostUsd(judgeModel, jIn, jOut) });
    }
  }
  return { calls, skipped };
}

/** The service's notes config (summaryConfigFromEnv: model, time zone, team vocabulary), with --model and --effort on top. */
export function notesEvalConfig(env: NodeJS.ProcessEnv, model?: string, effort?: string): SummaryConfig {
  return {
    ...summaryConfigFromEnv(env),
    ...(model ? { model } : {}),
    ...(effort === "low" || effort === "medium" || effort === "high" ? { effort } : {}),
  };
}

// ---------- grading stored notes ----------

/** What a stored summary says the model wrote, as far as the stored notes keep it (a cleared owner or due date stays cleared). */
export function draftFromStored(s: MeetingSummary): SummaryDraft {
  const ev = (e: { ts: string; quote: string } | null) => ({ ts: e?.ts ?? "", quote: e?.quote ?? "" });
  return {
    kind: s.kind,
    topics: s.topics,
    decisions: s.decisionDetails.map((d) => ({ text: d.text, reason: d.reason ? { text: d.reason, evidence: ev(d.reasonEvidence ?? null) } : null, status: d.status, rejected: d.rejected, evidence: ev(d.evidence) })),
    actionItems: s.actionItems.map((a) => ({ task: a.task, owner: a.owner, due: a.due, dueSaid: a.due, evidence: ev(a.evidence) })),
    declined: (s.declined ?? []).map((d) => ({ task: d.task, by: d.by, evidence: ev(d.evidence) })),
    openQuestions: s.openQuestions,
    tldr: s.tldr,
  };
}

/** The notes as the judge sees them, without fields that are new and empty (an old summary has no `declined`). */
const judgedForm = (s: MeetingSummary, markdown: string) => JSON.stringify({ ...s, declined: s.declined?.length ? s.declined : undefined }) + "\n" + markdown;

export interface StoredGrade {
  name: string;
  arm: Arm;
  stateFile: string | null;
  summary: MeetingSummary;
  markdown: string;
  /** Checks graded in code, now. */
  code: CheckResult[];
  llm: LlmCheck[];
  /** The stored judge verdicts when the judged notes are unchanged; null when the judge must run. */
  reuse: { results: CheckResult[]; unsupported: NotesReport["unsupported"] } | null;
  /** Why the judge must run: the lines of the page that changed, or that it never ran. */
  why: string[];
  judgeCall: { inputTokens: number; outputTokens: number; costUsd: number | null } | null;
  /** The stored raw answers, carried into the new report so it can be graded again too. */
  raw?: NotesReport["raw"];
}

/** The newest stored report with notes for each case and arm, across `files` in order (a later file wins). */
export function loadStored(files: string[]): NotesReport[] {
  const byKey = new Map<string, NotesReport>();
  for (const f of files) {
    for (const r of (JSON.parse(readFileSync(f, "utf8")) as { reports?: NotesReport[] }).reports ?? []) if (r.summary) byKey.set(`${r.name} ${r.arm}`, r);
  }
  return [...byKey.values()];
}

/**
 * For each stored note of `cases` and `arms`: today's version of it, its code checks, and whether
 * the judge must run again. Today's version starts from the model's raw answer when the report
 * kept it, else from the stored notes. A left-out standup speaker gets the stored follow-up answer,
 * or the visible line when none was stored: no model call here.
 */
export function planStored(cases: NotesCase[], stored: NotesReport[], arms: Arm[], judgeModel: string, opts: { rejudge?: boolean } = {}): { grades: StoredGrade[]; missing: { name: string; arm: Arm }[] } {
  const grades: StoredGrade[] = [];
  const missing: { name: string; arm: Arm }[] = [];
  for (const c of cases) {
    for (const arm of arms) {
      const old = stored.find((r) => r.name === c.name && r.arm === arm);
      if (!old?.summary) {
        missing.push({ name: c.name, arm });
        continue;
      }
      const ctx = { ...summaryContext({ title: c.title, transcript: c.transcript, state: null, date: c.date ?? undefined }), coverage: old.summary.coverage };
      let summary = groundSummary(old.raw?.draft ?? draftFromStored(old.summary), c.transcript, ctx);
      const left = missingSpeakers(summary, c.transcript);
      if (left.length) summary = withSpeakers(summary, c.transcript, left, old.raw?.speakers ?? null);
      const markdown = summaryMarkdown(c.title, summary);
      const llm = c.checks.filter((k): k is LlmCheck => k.type === "llm");
      const code = c.checks.filter((k): k is Exclude<NotesCheck, LlmCheck> => k.type !== "llm").map((k) => gradeNotesCheck(k, summary, markdown));
      const same = judgedForm(summary, markdown) === judgedForm(old.summary, old.markdown);
      const judgedBefore = !old.error && llm.every((k) => old.results.some((r) => r.id === k.id && r.type === "llm"));
      const reuse = !llm.length || (same && judgedBefore && !opts.rejudge) ? { results: old.results.filter((r) => r.type === "llm"), unsupported: old.unsupported } : null;
      const before = new Set(old.markdown.split("\n"));
      const changed = markdown.split("\n").filter((l) => l.trim() && !before.has(l));
      const why = reuse
        ? []
        : [
            ...(judgedBefore ? [] : [`never judged${old.error ? `: ${old.error.slice(0, 80)}` : ""}`]),
            ...changed.map((l) => `now: ${l.trim().slice(0, 140)}`),
            ...(judgedBefore && !changed.length ? [same ? "judged again (--rejudge)" : "the notes JSON changed"] : []),
          ];
      let judgeCall: StoredGrade["judgeCall"] = null;
      if (!reuse) {
        const inputTokens = tok(NOTES_JUDGE_SYSTEM) + tok(judgeRequest({ checks: llm, transcript: c.transcript, summary, markdown }));
        const outputTokens = 500 + llm.length * 70;
        judgeCall = { inputTokens, outputTokens, costUsd: estimateCostUsd(judgeModel, inputTokens, outputTokens) };
      }
      grades.push({ name: c.name, arm, stateFile: old.stateFile, summary, markdown, code, llm, reuse, why, judgeCall, raw: old.raw });
    }
  }
  return { grades, missing };
}

/** Reports for planned stored grades: the judge runs only where `reuse` is null. No notes call. */
export async function gradeStored(c: NotesCase[], grades: StoredGrade[], judge: NotesEvalDeps["judge"], onReport?: (r: NotesReport) => void): Promise<NotesReport[]> {
  const reports: NotesReport[] = [];
  for (const g of grades) {
    const kase = c.find((x) => x.name === g.name)!;
    const items = g.summary.decisionDetails.length + g.summary.actionItems.length;
    const base = { name: g.name, arm: g.arm, stateFile: g.stateFile, evidence: { items, verified: items - unverifiedCount(g.summary) }, model: "stored", summary: g.summary, markdown: g.markdown, raw: g.raw };
    let judged: { results: CheckResult[]; unsupported: NotesReport["unsupported"]; usage: Usage };
    try {
      judged = g.reuse ? { ...g.reuse, usage: emptyUsage() } : await judge({ checks: g.llm, transcript: kase.transcript, summary: g.summary, markdown: g.markdown });
    } catch (e) {
      const error = `judge call failed: ${(e as Error).message}`;
      const results = kase.checks.map((k) => g.code.find((r) => r.id === k.id) ?? { id: k.id, type: k.type, desc: k.desc, pass: false, reason: error });
      const r: NotesReport = { ...base, results, passed: results.filter((x) => x.pass).length, total: results.length, unsupported: [], usage: { summary: emptyUsage(), judge: emptyUsage() }, error };
      reports.push(r);
      onReport?.(r);
      continue;
    }
    const results = kase.checks.map((k) => (k.type === "llm" ? (judged.results.find((r) => r.id === k.id) ?? { id: k.id, type: k.type, desc: k.desc, pass: false, reason: "judge returned no verdict" }) : g.code.find((r) => r.id === k.id)!));
    const r: NotesReport = { ...base, results, passed: results.filter((x) => x.pass).length, total: results.length, unsupported: judged.unsupported, usage: { summary: emptyUsage(), judge: judged.usage } };
    reports.push(r);
    onReport?.(r);
  }
  return reports;
}

// ---------- CLI ----------

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const FLAGS_WITH_VALUE = new Set(["arms", "state-dir", "model", "effort", "concurrency", "from"]);

function positionalArgs(): string[] {
  const out: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      if (FLAGS_WITH_VALUE.has(a.slice(2))) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * A model call that stops every later call once the account reports its usage limit: the bots
 * share the account, and a retry would only spend what they need.
 */
export function stopAtUsageLimit<A, R>(call: (a: A) => Promise<R>): (a: A) => Promise<R> {
  let reached: Error | null = null;
  return async (a) => {
    if (reached) throw reached;
    try {
      return await call(a);
    } catch (e) {
      if (/usage limit/i.test((e as Error).message)) reached = new Error(`stopped: ${(e as Error).message}`);
      throw e;
    }
  };
}

const pad = (s: string, n: number) => (s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length));
const usd = (x: number | null) => (x === null ? "unpriced" : `$${x.toFixed(4)}`);

async function main() {
  const names = positionalArgs().map((n) => basename(n).replace(/\.[^.]+$/, ""));
  const arms = (arg("arms") ?? "transcript").split(",").map((a) => a.trim());
  for (const a of arms) if (!(ARMS as readonly string[]).includes(a)) throw new Error(`unknown arm '${a}' (use ${ARMS.join(" or ")})`);
  const stateDir = arg("state-dir") ?? "out";
  const config = notesEvalConfig(process.env, arg("model"), arg("effort"));
  const judgeModel = process.env.JUDGE_MODEL ?? "anthropic/claude-sonnet-5-5";
  const from = arg("from");
  if (from) return mainFromStored(from.split(",").map((f) => f.trim()).filter(Boolean), names, arg("arms") ? (arms as Arm[]) : [...ARMS], judgeModel, process.argv.includes("--rejudge"));
  const cases = loadCases(".", names);
  const stateFor = (name: string) => {
    const file = findState(stateDir, name);
    return file ? { file, state: JSON.parse(readFileSync(file, "utf8")) as DocState } : null;
  };
  const liveCost = storedLiveCost(stateDir, cases.map((c) => c.name).filter((n) => stateFor(n)));

  if (process.argv.includes("--dry-run")) {
    const plan = planCalls(cases, arms as Arm[], config, judgeModel, stateFor);
    console.log(`DRY RUN: no model is called. Notes model ${config.model} (${config.effort}), judge ${judgeModel}. Tokens are characters / 4; output sizes are guesses.\n`);
    for (const c of plan.calls) console.log(`${pad(c.name, 26)} ${pad(c.arm, 11)} ${pad(c.role, 8)} ${pad(c.model, 30)} in ~${String(c.inputTokens).padStart(6)} out ~${String(c.outputTokens).padStart(5)}  ${usd(c.costUsd)}`);
    for (const s of plan.skipped) console.log(`${pad(s.name, 26)} ${pad(s.arm, 11)} skipped: no eval-${s.name}-<stamp>-r<n>/state.json in ${stateDir}`);
    console.log("");
    for (const arm of arms as Arm[]) {
      const mine = plan.calls.filter((c) => c.arm === arm);
      const sum = (role: PlannedCall["role"]) => mine.filter((c) => c.role === role).reduce((a, c) => a + (c.costUsd ?? 0), 0);
      console.log(`arm ${pad(arm, 11)} ${mine.filter((c) => c.role === "summary").length} notes calls ${usd(sum("summary"))}, ${mine.filter((c) => c.role === "judge").length} judge calls ${usd(sum("judge"))}`);
    }
    const total = plan.calls.reduce((a, c) => a + (c.costUsd ?? 0), 0);
    console.log(`TOTAL ${plan.calls.length} calls, estimated ${usd(total)}${plan.calls.some((c) => c.costUsd === null) ? " plus unpriced models" : ""}`);
    if (liveCost !== null) console.log(`For comparison, the live pipeline's agent cost for the cases with a stored state: $${liveCost.toFixed(2)} (measured, from the stored eval in ${stateDir}).`);
    return;
  }

  const summarizer = new Summarizer(config);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  console.log(`Notes eval: ${cases.map((c) => c.name).join(", ")}; arms ${arms.join(", ")}; notes ${config.model} (${config.effort}); judge ${judgeModel}\n`);
  const run = await runNotesEval(cases, arms as Arm[], {
    summarize: stopAtUsageLimit((input: SummaryInput) => summarizer.run(input)),
    judge: stopAtUsageLimit((input: JudgeInput) => judgeWithModel(judgeModel, input)),
    stateFor,
    concurrency: Math.max(1, Number(arg("concurrency") ?? 4)),
    onReport: (r) => console.log(`[done] ${r.name} (${r.arm}): ${r.passed}/${r.total}, ${r.unsupported.length} unsupported, notes $${r.usage.summary.costUsd.toFixed(4)}${r.error ? `, ERROR ${r.error}` : ""}`),
  });

  const outDir = join("out", `eval-notes-${stamp}`);
  mkdirSync(outDir, { recursive: true });
  console.log("");
  for (const r of run.reports) {
    writeFileSync(join(outDir, `${r.name}.${r.arm}.md`), r.markdown);
    const n = r.usage.summary;
    console.log(`=== ${r.name} (${r.arm}): ${r.passed}/${r.total} passed, ${r.unsupported.length} unsupported claims, ${r.evidence.verified}/${r.evidence.items} quotes found (notes $${n.costUsd.toFixed(4)} in ${n.calls} calls, ${n.inputTokens} in, ${n.outputTokens} out, ${n.thinkingTokens ?? "?"} thinking, ${((r.notesMs ?? 0) / 1000).toFixed(1)} s; judge $${r.usage.judge.costUsd.toFixed(4)})`);
    for (const c of r.results) if (!c.pass) console.log(`  FAIL  ${pad(c.id, 26)} ${pad(c.desc, 44)} ${c.reason}`);
    for (const u of r.unsupported) console.log(`  UNSUPPORTED  "${u.claim.slice(0, 120)}": ${u.reason.slice(0, 160)}`);
  }
  for (const s of run.skipped) console.log(`skipped ${s.name} (${s.arm}): ${s.reason} in ${stateDir}`);
  console.log("");
  for (const [arm, t] of Object.entries(run.byArm)) {
    console.log(`ARM ${pad(arm, 11)} ${t.passed}/${t.total} passed over ${t.cases} cases, ${t.unsupported} unsupported claims, ${t.evidence.verified}/${t.evidence.items} quotes found in the transcript; notes $${t.usage.summary.costUsd.toFixed(3)} (${t.usage.summary.calls} calls), judge $${t.usage.judge.costUsd.toFixed(3)}`);
  }
  const cmp = run.comparison;
  if (cmp) {
    console.log(
      `\nTranscript alone against transcript plus the stored live doc, over ${cmp.cases.length} cases: ${cmp.transcript.passed}/${cmp.transcript.total} against ${cmp.state.passed}/${cmp.state.total} (delta ${cmp.delta >= 0 ? "+" : ""}${cmp.delta}; within ${cmp.noise} checks: ${cmp.withinNoise ? "yes" : "NO"}).`,
    );
    console.log(`Notes cost: transcript arm $${cmp.transcript.usage.summary.costUsd.toFixed(3)}, state arm $${cmp.state.usage.summary.costUsd.toFixed(3)}${liveCost !== null ? `; the live pipeline cost $${liveCost.toFixed(2)} for the same meetings (measured, stored eval)` : ""}.`);
  }
  const outFile = join("out", `eval-notes-${stamp}.json`);
  writeFileSync(outFile, JSON.stringify({ config, judge: judgeModel, arms, stateDir, liveCostUsd: liveCost, byArm: run.byArm, comparison: cmp, skipped: run.skipped, reports: run.reports }, null, 2));
  console.log(`Wrote ${outFile} and the notes in ${outDir}/`);
  process.exit(run.reports.every((r) => r.passed === r.total) ? 0 : 1);
}

/** --from: grade stored notes. The judge runs only for notes that changed or were never judged. */
async function mainFromStored(files: string[], names: string[], arms: Arm[], judgeModel: string, rejudge: boolean) {
  const stored = loadStored(files);
  const cases = loadCases(".", names);
  const { grades, missing } = planStored(cases, stored, arms, judgeModel, { rejudge });
  const dry = process.argv.includes("--dry-run");
  console.log(`${dry ? "DRY RUN: no model is called. " : ""}Grading stored notes from ${files.join(", ")}: no notes call; judge ${judgeModel} only where the notes changed or were never judged.\n`);
  for (const g of grades) {
    const codePass = g.code.filter((r) => r.pass).length;
    const cost = g.judgeCall ? `judge in ~${g.judgeCall.inputTokens} out ~${g.judgeCall.outputTokens} ${usd(g.judgeCall.costUsd)}` : `stored verdicts reused, $0`;
    console.log(`${pad(g.name, 26)} ${pad(g.arm, 11)} code checks ${codePass}/${g.code.length}  ${g.llm.length} judge checks: ${cost}`);
    for (const r of g.code) if (!r.pass) console.log(`    FAIL  ${pad(r.id, 24)} ${r.reason.slice(0, 140)}`);
    for (const w of g.why.slice(0, 6)) console.log(`    ${w}`);
    if (g.why.length > 6) console.log(`    ... ${g.why.length - 6} more changed lines`);
  }
  for (const m of missing) console.log(`${pad(m.name, 26)} ${pad(m.arm, 11)} no stored notes: needs a notes call (run without --from)`);
  const calls = grades.filter((g) => g.judgeCall);
  const total = calls.reduce((a, g) => a + (g.judgeCall!.costUsd ?? 0), 0);
  console.log(`\nTOTAL ${calls.length} judge calls, estimated ${usd(total)}; ${grades.length - calls.length} of ${grades.length} stored notes reuse their verdicts; 0 notes calls.`);
  if (dry) return;

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reports = await gradeStored(cases, grades, stopAtUsageLimit((input: JudgeInput) => judgeWithModel(judgeModel, input)), (r) =>
    console.log(`[graded] ${r.name} (${r.arm}): ${r.passed}/${r.total}, judge $${r.usage.judge.costUsd.toFixed(4)}${r.error ? `, ERROR ${r.error}` : ""}`),
  );
  const outDir = join("out", `eval-notes-${stamp}`);
  mkdirSync(outDir, { recursive: true });
  for (const r of reports) {
    writeFileSync(join(outDir, `${r.name}.${r.arm}.md`), r.markdown);
    for (const c of r.results) if (!c.pass) console.log(`  FAIL  ${pad(`${r.name}/${r.arm}`, 30)} ${pad(c.id, 24)} ${c.reason.slice(0, 140)}`);
  }
  const byArm = Object.fromEntries(arms.map((a) => [a, totals(reports.filter((r) => r.arm === a))]));
  const cmp = compareArms(reports);
  for (const [arm, t] of Object.entries(byArm)) console.log(`ARM ${pad(arm, 11)} ${t.passed}/${t.total} passed over ${t.cases} cases; judge $${t.usage.judge.costUsd.toFixed(3)}`);
  if (cmp) console.log(`Transcript against state over ${cmp.cases.length} cases: ${cmp.transcript.passed}/${cmp.transcript.total} against ${cmp.state.passed}/${cmp.state.total} (delta ${cmp.delta >= 0 ? "+" : ""}${cmp.delta}).`);
  const outFile = join("out", `eval-notes-${stamp}.json`);
  writeFileSync(outFile, JSON.stringify({ from: files, rejudge, judge: judgeModel, arms, byArm, comparison: cmp, missing, reports }, null, 2));
  console.log(`Wrote ${outFile} and the notes in ${outDir}/`);
  process.exit(reports.every((r) => r.passed === r.total) ? 0 : 1);
}

// Only run when executed directly (tests import the helpers).
if (process.argv[1] && /eval-notes\.[cm]?[jt]s$/.test(process.argv[1])) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
