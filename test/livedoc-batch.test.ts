/**
 * Big live-doc batches (LIVEDOC-BATCH.md): the batching rule shared by the session and the replay,
 * the settings, the scribe's batch prompt and its batched-operations tool, and the end-of-call
 * correction that is skipped when nothing was transcribed again. Every one is off by default.
 */
import { existsSync, readFileSync } from "node:fs";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { configFromEnv, type AgentRuntime, type StepInput } from "../src/agent/index.js";
import { setModelFactory } from "../src/agent/llm.js";
import { SCRIBE_PROMPT, scribePrompt } from "../src/agent/prompt.js";
import { applyOpsDescription, parseOps, Scribe } from "../src/agent/scribe.js";
import { batchDueAt, DEFAULT_SCHEDULE, MeetingSession, type SchedulePolicy } from "../src/session.js";
import { finalCorrectionMode, type RebuildResult } from "../src/voice/meeting.js";
import { liveSchedule } from "../src/voice/setup.js";
import { emptyUsage } from "../src/agent/llm.js";
import { Harness, TRANSCRIPT } from "./helpers.js";
import { CHANNEL, GUILD, setup } from "./voice-notes-helpers.js";

afterEach(() => setModelFactory(null));

describe("when a batch closes", () => {
  it("by default a turn is due one debounce after the batch opened, whatever arrives meanwhile", () => {
    const p = { debounceMs: 120_000 };
    expect(batchDueAt(p, 1000, 1000)).toBe(121_000);
    expect(batchDueAt(p, 1000, 90_000)).toBe(121_000);
    expect(batchDueAt(DEFAULT_SCHEDULE, 0, 0)).toBe(600);
  });

  it("with a pause rule it closes at a pause, but not before the minimum and never after the debounce", () => {
    const p = { debounceMs: 100_000, batchPauseMs: 10_000, batchMinMs: 45_000 };
    // A pause right after the first line: wait for the minimum.
    expect(batchDueAt(p, 0, 0)).toBe(45_000);
    // Lines keep coming: each pushes the pause back.
    expect(batchDueAt(p, 0, 50_000)).toBe(60_000);
    // Never later than the debounce.
    expect(batchDueAt(p, 0, 95_000)).toBe(100_000);
  });

  it("reads the pause settings; unset leaves today's behaviour", () => {
    expect(liveSchedule({ LIVE_BATCH_SECONDS: "100" })).toEqual({ debounceMs: 100_000 });
    expect(liveSchedule({ LIVE_BATCH_SECONDS: "100", LIVE_BATCH_PAUSE_SECONDS: "10", LIVE_BATCH_MIN_SECONDS: "45" })).toEqual({ debounceMs: 100_000, batchPauseMs: 10_000, batchMinMs: 45_000 });
    expect(liveSchedule({ LIVE_BATCH_MIN_SECONDS: "45" })).toEqual({});
    expect(liveSchedule({ LIVE_BATCH_PAUSE_SECONDS: "0" })).toEqual({});
  });
});

/** A live session with a scribe that only counts its turns and the lines in each. */
function liveSession(schedule: Partial<SchedulePolicy>) {
  const turns: number[] = [];
  const agent: AgentRuntime = {
    config: { model: "fake" },
    step: async (input: StepInput) => {
      if (input.mode === "batch") turns.push(input.fresh.length);
      return { applied: 0, errors: [], note: "", usage: emptyUsage() };
    },
  };
  const s = new MeetingSession({ id: "t", agent, schedule, reviewOnFinish: false });
  s.on("error", () => {});
  s.startLive();
  return { s, turns };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the live session's batches", () => {
  it("default: lines that arrive while the batch waits go into the same turn, at the debounce", async () => {
    const { s, turns } = liveSession({ debounceMs: 300 });
    s.addUtterance({ speaker: "Ana", text: "one" });
    await wait(100);
    s.addUtterance({ speaker: "Ben", text: "two" });
    await wait(120);
    expect(turns).toEqual([]);
    await wait(250);
    expect(turns).toEqual([2]);
    s.dispose();
  });

  it("with a pause rule the turn starts at the pause instead of the end of the batch", async () => {
    const { s, turns } = liveSession({ debounceMs: 5000, batchPauseMs: 150, batchMinMs: 0 });
    s.addUtterance({ speaker: "Ana", text: "one" });
    await wait(80);
    s.addUtterance({ speaker: "Ben", text: "two" });
    // The second line pushed the pause back: nothing yet 100 ms after the first line's pause would have ended.
    await wait(100);
    expect(turns).toEqual([]);
    await wait(200);
    expect(turns).toEqual([2]);
    s.dispose();
  });
});

describe("scribe settings for big batches", () => {
  it("are off by default and read SCRIBE_PROMPT and SCRIBE_TOOLS", () => {
    const keep = { p: process.env.SCRIBE_PROMPT, t: process.env.SCRIBE_TOOLS };
    try {
      delete process.env.SCRIBE_PROMPT;
      delete process.env.SCRIBE_TOOLS;
      expect(configFromEnv()).toMatchObject({ prompt: "turn", tools: "separate" });
      process.env.SCRIBE_PROMPT = "batch";
      process.env.SCRIBE_TOOLS = "batched";
      expect(configFromEnv()).toMatchObject({ prompt: "batch", tools: "batched" });
      process.env.SCRIBE_PROMPT = "nonsense";
      expect(configFromEnv().prompt).toBe("turn");
    } finally {
      for (const [k, v] of [["SCRIBE_PROMPT", keep.p], ["SCRIBE_TOOLS", keep.t]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("the default prompt is unchanged byte for byte; the variants swap their sections", () => {
    expect(scribePrompt()).toBe(SCRIBE_PROMPT);
    const batch = scribePrompt({ batch: true });
    expect(batch).not.toContain("Most turns need zero to three tool calls");
    expect(batch).toContain("Work through the new lines in order");
    expect(batch).toContain("Make all tool calls for the turn at once");
    const both = scribePrompt({ batch: true, batchedTool: true });
    expect(both).toContain("Make ONE apply_ops call per turn");
    expect(both).not.toContain("Make all tool calls for the turn at once");
  });

  it("the apply_ops description lists every operation with its required fields", () => {
    const d = applyOpsDescription();
    for (const op of ["set_meeting_info", "upsert_topic", "record_item", "update_item", "supersede_item", "confirm_item"]) expect(d).toContain(`${op}: `);
    expect(d).toContain("kind (required; one of requirement|non_goal|fact|decision|open_question|action_item)");
    expect(d).toContain("reason (required;");
  });

  it("parses JSON lines or a JSON array, and names the lines it cannot read", () => {
    const lines = parseOps('{"op":"record_item","id":"fact-a"}\n\n{"op":"confirm_item","id":"fact-a"},\n{"op":"drop_table"}\nnot json');
    expect(lines.ops.map((o) => [o.name, o.input.__line])).toEqual([
      ["record_item", 1],
      ["confirm_item", 2],
    ]);
    expect(lines.errors).toEqual([expect.stringMatching(/^line 3: "op" must be one of/), "line 4: not valid JSON"]);
    expect(parseOps('[{"op":"confirm_item","id":"x"}]').ops).toHaveLength(1);
    expect(parseOps([{ op: "confirm_item", id: "x" }]).ops).toHaveLength(1);
    expect(parseOps(42).errors).toHaveLength(1);
  });
});

const USAGE = { inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 200, text: 200, reasoning: 0 } };

/** A model that answers each request with the next apply_ops call (or a text reply when none is left). */
function opsModel(calls: string[]) {
  let k = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const ops = calls[k++];
      const chunks =
        ops === undefined
          ? [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Done." }, { type: "text-end", id: "t" }]
          : [{ type: "tool-call", toolCallId: `call-${k}`, toolName: "apply_ops", input: JSON.stringify({ ops }) }];
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            ...chunks,
            { type: "finish", finishReason: { unified: ops === undefined ? "stop" : "tool-calls", raw: "x" }, usage: USAGE },
          ] as never[],
        }),
      };
    },
  });
}

describe("the batched operations tool", () => {
  it("applies every line in order, and sends only the failed lines back for a correction round", async () => {
    const good = JSON.stringify({ op: "record_item", id: "dec-redis", kind: "decision", title: "Session cache: Redis", detail: "Sessions are cached in Redis.", status: "accepted", ts: "00:01:30", quote: "we're going with Redis" });
    const bad = JSON.stringify({ op: "record_item", id: "act-plan", kind: "action_item", title: "Migration plan", detail: "Write the migration plan.", status: "open", owner: "Cara", due: "Friday", ts: "00:08:20", quote: "this was never said" });
    const fixed = JSON.stringify({ op: "record_item", id: "act-plan", kind: "action_item", title: "Migration plan", detail: "Write the migration plan.", status: "open", owner: "Cara", due: "Friday", ts: "00:08:20", quote: "write the migration plan" });
    const model = opsModel([`${good}\n${bad}`, fixed]);
    setModelFactory(() => model);
    const scribe = new Scribe(configFromEnv({ model: "anthropic/claude-sonnet-5-5", prompt: "batch", tools: "batched" }));
    const h = new Harness();
    const r = await scribe.step({
      state: h.state,
      transcript: TRANSCRIPT,
      fresh: TRANSCRIPT,
      apply: (op) => {
        const res = h.try(op.name, op.input as never);
        if (!res.ok) return res;
        h.state = res.state;
        h.events.push(res.event);
        return { ok: true, summary: res.event.summary };
      },
    });
    // Both items are in; the first was applied once, not again in the correction round.
    expect(Object.keys(h.state.items).sort()).toEqual(["act-plan", "dec-redis"]);
    expect(h.events.map((e) => e.targets[0])).toEqual(["dec-redis", "act-plan"]);
    expect(r.applied).toBe(2);
    expect(r.timing?.rounds).toBe(2);
    expect(r.errors[0]).toMatch(/^apply_ops line 2 \(record_item\): /);
    // The model saw one tool, apply_ops, and the batch prompt.
    const first = model.doStreamCalls[0]!;
    expect(first.tools?.map((t) => t.name)).toEqual(["apply_ops"]);
    expect(JSON.stringify(first.prompt[0])).toContain("Make ONE apply_ops call per turn");
    // The correction round was told which line failed.
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain("1 line(s) applied; these failed and were not applied");
  });
});

describe("the end-of-call correction", () => {
  it("FINAL_CORRECTION picks the mode; always is the default", () => {
    expect([undefined, "", "always", "nonsense"].map(finalCorrectionMode)).toEqual(["always", "always", "always", "always"]);
    expect(["retranscribed", " Retranscribed "].map(finalCorrectionMode)).toEqual(["retranscribed", "retranscribed"]);
  });

  async function runCall(finalCorrection: "always" | "retranscribed" | undefined) {
    const rebuilds: number[] = [];
    const env = setup({
      config: { finalAsr: "gaps", ...(finalCorrection ? { finalCorrection } : {}) },
      rebuildDoc: async (utterances, dir): Promise<RebuildResult> => {
        rebuilds.push(utterances.length);
        return { doc: `${dir}/design-doc.md`, state: `${dir}/state.json`, events: `${dir}/events.jsonl`, diagram: `${dir}/diagram.mmd` };
      },
    });
    const started = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Tamsin", doc: "live" } });
    const m = await env.talkAndLeave(((await started.json()) as { id: string }).id);
    expect(m.status).toBe("done");
    return { m, rebuilds };
  }

  it("runs after every call by default", async () => {
    const { rebuilds } = await runCall(undefined);
    expect(rebuilds).toEqual([2]);
  });

  it("with FINAL_CORRECTION=retranscribed and nothing transcribed again, the live doc is the final doc", async () => {
    const { m, rebuilds } = await runCall("retranscribed");
    expect(rebuilds).toEqual([]);
    expect(m.manifest.final).toMatchObject({ source: "gaps", retranscribed: 0 });
    const doc = m.manifest.outputs.doc!;
    expect(existsSync(doc)).toBe(true);
    expect(m.manifest.outputs.docNote).toBeNull();
    // The live record, with both lines the fake scribe recorded.
    expect(JSON.parse(readFileSync(m.manifest.outputs.state!, "utf8")).order.items).toHaveLength(2);
  });
});
