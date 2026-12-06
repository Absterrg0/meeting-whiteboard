/**
 * The notes written after a call (src/agent/summary.ts), version 2: what the checks in code do
 * to a model's draft, the page as markdown, and the fields other programs parse by name. The
 * model is a mock; no network.
 */
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { localDate, resolveDue, weekdayOf } from "../src/agent/dates.js";
import { setModelFactory } from "../src/agent/llm.js";
import { coverageNote, groundSummary, sizeFor, Summarizer, summaryConfigFromEnv, summaryMarkdown, summaryRequest, unverifiedCount, type MeetingSummary, type SummaryDraft } from "../src/agent/summary.js";
import { ground, normalize, quoteMatches } from "../src/core/grounding.js";
import { emptyState, formatTs } from "../src/core/types.js";

const line = (t: number, speaker: string, text: string) => ({ t, ts: formatTs(t), speaker, text });

/** A Tuesday standup. Lorcan is talked about and never speaks. */
const STANDUP = [
  line(15, "Okello", "Yesterday I finished the retry logic. I'll have a build they can try by Thursday."),
  line(47, "Brigid", "I'm blocked on the CI logs, I don't have access to the runner dashboard."),
  line(79, "Tamsin Hale", "OK. Lorcan should add Brigid to the runner dashboard when he's back."),
  line(125, "Tamsin Hale", "That's not decided. I'll ask marketing and tell you tomorrow."),
  line(168, "Tamsin Hale", "Then 4.2 moves to next Monday, the login test is too flaky for a Friday. Okello, can you update the release calendar?"),
  line(175, "Okello", "Will do, today."),
  line(182, "Tamsin Hale", "Somebody should write that note to support, we can sort out who later."),
];
const CTX = { date: "2026-11-17", attendees: ["Okello", "Brigid", "Tamsin Hale"], durationSec: 197, coverage: { lines: 7, failedUtterances: 0, transcript: "final" as const } };

const ev = (ts: string, quote: string) => ({ ts, quote });
const DRAFT: SummaryDraft = {
  kind: "standup",
  topics: [
    { heading: " Okello ", points: ["Done: the retry logic.", " "] },
    { heading: "Empty", points: [] },
  ],
  decisions: [
    { text: " Ship 4.2 next Monday instead of Friday. ", reason: { text: "The login test is flaky.", evidence: ev("00:02:48", "the login test is too flaky") }, status: "firm", rejected: ["Friday: a break would be fixed on the weekend", ""], evidence: ev("00:02:48", "Then 4.2 moves to next Monday") },
    // The model made the quote up: nobody said this. The reason's quote was not said either.
    { text: "Move the standup to 10:00.", reason: { text: "Mornings are busy.", evidence: ev("00:01:00", "mornings are too busy for us") }, status: "tentative", rejected: [], evidence: ev("00:01:00", "let's move the standup to ten") },
    { text: "  ", reason: null, status: "firm", rejected: [], evidence: ev("00:00:00", "x") },
  ],
  actionItems: [
    // Okello took it on himself: the cited line is his.
    { task: "Update the release calendar", owner: "Okello", due: "today", dueSaid: "today", evidence: ev("00:02:55", "Will do, today") },
    // Given to someone who was not in the call.
    { task: "Add Brigid to the runner dashboard", owner: "Lorcan", due: null, dueSaid: null, evidence: ev("00:01:19", "Lorcan should add Brigid to the runner dashboard") },
    // "Tamsin" for the speaker "Tamsin Hale"; "tomorrow" was said.
    { task: "Ask marketing about the plan name", owner: "Tamsin", due: "tomorrow", dueSaid: "tomorrow", evidence: ev("00:02:05", "I'll ask marketing and tell you tomorrow") },
    // Agreed, nobody took it.
    { task: "Write the note to support", owner: null, due: null, dueSaid: null, evidence: ev("00:03:02", "Somebody should write that note to support") },
    // Nobody named Yusra, and "next week" was never said.
    { task: "Order lunch", owner: "Yusra", due: "next week", dueSaid: "next week", evidence: ev("00:03:02", "we can sort out who later") },
    // A real line, but the model cited a time far from it and tidied the words.
    { task: "Send finance a build", owner: "Okello", due: "Thursday", dueSaid: "by Thursday", evidence: ev("00:20:00", "I will have a build for them to try on Thursday") },
    { task: "", owner: null, due: null, dueSaid: null, evidence: ev("00:00:00", "x") },
  ],
  declined: [],
  openQuestions: ["", "Is the middle plan called Team or Plus?"],
  tldr: "  The release moves to Monday.  ",
};

describe("notes: the draft checked against the transcript", () => {
  const s = groundSummary(DRAFT, STANDUP, CTX);

  it("looks every quote up in the transcript; an item whose quote is not there is kept and marked", () => {
    expect(s.decisionDetails.map((d) => [d.text, d.evidence])).toEqual([
      ["Ship 4.2 next Monday instead of Friday.", { ts: "00:02:48", speaker: "Tamsin Hale", quote: "Then 4.2 moves to next Monday" }],
      ["Move the standup to 10:00.", null],
    ]);
    const byTask = Object.fromEntries(s.actionItems.map((a) => [a.task, a]));
    expect(byTask["Update the release calendar"]!.evidence).toEqual({ ts: "00:02:55", speaker: "Okello", quote: "Will do, today" });
    // A wrong timestamp and reworded quote: not accepted as evidence.
    expect(byTask["Send finance a build"]!.evidence).toBeNull();
    expect(unverifiedCount(s)).toBe(2);
    // The timestamp is the line the quote was found in, also when the model cited a neighbour.
    const off = groundSummary({ ...DRAFT, decisions: [{ ...DRAFT.decisions[0]!, evidence: ev("00:02:55", "Then 4.2 moves to next Monday") }], actionItems: [] }, STANDUP, CTX);
    expect(off.decisionDetails[0]!.evidence).toMatchObject({ ts: "00:02:48", speaker: "Tamsin Hale" });
  });

  it("an owner counts as committed only when they took it on in their own words", () => {
    expect(s.actionItems.map((a) => [a.task, a.owner, a.committed])).toEqual([
      ["Update the release calendar", "Okello", true],
      // Named in the call, never agreed: kept as the owner, flagged.
      ["Add Brigid to the runner dashboard", "Lorcan", false],
      ["Ask marketing about the plan name", "Tamsin", true],
      ["Write the note to support", null, false],
      // Nobody said "Yusra": the owner is not invented.
      ["Order lunch", null, false],
      // Okello is a speaker, but the evidence did not hold, so nothing shows that he took it on.
      ["Send finance a build", "Okello", false],
    ]);
  });

  it("keeps a due date that was said and resolves it from the day of the call", () => {
    expect(s.actionItems.map((a) => [a.task, a.due, a.dueDate])).toEqual([
      ["Update the release calendar", "today", "2026-11-17"],
      ["Add Brigid to the runner dashboard", null, null],
      ["Ask marketing about the plan name", "tomorrow", "2026-11-18"],
      ["Write the note to support", null, null],
      // "next week" was never said.
      ["Order lunch", null, null],
      ["Send finance a build", "Thursday", "2026-11-19"],
    ]);
    // Without a date for the call the words stay and nothing is resolved.
    expect(groundSummary(DRAFT, STANDUP, { ...CTX, date: null }).actionItems[0]).toMatchObject({ due: "today", dueDate: null });
  });

  it("drops empty entries, trims, and carries what code knows about the call", () => {
    expect(s).toMatchObject({ version: 2, kind: "standup", tldr: "The release moves to Monday.", date: "2026-11-17", attendees: ["Okello", "Brigid", "Tamsin Hale"], durationSec: 197, nextSteps: [] });
    expect(s.topics).toEqual([{ heading: "Okello", points: ["Done: the retry logic."] }]);
    expect(s.decisionDetails[0]).toMatchObject({ reason: "The login test is flaky.", reasonEvidence: { ts: "00:02:48", speaker: "Tamsin Hale" }, status: "firm", rejected: ["Friday: a break would be fixed on the weekend"] });
    // A reason whose quote nobody said is dropped; the decision stays.
    expect(s.decisionDetails[1]).toMatchObject({ text: "Move the standup to 10:00.", reason: null, reasonEvidence: null });
    expect(s.openQuestions).toEqual(["Is the middle plan called Team or Plus?"]);
    expect(s.coverage).toEqual({ lines: 7, failedUtterances: 0, transcript: "final" });
  });

  it("checks a Hindi call in its own script: quotes, and due dates said in Hindi", () => {
    const hindi = [
      line(10, "Okello", "हम अगले सोमवार को रिलीज़ करेंगे, शुक्रवार को नहीं।"),
      line(25, "Brigid", "ठीक है, मैं कल तक रिलीज़ कैलेंडर अपडेट कर दूँगी।"),
      line(40, "Okello", "और लॉर्कन रनर डैशबोर्ड का एक्सेस देगा।"),
    ];
    const g = groundSummary(
      {
        kind: "planning",
        topics: [],
        decisions: [
          { text: "Release next Monday, not Friday.", reason: null, status: "firm", rejected: [], evidence: ev("00:00:10", "हम अगले सोमवार को रिलीज़ करेंगे") },
          { text: "Hire two engineers.", reason: null, status: "firm", rejected: [], evidence: ev("00:00:10", "हम दो इंजीनियर रखेंगे") },
        ],
        actionItems: [
          { task: "Update the release calendar", owner: "Brigid", due: "tomorrow", dueSaid: "कल तक", evidence: ev("00:00:25", "मैं कल तक रिलीज़ कैलेंडर अपडेट कर दूँगी") },
          // The name is only in the transcript in Devanagari, so it cannot be looked up; the verified line stands in for it.
          { task: "Give access to the runner dashboard", owner: "Lorcan", due: null, dueSaid: null, evidence: ev("00:00:40", "लॉर्कन रनर डैशबोर्ड का एक्सेस देगा") },
          // No verified line and no such name anywhere: not kept.
          { task: "Book the room", owner: "Yusra", due: "Friday", dueSaid: "शनिवार", evidence: ev("00:00:40", "कमरा बुक कर दो") },
        ],
        declined: [],
        openQuestions: [],
        tldr: "The release moves.",
      },
      hindi,
      { ...CTX, date: "2026-11-17" },
    );
    expect(g.decisionDetails.map((d) => !!d.evidence)).toEqual([true, false]);
    expect(g.actionItems).toMatchObject([
      { owner: "Brigid", committed: true, due: "tomorrow", dueDate: "2026-11-18", evidence: { speaker: "Brigid" } },
      { owner: "Lorcan", committed: false, evidence: { ts: "00:00:40" } },
      { owner: null, due: null, dueDate: null, evidence: null },
    ]);
  });
});

describe("quote matching in any script", () => {
  it("compares Hindi word by word instead of treating every Hindi line as equal", () => {
    expect(normalize("हम अगले सोमवार को रिलीज़ करेंगे।")).toBe("हम अगले सोमवार को रिलीज़ करेंगे");
    expect(quoteMatches("अगले सोमवार को रिलीज़", "हम अगले सोमवार को रिलीज़ करेंगे, शुक्रवार को नहीं।")).toBe(true);
    expect(quoteMatches("हम दो इंजीनियर रखेंगे", "हम अगले सोमवार को रिलीज़ करेंगे, शुक्रवार को नहीं।")).toBe(false);
    const transcript = [{ t: 10, ts: "00:00:10", speaker: "A", text: "हम अगले सोमवार को रिलीज़ करेंगे", idx: 0 }];
    expect(ground("00:00:10", "हम दो इंजीनियर रखेंगे", transcript).ok).toBe(false);
    expect(ground("00:00:10", "अगले सोमवार को रिलीज़", transcript).ok).toBe(true);
    // English is unchanged, accents and mixed lines included.
    expect(normalize("We’re going with Redis — 99.9% uptime, $5.")).toBe("we're going with redis 99.9% uptime $5");
    expect(quoteMatches("deploy करेंगे Friday को", "हम deploy करेंगे Friday को, पक्का")).toBe(true);
  });
});

describe("due dates from the day of the call", () => {
  // 2026-11-17 is a Tuesday.
  const on = (due: string, date = "2026-11-17") => resolveDue(due, date);

  it("resolves the phrases that name one day", () => {
    expect(weekdayOf("2026-11-17")).toBe("Tuesday");
    expect(on("today")).toBe("2026-11-17");
    expect(on("by end of day")).toBe("2026-11-17");
    expect(on("Tomorrow")).toBe("2026-11-18");
    expect(on("tomorrow morning")).toBe("2026-11-18");
    expect(on("day after tomorrow")).toBe("2026-11-19");
    expect(on("in 3 days")).toBe("2026-11-20");
    expect(on("in two weeks")).toBe("2026-12-01");
    expect(on("Thursday")).toBe("2026-11-19");
    expect(on("by Friday")).toBe("2026-11-20");
    expect(on("this Friday")).toBe("2026-11-20");
    // The same weekday means next week's.
    expect(on("Tuesday")).toBe("2026-11-24");
    expect(on("Monday")).toBe("2026-11-23");
    expect(on("end of the week")).toBe("2026-11-20");
    expect(on("this week")).toBe("2026-11-20");
    expect(on("next week")).toBe("2026-11-27");
    expect(on("end of next week")).toBe("2026-11-27");
    expect(on("end of the month")).toBe("2026-11-30");
    expect(on("end of next month")).toBe("2026-12-31");
    expect(on("December 4th")).toBe("2026-12-04");
    expect(on("4 December")).toBe("2026-12-04");
    expect(on("the 3rd of December")).toBe("2026-12-03");
    expect(on("Dec 14, 2027")).toBe("2027-12-14");
    // A date already past this year is next year's.
    expect(on("January 15")).toBe("2027-01-15");
    expect(on("the 30th")).toBe("2026-11-30");
    expect(on("the 3rd")).toBe("2026-12-03");
    expect(on("2026-12-01")).toBe("2026-12-01");
  });

  it('"next <weekday>" resolves only when it cannot mean two days', () => {
    // Said on a Tuesday, the coming Monday is in next week either way.
    expect(on("next Monday")).toBe("2026-11-23");
    // Said on a Thursday: "next Wednesday" is the coming Wednesday, which is next week.
    expect(resolveDue("next Wednesday", "2026-11-12")).toBe("2026-11-18");
    // Said on a Tuesday, "next Friday" is this week's Friday to some and next week's to others.
    expect(on("next Friday")).toBeNull();
  });

  it("leaves everything else as words", () => {
    for (const vague of ["soon", "after the pilot", "early next week", "Q1", "before the launch", "sometime", "31 November", ""]) expect(on(vague), vague).toBeNull();
    // On a weekend "this week" is over.
    expect(resolveDue("end of the week", "2026-11-21")).toBeNull();
    expect(resolveDue("Friday", "not a date")).toBeNull();
  });

  it("takes the day of the call in the team's time zone", () => {
    // 20:30 UTC on the 16th is already the 17th in India.
    expect(localDate("2026-11-16T20:30:00Z", "UTC")).toBe("2026-11-16");
    expect(localDate("2026-11-16T20:30:00Z", "Asia/Kolkata")).toBe("2026-11-17");
  });
});

describe("notes: the page as markdown", () => {
  const md = summaryMarkdown("Team standup", groundSummary(DRAFT, STANDUP, { ...CTX, coverage: { lines: 7, failedUtterances: 2, transcript: "live" } }));

  it("puts what a reader acts on first: action items, decisions, open questions, then the key points", () => {
    expect(md.split("\n").filter((l) => l.startsWith("#"))).toEqual(["# Team standup", "## TL;DR", "## Action items", "## Decisions", "## Open questions", "## Key points", "### Okello"]);
    expect(md).toContain("Standup · 2026-11-17 · 3 min · Okello, Brigid, Tamsin Hale");
    expect(md).not.toContain("## Next steps");
  });

  it("shows owner, due date, the cited time, and what is not confirmed or not verified", () => {
    expect(md).toContain("- [ ] **Okello**: Update the release calendar (due today, 2026-11-17) `00:02:55`");
    expect(md).toContain("- [ ] **Lorcan** (assigned, not confirmed): Add Brigid to the runner dashboard `00:01:19`");
    expect(md).toContain("- [ ] Write the note to support `00:03:02`");
    expect(md).toContain("- [ ] **Okello** (assigned, not confirmed): Send finance a build (due Thursday, 2026-11-19) (quote not found in the transcript)");
    expect(md).toContain("- Ship 4.2 next Monday instead of Friday. `00:02:48`\n  - Why: The login test is flaky. `00:02:48`\n  - Not chosen: Friday: a break would be fixed on the weekend");
    expect(md).toContain("- Move the standup to 10:00. (tentative) (quote not found in the transcript)");
  });

  it("says so when part of the call could not be transcribed", () => {
    expect(md).toContain("_2 stretches of speech could not be transcribed, so these notes may miss parts of the call._");
    expect(coverageNote({ lines: 5, failedUtterances: 0, transcript: "live" })).toBeNull();
    expect(coverageNote({ lines: 5, failedUtterances: 1, transcript: "live" })).toMatch(/^1 stretch of speech/);
  });
});

describe("notes: what the model is asked", () => {
  it("tells it the day, the length and the speakers, and scales the size with the length of the call", () => {
    const short = summaryRequest({ model: "anthropic/claude-sonnet-5-5", effort: "medium" }, { title: "Standup", transcript: STANDUP, state: null, date: "2026-11-17" });
    expect(short.prompt).toContain("The call was on Tuesday 2026-11-17. It ran about 3 minutes, 7 transcript lines. Speakers: Okello, Brigid, Tamsin Hale.");
    expect(short.prompt).toContain("Write at most 3 topics (a standup has one per person, however many) and a TL;DR of 1 to 2 sentences.");
    expect(short.prompt).toContain("[00:02:55] Okello: Will do, today.");
    // Without a live doc there is no notes block at all.
    expect(short.prompt).not.toContain("<live_notes>");
    const withDoc = summaryRequest({ model: "anthropic/claude-sonnet-5-5", effort: "medium" }, { title: "Standup", transcript: STANDUP, state: emptyState(), durationSec: 2 * 3600 });
    expect(withDoc.prompt).toContain("<live_notes>");
    expect(withDoc.prompt).toContain("Write at most 12 topics");
    expect([5, 20, 45, 75, 120].map((m) => sizeFor(m * 60).topics)).toEqual([3, 5, 7, 9, 12]);
    // The day of the call comes from its start time in the team's time zone.
    const late = summaryRequest({ model: "anthropic/claude-sonnet-5-5", effort: "medium", timeZone: "Asia/Kolkata" }, { title: "t", transcript: STANDUP, state: null, startedAt: "2026-11-16T20:30:00Z" });
    expect(late.prompt).toContain("The call was on Tuesday 2026-11-17.");
  });

  it("covers a standup and a customer call as well as a design discussion, and asks for evidence", () => {
    const { system } = summaryRequest({ model: "anthropic/claude-sonnet-5-5", effort: "medium", vocabulary: "## Team vocabulary\n- Codex" }, { title: "t", transcript: STANDUP, state: null });
    for (const phrase of ["standup:", '"Done:", "Next:" or "Blocked:"', "customer:", "What they asked for", "What we committed to", "copied exactly from that line", "## Team vocabulary"]) expect(system).toContain(phrase);
  });

  it("defaults to Sonnet 5.5 at medium effort in UTC; SUMMARY_MODEL, SUMMARY_EFFORT, TEAM_TIMEZONE and the team vocabulary come from the env", () => {
    // No vocabulary file: only VOCAB, with made-up terms.
    const none = { ASR_VOCAB_FILE: "/nonexistent/vocabulary.txt" };
    expect(summaryConfigFromEnv(none)).toEqual({ model: "anthropic/claude-sonnet-5-5", effort: "medium", vocabulary: "", timeZone: "UTC" });
    const set = summaryConfigFromEnv({ ...none, SUMMARY_MODEL: "anthropic/claude-haiku-5-5", SUMMARY_EFFORT: "low", TEAM_TIMEZONE: "Asia/Kolkata", VOCAB: "Quillfeather = quill feather" });
    expect(set).toMatchObject({ model: "anthropic/claude-haiku-5-5", effort: "low", timeZone: "Asia/Kolkata" });
    expect(set.vocabulary).toContain("Quillfeather");
    expect(summaryConfigFromEnv({ ...none, SUMMARY_EFFORT: "high", TEAM_TIMEZONE: "Mars/Olympus" })).toMatchObject({ effort: "high", timeZone: "UTC" });
  });
});

describe("notes: one call, from the model's answer to the stored summary", () => {
  afterEach(() => setModelFactory(null));

  it("checks the model's draft and returns the stored shape and the page", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text: JSON.stringify(DRAFT) }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: { inputTokens: { total: 900, noCache: 900, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 700, text: 500, reasoning: 200 } },
        warnings: [],
      }),
    });
    setModelFactory(() => model);
    const r = await new Summarizer({ model: "anthropic/claude-sonnet-5-5", effort: "medium" }).run({ title: "Team standup", transcript: STANDUP, state: null, date: "2026-11-17", coverage: CTX.coverage });
    expect(r.model).toBe("anthropic/claude-sonnet-5-5");
    expect(r.summary.decisions).toEqual(["Ship 4.2 next Monday instead of Friday.", "Move the standup to 10:00."]);
    expect(r.summary.actionItems).toHaveLength(6);
    expect(unverifiedCount(r.summary)).toBe(2);
    expect(r.markdown).toContain("## Action items");
    // The model saw the transcript with its timestamps, which is what the quotes are checked against.
    const sent = JSON.stringify(model.doGenerateCalls[0]!.prompt);
    expect(sent).toContain("[00:02:48] Tamsin Hale: Then 4.2 moves to next Monday, the login test");
    // No live-notes block for a call without the live doc.
    expect(sent).not.toContain("<live_notes>");
  });
});

/**
 * Kurama reads summary.json by field name: boxcopy/meetings-watch.mjs (remember, taskLines) and
 * boxcopy/tools/tasks.mjs (addMeetingTasks, jobBrief). These are the reads it makes. The fields
 * must keep these names and types in every later version.
 */
describe("notes: the fields Kurama parses keep their names and types", () => {
  const stored = JSON.parse(JSON.stringify({ model: "anthropic/claude-sonnet-5-5", ...groundSummary(DRAFT, STANDUP, CTX) })) as MeetingSummary & { model: string };

  it("tldr, topics, decisions, actionItems, openQuestions and nextSteps are what version 1 had", () => {
    expect(typeof stored.tldr).toBe("string");
    expect(Array.isArray(stored.topics)).toBe(true);
    for (const t of stored.topics) {
      expect(typeof t.heading).toBe("string");
      expect(t.points.every((p) => typeof p === "string")).toBe(true);
    }
    // meetings-watch.mjs: summary.decisions.map((d) => `  - ${d}`); tasks.mjs: clean(d, 300).
    expect(stored.decisions.length).toBeGreaterThan(0);
    expect(stored.decisions.every((d) => typeof d === "string")).toBe(true);
    // tasks.mjs: clean(a.task), personFor(a.owner), clean(a.due).
    for (const a of stored.actionItems) {
      expect(typeof a.task).toBe("string");
      expect(a.owner === null || typeof a.owner === "string").toBe(true);
      expect(a.due === null || typeof a.due === "string").toBe(true);
    }
    expect(stored.openQuestions.every((q) => typeof q === "string")).toBe(true);
    expect(stored.nextSteps.every((n) => typeof n === "string")).toBe(true);
  });

  it("Kurama's own code paths give the same tasks and memory lines from version 2 as they would from version 1", () => {
    // The same reads as addMeetingTasks, remember and taskLines, written out.
    const tasks = stored.actionItems.filter((a) => String(a.task ?? "").trim()).map((a) => ({ text: String(a.task), ownerName: a.owner ? String(a.owner) : null, due: String(a.due ?? "").trim() || null }));
    expect(tasks.slice(0, 2)).toEqual([
      { text: "Update the release calendar", ownerName: "Okello", due: "today" },
      { text: "Add Brigid to the runner dashboard", ownerName: "Lorcan", due: null },
    ]);
    const memory = ["- Decisions:", ...stored.decisions.map((d) => `  - ${d}`), "- Open questions:", ...stored.openQuestions.map((q) => `  - ${q}`)];
    expect(memory).toContain("  - Ship 4.2 next Monday instead of Friday.");
    expect(memory.join("\n")).not.toContain("[object Object]");
    // What is new sits in new fields.
    expect(stored.version).toBe(2);
    expect(stored.decisionDetails).toHaveLength(stored.decisions.length);
    expect(stored.decisionDetails.map((d) => d.text)).toEqual(stored.decisions);
  });
});
