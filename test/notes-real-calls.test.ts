/**
 * The notes code on the repo's real eval transcripts, with a fake model that returns the draft
 * the paid checks' model wrote (out/notes-first-measurement.md, out/notes-first-measurement-2.md).
 * Whether someone took a task on or turned it down is the model's call; code checks the quote and
 * who said it, and never takes a commitment away. No network.
 */
import { resolve } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { setModelFactory } from "../src/agent/llm.js";
import { missingSpeakers, Summarizer, type SummaryDraft, type SummaryResult } from "../src/agent/summary.js";
import { loadCases } from "../src/eval-notes.js";

const transcript = (name: string) => loadCases(resolve(import.meta.dirname, ".."), [name])[0]!.transcript;
const ev = (ts: string, quote: string) => ({ ts, quote });
const item = (task: string, owner: string | null, due: string | null, evidence: { ts: string; quote: string }) => ({ task, owner, due, dueSaid: due, evidence });
const draft = (d: Partial<SummaryDraft>): SummaryDraft => ({ kind: "design", topics: [], decisions: [], actionItems: [], declined: [], openQuestions: [], tldr: "t", ...d });

/** One notes call with a fake model that answers `d`. */
async function notes(name: string, d: SummaryDraft): Promise<SummaryResult> {
  const model = new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [{ type: "text", text: JSON.stringify(d) }],
      finishReason: { unified: "stop", raw: "end_turn" },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
      warnings: [],
    }),
  });
  setModelFactory(() => model);
  return new Summarizer({ model: "anthropic/claude-sonnet-5-5", effort: "medium" }).run({ title: name, transcript: transcript(name), state: null });
}

afterEach(() => setModelFactory(null));

describe("an owner is confirmed when the line the model cites is the owner's own", () => {
  it("adv-interleaved: Sana's offer at 00:14:40 confirms her; Eli's hand-over at 00:14:50 alone does not", async () => {
    const r = await notes(
      "adv-interleaved",
      draft({
        actionItems: [
          // What the model wrote in both runs at today's prompt.
          item("Run the export load test (benchmark) to tune worker concurrency.", "Sana", "next Tuesday", ev("00:14:40", "I can do benchmark instead")),
          // What it wrote at the first check's prompt: the hand-over, said by Eli.
          item("Run the export load test.", "Sana", "next Tuesday", ev("00:14:50", "Sana owns export load test next Tuesday")),
          item("Complete the migration review.", "Eli", "Friday", ev("00:14:50", "I own migration review Friday.")),
          // Nobody took it; the cited line is Eli's.
          item("Add queue fairness instrumentation.", "Victor", null, ev("00:15:17", "No action assigned for that now.")),
        ],
      }),
    );
    expect(r.summary.actionItems.map((a) => [a.owner, a.committed, a.evidence?.speaker])).toEqual([
      ["Sana", true, "Sana"],
      ["Sana", false, "Eli"],
      ["Eli", true, "Eli"],
      ["Victor", false, "Eli"],
    ]);
    expect(r.markdown).toContain("- [ ] **Sana**: Run the export load test (benchmark)");
    expect(r.markdown).toContain("- [ ] **Sana** (assigned, not confirmed): Run the export load test. (due next Tuesday) `00:14:50`");
  });

  it("adv-asr-messy and adv-flipflop: a short yes is the owner's own line; a task given and never answered is not confirmed", async () => {
    const messy = await notes(
      "adv-asr-messy",
      draft({
        actionItems: [
          item("Follow up with security to confirm key rotation for encrypted storage on the bridges.", "Ivo", "Friday", ev("00:16:02", "I will check bridge disk encryption by Friday")),
          item("Validate duplicate and out-of-order replay against the Kafka consumer.", "Pavel", "next Tuesday", ev("00:15:41", "yep next Tuesday")),
        ],
      }),
    );
    expect(messy.summary.actionItems.map((a) => [a.owner, a.committed])).toEqual([
      ["Ivo", true],
      ["Pavel", true],
    ]);
    const flip = await notes(
      "adv-flipflop",
      draft({
        actionItems: [
          // Lena asks Omar at 00:13:38 and he never says yes.
          item("Write the cache invalidation note.", "Omar", "Friday", ev("00:13:38", "Omar, write cache invalidation?")),
          item("Write the cache invalidation note.", "Lena", "Friday", ev("00:13:53", "I will own invalidation note by Friday.")),
          item("Benchmark object fetch latency.", "Priya", "next Monday", ev("00:13:29", "I can do it by next Monday.")),
        ],
      }),
    );
    expect(flip.summary.actionItems.map((a) => [a.owner, a.committed])).toEqual([
      ["Omar", false],
      ["Lena", true],
      ["Priya", true],
    ]);
  });
});

describe("a commitment is never taken away, and a decline is shown only when it was said by the person", () => {
  it("notes-customer-call: Dov's two commitments that also hedge stay his action items (runs A and B)", async () => {
    const r = await notes(
      "notes-customer-call",
      draft({
        kind: "customer",
        actionItems: [
          // 00:01:30, after "I don't want to promise a date on the call".
          item("Send a timeline for the per-depot CSV export", "Dov", "next Wednesday", ev("00:01:30", "I'll send you a timeline by next Wednesday.")),
          // 00:02:36, ending "I don't want to guess".
          item("Check whether backups and the log archive are stored in the EU", "Dov", null, ev("00:02:36", "I need to check that, I don't want to guess.")),
        ],
      }),
    );
    expect(r.summary.actionItems.map((a) => [a.task, a.owner, a.committed, a.evidence?.ts])).toEqual([
      ["Send a timeline for the per-depot CSV export", "Dov", true, "00:01:30"],
      ["Check whether backups and the log archive are stored in the EU", "Dov", true, "00:02:36"],
    ]);
    expect(r.summary.declined).toEqual([]);
    expect(r.markdown).not.toContain("declined");
  });

  it("unseen-meeting: Celeste takes the capacity plan and turns down the failure-code mapping in one line (00:11:37)", async () => {
    const r = await notes(
      "unseen-meeting",
      draft({
        actionItems: [item("Bring the pilot capacity plan with GPU cost data from finance", "Celeste", "Friday", ev("00:11:37", "I'll take the pilot capacity plan."))],
        declined: [{ task: "Own the encoder's failure-code mapping", by: "Celeste", evidence: ev("00:11:37", "I can't own the encoder's failure-code mapping, though") }],
      }),
    );
    expect(r.summary.actionItems.map((a) => [a.owner, a.committed, a.due])).toEqual([["Celeste", true, "Friday"]]);
    expect(r.summary.declined.map((d) => [d.by, d.task, d.evidence?.ts])).toEqual([["Celeste", "Own the encoder's failure-code mapping", "00:11:37"]]);
  });

  it("adv-flipflop: Omar's refusal at 00:13:44 is declined and Lena owns the note; a decline nobody in the call said becomes a task", async () => {
    const r = await notes(
      "adv-flipflop",
      draft({
        actionItems: [item("Write the cache invalidation note.", "Lena", "Friday", ev("00:13:53", "I will own invalidation note by Friday."))],
        declined: [
          { task: "Write the cache invalidation note.", by: "Omar", evidence: ev("00:13:44", "No, I cannot take another action this week.") },
          // Nobody by that name was in the call or named in it, and the line is Omar's.
          { task: "Order lunch.", by: "Yusra", evidence: ev("00:13:44", "No, I cannot take another action this week.") },
          // Lena's words, not Priya's: not shown as Priya's refusal.
          { task: "Review the note.", by: "Priya", evidence: ev("00:13:53", "I will own invalidation note by Friday.") },
        ],
      }),
    );
    expect(r.summary.declined).toEqual([{ task: "Write the cache invalidation note.", by: "Omar", evidence: { ts: "00:13:44", speaker: "Omar", quote: "No, I cannot take another action this week." } }]);
    expect(r.summary.actionItems.map((a) => [a.task, a.owner, a.committed])).toEqual([
      ["Write the cache invalidation note.", "Lena", true],
      ["Order lunch.", null, false],
      ["Review the note.", "Priya", false],
    ]);
    expect(r.markdown).toContain("## Declined\n\n- **Omar** declined: Write the cache invalidation note. `00:13:44`");
  });

  it("adv-interleaved: Victor's refusal at 00:15:09 is declined when the model says so; an action item on it is never removed", async () => {
    const refusal = ev("00:15:09", "I will not take queue fairness instrumentation this sprint.");
    const declinedByVictor = { task: "Queue fairness instrumentation this sprint", by: "Victor", evidence: refusal };
    // Today's prompt: the model lists the refusal and makes no task of it.
    const today = await notes("adv-interleaved", draft({ declined: [declinedByVictor] }));
    expect(today.summary.declined).toMatchObject([{ by: "Victor", evidence: { ts: "00:15:09", speaker: "Victor" } }]);
    expect(today.summary.actionItems).toEqual([]);
    // The first check's prompt had no declined list: the model wrote a task with no owner. It stays one.
    const old = await notes("adv-interleaved", draft({ actionItems: [item("Add instrumentation for queue fairness across organizations.", null, null, refusal)] }));
    expect(old.summary.actionItems.map((a) => [a.owner, a.committed])).toEqual([[null, false]]);
    expect(old.summary.declined).toEqual([]);
    // The model contradicts itself on the same words: the task stays, not confirmed, and nobody is shown as declining.
    const both = await notes("adv-interleaved", draft({ actionItems: [item("Add queue fairness instrumentation.", "Victor", null, refusal)], declined: [declinedByVictor] }));
    expect(both.summary.actionItems.map((a) => [a.owner, a.committed])).toEqual([["Victor", false]]);
    expect(both.summary.declined).toEqual([]);
  });
});

/**
 * The team's calls mix Hindi and English. Names are made up. A word list cannot tell "koi tension
 * nahi" from a refusal; who said the cited line it can be told for certain.
 */
describe("Hindi and English mixed", () => {
  const at = (t: number) => new Date(t * 1000).toISOString().slice(11, 19);
  const said = (t: number, speaker: string, text: string) => ({ t, ts: at(t), speaker, text });
  const CALL = [
    said(10, "Meher", "Ishaan, vendor list ka kya status hai? Kisi ko ye lena padega."),
    said(25, "Ishaan", "Main abhi promise nahi kar sakta, lekin vendor list Wednesday tak bhej dunga."),
    said(40, "Meher", "Theek hai. Aur billing migration, Kabir?"),
    said(52, "Kabir", "Sorry yaar, I can try next sprint, abhi mere se ye migration nahi hoga."),
    said(65, "Meher", "Okay, billing migration main le leti hoon, Friday tak."),
    said(80, "Tara", "Haan main kar dungi, koi tension nahi, Friday tak login fix ka PR ready."),
    said(95, "Ishaan", "मैं deadline miss नहीं होने दूँगा, migration script कल तक ready कर दूँगा।"),
  ];
  const run = async (d: Partial<SummaryDraft>) => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text: JSON.stringify(draft({ kind: "planning", ...d })) }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        warnings: [],
      }),
    });
    setModelFactory(() => model);
    return (await new Summarizer({ model: "anthropic/claude-sonnet-5-5", effort: "medium" }).run({ title: "Hinglish planning", transcript: CALL, state: null, date: "2026-11-17" })).summary;
  };

  it("an acceptance, one with a hedge, and one with a negation in Devanagari stay confirmed tasks", async () => {
    const s = await run({
      actionItems: [
        item("Send the vendor list", "Ishaan", "Wednesday", ev("00:00:25", "lekin vendor list Wednesday tak bhej dunga")),
        item("Have the login fix PR ready", "Tara", "Friday", ev("00:01:20", "Haan main kar dungi, koi tension nahi")),
        { ...item("Have the migration script ready", "Ishaan", "tomorrow", ev("00:01:35", "migration script कल तक ready कर दूँगा")), dueSaid: "कल तक" },
      ],
    });
    expect(s.actionItems.map((a) => [a.owner, a.committed, a.dueDate])).toEqual([
      ["Ishaan", true, "2026-11-18"],
      ["Tara", true, "2026-11-20"],
      ["Ishaan", true, "2026-11-18"],
    ]);
    expect(s.declined).toEqual([]);
  });

  it("a refusal is declined when the model says so, and is never read as a yes", async () => {
    const refused = await run({
      actionItems: [item("Do the billing migration", "Meher", "Friday", ev("00:01:05", "billing migration main le leti hoon"))],
      declined: [{ task: "Do the billing migration", by: "Kabir", evidence: ev("00:00:52", "abhi mere se ye migration nahi hoga") }],
    });
    expect(refused.declined.map((d) => [d.by, d.evidence?.speaker])).toEqual([["Kabir", "Kabir"]]);
    expect(refused.actionItems.map((a) => [a.owner, a.committed])).toEqual([["Meher", true]]);
    // A model that gave the task to Kabir from Meher's ask: "I can try" and "migration" in his refusal do not confirm him.
    const asked = await run({ actionItems: [item("Do the billing migration", "Kabir", null, ev("00:00:40", "Aur billing migration, Kabir?"))] });
    expect(asked.actionItems.map((a) => [a.owner, a.committed])).toEqual([["Kabir", false]]);
  });
});

describe('a decision made "for now" or "not yet" is tentative, whatever the model called it', () => {
  it("long-60: Redis at 00:43:00 \"do not add it yet\"; adv-interleaved: reads on the primary \"for now\" at 00:07:16", async () => {
    const dec = (text: string, status: "firm" | "tentative", e: { ts: string; quote: string }) => ({ text, reason: null, status, rejected: [], evidence: e });
    const long60 = await notes(
      "long-60",
      draft({
        decisions: [
          dec("Do not add Redis for current readings.", "firm", ev("00:43:00", "Redis has not helped in the test, so do not add it yet.")),
          dec("Drop Kafka and the consumer; the ingest API writes to TimescaleDB through a durable local batch writer.", "firm", ev("00:52:00", "Reverse the accepted Kafka choice; the ingest API writes to TimescaleDB")),
        ],
      }),
    );
    expect(long60.summary.decisionDetails.map((d) => d.status)).toEqual(["tentative", "firm"]);
    // The version 1 strings are unchanged.
    expect(long60.summary.decisions[0]).toBe("Do not add Redis for current readings.");
    expect(long60.markdown).toContain("- Do not add Redis for current readings. (tentative) `00:43:00`");

    const interleaved = await notes(
      "adv-interleaved",
      draft({
        decisions: [
          dec("Keep export reads on the primary database for now.", "firm", ev("00:07:16", "Keep reads on primary for now; no replica decision.")),
          dec("Use a separate schema per organization for v1, with migration tooling.", "firm", ev("00:10:42", "Choose schema per org for v1, with migration tooling.")),
        ],
      }),
    );
    expect(interleaved.summary.decisionDetails.map((d) => d.status)).toEqual(["tentative", "firm"]);

    // "temporary" describes the service, not the decision: it stays firm.
    const long120 = await notes(
      "long-120",
      draft({ decisions: [dec("Drop the temporary bundle-diff service.", "firm", ev("01:55:00", "The temporary bundle-diff service is no longer needed"))] }),
    );
    expect(long120.summary.decisionDetails.map((d) => d.status)).toEqual(["firm"]);
  });

  it("the prompt asks for it, and for an accepted proposal to be called accepted", async () => {
    const { summaryRequest } = await import("../src/agent/summary.js");
    const { system } = summaryRequest({ model: "anthropic/claude-sonnet-5-5", effort: "medium" }, { title: "t", transcript: transcript("long-60"), state: null });
    expect(system).toContain('("keep reads on the primary for now", "do not add it yet")');
    expect(system).toContain("Once a change was accepted, do not call it a proposal.");
  });
});

/** A notes call whose fake model answers each request with the next of `answers` (the notes, then the follow-up), and fails when it runs out. */
async function notesSeq(name: string, answers: unknown[]): Promise<{ result: SummaryResult; prompts: string[] }> {
  const prompts: string[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (opts) => {
      prompts.push(JSON.stringify(opts.prompt));
      const next = answers.shift();
      if (next === undefined) throw new Error("overloaded");
      return {
        content: [{ type: "text", text: JSON.stringify(next) }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 3, reasoning: 2 } },
        warnings: [],
      };
    },
  });
  setModelFactory(() => model);
  const result = await new Summarizer({ model: "anthropic/claude-sonnet-5-5", effort: "medium" }).run({ title: name, transcript: transcript(name), state: null });
  return { result, prompts };
}

describe("a decision's reason stays only with a quote code finds in the transcript", () => {
  // long-60, run A of the second paid check: the decisions and reasons the model wrote, now with the line each reason was said in.
  const dec = (text: string, reason: { text: string; evidence: { ts: string; quote: string } } | null, e: { ts: string; quote: string }) => ({ text, reason, status: "firm" as const, rejected: [], evidence: e });
  const KAFKA = "Drop Kafka and the consumer; the ingest API writes to TimescaleDB through a durable local batch writer.";
  const FLEET = "Remove the fleet-enrollment service from the target architecture; provisioning stays in the existing device registry.";

  it("long-60: a reason said in the call is kept with its line; one whose quote nobody said is dropped and the decision stays", async () => {
    const r = await notes(
      "long-60",
      draft({
        decisions: [
          dec(KAFKA, { text: "Replay measurements showed Kafka is not justified for this volume and the team cannot support it.", evidence: ev("00:52:00", "Kafka is not justified for this volume") }, ev("00:52:00", "Reverse the accepted Kafka choice")),
          dec("Do not add Redis for now.", { text: "The load test has a long tail and Redis has not helped in the test.", evidence: ev("00:43:00", "The load test has a long tail") }, ev("00:43:00", "Redis has not helped in the test, so do not add it yet")),
          // A reason nobody gave, with a quote the model made up for it.
          dec(FLEET, { text: "The service is no longer needed.", evidence: ev("00:59:00", "the service is no longer needed") }, ev("00:59:00", "remove fleet enrollment from the target architecture")),
        ],
      }),
    );
    expect(r.summary.decisionDetails.map((d) => [d.reason, d.reasonEvidence?.ts ?? null, d.reasonEvidence?.speaker ?? null])).toEqual([
      ["Replay measurements showed Kafka is not justified for this volume and the team cannot support it.", "00:52:00", "Cal"],
      ["The load test has a long tail and Redis has not helped in the test.", "00:43:00", "Noor"],
      [null, null, null],
    ]);
    // Every decision stays, with its own quote checked as before.
    expect(r.summary.decisions).toEqual([KAFKA, "Do not add Redis for now.", FLEET]);
    expect(r.summary.decisionDetails.every((d) => d.evidence)).toBe(true);
    expect(r.markdown).toContain("  - Why: Replay measurements showed Kafka is not justified for this volume and the team cannot support it. `00:52:00`");
    expect(r.markdown).not.toContain("The service is no longer needed.");
  });

  it("code checks that the words were said, not that they are a reason: the restated reason with Noor's line at 00:57:00 is kept", async () => {
    const r = await notes("long-60", draft({ decisions: [dec(FLEET, { text: "The service is no longer needed.", evidence: ev("00:57:00", "We also no longer need the fleet-enrollment service") }, ev("00:59:00", "remove fleet enrollment from the target architecture"))] }));
    expect(r.summary.decisionDetails[0]).toMatchObject({ reason: "The service is no longer needed.", reasonEvidence: { ts: "00:57:00", speaker: "Noor" } });
  });
});

describe("a standup speaker the notes left out", () => {
  // notes-standup, run A of the second paid check: Tamsin (40% of the words) has no section; her update at 00:02:18 is missing.
  const RUN_A_TOPICS = [
    { heading: "Okello", points: ["Done: finished and merged the retry logic for the invoice export.", "Next: CSV column mapping, splitting the tax column in two as finance asked.", "Next: a build for finance to try by Thursday; not blocked."] },
    { heading: "Brigid", points: ["Done: spent yesterday on the flaky login test, which fails about one run in ten on CI and never locally.", "Next: keep working on the flaky test, with Yusra pairing after lunch.", "Blocked: no access to the CI runner dashboard; Lorcan owns the runners."] },
    { heading: "Yusra", points: ["Done: onboarding email copy is finished and with legal.", "Next: start the settings page redesign.", "Blocked: needs the final plan names, Team or Plus for the middle plan, to finish the pricing table; will use a placeholder meanwhile."] },
  ];
  // Her name is in an action item, so "named nowhere in the notes" would not have caught it.
  const RUN_A = draft({ kind: "standup", topics: RUN_A_TOPICS, actionItems: [item("Message Lorcan about adding Brigid to the runner dashboard", "Tamsin", "today", ev("00:01:19", "I'll message him after this."))] });
  const TAMSIN = {
    people: [
      {
        name: "Tamsin",
        points: [
          { text: "Done: reviewed the Q1 roadmap draft.", evidence: ev("00:02:18", "I reviewed the Q1 roadmap draft yesterday") },
          { text: "Next: in interviews most of the afternoon.", evidence: ev("00:02:18", "today I'm in interviews most of the afternoon") },
          // Okello's words, not hers: not kept.
          { text: "Done: merged the retry logic.", evidence: ev("00:00:20", "Yesterday I finished the retry logic") },
        ],
      },
    ],
  };

  it("finds Tamsin in run A and nobody in run B, and checks only standups", () => {
    const lines = transcript("notes-standup");
    const missing = missingSpeakers(RUN_A, lines);
    expect(missing.map((m) => [m.name, Math.round(m.share * 100)])).toEqual([["Tamsin", 40]]);
    // Run B had a section for each of the four.
    expect(missingSpeakers({ kind: "standup", topics: [...RUN_A_TOPICS, { heading: "Tamsin", points: ["Done: reviewed the Q1 roadmap draft."] }] }, lines)).toEqual([]);
    expect(missingSpeakers({ ...RUN_A, kind: "design" }, lines)).toEqual([]);
  });

  it("one follow-up call sees only her lines; points whose quote is in her own lines are merged", async () => {
    const { result, prompts } = await notesSeq("notes-standup", [RUN_A, TAMSIN]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("[00:02:18] Mine: I reviewed the Q1 roadmap draft yesterday");
    expect(prompts[1]).not.toContain("Yesterday I finished the retry logic");
    expect(result.summary.topics.at(-1)).toEqual({ heading: "Tamsin", points: ["Done: reviewed the Q1 roadmap draft.", "Next: in interviews most of the afternoon."] });
    // Both calls are in the usage, thinking included, and the raw answers are kept for --from.
    expect(result.usage).toMatchObject({ calls: 2, thinkingTokens: 4 });
    expect(result.raw).toEqual({ draft: RUN_A, speakers: TAMSIN });
    // Kurama's fields keep their shape.
    expect(result.summary.topics.every((t) => typeof t.heading === "string" && t.points.every((p) => typeof p === "string"))).toBe(true);
  });

  it("when the follow-up call fails, the notes say she spoke and they have nothing from her", async () => {
    const { result, prompts } = await notesSeq("notes-standup", [RUN_A]);
    expect(prompts).toHaveLength(2);
    expect(result.summary.topics.at(-1)).toEqual({ heading: "Tamsin", points: ["Tamsin spoke for 40% of the words, and these notes have nothing from them. See the transcript."] });
    expect(result.markdown).toContain("### Tamsin\n\n- Tamsin spoke for 40% of the words");
    expect(result.raw!.speakers).toBeNull();
  });

  it("no follow-up call when nobody is left out", async () => {
    const { prompts } = await notesSeq("notes-standup", [{ ...RUN_A, topics: [...RUN_A_TOPICS, { heading: "Tamsin", points: ["Done: reviewed the Q1 roadmap draft."] }] }]);
    expect(prompts).toHaveLength(1);
  });
});
