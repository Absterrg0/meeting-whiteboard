/**
 * scripts/voice-transcript-run.ts: a transcript played through the meeting service's own flow ends
 * with notes written from exactly that transcript, owner ids from the speaker map, the final page
 * files, and no doc agent.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SummaryInput } from "../src/agent/summary.js";
import { parseTranscript } from "../src/ingest/transcript.js";
import { runTranscriptMeeting } from "../scripts/voice-transcript-run.js";
import { fakeNotes } from "./voice-helpers.js";

const PEOPLE = { Tamsin: "910000000000000001", Okello: "910000000000000002", Brigid: "910000000000000003", Yusra: "910000000000000004" };

describe("a transcript through the meeting flow", () => {
  it("ends done, with notes from every line, owner ids, the page files and no doc agent", async () => {
    const lines = parseTranscript(readFileSync("transcripts/notes-standup.jsonl", "utf8"));
    const seen: SummaryInput[] = [];
    const run = await runTranscriptMeeting({
      lines,
      people: PEOPLE,
      startedAt: "2026-11-17T09:00:00Z",
      root: mkdtempSync(join(tmpdir(), "transcript-run-")),
      // Owner: the last speaker, citing their last line (fakeNotes).
      summarize: async (input) => (seen.push(input), fakeNotes(input)),
    });

    expect(run.view.status).toBe("done");
    expect(run.docAgents).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.state).toBeNull();
    expect(seen[0]!.transcript.map((u) => `${u.speaker}: ${u.text}`)).toEqual(lines.map((u) => `${u.speaker}: ${u.text}`));

    const last = lines.at(-1)!.speaker as keyof typeof PEOPLE;
    const view = run.view as unknown as { summary: { actionItems: { owner: string; ownerId: string }[] }; usage: { byRole: Record<string, { calls: number }> } };
    expect(view.summary.actionItems[0]).toMatchObject({ owner: last, ownerId: PEOPLE[last] });
    for (const role of ["scribe", "editor", "consolidation", "review", "decider"]) expect(view.usage.byRole[role]!.calls, role).toBe(0);
    expect(JSON.parse(run.published.get("summary.json")!)).toMatchObject({ actionItems: [{ owner: last, ownerId: PEOPLE[last] }] });
    expect(JSON.parse(run.published.get("meta.json")!)).toMatchObject({ status: "done", files: { doc: false, summary: true, transcript: true } });
  });
});
