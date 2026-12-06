/**
 * A meeting service without Discord or a model, for the notes tests: two people in a channel, a
 * fake notes call, a doc agent that counts its turns, and a publisher that records its jobs.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { emptyUsage } from "../src/agent/index.js";
import type { SummaryInput, SummaryResult } from "../src/agent/summary.js";
import { createApi } from "../src/voice/api.js";
import { ScriptedVoiceSource } from "../src/voice/fakeSource.js";
import { MeetingManager } from "../src/voice/manager.js";
import { DEFAULT_MEETING_CONFIG, type MeetingConfig } from "../src/voice/meeting.js";
import { shareUrl, type MeetingPublishing, type PublishJob, type PublishResult } from "../src/voice/publish.js";
import { LocalDirSink } from "../src/voice/sink.js";
import type { DocMode } from "../src/voice/types.js";
import { FakeAsr, frame, recordingAgent } from "./voice-helpers.js";

export const GUILD = "111111111111111111";
export const CHANNEL = "222222222222222222";
export const TAMSIN = { userId: "910000000000000001", name: "Tamsin" };
export const OKELLO = { userId: "910000000000000002", name: "Okello" };
export const SECRET = "meeting-secret-0123456789abcdef";

export const FAKE_SUMMARY = { tldr: "The release moves to Monday.", topics: [{ heading: "Release", points: ["4.2 ships on Monday."] }], decisions: ["Ship 4.2 on Monday."], actionItems: [{ task: "Update the release calendar", owner: "Okello", due: "today" }], openQuestions: [], nextSteps: [] };

export const fakeNotes = (model = "anthropic/claude-sonnet-5-5"): SummaryResult => ({
  summary: FAKE_SUMMARY,
  markdown: "# Call\n\n## TL;DR\n\nThe release moves to Monday.\n",
  usage: { ...emptyUsage(), calls: 1, costUsd: 0.02, inputTokens: 3000, outputTokens: 900 },
  model,
});

export interface SetupOptions {
  defaultDoc?: DocMode;
  config?: Partial<MeetingConfig>;
  /** The notes call; null = no summarizer. Default: a fake that always answers. */
  summarize?: ((input: SummaryInput) => Promise<SummaryResult>) | null;
  asr?: FakeAsr;
  /** Reuse another setup's directories (a restarted service). */
  root?: string;
}

export function setup(opts: SetupOptions = {}) {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), "voice-notes-"));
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
          return fakeNotes();
        }
      : opts.summarize;
  const jobs: PublishJob[] = [];
  const publishing: MeetingPublishing = {
    publisher: {
      publish: async (j: PublishJob): Promise<PublishResult> => {
        jobs.push(j);
        return { ok: true, at: new Date(clock.ms).toISOString(), commit: "abc", error: null };
      },
    },
    shareUrl: (slug) => shareUrl("https://notes.example.app", slug),
    info: { docModel: "fake", asrModel: "fake" },
  };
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
    publishing,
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
    await m.publishing;
    return m;
  };
  /** The files of the last push of the final page, by name. */
  const published = () => new Map((jobs.filter((j) => j.kind === "final").at(-1)?.files ?? []).map((f) => [f.path, String(f.data)]));
  return { root, clock, sink, asr, manager, app, call, sources, agents, summaries, jobs, published, speak, pause, talkAndLeave };
}

