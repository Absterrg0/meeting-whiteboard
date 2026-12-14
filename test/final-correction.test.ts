/**
 * The final pass starts from the live record and only corrects it against the final transcript
 * (runFinalCorrection), instead of rebuilding the doc from scratch. No network: fake agents.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { emptyUsage, type AgentRuntime, type EditInput, type StepInput, type StepResult } from "../src/agent/index.js";
import type { Utterance } from "../src/core/types.js";
import { runFinalCorrection } from "../src/session.js";
import { defaultRebuild } from "../src/voice/meeting.js";
import { Harness, utt } from "./helpers.js";

const LIVE: Utterance[] = [
  utt(14, "Parv", "So how it works right now is there's an agent box set up on Maritime and there are three persistent sandboxes connected to it.", 0),
  utt(42, "Parv", "The agent box is essentially just an open-claw session which contains a lot of tools.", 1),
  utt(70, "Parv", "The sandboxes contain T3 codes instances and on that we can have cloud code and codec signed in.", 2),
];

/** The same audio, transcribed again: better words, one line the live pass never got. */
const FINAL: Utterance[] = [
  utt(16, "Parv", "So, how it works right now is, there's an agent box that is set up on Maritime, and there are three persistent sandboxes that are connected to it.", 0),
  utt(42, "Parv", "The agent box is essentially just an OpenClaw session, which contains a lot of tools.", 1),
  utt(69, "Parv", "The sandboxes contain T3 Code instances, and on that we can have Claude Code and Codex signed in.", 2),
  utt(107, "Parv", "From Discord I can mention Kurama and it raises a PR to my own GitHub.", 3),
];

function liveRecord() {
  const h = new Harness(LIVE)
    .apply("record_item", { id: "fact-setup", kind: "fact", title: "Agent box with three sandboxes", detail: "An agent box on Maritime with three persistent sandboxes connected to it.", status: "accepted", ts: "00:00:14", quote: "three persistent sandboxes connected to it" })
    .apply("record_item", { id: "fact-openclaw", kind: "fact", title: "Agent box is an open-claw session", detail: "The agent box is an open-claw session with many tools.", status: "accepted", ts: "00:00:42", quote: "just an open-claw session" })
    .apply("record_item", { id: "fact-sandbox-tools", kind: "fact", title: "Sandboxes run T3 codes", detail: "The sandboxes run T3 codes with cloud code and codec.", status: "accepted", ts: "00:01:10", quote: "cloud code and codec signed in" })
    .apply("upsert_component", { id: "cmp-agent-box", name: "Agent box", type: "service", description: "open-claw session with many tools.", basis: ["fact-openclaw", "fact-setup"] }, "editor");
  return { events: h.events, transcript: LIVE };
}

const usage = (cost: number): StepResult["usage"] => ({ ...emptyUsage(), calls: 1, costUsd: cost, inputTokens: 1000, outputTokens: 100 });

/** Corrects names from the final transcript, adds the missed line, and tries one live-only quote. */
function correctingAgent() {
  const seen: { modes: string[]; finalTranscript: string[]; stateItems: string[]; errors: string[]; edits: number } = { modes: [], finalTranscript: [], stateItems: [], errors: [], edits: 0 };
  const agent: AgentRuntime = {
    config: { model: "fake" },
    async step(input: StepInput): Promise<StepResult> {
      seen.modes.push(input.mode ?? "batch");
      if (input.mode !== "final") return { applied: 0, errors: [], note: "", usage: emptyUsage() };
      seen.finalTranscript = input.transcript.map((u) => u.text);
      seen.stateItems = Object.keys(input.state.items);
      let applied = 0;
      const run = (op: Parameters<StepInput["apply"]>[0]) => {
        const r = input.apply(op);
        if (r.ok) applied++;
        else seen.errors.push(r.error);
      };
      run({ name: "update_item", input: { id: "fact-openclaw", title: "Agent box is an OpenClaw session", detail: "The agent box is an OpenClaw session with many tools.", reason: "name misheard live", ts: "00:00:42", quote: "just an OpenClaw session" } });
      run({ name: "update_item", input: { id: "fact-sandbox-tools", title: "Sandboxes run T3 Code", detail: "The sandboxes run T3 Code with Claude Code and Codex signed in.", reason: "names misheard live", ts: "00:01:09", quote: "Claude Code and Codex signed in" } });
      run({ name: "record_item", input: { id: "fact-kurama", kind: "fact", title: "Kurama raises PRs from Discord", detail: "Mentioning Kurama in Discord starts a job that raises a PR on GitHub.", status: "accepted", ts: "00:01:47", quote: "I can mention Kurama" } });
      // Quoting the live transcript's wording: not in the final transcript, so the reducer refuses it.
      run({ name: "update_item", input: { id: "fact-setup", detail: "Something else.", reason: "test", ts: "00:00:42", quote: "just an open-claw session" } });
      return { applied, errors: [], note: "corrected", usage: usage(0.02) };
    },
    async edit(input: EditInput): Promise<StepResult> {
      seen.edits++;
      const r = input.apply({ name: "upsert_component", input: { id: "cmp-agent-box", name: "Agent box (OpenClaw)", type: "service", description: "OpenClaw session with many tools.", basis: ["fact-openclaw", "fact-setup"] } });
      return { applied: r.ok ? 1 : 0, errors: r.ok ? [] : [r.error], note: "", usage: usage(0.001) };
    },
  };
  return { agent, seen };
}

describe("final pass from the live record", () => {
  it("keeps every live item, corrects names from the final transcript, adds what was missed", async () => {
    const live = liveRecord();
    const { agent, seen } = correctingAgent();
    const dir = mkdtempSync(join(tmpdir(), "final-"));
    const s = await runFinalCorrection(live, FINAL, { agent, outDir: dir, id: "final", title: "Call" });

    // One correction pass over the final transcript, with the live state as its starting point.
    expect(seen.modes).toEqual(["final"]);
    expect(seen.finalTranscript).toEqual(FINAL.map((u) => u.text));
    expect(seen.stateItems).toEqual(["fact-setup", "fact-openclaw", "fact-sandbox-tools"]);
    expect(seen.errors).toHaveLength(1);
    expect(seen.errors[0]).toMatch(/quote/i);
    expect(seen.edits).toBe(1);

    // Nothing from the live record is lost; the misheard names are fixed.
    expect(Object.keys(s.state.items)).toEqual(["fact-setup", "fact-openclaw", "fact-sandbox-tools", "fact-kurama"]);
    expect(s.state.items["fact-setup"]!.detail).toBe("An agent box on Maritime with three persistent sandboxes connected to it.");
    expect(s.state.items["fact-openclaw"]!.title).toBe("Agent box is an OpenClaw session");
    expect(s.state.items["fact-sandbox-tools"]!.detail).toBe("The sandboxes run T3 Code with Claude Code and Codex signed in.");
    expect(s.state.components["cmp-agent-box"]!.name).toBe("Agent box (OpenClaw)");

    // The audit trail runs from the live changes to the corrections, in one sequence.
    expect(s.events.slice(0, live.events.length).map((e) => [e.seq, e.summary])).toEqual(live.events.map((e) => [e.seq, e.summary]));
    expect(s.events.slice(live.events.length).map((e) => e.seq)).toEqual([5, 6, 7, 8]);
    const written = readFileSync(join(dir, "final", "events.jsonl"), "utf8").trim().split("\n");
    expect(written).toHaveLength(8);
    expect(readFileSync(join(dir, "final", "design-doc.md"), "utf8")).toContain("OpenClaw");

    // The spend is the correction (review) and the editor.
    expect(s.usageByRole.review.costUsd).toBeCloseTo(0.02);
    expect(s.usageByRole.editor.costUsd).toBeCloseTo(0.001);
    expect(s.usageByRole.scribe.calls).toBe(0);
    // The live record passed in is not modified.
    expect(live.events).toHaveLength(4);
    s.dispose();
  });

  it("defaultRebuild corrects the live record when it has agent changes, else builds from scratch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "final-"));
    const a = correctingAgent();
    const r = await defaultRebuild(FINAL, join(dir, "final"), "Call", a.agent, liveRecord());
    expect(a.seen.modes).toEqual(["final"]);
    const state = JSON.parse(readFileSync(r.state, "utf8"));
    expect(Object.keys(state.items)).toContain("fact-setup");
    expect(readFileSync(r.diagram, "utf8")).toContain("Agent box (OpenClaw)");
    expect(r.usage?.review?.costUsd).toBeCloseTo(0.02);

    // Nothing recorded live (no model during the call, or live transcription failed): a headless run.
    const b = correctingAgent();
    await defaultRebuild(FINAL, join(dir, "final2"), "Call", b.agent, { events: [], transcript: [] });
    expect(b.seen.modes[0]).toBe("batch");
    expect(b.seen.modes).not.toContain("final");
  });
});
