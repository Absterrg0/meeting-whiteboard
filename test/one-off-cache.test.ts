/**
 * Prompt caching per kind of call, seen at the request the provider gets (a mock model): the
 * live scribe conversation is cached, one-off calls are not written to the cache.
 */
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "../src/agent/editor.js";
import { addUsage, emptyUsage, parseModel, providerOptions, setModelFactory } from "../src/agent/llm.js";
import { Scribe } from "../src/agent/scribe.js";
import { Summarizer } from "../src/agent/summary.js";
import { configFromEnv } from "../src/agent/index.js";
import { Harness, TRANSCRIPT, decision } from "./helpers.js";

const USAGE = { inputTokens: { total: 4000, noCache: 4000, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 500, text: 500, reasoning: 0 } };
const FINISH = { unified: "stop" as const, raw: "end_turn" };

function mockModel(text: string) {
  return new MockLanguageModelV4({
    doGenerate: async () => ({ content: [{ type: "text", text }], finishReason: FINISH, usage: USAGE, warnings: [] }),
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: text },
          { type: "text-end", id: "t1" },
          { type: "finish", finishReason: FINISH, usage: USAGE },
        ],
      }),
    }),
  });
}

/** The top-level cache marker of a request, and the one on its system prompt. */
function cacheMarkers(call: { providerOptions?: Record<string, Record<string, unknown>>; prompt: { role: string; providerOptions?: Record<string, Record<string, unknown>> }[] }) {
  return {
    request: call.providerOptions?.anthropic?.cacheControl ?? null,
    system: call.prompt.find((m) => m.role === "system")?.providerOptions?.anthropic?.cacheControl ?? null,
  };
}

afterEach(() => setModelFactory(null));

describe("prompt caching by kind of call", () => {
  it("providerOptions leaves the cache marker out only when asked", () => {
    const sonnet = parseModel("anthropic/claude-sonnet-5-5");
    expect(providerOptions(sonnet, "low").anthropic!.cacheControl).toEqual({ type: "ephemeral" });
    expect(providerOptions(sonnet, "low", { cache: false }).anthropic).toEqual({ effort: "low", thinking: { type: "adaptive", blockBinding: { prefixMismatchBehavior: "drop_block" } } });
    expect(providerOptions(sonnet, "medium", { fastThinking: true, cache: false }).anthropic).toEqual({ effort: "medium", thinking: { type: "between_tools" } });
    expect(providerOptions(parseModel("openai/gpt-6-luna"), "low", { cache: false })).toEqual({ openai: { reasoningEffort: "low" } });
  });

  it("the summary call is not written to the cache, and is priced as plain input", async () => {
    const model = mockModel(JSON.stringify({ kind: "design", topics: [], decisions: [], actionItems: [], openQuestions: [], tldr: "Sessions move to Postgres." }));
    setModelFactory(() => model);
    const r = await new Summarizer({ model: "anthropic/claude-sonnet-5-5", effort: "low" }).run({ title: "Sessions", transcript: TRANSCRIPT, state: null });
    expect(r.summary.tldr).toBe("Sessions move to Postgres.");
    expect(cacheMarkers(model.doGenerateCalls[0]!)).toEqual({ request: null, system: null });
    // 4,000 input tokens at $2 and 500 output tokens at $10 per million: no cache-write premium.
    expect(r.usage).toMatchObject({ inputTokens: 4000, cacheWriteTokens: 0, costUsd: 0.013 });
    // The same tokens written to the cache would cost a quarter more on the input side.
    const cached = emptyUsage();
    addUsage(cached, { inputTokens: 4000, outputTokens: 500, inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 4000, noCacheTokens: 0 } }, parseModel("anthropic/claude-sonnet-5-5"));
    expect(cached.costUsd).toBeCloseTo(0.015);
  });

  it("an editor run caches its constant system prompt but not the state it is sent", async () => {
    const model = mockModel(JSON.stringify({ components: [], edges: [], overview: "Sessions live in Postgres." }));
    setModelFactory(() => model);
    const h = new Harness().apply("record_item", decision("dec-postgres", "accepted", "00:05:30", "Agreed, Postgres for sessions"));
    await new Editor({ model: "anthropic/claude-haiku-5-5", effort: "low" }).run({ state: h.state, apply: () => ({ ok: true }) as never });
    expect(cacheMarkers(model.doGenerateCalls[0]!)).toEqual({ request: null, system: { type: "ephemeral" } });
  });

  it("a live scribe turn is cached; a consolidation or review pass is not", async () => {
    const model = mockModel("No changes.");
    setModelFactory(() => model);
    const scribe = new Scribe(configFromEnv({ model: "anthropic/claude-sonnet-5-5" }));
    const h = new Harness();
    const step = (mode: "batch" | "consolidate" | "review") => scribe.step({ state: h.state, transcript: TRANSCRIPT, fresh: mode === "batch" ? TRANSCRIPT.slice(0, 2) : [], mode, apply: () => ({ ok: true }) as never });
    await step("batch");
    await step("consolidate");
    await step("review");
    expect(model.doStreamCalls.map(cacheMarkers)).toEqual([
      // The conversation grows turn by turn and the next turn reads it back.
      { request: { type: "ephemeral" }, system: { type: "ephemeral" } },
      // One-off passes: the system prompt can still be read from the scribe's cache entry.
      { request: null, system: { type: "ephemeral" } },
      { request: null, system: { type: "ephemeral" } },
    ]);
  });
});
