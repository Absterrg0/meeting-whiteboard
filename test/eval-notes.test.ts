/**
 * The notes eval (src/eval-notes.ts) with a fake notes model and a fake judge: which cases it
 * finds, what each arm gives the notes call, how checks are graded, and the cost plan of a dry run.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyUsage } from "../src/agent/llm.js";
import { groundSummary, missingSpeakers, summaryContext, summaryMarkdown, summaryRequest, withSpeakers, type MeetingSummary, type SummaryDraft, type SummaryInput } from "../src/agent/summary.js";
import { emptyState, type DocState } from "../src/core/types.js";
import { compareArms, findState, gradeNotesCheck, gradeStored, loadCases, loadStored, notesEvalConfig, planCalls, planStored, runNotesEval, stopAtUsageLimit, storedLiveCost, type JudgeInput, type NotesReport } from "../src/eval-notes.js";
import { agentSetup } from "../src/voice/setup.js";

const ROOT = resolve(import.meta.dirname, "..");

const LINES = [
  { t: 168, ts: "00:02:48", speaker: "Tamsin", text: "Then 4.2 moves to next Monday. Okello, can you update the release calendar?" },
  { t: 175, ts: "00:02:55", speaker: "Okello", text: "Will do, today." },
  { t: 182, ts: "00:03:02", speaker: "Tamsin", text: "Somebody should write that note to support, we can sort out who later." },
];
const NOTES: MeetingSummary = groundSummary(
  {
    kind: "standup",
    topics: [{ heading: "Release", points: ["4.2 moves from Friday to next Monday."] }],
    decisions: [{ text: "Ship 4.2 next Monday instead of Friday.", reason: null, status: "firm", rejected: [], evidence: { ts: "00:02:48", quote: "Then 4.2 moves to next Monday" } }],
    actionItems: [
      { task: "Update the release calendar", owner: "Okello", due: "today", dueSaid: "today", evidence: { ts: "00:02:55", quote: "Will do, today" } },
      { task: "Write the note to support about the new date", owner: null, due: null, dueSaid: null, evidence: { ts: "00:03:02", quote: "Somebody should write that note to support" } },
    ],
    declined: [],
    openQuestions: [],
    tldr: "The 4.2 release moves to Monday.",
  },
  LINES,
  { date: "2026-11-17", attendees: ["Tamsin", "Okello"], durationSec: 190, coverage: { lines: 3, failedUtterances: 0, transcript: "live" } },
);

function fakes(opts: { failJudgeFor?: string } = {}) {
  const summarized: SummaryInput[] = [];
  const judged: JudgeInput[] = [];
  const usage = (costUsd: number) => ({ ...emptyUsage(), calls: 1, costUsd, inputTokens: 1000, outputTokens: 100 });
  return {
    summarized,
    judged,
    summarize: async (input: SummaryInput) => {
      summarized.push(input);
      return { summary: NOTES, markdown: "# Notes\n\n- 4.2 moves to Monday\n", usage: usage(0.01), model: "fake/notes" };
    },
    judge: async (input: JudgeInput) => {
      judged.push(input);
      return {
        results: input.checks.map((c) => ({ id: c.id, type: "llm" as const, desc: c.desc, pass: c.id !== opts.failJudgeFor, reason: "fake" })),
        unsupported: [{ claim: "x", reason: "not said" }],
        usage: usage(0.02),
      };
    },
  };
}

describe("notes eval", () => {
  it("finds the design-doc cases and the notes cases, each with a transcript and unique check ids", () => {
    const cases = loadCases(ROOT);
    const names = cases.map((c) => c.name);
    for (const n of ["quick-smoke", "long-60", "long-120", "notes-standup", "notes-customer-call", "unseen-meeting"]) expect(names).toContain(n);
    for (const c of cases) {
      expect(c.transcript.length, c.name).toBeGreaterThan(5);
      expect(c.checks.length, c.name).toBeGreaterThan(3);
      for (const k of c.checks) if (k.type !== "llm" && k.type !== "kind") expect(() => new RegExp(k.type === "action" ? k.task : k.pattern, "i"), k.id).not.toThrow();
    }
    // From expected/ only the judge checks are used: the regex checks there are about the doc and the diagram.
    expect(cases.find((c) => c.name === "quick-smoke")!.checks.map((k) => k.type)).toEqual(["llm", "llm", "llm", "llm"]);
    expect(cases.find((c) => c.name === "notes-standup")!.date).toBe("2026-11-17");
    expect(() => loadCases(ROOT, ["no-such-case"])).toThrow(/no expected/);
  });

  it("grades action items by task, owner and due date, and regex checks on the page", () => {
    const g = (c: Parameters<typeof gradeNotesCheck>[0]) => gradeNotesCheck(c, NOTES, "# Notes\n\n- 4.2 moves to Monday\n");
    expect(g({ type: "action", id: "a", desc: "", task: "calendar", owner: "Okello", due: "today" }).pass).toBe(true);
    expect(g({ type: "action", id: "a", desc: "", task: "calendar", owner: "Brigid" }).pass).toBe(false);
    expect(g({ type: "action", id: "a", desc: "", task: "calendar", owner: "Okello", due: "friday" }).pass).toBe(false);
    // owner: null means the item must have no owner.
    expect(g({ type: "action", id: "a", desc: "", task: "support", owner: null }).pass).toBe(true);
    expect(g({ type: "action", id: "a", desc: "", task: "calendar", owner: null }).pass).toBe(false);
    expect(g({ type: "action", id: "a", desc: "", task: "nothing like this" }).reason).toMatch(/no action item/);
    // The date the words resolve to, and whether the owner took the task on in their own words.
    expect(g({ type: "action", id: "a", desc: "", task: "calendar", dueDate: "2026-11-17", committed: true }).pass).toBe(true);
    expect(g({ type: "action", id: "a", desc: "", task: "calendar", dueDate: "2026-11-18" }).reason).toMatch(/due date is 2026-11-17, expected 2026-11-18/);
    expect(g({ type: "action", id: "a", desc: "", task: "calendar", committed: false }).pass).toBe(false);
    expect(g({ type: "action", id: "a", desc: "", task: "support", dueDate: null, committed: false }).pass).toBe(true);
    expect(g({ type: "kind", id: "k", desc: "", kind: "standup" }).pass).toBe(true);
    expect(g({ type: "kind", id: "k", desc: "", kind: "customer" }).reason).toBe("kind is standup, expected customer");
    expect(g({ type: "notes_includes", id: "a", desc: "", pattern: "monday" }).pass).toBe(true);
    expect(g({ type: "notes_excludes", id: "a", desc: "", pattern: "friday" }).pass).toBe(true);
  });

  it("gives the state arm the stored doc state and the transcript arm none, and reports usage per role", async () => {
    const cases = loadCases(ROOT, ["quick-smoke", "notes-standup"]);
    const state: DocState = { ...emptyState(), meeting: { ...emptyState().meeting, title: "stored" } };
    const f = fakes({ failJudgeFor: "limit-300" });
    const run = await runNotesEval(cases, ["transcript", "state"], {
      summarize: f.summarize,
      judge: f.judge,
      stateFor: (name) => (name === "quick-smoke" ? { file: "/stored/state.json", state } : null),
    });
    // Three runs: quick-smoke in both arms, the standup has no stored state.
    expect(run.reports.map((r) => `${r.name}/${r.arm}`)).toEqual(["notes-standup/transcript", "quick-smoke/transcript", "quick-smoke/state"]);
    expect(run.skipped).toEqual([{ name: "notes-standup", arm: "state", reason: "no stored state" }]);
    const sent = (name: string) => f.summarized.filter((s) => s.transcript === cases.find((c) => c.name === name)!.transcript).map((s) => s.state?.meeting.title ?? null);
    expect(sent("quick-smoke").sort()).toEqual([null, "stored"]);
    expect(sent("notes-standup")).toEqual([null]);

    const qs = run.reports.find((r) => r.name === "quick-smoke" && r.arm === "transcript")!;
    expect(qs).toMatchObject({ passed: 3, total: 4, model: "fake/notes" });
    expect(qs.results.find((r) => r.id === "limit-300")!.pass).toBe(false);
    expect(qs.unsupported).toHaveLength(1);
    // How many decisions and action items carry a quote that was found in the transcript.
    expect(qs.evidence).toEqual({ items: 3, verified: 3 });
    expect(run.byArm.transcript!.evidence).toEqual({ items: 6, verified: 6 });
    // The day of the call reaches the notes call, for due dates.
    expect(f.summarized.find((s) => s.transcript === cases.find((c) => c.name === "notes-standup")!.transcript)!.date).toBe("2026-11-17");
    expect(qs.usage.summary.costUsd).toBe(0.01);
    expect(qs.usage.judge.costUsd).toBe(0.02);
    // The standup mixes judge checks with checks graded in code.
    const st = run.reports.find((r) => r.name === "notes-standup")!;
    expect(st.results.find((r) => r.id === "act-calendar")).toMatchObject({ type: "action", pass: true });
    expect(st.results.find((r) => r.id === "act-runner-access")).toMatchObject({ pass: false });
    expect(f.judged.find((j) => j.transcript === cases[0]!.transcript)!.checks.every((c) => c.type === "llm")).toBe(true);

    expect(run.byArm.transcript).toMatchObject({ cases: 2 });
    expect(run.byArm.transcript!.usage.summary.costUsd).toBeCloseTo(0.02);
    // The comparison covers only the case that ran in both arms.
    expect(run.comparison).toMatchObject({ cases: ["quick-smoke"], delta: 0, withinNoise: true });
  });

  it("a failed notes call or judge call fails the case's checks and keeps the run going", async () => {
    const cases = loadCases(ROOT, ["quick-smoke"]);
    const f = fakes();
    const down = await runNotesEval(cases, ["transcript"], { summarize: async () => Promise.reject(new Error("overloaded")), judge: f.judge, stateFor: () => null });
    expect(down.reports[0]).toMatchObject({ passed: 0, total: 4, error: "notes call failed: overloaded" });
    const noJudge = await runNotesEval(cases, ["transcript"], { summarize: f.summarize, judge: async () => Promise.reject(new Error("timeout")), stateFor: () => null });
    expect(noJudge.reports[0]).toMatchObject({ passed: 0, error: "judge call failed: timeout" });
    expect(noJudge.reports[0]!.usage.summary.costUsd).toBe(0.01);
  });

  it("compares the arms against a noise margin", () => {
    const r = (arm: NotesReport["arm"], passed: number): NotesReport => ({ name: "a", arm, stateFile: null, results: [], passed, total: 20, unsupported: [], evidence: { items: 0, verified: 0 }, usage: { summary: emptyUsage(), judge: emptyUsage() }, model: "", summary: null, markdown: "" });
    expect(compareArms([r("transcript", 16), r("state", 19)])).toMatchObject({ delta: -3, withinNoise: true });
    expect(compareArms([r("transcript", 15), r("state", 19)])).toMatchObject({ delta: -4, withinNoise: false });
    expect(compareArms([r("transcript", 15)])).toBeNull();
  });

  it("finds the newest stored run of a transcript and that eval's live cost", () => {
    const dir = mkdtempSync(join(tmpdir(), "notes-eval-"));
    for (const d of ["eval-long-60-2026-11-20T10-00-00-000Z-r1", "eval-long-60-2026-11-23T12-57-23-717Z-r1", "eval-long-120-2026-11-23T12-57-23-717Z-r1"]) {
      mkdirSync(join(dir, d));
      writeFileSync(join(dir, d, "state.json"), "{}");
    }
    writeFileSync(join(dir, "eval-2026-11-23T12-57-23-717Z.json"), JSON.stringify({ reports: [{ name: "long-60", run: 1, agentCostUsd: 0.47 }, { name: "long-120", run: 1, agentCostUsd: 0.97 }] }));
    // "long-60" must not pick up "long-120"'s folder, and the newest stamp wins.
    expect(findState(dir, "long-60")).toBe(join(dir, "eval-long-60-2026-11-23T12-57-23-717Z-r1", "state.json"));
    expect(findState(dir, "quick-smoke")).toBeNull();
    expect(findState(join(dir, "missing"), "long-60")).toBeNull();
    expect(storedLiveCost(dir, ["long-60", "long-120"])).toBeCloseTo(1.44);
    expect(storedLiveCost(dir, ["long-60", "quick-smoke"])).toBeNull();
  });

  it("plans a dry run: two calls per case and arm, priced from the request size, no model called", () => {
    const cases = loadCases(ROOT, ["quick-smoke", "long-60"]);
    const plan = planCalls(cases, ["transcript", "state"], { model: "anthropic/claude-sonnet-5-5", effort: "low" }, "anthropic/claude-sonnet-5-5", (name) => (name === "long-60" ? { file: "s", state: emptyState() } : null));
    expect(plan.calls.map((c) => `${c.name}/${c.arm}/${c.role}`)).toEqual(["quick-smoke/transcript/summary", "quick-smoke/transcript/judge", "long-60/transcript/summary", "long-60/transcript/judge", "long-60/state/summary", "long-60/state/judge"]);
    expect(plan.skipped).toEqual([{ name: "quick-smoke", arm: "state" }]);
    const quick = plan.calls[0]!;
    const long = plan.calls[2]!;
    // An hour of transcript is several thousand tokens; four minutes is a few hundred. Sonnet input is $2 per million.
    expect(long.inputTokens).toBeGreaterThan(6000);
    expect(quick.inputTokens).toBeLessThan(2000);
    expect(long.costUsd).toBeCloseTo((long.inputTokens * 2 + long.outputTokens * 10) / 1e6);
    expect(planCalls(cases, ["transcript"], { model: "openai/some-new-model", effort: "low" }, "anthropic/claude-sonnet-5-5", () => null).calls[0]!.costUsd).toBeNull();
  });
});

describe("notes eval: grading stored notes (--from)", () => {
  const [c] = loadCases(ROOT, ["adv-interleaved"]);
  const kase = c!;
  const ctx = summaryContext({ title: kase.title, transcript: kase.transcript, state: null });
  // The reassigned load test, cited at Sana's own offer: confirmed.
  const today = groundSummary(
    {
      kind: "design",
      topics: [],
      decisions: [],
      actionItems: [{ task: "Run the export load test", owner: "Sana", due: "next Tuesday", dueSaid: "next Tuesday", evidence: { ts: "00:14:40", quote: "I can do benchmark instead" } }],
      declined: [],
      openQuestions: [],
      tldr: "t",
    },
    kase.transcript,
    ctx,
  );
  const llmIds = kase.checks.filter((k) => k.type === "llm").map((k) => k.id);
  const verdicts = llmIds.map((id) => ({ id, type: "llm" as const, desc: id, pass: true, reason: "stored verdict" }));
  const report = (arm: "transcript" | "state", summary: MeetingSummary, error?: string): NotesReport => ({
    name: kase.name, arm, stateFile: null, results: verdicts, passed: verdicts.length, total: verdicts.length, unsupported: [],
    evidence: { items: 1, verified: 1 }, usage: { summary: emptyUsage(), judge: emptyUsage() }, model: "m", summary, markdown: summaryMarkdown(kase.title, summary), ...(error ? { error } : {}),
  });

  it("reuses the stored verdicts of notes that today's checks leave unchanged, and judges only the rest", async () => {
    // Before the fix the stored notes said "not confirmed".
    const before = { ...today, actionItems: today.actionItems.map((a) => ({ ...a, committed: false })) };
    const dir = mkdtempSync(join(tmpdir(), "notes-from-"));
    const file = join(dir, "eval-notes-x.json");
    writeFileSync(file, JSON.stringify({ reports: [report("transcript", today), report("state", before)] }));
    const { grades, missing } = planStored([kase], loadStored([file]), ["transcript", "state"], "anthropic/claude-sonnet-5-5");
    expect(missing).toEqual([]);
    const [same, changed] = grades;
    expect(same!.reuse?.results).toHaveLength(llmIds.length);
    expect(same!.judgeCall).toBeNull();
    expect(changed!.reuse).toBeNull();
    expect(changed!.why).toEqual(["now: - [ ] **Sana**: Run the export load test (due next Tuesday) `00:14:40`"]);
    expect(changed!.judgeCall!.costUsd).toBeGreaterThan(0);

    const judged: JudgeInput[] = [];
    const reports = await gradeStored([kase], grades, async (input) => {
      judged.push(input);
      return { results: input.checks.map((k) => ({ id: k.id, type: "llm" as const, desc: k.desc, pass: false, reason: "judged again" })), unsupported: [], usage: { ...emptyUsage(), calls: 1 } };
    });
    // One judge call, for the changed notes, on today's version of them. No notes call at all.
    expect(judged).toHaveLength(1);
    expect(judged[0]!.summary.actionItems[0]!.committed).toBe(true);
    expect(reports.map((r) => [r.arm, r.passed, r.usage.summary.calls, r.usage.judge.calls])).toEqual([
      ["transcript", llmIds.length, 0, 0],
      ["state", 0, 0, 1],
    ]);
  });

  it("judges notes whose judge call failed, and lists a case or arm with no stored notes", () => {
    const { grades, missing } = planStored([kase], [report("transcript", today, "judge call failed: usage limit")], ["transcript", "state"], "anthropic/claude-sonnet-5-5");
    expect(grades[0]!.reuse).toBeNull();
    expect(grades[0]!.why[0]).toMatch(/^never judged: judge call failed/);
    expect(missing).toEqual([{ name: "adv-interleaved", arm: "state" }]);
  });
});

describe("notes eval: the prompt it measures is the one the service sends", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("builds the notes config through the service's function, team vocabulary included", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    // Made-up terms, from a file and from VOCAB, as the service reads them.
    const dir = mkdtempSync(join(tmpdir(), "notes-vocab-"));
    writeFileSync(join(dir, "vocabulary.txt"), "# team terms\nBrindlewick = brindle wick | brindel wick\nOrrery Sync\n");
    const env = { ANTHROPIC_API_KEY: "test-key", ASR_VOCAB_FILE: join(dir, "vocabulary.txt"), VOCAB: "Quillfeather = quill feather" };
    const service = agentSetup(env).summarizer!.config;
    const [c] = loadCases(ROOT, ["notes-standup"]);
    const input = { title: c!.title, transcript: c!.transcript, state: null };
    const sent = summaryRequest(service, input);
    expect(summaryRequest(notesEvalConfig(env), input)).toEqual(sent);
    for (const term of ["## Team vocabulary", "Brindlewick", '"brindel wick"', "Orrery Sync", "Quillfeather"]) expect(sent.system).toContain(term);
    // --model and --effort change only those.
    expect(notesEvalConfig(env, "anthropic/claude-haiku-5-5", "high")).toEqual({ ...service, model: "anthropic/claude-haiku-5-5", effort: "high" });
  });
});

describe("notes eval: a report can be graded again with no notes call", () => {
  const [c] = loadCases(ROOT, ["notes-standup"]);
  const kase = c!;
  // The standup notes of run A of the second paid check, Tamsin's section missing, with a reason nobody said.
  const RAW: SummaryDraft = {
    kind: "standup",
    topics: [
      { heading: "Okello", points: ["Done: the retry logic."] },
      { heading: "Brigid", points: ["Blocked: no access to the runner dashboard."] },
      { heading: "Yusra", points: ["Next: the settings page redesign."] },
    ],
    decisions: [{ text: "Ship 4.2 next Monday.", reason: { text: "Marketing asked for it.", evidence: { ts: "00:02:48", quote: "marketing asked for a monday release" } }, status: "firm", rejected: [], evidence: { ts: "00:02:48", quote: "Then 4.2 moves to next Monday" } }],
    actionItems: [],
    declined: [],
    openQuestions: [],
    tldr: "t",
  };
  const SPEAKERS = { people: [{ name: "Tamsin", points: [{ text: "Done: reviewed the Q1 roadmap draft.", evidence: { ts: "00:02:18", quote: "I reviewed the Q1 roadmap draft yesterday" } }] }] };
  const llm = kase.checks.filter((k) => k.type === "llm");
  const verdicts = llm.map((k) => ({ id: k.id, type: "llm" as const, desc: k.desc, pass: true, reason: "stored" }));

  it("keeps the raw answers and the wall time of each notes call in the report", async () => {
    const raw = { draft: RAW, speakers: null };
    const run = await runNotesEval([kase], ["transcript"], {
      summarize: async () => ({ summary: NOTES, markdown: "m", usage: emptyUsage(), model: "fake", raw }),
      judge: async () => ({ results: [], unsupported: [], usage: emptyUsage() }),
      stateFor: () => null,
    });
    expect(run.reports[0]!.raw).toEqual(raw);
    expect(run.reports[0]!.notesMs).toBeGreaterThanOrEqual(0);
  });

  it("--from starts from the stored raw answer, so a new check in code is graded without a notes call", () => {
    // The notes as an older version of the code stored them: the reason kept, Tamsin left out.
    const old = groundSummary({ ...RAW, decisions: [{ ...RAW.decisions[0]!, reason: null }] }, kase.transcript, summaryContext({ title: kase.title, transcript: kase.transcript, state: null, date: "2026-11-17" }));
    old.decisionDetails[0]!.reason = "Marketing asked for it.";
    const report: NotesReport = {
      name: kase.name, arm: "transcript", stateFile: null, results: verdicts, passed: verdicts.length, total: kase.checks.length, unsupported: [],
      evidence: { items: 1, verified: 1 }, usage: { summary: emptyUsage(), judge: emptyUsage() }, model: "m", summary: old, markdown: summaryMarkdown(kase.title, old), raw: { draft: RAW, speakers: SPEAKERS },
    };
    const [g] = planStored([kase], [report], ["transcript"], "anthropic/claude-sonnet-5-5").grades;
    // Today's checks on the raw answer: the reason's quote is not in the transcript, and Tamsin gets the stored follow-up's point.
    expect(g!.summary.decisionDetails[0]).toMatchObject({ text: "Ship 4.2 next Monday.", reason: null });
    expect(g!.summary.topics.at(-1)).toEqual({ heading: "Tamsin", points: ["Done: reviewed the Q1 roadmap draft."] });
    expect(g!.reuse).toBeNull();
    expect(g!.raw).toEqual(report.raw);
    // With no stored follow-up answer, the visible line, not a model call.
    const [h] = planStored([kase], [{ ...report, raw: { draft: RAW, speakers: null } }], ["transcript"], "anthropic/claude-sonnet-5-5").grades;
    expect(h!.summary.topics.at(-1)!.points[0]).toMatch(/^Tamsin spoke for 40% of the words, and these notes have nothing from them/);
  });

  it("--rejudge judges notes that came out the same, to measure the judge apart from the notes", () => {
    const summary = groundSummary(RAW, kase.transcript, summaryContext({ title: kase.title, transcript: kase.transcript, state: null, date: "2026-11-17" }));
    const fixed = withSpeakers(summary, kase.transcript, missingSpeakers(summary, kase.transcript), SPEAKERS);
    const report: NotesReport = {
      name: kase.name, arm: "transcript", stateFile: null, results: verdicts, passed: verdicts.length, total: kase.checks.length, unsupported: [],
      evidence: { items: 1, verified: 1 }, usage: { summary: emptyUsage(), judge: emptyUsage() }, model: "m", summary: fixed, markdown: summaryMarkdown(kase.title, fixed), raw: { draft: RAW, speakers: SPEAKERS },
    };
    const [same] = planStored([kase], [report], ["transcript"], "anthropic/claude-sonnet-5-5").grades;
    expect(same!.reuse).not.toBeNull();
    const [again] = planStored([kase], [report], ["transcript"], "anthropic/claude-sonnet-5-5", { rejudge: true }).grades;
    expect(again!.reuse).toBeNull();
    expect(again!.why).toEqual(["judged again (--rejudge)"]);
    expect(again!.summary).toEqual(same!.summary);
  });

  it("stops every later call once the account's usage limit is reached", async () => {
    let calls = 0;
    const call = stopAtUsageLimit(async (n: number) => {
      calls++;
      if (n === 2) throw new Error("You have reached your specified API usage limits.");
      return n;
    });
    expect(await call(1)).toBe(1);
    await expect(call(2)).rejects.toThrow(/usage limits/);
    await expect(call(3)).rejects.toThrow(/^stopped: You have reached/);
    expect(calls).toBe(2);
  });
});
