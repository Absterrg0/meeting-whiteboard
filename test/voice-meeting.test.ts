/**
 * The Discord meeting pipeline without Discord: synthetic per-speaker PCM goes through the
 * segmenter, the audio store, live transcription (a fake worker), the real MeetingSession and
 * reducer, checkpoints in a local sink, the empty-channel stop, the final pass and resume.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Utterance } from "../src/core/types.js";
import { ScriptedVoiceSource } from "../src/voice/fakeSource.js";
import { MeetingManager } from "../src/voice/manager.js";
import { DEFAULT_MEETING_CONFIG, type MeetingConfig, type RebuildResult } from "../src/voice/meeting.js";
import { LocalDirSink } from "../src/voice/sink.js";
import type { LiveLine, MeetingManifest } from "../src/voice/types.js";
import { FakeAsr, frame, recordingAgent } from "./voice-helpers.js";

const GUILD = "111111111111111111";
const CHANNEL = "222222222222222222";
const ASHA = { userId: "900000000000000001", name: "Asha" };
const RAVI = { userId: "900000000000000002", name: "Ravi" };
const T0 = Date.parse("2026-12-05T10:00:00Z");

function setup(opts: { root?: string; config?: Partial<MeetingConfig>; agent?: boolean; people?: { userId: string; name: string }[] } = {}) {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), "voice-"));
  const clock = { ms: T0 };
  const sink = new LocalDirSink(join(root, "sink"));
  const asr = new FakeAsr();
  const sources: ScriptedVoiceSource[] = [];
  const rebuilds: Utterance[][] = [];
  const agents: ReturnType<typeof recordingAgent>[] = [];
  const manager = new MeetingManager({
    meetingsDir: join(root, "meetings"),
    sink,
    asr,
    sources: () => {
      const s = new ScriptedVoiceSource(opts.people ?? [ASHA, RAVI]);
      sources.push(s);
      return s;
    },
    agent: () => {
      if (!opts.agent) return null;
      const a = recordingAgent();
      agents.push(a);
      return a;
    },
    agentNote: opts.agent ? null : "no API key (test)",
    defaultDoc: "live",
    log: () => {},
    maxConcurrent: 2,
    now: () => clock.ms,
    config: { ...DEFAULT_MEETING_CONFIG, emptyTimeoutMs: 60, finalPollMs: 5, checkpointMs: 3600_000, ...opts.config },
    rebuildDoc: async (utterances, dir): Promise<RebuildResult> => {
      rebuilds.push(utterances);
      return { doc: join(dir, "design-doc.md"), state: join(dir, "state.json"), events: join(dir, "events.jsonl"), diagram: join(dir, "diagram.mmd") };
    },
  });
  /** A speaker talks for `ms`: one 20 ms frame per step of the meeting clock. */
  const speak = (src: ScriptedVoiceSource, userId: string, lvl: number, ms: number) => {
    for (let t = 0; t < ms; t += 20) {
      clock.ms += 20;
      src.frame(userId, frame(lvl));
    }
  };
  /** Silence: the clock moves on and the meeting's 100 ms tick closes open utterances. */
  const pause = async (ms: number) => {
    clock.ms += ms;
    await new Promise((r) => setTimeout(r, 150));
  };
  return { root, clock, sink, asr, sources, manager, speak, pause, rebuilds, agents };
}

const lineSummary = (l: LiveLine) => [l.speaker, l.text, l.t];

describe("Discord meeting pipeline (offline)", () => {
  it("named per-speaker lines feed the live doc; checkpoints; empty channel ends it; final pass rebuilds", async () => {
    const env = setup({ agent: true });
    const r = await env.manager.start(GUILD, CHANNEL, "333333333333333333");
    expect(r.kind).toBe("created");
    if (r.kind !== "created") return;
    const m = r.meeting;
    const src = env.sources[0]!;
    expect(m.status).toBe("recording");

    env.speak(src, ASHA.userId, 1000, 2000); // 0.0-2.0 s
    await env.pause(300); // a short pause stays inside the utterance
    env.speak(src, ASHA.userId, 1000, 1000); // 2.3-3.3 s
    await env.pause(1000); // ends it
    env.speak(src, RAVI.userId, 3000, 1500); // 4.3-5.8 s
    await env.pause(1000);
    await vi.waitFor(() => expect(m.lines).toHaveLength(2));

    expect(m.lines.map(lineSummary)).toEqual([
      ["Asha", "level 1000 for 3.0 s", 0],
      ["Ravi", "level 3000 for 1.5 s", 4.3],
    ]);
    // The same lines reached the existing session, and its scribe (fake) recorded them via the reducer.
    expect(m.session.transcript.map((u) => [u.speaker, u.text])).toEqual([
      ["Asha", "level 1000 for 3.0 s"],
      ["Ravi", "level 3000 for 1.5 s"],
    ]);
    await vi.waitFor(() => expect(Object.keys(m.session.state.items)).toHaveLength(2), { timeout: 3000 });

    // A checkpoint carries the audio, transcript, events, state, doc and the manifest.
    await m.checkpoint("test");
    const files = (await env.sink.get(m.id))!;
    expect([...files.keys()].filter((f) => f.startsWith("audio/")).sort()).toEqual([
      // Period 0 was the "started" checkpoint; this speech is period 1.
      `audio/${ASHA.userId}/0001.jsonl`,
      `audio/${ASHA.userId}/0001.pcm`,
      `audio/${RAVI.userId}/0001.jsonl`,
      `audio/${RAVI.userId}/0001.pcm`,
    ]);
    expect(files.get("transcript.jsonl")!.toString().trim().split("\n")).toHaveLength(2);
    expect(files.get("events.jsonl")!.toString().trim().split("\n")).toHaveLength(2);
    expect(files.get("design-doc.md")!.toString()).toContain("level 3000");
    const manifest = JSON.parse(files.get("meeting.json")!.toString()) as MeetingManifest;
    expect(manifest.status).toBe("recording");
    expect(manifest.processed).toBe(2);

    // Everyone leaves; after the timeout the bot leaves and finalizes.
    env.sources[0]!.setHumans(0);
    await vi.waitFor(() => expect(m.status).not.toBe("recording"));
    expect(src.stopped).toBe(1);
    await m.whenFinished();
    expect(m.status).toBe("done");
    expect(m.manifest.stopReason).toBe("empty");

    // The final pass read each utterance's audio back from disk (by path, offset, bytes).
    const finalLines = readFileSync(m.manifest.outputs.transcript!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LiveLine);
    expect(finalLines.map(lineSummary)).toEqual([
      ["Asha", "final level 1000", 0],
      ["Ravi", "final level 3000", 4.3],
    ]);
    expect(readFileSync(m.manifest.outputs.transcriptText!, "utf8")).toContain("**00:00:04 Ravi:** final level 3000");
    expect(env.rebuilds).toHaveLength(1);
    expect(env.rebuilds[0]!.map((u) => [u.speaker, u.text])).toEqual([
      ["Asha", "final level 1000"],
      ["Ravi", "final level 3000"],
    ]);
    // The final checkpoint is in the sink with status done.
    const after = JSON.parse((await env.sink.get(m.id))!.get("meeting.json")!.toString()) as MeetingManifest;
    expect(after.status).toBe("done");
    expect((await env.sink.get(m.id))!.has("final/transcript.jsonl")).toBe(true);
  });

  it("someone coming back cancels the empty-channel timer", async () => {
    const env = setup({ config: { emptyTimeoutMs: 200 } });
    const r = await env.manager.start(GUILD, CHANNEL, "333333333333333333");
    if (r.kind !== "created") throw new Error(r.kind);
    env.sources[0]!.setHumans(0);
    await new Promise((res) => setTimeout(res, 50));
    env.sources[0]!.setHumans(1);
    await new Promise((res) => setTimeout(res, 300));
    expect(r.meeting.status).toBe("recording");
    await env.manager.stop(r.meeting.id);
    await r.meeting.whenFinished();
    expect(r.meeting.manifest.stopReason).toBe("api");
  });

  it("without a model key it still records and writes the final transcript, and says why there is no doc", async () => {
    const env = setup();
    const r = await env.manager.start(GUILD, CHANNEL, "333333333333333333");
    if (r.kind !== "created") throw new Error(r.kind);
    env.speak(env.sources[0]!, ASHA.userId, 2000, 1000);
    await env.pause(1000);
    await vi.waitFor(() => expect(r.meeting.lines).toHaveLength(1));
    await env.manager.stop(r.meeting.id);
    await r.meeting.whenFinished();
    expect(r.meeting.status).toBe("done");
    expect(r.meeting.manifest.outputs.doc).toBeNull();
    expect(r.meeting.manifest.outputs.docNote).toBe("no API key (test)");
    expect(existsSync(r.meeting.manifest.outputs.transcript!)).toBe(true);
    expect(env.rebuilds).toHaveLength(0);
  });

  it("keeps the audio when live transcription fails, and the final pass still gets it", async () => {
    const env = setup();
    const r = await env.manager.start(GUILD, CHANNEL, "333333333333333333");
    if (r.kind !== "created") throw new Error(r.kind);
    env.asr.fail = true;
    env.speak(env.sources[0]!, RAVI.userId, 1500, 1000);
    await env.pause(1000);
    await vi.waitFor(() => expect(r.meeting.view().live.transcriptionFailures).toBe(1), { timeout: 4000 });
    expect(r.meeting.lines).toHaveLength(0);
    env.asr.fail = false;
    await env.manager.stop(r.meeting.id);
    await r.meeting.whenFinished();
    const final = readFileSync(r.meeting.manifest.outputs.transcript!, "utf8");
    expect(final).toContain("final level 1500");
  });

  it("two people with the same display name get distinct labels", async () => {
    const env = setup({ people: [ASHA, { userId: "900000000000004321", name: "Asha" }] });
    const r = await env.manager.start(GUILD, CHANNEL, "333333333333333333");
    if (r.kind !== "created") throw new Error(r.kind);
    expect(r.meeting.speakerLabel(ASHA.userId)).toBe("Asha (0001)");
    expect(r.meeting.speakerLabel("900000000000004321")).toBe("Asha (4321)");
    await env.manager.stop(r.meeting.id);
    await r.meeting.whenFinished();
  });

  it("resumes an unfinished meeting from the last checkpoint after a crash", async () => {
    const env = setup({ agent: true });
    const r = await env.manager.start(GUILD, CHANNEL, "333333333333333333");
    if (r.kind !== "created") throw new Error(r.kind);
    const m = r.meeting;
    env.speak(env.sources[0]!, ASHA.userId, 1000, 2000);
    await env.pause(1000);
    await vi.waitFor(() => expect(m.lines).toHaveLength(1));
    await vi.waitFor(() => expect(m.session.processedCount()).toBe(1), { timeout: 3000 });
    await m.checkpoint("periodic");
    // Said after the checkpoint: lost in the crash (at most one checkpoint interval).
    env.speak(env.sources[0]!, RAVI.userId, 3000, 1000);
    await env.pause(1000);
    await vi.waitFor(() => expect(m.lines).toHaveLength(2));
    // Crash: no shutdown, no checkpoint. Silence the old process's timers for the test.
    (m as unknown as { stopTimers(): void }).stopTimers();
    m.session.dispose();

    // A new process on the same data and sink.
    env.clock.ms += 30_000;
    const env2 = setup({ root: env.root, agent: true });
    env2.clock.ms = env.clock.ms;
    const resumed = await env2.manager.resumeAll();
    expect(resumed).toEqual([m.id]);
    const m2 = env2.manager.get(m.id)!;
    expect(m2.status).toBe("recording");
    expect(env2.sources[0]!.started).toBe(1); // rejoined the channel
    expect(m2.manifest.resumes).toBe(1);
    expect(m2.lines.map(lineSummary)).toEqual([["Asha", "level 1000 for 2.0 s", 0]]);
    // The doc state came back from the event log, and the scribe does not redo old lines.
    expect(Object.keys(m2.session.state.items)).toEqual(["fact-0"]);
    expect(m2.session.processedCount()).toBe(1);
    // The meeting clock carries on from wall time: the restart is a gap.
    expect(m2.meetingSec()).toBeGreaterThan(30);

    env2.speak(env2.sources[0]!, RAVI.userId, 3000, 1000);
    await env2.pause(1000);
    await vi.waitFor(() => expect(m2.lines).toHaveLength(2));
    await vi.waitFor(() => expect(Object.keys(m2.session.state.items)).toHaveLength(2), { timeout: 3000 });
    expect(m2.lines[1]!.t).toBeGreaterThan(30);
    await env2.manager.stop(m.id);
    await m2.whenFinished();
    expect(m2.status).toBe("done");
    // The final pass covers the audio from before the crash (restored from the sink) and after.
    const final = readFileSync(m2.manifest.outputs.transcript!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LiveLine);
    expect(final.map((l) => [l.speaker, l.text])).toEqual([
      ["Asha", "final level 1000"],
      ["Ravi", "final level 3000"],
    ]);
    // Audio files from both processes: period 1 before the crash; period 2 (Ravi's lost line)
    // is gone, period 3 is after the restart.
    expect(m2.manifest.audioFiles.filter((f) => f.endsWith(".pcm")).sort()).toEqual([`audio/${ASHA.userId}/0001.pcm`, `audio/${RAVI.userId}/0003.pcm`]);
  });

  it("audio from a checkpoint the sink refused is sent with the next one", async () => {
    const env = setup();
    const r = await env.manager.start(GUILD, CHANNEL, "333333333333333333");
    if (r.kind !== "created") throw new Error(r.kind);
    env.speak(env.sources[0]!, ASHA.userId, 1000, 1000);
    await env.pause(1000);
    await vi.waitFor(() => expect(r.meeting.lines).toHaveLength(1));
    const put = env.sink.put.bind(env.sink);
    env.sink.put = async () => {
      throw new Error("disk full");
    };
    await expect(r.meeting.checkpoint("periodic")).rejects.toThrow(/disk full/);
    env.sink.put = put;
    await r.meeting.checkpoint("periodic");
    const files = (await env.sink.get(r.meeting.id))!;
    expect(files.has(`audio/${ASHA.userId}/0001.pcm`)).toBe(true);
    expect(r.meeting.manifest.audioFiles.filter((f) => f.endsWith(".pcm"))).toEqual([`audio/${ASHA.userId}/0001.pcm`]);
    await env.manager.stop(r.meeting.id);
    await r.meeting.whenFinished();
  });

  it("a meeting that was finalizing when the process died is finalized again on restart", async () => {
    const env = setup();
    const r = await env.manager.start(GUILD, CHANNEL, "333333333333333333");
    if (r.kind !== "created") throw new Error(r.kind);
    env.speak(env.sources[0]!, ASHA.userId, 1000, 1000);
    await env.pause(1000);
    await vi.waitFor(() => expect(r.meeting.lines).toHaveLength(1));
    // Simulate dying right after the stop checkpoint: status finalizing in the sink.
    r.meeting.manifest.status = "finalizing";
    await r.meeting.checkpoint("stopped");
    (r.meeting as unknown as { stopTimers(): void }).stopTimers();
    r.meeting.session.dispose();

    const env2 = setup({ root: env.root });
    expect(await env2.manager.resumeAll()).toEqual([r.meeting.id]);
    const m2 = env2.manager.get(r.meeting.id)!;
    await m2.whenFinished();
    expect(m2.status).toBe("done");
    expect(env2.sources[0]!.started).toBe(0); // no rejoin, just the final pass
    expect(readFileSync(m2.manifest.outputs.transcript!, "utf8")).toContain("final level 1000");
  });

  it("a channel that can't be joined fails the start and is recorded", async () => {
    const env = setup();
    const orig = env.manager["deps"].sources;
    env.manager["deps"].sources = (g: string, c: string) => {
      const s = orig(g, c) as ScriptedVoiceSource;
      s.failWith = "Missing Access";
      return s;
    };
    const r = await env.manager.start(GUILD, CHANNEL, "333333333333333333");
    expect(r.kind).toBe("failed");
    if (r.kind !== "failed") return;
    expect(r.meeting.status).toBe("failed");
    expect(r.meeting.manifest.error).toMatch(/Missing Access/);
    // Not counted as active: a new start for the guild is possible.
    expect(env.manager.active()).toHaveLength(0);
  });
});
