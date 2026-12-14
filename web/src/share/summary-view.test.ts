/**
 * The Summary tab of the published page (./ShareApp.tsx SummaryView), rendered to
 * HTML: a version 2 summary shows the new fields, and a page published before version 2 still renders.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { groundSummary } from "../../../src/agent/summary";
import type { PublicSummary } from "../../../src/voice/publicTypes";
import { SummaryView } from "./ShareApp";

const LINES = [
  { t: 79, ts: "00:01:19", speaker: "Tamsin", text: "OK. Lorcan should add Brigid to the runner dashboard when he's back." },
  { t: 168, ts: "00:02:48", speaker: "Tamsin", text: "Then 4.2 moves to next Monday, the login test is too flaky. Okello, can you update the release calendar?" },
  { t: 175, ts: "00:02:55", speaker: "Okello", text: "Will do, today." },
  { t: 185, ts: "00:03:05", speaker: "Okello", text: "No, I can't take the support note this week." },
];
const V2 = groundSummary(
  {
    kind: "standup",
    topics: [{ heading: "Okello", points: ["Done: the retry logic."] }],
    decisions: [
      { text: "Ship 4.2 next Monday.", reason: { text: "The login test is flaky.", evidence: { ts: "00:02:48", quote: "the login test is too flaky" } }, status: "firm", rejected: ["Friday"], evidence: { ts: "00:02:48", quote: "Then 4.2 moves to next Monday" } },
      { text: "Move the standup to 10:00.", reason: null, status: "tentative", rejected: [], evidence: { ts: "00:01:00", quote: "let's move the standup to ten" } },
    ],
    actionItems: [
      { task: "Update the release calendar", owner: "Okello", due: "today", dueSaid: "today", evidence: { ts: "00:02:55", quote: "Will do, today" } },
      { task: "Add Brigid to the runner dashboard", owner: "Lorcan", due: null, dueSaid: null, evidence: { ts: "00:01:19", quote: "Lorcan should add Brigid to the runner dashboard" } },
    ],
    declined: [{ task: "Write the note to support", by: "Okello", evidence: { ts: "00:03:05", quote: "I can't take the support note this week" } }],
    openQuestions: ["Is the middle plan called Team or Plus?"],
    tldr: "The release moves to Monday.",
  },
  LINES,
  { date: "2026-11-17", attendees: ["Tamsin", "Okello"], durationSec: 180, coverage: { lines: 3, failedUtterances: 1, transcript: "live" } },
);

const html = (summary: PublicSummary) => renderToStaticMarkup(createElement(SummaryView, { summary, markdown: null }));

describe("share page: the Summary tab", () => {
  it("shows what a reader acts on first, with the line behind each item", () => {
    // Through JSON, as the page gets it.
    const out = html(JSON.parse(JSON.stringify(V2)) as PublicSummary);
    const order = ["TL;DR", "Action items", "Declined", "Decisions", "Open questions", "Key points"].map((h) => out.indexOf(`>${h}<`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(out).toContain("Standup");
    // The owner's own line: timestamp, speaker and quote, and the resolved date.
    expect(out).toContain('<b class="sum-owner">Okello</b>Update the release calendar<span class="sum-due">due today (2026-11-17)</span>');
    expect(out).toContain('<span class="sum-ev-ts">02:55</span><span class="sum-ev-who">Okello</span><q>Will do, today</q>');
    // Given to someone who did not say yes.
    expect(out).toContain('<b class="sum-owner">Lorcan</b><span class="sum-flag">assigned, not confirmed</span>Add Brigid to the runner dashboard');
    // A task someone turned down, by whom, with their line.
    expect(out).toContain('<b class="sum-owner">Okello</b>declined: Write the note to support');
    expect(out).toContain("<q>I can&#x27;t take the support note this week</q>");
    // The reason and the option that lost.
    expect(out).toContain("<b>Why</b> The login test is flaky.");
    expect(out).toContain("<b>Not chosen</b> Friday");
    // A quote that is not in the transcript is said to be so.
    expect(out).toMatch(/Move the standup to 10:00\.<span class="sum-flag">tentative<\/span><\/span><span class="sum-ev sum-ev-none"[^>]*>quote not found in the transcript/);
    expect(out).toContain("1 stretch of speech could not be transcribed");
    // The always-empty nextSteps of version 2 makes no section.
    expect(out).not.toContain("Next steps");
  });

  it("renders a page published before version 2", () => {
    const v1: PublicSummary = {
      tldr: "Sessions move to Postgres.",
      topics: [{ heading: "Storage", points: ["Redis is dropped."] }],
      decisions: ["Use Postgres for sessions."],
      actionItems: [{ task: "Write the migration", owner: "Okello", due: "Friday" }],
      openQuestions: [],
      nextSteps: ["Review on Monday."],
    };
    const out = html(v1);
    expect(out).toContain("Use Postgres for sessions.");
    expect(out).toContain('<b class="sum-owner">Okello</b>Write the migration<span class="sum-due">due Friday</span>');
    expect(out).toContain("Review on Monday.");
    // No evidence was stored, so nothing is called unverified or unconfirmed.
    expect(out).not.toContain("quote not found");
    expect(out).not.toContain("not confirmed");
    expect(out).not.toContain("Declined");
  });
});
