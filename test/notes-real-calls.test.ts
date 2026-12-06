/**
 * The notes code on the repo's real eval transcripts, with a fake model that returns the draft
 * the paid check's model wrote (out/notes-first-measurement.md). What the page and Kurama see
 * must come from the transcript, not from which line the model happened to quote. No network.
 */
import { readFileSync } from "node:fs";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { setModelFactory } from "../src/agent/llm.js";
import { Summarizer, type SummaryDraft, type SummaryResult } from "../src/agent/summary.js";
import { parseTranscript } from "../src/ingest/transcript.js";

const transcript = (name: string) => parseTranscript(readFileSync(new URL(`../transcripts/${name}.jsonl`, import.meta.url), "utf8"));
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

describe("an owner who took the task on is confirmed, whichever line the model cites", () => {
  it("adv-interleaved: Sana offers at 00:14:40, the model cites Eli at 00:14:50", async () => {
    const r = await notes(
      "adv-interleaved",
      draft({
        actionItems: [
          item("Run the export load test (benchmark) to tune worker concurrency.", "Sana", "next Tuesday", ev("00:14:50", "Sana owns export load test next Tuesday")),
          item("Complete the migration review.", "Eli", "Friday", ev("00:14:50", "I own migration review Friday.")),
          // Nobody took it: Victor's only line about it is a refusal.
          item("Add queue fairness instrumentation.", "Victor", null, ev("00:15:17", "No action assigned for that now.")),
        ],
      }),
    );
    expect(r.summary.actionItems.map((a) => [a.owner, a.committed, a.evidence?.speaker])).toEqual([
      ["Sana", true, "Eli"],
      ["Eli", true, "Eli"],
      ["Victor", false, "Eli"],
    ]);
    expect(r.markdown).toContain("- [ ] **Sana**: Run the export load test");
    expect(r.markdown).not.toContain("**Sana** (assigned, not confirmed)");
  });

  it("adv-asr-messy: Ivo commits at 00:16:02, the model cites Mara at 00:24:02, eight minutes later", async () => {
    const r = await notes(
      "adv-asr-messy",
      draft({
        actionItems: [
          item("Follow up with security to confirm key rotation for encrypted storage on the bridges.", "Ivo", "Friday", ev("00:24:02", "Ivo owns follow-up by Friday.")),
          // Mara gives it at 00:15:26; Pavel answers "yep next Tuesday" two lines later.
          item("Validate duplicate and out-of-order replay against the Kafka consumer.", "Pavel", "next Tuesday", ev("00:15:26", "Pavel validate duplicate and out-of-order replay against Kafka consumer")),
        ],
      }),
    );
    expect(r.summary.actionItems.map((a) => [a.owner, a.committed])).toEqual([
      ["Ivo", true],
      ["Pavel", true],
    ]);
  });

  it("adv-flipflop: a yes about nothing else counts; a yes to something else, or a no, does not", async () => {
    const r = await notes(
      "adv-flipflop",
      draft({
        actionItems: [
          // Lena asks Omar at 00:13:38. Omar's nearby lines are "I will check attestations Thursday" (another task) and a refusal.
          item("Write the cache invalidation note.", "Omar", "Friday", ev("00:13:38", "Omar, write cache invalidation?")),
          // Lena's own line.
          item("Write the cache invalidation note.", "Lena", "Friday", ev("00:13:53", "I will own invalidation note by Friday.")),
          // Omar asks at 00:13:14; Priya answers the next line with a yes that names no other task.
          item("Benchmark object fetch latency.", "Priya", "next Monday", ev("00:13:14", "Priya, benchmark object fetch latency?")),
        ],
      }),
    );
    expect(r.summary.actionItems.map((a) => [a.owner, a.committed])).toEqual([
      ["Omar", false],
      ["Lena", true],
      ["Priya", true],
    ]);
  });
});

describe("a task someone declined is shown as declined, and is not a task to do", () => {
  it("adv-flipflop: Omar turns the invalidation note down at 00:13:44 and Lena takes it", async () => {
    const r = await notes(
      "adv-flipflop",
      draft({
        actionItems: [item("Write the cache invalidation note.", "Lena", "Friday", ev("00:13:53", "I will own invalidation note by Friday."))],
        declined: [
          { task: "Write the cache invalidation note.", by: "Omar", evidence: ev("00:13:44", "No, I cannot take another action this week.") },
          // Nobody by that name was in the call or named in it.
          { task: "Order lunch.", by: "Yusra", evidence: ev("00:13:44", "No, I cannot take another action this week.") },
        ],
      }),
    );
    expect(r.summary.actionItems.map((a) => [a.task, a.owner, a.committed])).toEqual([["Write the cache invalidation note.", "Lena", true]]);
    expect(r.summary.declined).toEqual([{ task: "Write the cache invalidation note.", by: "Omar", evidence: { ts: "00:13:44", speaker: "Omar", quote: "No, I cannot take another action this week." } }]);
    expect(r.markdown).toContain("## Declined\n\n- **Omar** declined: Write the cache invalidation note. `00:13:44`");
  });

  it("adv-interleaved: an 'action item' that cites Victor's refusal at 00:15:09 is moved to declined", async () => {
    const refusal = ev("00:15:09", "I will not take queue fairness instrumentation this sprint.");
    for (const owner of [null, "Victor"]) {
      const r = await notes(
        "adv-interleaved",
        draft({
          actionItems: [
            item("Add instrumentation for queue fairness across organizations.", owner, null, refusal),
            item("Document the restore runbook.", "Victor", "Friday", ev("00:14:12", "I will document restore runbook by Friday.")),
          ],
        }),
      );
      expect(r.summary.actionItems.map((a) => a.task)).toEqual(["Document the restore runbook."]);
      expect(r.summary.declined).toMatchObject([{ task: "Add instrumentation for queue fairness across organizations.", by: "Victor", evidence: { ts: "00:15:09", speaker: "Victor" } }]);
      expect(r.markdown).toContain("- **Victor** declined: Add instrumentation for queue fairness across organizations. `00:15:09`");
      expect(r.markdown).not.toMatch(/- \[ \] .*instrumentation/);
    }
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
