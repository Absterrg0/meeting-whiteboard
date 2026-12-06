/**
 * Notes after the call (the default): a meeting without the live doc still ends with a summary
 * and never calls the scribe; a start request can ask for the live doc.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyUsage } from "../src/agent/index.js";
import type { SummaryInput, SummaryResult } from "../src/agent/summary.js";
import { createApi } from "../src/voice/api.js";
import { ScriptedVoiceSource } from "../src/voice/fakeSource.js";
import { MeetingManager, validStart } from "../src/voice/manager.js";
import { DEFAULT_MEETING_CONFIG, DOC_OFF_NOTE, type MeetingConfig } from "../src/voice/meeting.js";
import type { PublicMeta } from "../src/voice/publicTypes.js";
import { publicFiles } from "../src/voice/publish.js";
import { agentSetup, defaultDocMode } from "../src/voice/setup.js";
import { LocalDirSink } from "../src/voice/sink.js";
import type { DocMode } from "../src/voice/types.js";
import { FakeAsr, frame, recordingAgent } from "./voice-helpers.js";

const GUILD = "111111111111111111";
const CHANNEL = "222222222222222222";
const TAMSIN = { userId: "910000000000000001", name: "Tamsin" };
const OKELLO = { userId: "910000000000000002", name: "Okello" };
const SECRET = "meeting-secret-0123456789abcdef";

export const FAKE_SUMMARY = { tldr: "The release moves to Monday.", topics: [{ heading: "Release", points: ["4.2 ships on Monday."] }], decisions: ["Ship 4.2 on Monday."], actionItems: [{ task: "Update the release calendar", owner: "Okello", due: "today" }], openQuestions: [], nextSteps: [] };

export function setup(opts: { defaultDoc?: DocMode; config?: Partial<MeetingConfig>; summarize?: ((input: SummaryInput) => Promise<SummaryResult>) | null; asr?: FakeAsr } = {}) {
  const root = mkdtempSync(join(tmpdir(), "voice-notes-"));
  const clock = { ms: Date.parse("2026-11-17T09:00:00Z") };
  const sink = new LocalDirSink(join(root, "sink"));
  const asr = opts.asr ?? new FakeAsr();
  const sources: ScriptedVoiceSource[] = [];
  const agents: ReturnType<typeof recordingAgent>[] = [];
  const summaries: SummaryInput[] = [];
  const summarize =
    opts.summarize === undefined
      ? async (input: SummaryInput): Promise<SummaryResult> => {
          summaries.push(input);
          return { summary: FAKE_SUMMARY, markdown: "# Call\n\n## TL;DR\n\nThe release moves to Monday.\n", usage: { ...emptyUsage(), calls: 1, costUsd: 0.02, inputTokens: 3000, outputTokens: 900 }, model: "anthropic/claude-sonnet-5-5" };
        }
      : opts.summarize;
  const manager = new MeetingManager({
    meetingsDir: join(root, "meetings"),
    sink,
    asr,
    sources: () => {
      const s = new ScriptedVoiceSource([TAMSIN, OKELLO]);
      sources.push(s);
      return s;
    },
    // Counts every agent the service makes and every scribe turn: each one would be a paid model call.
    agent: () => {
      const a = recordingAgent();
      agents.push(a);
      return a;
    },
    agentNote: null,
    ...(opts.defaultDoc ? { defaultDoc: opts.defaultDoc } : {}),
    log: () => {},
    maxConcurrent: 2,
    now: () => clock.ms,
    config: { ...DEFAULT_MEETING_CONFIG, emptyTimeoutMs: 60, finalPollMs: 5, checkpointMs: 3600_000, ...opts.config },
    summarize,
  });
  const app = createApi({ manager, secret: SECRET, sink, ready: () => null, health: async () => ({ ok: true }) });
  const call = (path: string, init: { method?: string; body?: unknown } = {}) =>
    app.request(path, { method: init.method ?? "GET", headers: { "X-Meeting-Secret": SECRET, "Content-Type": "application/json" }, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  const speak = (src: ScriptedVoiceSource, userId: string, lvl: number, ms: number) => {
    for (let t = 0; t < ms; t += 20) {
      clock.ms += 20;
      src.frame(userId, frame(lvl));
    }
  };
  const pause = async (ms: number) => {
    clock.ms += ms;
    await new Promise((r) => setTimeout(r, 150));
  };
  /** Two people say a line each, then everyone leaves and the final pass runs. */
  const talkAndLeave = async (id: string) => {
    const m = manager.get(id)!;
    const src = sources.at(-1)!;
    speak(src, TAMSIN.userId, 1000, 1500);
    await pause(1000);
    speak(src, OKELLO.userId, 2000, 1000);
    await pause(1000);
    await vi.waitFor(() => expect(m.lines).toHaveLength(2));
    src.setHumans(0);
    await vi.waitFor(() => expect(m.status).not.toBe("recording"));
    await m.whenFinished();
    return m;
  };
  return { root, clock, sink, asr, manager, app, call, sources, agents, summaries, speak, pause, talkAndLeave };
}

describe("notes after the call", () => {
  it("a meeting without the live doc ends with a summary and makes no scribe call", async () => {
    const env = setup();
    const started = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Tamsin" } });
    expect(started.status).toBe(201);
    const view = (await started.json()) as { id: string; doc: string };
    expect(view.doc).toBe("off");
    const m = await env.talkAndLeave(view.id);

    expect(m.status).toBe("done");
    // No doc agent was ever made, so no scribe, editor or review call was paid for.
    expect(env.agents).toHaveLength(0);
    const usage = m.view().usage;
    for (const role of ["scribe", "editor", "consolidation", "review", "decider"] as const) expect(usage.byRole[role].calls, role).toBe(0);
    expect(usage.total).toMatchObject({ calls: 1, costUsd: 0.02 });

    // One summary call, from the transcript alone.
    expect(env.summaries).toHaveLength(1);
    expect(env.summaries[0]!.state).toBeNull();
    expect(env.summaries[0]!.transcript.map((u) => `${u.speaker}: ${u.text}`)).toEqual(["Tamsin: final level 1000", "Okello: final level 2000"]);
    expect(JSON.parse(readFileSync(m.manifest.outputs.summaryJson!, "utf8"))).toMatchObject({ tldr: "The release moves to Monday.", decisions: ["Ship 4.2 on Monday."] });
    expect(m.manifest.outputs.doc).toBeNull();
    expect(m.manifest.outputs.docNote).toBe(DOC_OFF_NOTE);

    // What Kurama reads as "the notes" is the summary.
    const doc = await env.call(`/meetings/${m.id}/doc`);
    expect(await doc.text()).toContain("The release moves to Monday.");
    // The published page has the summary and the transcript, and no doc.
    const pub = publicFiles("final", { manifest: m.manifest, read: (rel) => (existsSync(join(m.dir, rel)) ? readFileSync(join(m.dir, rel), "utf8") : null) }, { docModel: "fake", asrModel: "fake" }, new Date());
    const meta = JSON.parse(String(pub.find((f) => f.path === "meta.json")!.data)) as PublicMeta;
    expect(meta).toMatchObject({ status: "done", lines: 2, docNote: DOC_OFF_NOTE, files: { doc: false, state: false, summary: true, transcript: true } });
    expect(pub.map((f) => f.path)).toEqual(expect.arrayContaining(["summary.json", "summary.md", "transcript.json"]));
  });

  it('a start with doc: "live" turns the live doc on for that meeting only', async () => {
    const env = setup();
    const started = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Tamsin", doc: "live" } });
    expect(started.status).toBe(201);
    const view = (await started.json()) as { id: string; doc: string };
    expect(view.doc).toBe("live");
    // Asking again for the same channel returns the running meeting as it is.
    const again = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Okello", doc: "off" } });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { doc: string }).doc).toBe("live");

    const m = await env.talkAndLeave(view.id);
    expect(m.status).toBe("done");
    // The scribe ran (two lines, in one or two turns depending on timing).
    expect(env.agents.reduce((n, a) => n + a.calls, 0)).toBeGreaterThan(0);
    expect(m.manifest.outputs.doc).toBeTruthy();
    expect(Object.keys(JSON.parse(readFileSync(m.manifest.outputs.state!, "utf8")).items)).toEqual(["fact-0", "fact-1"]);
    // The summary still runs, now with the doc beside the transcript.
    expect(env.summaries).toHaveLength(1);
    expect(env.summaries[0]!.state).not.toBeNull();

    // The next meeting, started without the flag, is back to notes only.
    const next = await env.manager.start(GUILD, CHANNEL, "Tamsin");
    if (next.kind !== "created") throw new Error(next.kind);
    expect(next.meeting.view().doc).toBe("off");
    await next.meeting.suspend();
  });

  it("VOICE_DOC=live keeps the live doc as the default; a start can still turn it off", async () => {
    const env = setup({ defaultDoc: "live" });
    const a = await env.manager.start(GUILD, CHANNEL, "Tamsin");
    if (a.kind !== "created") throw new Error(a.kind);
    expect(a.meeting.view().doc).toBe("live");
    await a.meeting.suspend();
    const off = await env.call("/meetings/start", { method: "POST", body: { guildId: "333333333333333333", channelId: "444444444444444444", requestedBy: "Tamsin", doc: "off" } });
    expect(((await off.json()) as { doc: string }).doc).toBe("off");
    await env.manager.shutdown();
  });

  it("the start request takes doc in both forms and refuses other values", () => {
    expect(validStart({ guildId: GUILD, channelId: CHANNEL, requestedBy: "x", doc: "live" })).toEqual({ guildId: GUILD, channelId: CHANNEL, requestedBy: "x", doc: "live" });
    expect(validStart({ userId: TAMSIN.userId, requestedBy: "x", doc: "off" }, GUILD)).toEqual({ guildId: GUILD, userId: TAMSIN.userId, requestedBy: "x", doc: "off" });
    expect(validStart({ guildId: GUILD, channelId: CHANNEL, requestedBy: "x" })).toEqual({ guildId: GUILD, channelId: CHANNEL, requestedBy: "x" });
    for (const bad of ["on", "yes", true, 1, null]) expect(validStart({ guildId: GUILD, channelId: CHANNEL, requestedBy: "x", doc: bad })).toBe('doc must be "live" or "off"');
  });
});

describe("service setup from the environment", () => {
  const KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "VOICE_DOC", "SUMMARY_MODEL", "MODEL", "EDITOR_MODEL", "REVIEW_MODEL"] as const;
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const env = (set: Partial<Record<(typeof KEYS)[number], string>>) => {
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, set);
  };
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("builds the summarizer whenever its model has a key, also with the live doc off", () => {
    env({ ANTHROPIC_API_KEY: "test-key", VOICE_DOC: "off" });
    const off = agentSetup();
    expect(off.summarizer?.config.model).toBe("anthropic/claude-sonnet-5-5");
    expect(off.defaultDoc).toBe("off");
    // The live doc can still be asked for per meeting.
    expect(off.note).toBeNull();

    env({ ANTHROPIC_API_KEY: "test-key" });
    expect(agentSetup()).toMatchObject({ defaultDoc: "off", note: null });
    expect(agentSetup().summarizer).not.toBeNull();
  });

  it("without a key there is no summarizer and no doc agent; SUMMARY_MODEL=off turns the summary off", () => {
    env({});
    const none = agentSetup();
    expect(none.summarizer).toBeNull();
    expect(none.note).toMatch(/no API key for anthropic/);
    expect(none.make()).toBeNull();
    // .env.example's placeholder is not a key.
    env({ ANTHROPIC_API_KEY: "sk-ant-..." });
    expect(agentSetup().summarizer).toBeNull();
    env({ ANTHROPIC_API_KEY: "test-key", SUMMARY_MODEL: "off" });
    expect(agentSetup()).toMatchObject({ summarizer: null, note: null });
    // A summary model from another provider needs that provider's key, whatever the doc models use.
    env({ ANTHROPIC_API_KEY: "test-key", SUMMARY_MODEL: "openai/gpt-6-luna" });
    expect(agentSetup().summarizer).toBeNull();
  });

  it("reads the default doc mode from VOICE_DOC", () => {
    expect(defaultDocMode(undefined)).toBe("off");
    expect(defaultDocMode("")).toBe("off");
    expect(defaultDocMode("off")).toBe("off");
    expect(defaultDocMode("live")).toBe("live");
    // The value older .env files used for "the doc agent runs".
    expect(defaultDocMode("on")).toBe("live");
  });
});
