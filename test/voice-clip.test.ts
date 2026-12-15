/**
 * Live clips (LIVE_CLIP): utterances batched into fewer transcription requests, for Groq's free
 * tier, which bills every request as at least 10 s. Off by default: one request per utterance.
 */
import { describe, expect, it, vi } from "vitest";
import { ClipBatcher, clipAudioSec, clipPolicyFromEnv, DEFAULT_CLIP_POLICY, type ClipItem, type ClipPolicy } from "../src/voice/clipper.js";
import type { SpeechSegment } from "../src/voice/segmenter.js";
import { FakeAsr } from "./voice-helpers.js";
import { CHANNEL, GUILD, OKELLO, setup, TAMSIN } from "./voice-notes-helpers.js";

/** An utterance of `sec` seconds from `startSec` (meeting time). */
function utt(userId: string, startSec: number, sec: number): ClipItem<string> {
  const seg: SpeechSegment = { userId, startMs: startSec * 1000, endMs: (startSec + sec) * 1000, pcm: Buffer.alloc(Math.round(sec * 32000)) };
  return { seg, ref: `${userId}@${startSec}` };
}

function batcher(policy: Partial<ClipPolicy>, speaking: (u: string) => boolean = () => false) {
  const out: string[][] = [];
  const b = new ClipBatcher<string>({ ...DEFAULT_CLIP_POLICY, ...policy }, (items) => out.push(items.map((i) => i.ref)), speaking);
  /** An utterance becomes available 0.8 s after it ends (the segmenter's silence). */
  const add = (i: ClipItem<string>) => b.add(i, i.seg.endMs + 800);
  return { b, out, add };
}

describe("clip batcher", () => {
  it("speaker mode: one clip per speaker, sent waitSec after its first word", () => {
    const { b, out, add } = batcher({ mode: "speaker", waitSec: 10, pauseSec: null, minSec: 0 });
    add(utt("a", 0, 3));
    add(utt("b", 1, 2));
    add(utt("a", 4, 3));
    b.tick(9_900);
    expect(out).toEqual([]);
    b.tick(10_000);
    expect(out).toEqual([["a@0", "a@4"]]);
    b.tick(11_000);
    expect(out).toEqual([["a@0", "a@4"], ["b@1"]]);
  });

  it("pack mode: everyone's speech in one clip, closed when it holds maxSec of audio", () => {
    const { out, add } = batcher({ mode: "pack", maxSec: 12, waitSec: 30, pauseSec: null });
    add(utt("a", 0, 5));
    add(utt("b", 6, 4));
    expect(out).toEqual([]);
    // 5 + 1 (speaker gap) + 4 + 0.3 + 2 = 12.3 s: full
    add(utt("a", 11, 2));
    expect(out).toEqual([["a@0", "b@6", "a@11"]]);
    expect(clipAudioSec([utt("a", 0, 5), utt("b", 6, 4), utt("a", 11, 2)], 1)).toBeCloseTo(12.3);
  });

  it("an utterance that would pass the hard limit starts the next clip", () => {
    const { out, add } = batcher({ mode: "pack", maxSec: 28, hardSec: 28, waitSec: 60, pauseSec: null });
    add(utt("a", 0, 20));
    add(utt("b", 21, 10));
    expect(out).toEqual([["a@0"]]);
  });

  it("closes at a pause once it has minSec of speech, not while someone is talking", () => {
    let talking = true;
    const { b, out, add } = batcher({ mode: "pack", waitSec: 10, pauseSec: 1, minSec: 3 }, () => talking);
    add(utt("a", 0, 4));
    b.tick(5_000); // 1 s after a stopped, but b is talking
    expect(out).toEqual([]);
    talking = false;
    b.tick(5_100);
    expect(out).toEqual([["a@0"]]);
  });

  it("a tiny clip (a lone 'yeah') does not close at a pause; it waits for more, up to tinyWaitSec", () => {
    const { b, out, add } = batcher({ mode: "speaker", waitSec: 10, pauseSec: 1, minSec: 3, tinyWaitSec: 20 });
    add(utt("a", 0, 0.6));
    b.tick(12_000);
    expect(out).toEqual([]);
    add(utt("a", 13, 4));
    // the clip now has speech enough and its first word was 17 s ago: past waitSec
    b.tick(18_000);
    expect(out).toEqual([["a@0", "a@13"]]);
    const t = batcher({ mode: "speaker", waitSec: 10, pauseSec: 1, minSec: 3, tinyWaitSec: 20 });
    t.add(utt("a", 0, 0.6));
    t.b.tick(19_900);
    expect(t.out).toEqual([]);
    t.b.tick(20_000);
    expect(t.out).toEqual([["a@0"]]);
  });

  it("stretch makes clips wait longer when the free budget runs low", () => {
    const { b, out, add } = batcher({ mode: "pack", waitSec: 10, pauseSec: null, minSec: 0 });
    b.stretch = 2;
    add(utt("a", 0, 2));
    b.tick(15_000);
    expect(out).toEqual([]);
    b.tick(20_000);
    expect(out).toEqual([["a@0"]]);
  });

  it("flush sends what is pending", () => {
    const { b, out, add } = batcher({ mode: "speaker" });
    add(utt("a", 0, 2));
    add(utt("b", 0, 2));
    expect(b.pending).toBe(2);
    b.flush();
    expect(out).toEqual([["a@0"], ["b@0"]]);
    expect(b.pending).toBe(0);
  });

  it("LIVE_CLIP is off unless set; the settings read from the environment", () => {
    expect(clipPolicyFromEnv({})).toBeNull();
    expect(clipPolicyFromEnv({ LIVE_CLIP: "off" })).toBeNull();
    expect(clipPolicyFromEnv({ LIVE_CLIP: "pack" })).toEqual(DEFAULT_CLIP_POLICY);
    expect(clipPolicyFromEnv({ LIVE_CLIP: "speaker", LIVE_CLIP_WAIT_SECONDS: "15", LIVE_CLIP_PAUSE_SECONDS: "off", LIVE_CLIP_MAX_SECONDS: "40" })).toMatchObject({
      mode: "speaker",
      waitSec: 15,
      pauseSec: null,
      maxSec: 40,
      hardSec: 40,
    });
    expect(clipPolicyFromEnv({ LIVE_CLIP: "pack", LIVE_CLIP_MAX_SECONDS: "9000" })).toMatchObject({ maxSec: 600, hardSec: 600 });
  });
});

type Env = ReturnType<typeof setup>;

async function start(env: Env) {
  const res = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Tamsin" } });
  return env.manager.get(((await res.json()) as { id: string }).id)!;
}

async function leave(env: Env, m: Awaited<ReturnType<typeof start>>) {
  env.sources.at(-1)!.setHumans(0);
  await vi.waitFor(() => expect(m.status).not.toBe("recording"));
  await m.whenFinished();
}

const PACK: ClipPolicy = { ...DEFAULT_CLIP_POLICY, mode: "pack", waitSec: 10, pauseSec: 1, minSec: 5, tinyWaitSec: 20 };

describe("a meeting with live clips", () => {
  it("two speakers go out as one request and come back as a line each; gaps finds nothing missing", async () => {
    const asr = new FakeAsr();
    const env = setup({ asr, config: { finalAsr: "gaps", clip: PACK } });
    const m = await start(env);
    const src = env.sources.at(-1)!;
    env.speak(src, TAMSIN.userId, 1000, 1500);
    await env.pause(1000);
    env.speak(src, TAMSIN.userId, 1000, 500);
    await env.pause(1000);
    env.speak(src, OKELLO.userId, 2000, 1000);
    await env.pause(1000);
    // 3 s of speech: under minSec, so no early close at the pause
    expect(asr.clips).toHaveLength(0);
    expect(asr.utterances).toBe(0);
    await leave(env, m);
    expect(asr.clips).toHaveLength(1);
    expect(asr.clips[0]!.parts.map((p) => [p.speaker, p.utterances.length])).toEqual([
      [TAMSIN.userId, 2],
      [OKELLO.userId, 1],
    ]);
    expect(m.lines.map((l) => `${l.speaker}: ${l.text}`)).toEqual(["Tamsin: level 1000 for 2.0 s", "Okello: level 2000 for 1.0 s"]);
    // Tamsin's line covers both of her utterances, so nothing is sent again after the call.
    expect(m.lines[0]!.audioRefs).toHaveLength(2);
    expect(asr.finalStarts).toBe(0);
    expect(m.manifest.final).toMatchObject({ source: "gaps", retranscribed: 0, lines: 2 });
  });

  it("a clip closes at a pause once it has enough speech, and the budget's stretch is applied", async () => {
    const asr = new FakeAsr();
    asr.budget = { level: 0.2, stretch: 2 };
    const env = setup({ asr, config: { finalAsr: "gaps", clip: { ...PACK, minSec: 1 } } });
    const m = await start(env);
    const src = env.sources.at(-1)!;
    env.speak(src, TAMSIN.userId, 1000, 1500);
    await env.pause(1100);
    await vi.waitFor(() => expect(asr.clips).toHaveLength(1));
    await vi.waitFor(() => expect(m.lines).toHaveLength(1));
    expect(m.view().live.pendingUtterances).toBe(0);
    // stretch 2: the next clip of a lone tiny word waits 2 x tinyWaitSec
    expect((m as unknown as { batcher: ClipBatcher }).batcher.stretch).toBe(2);
    await leave(env, m);
  });

  it("a clip that fails is transcribed after the call; a working one is not", async () => {
    const asr = new FakeAsr();
    const env = setup({ asr, config: { finalAsr: "gaps", clip: { ...PACK, minSec: 1 } } });
    const m = await start(env);
    const src = env.sources.at(-1)!;
    asr.fail = true;
    env.speak(src, TAMSIN.userId, 1000, 1500);
    await env.pause(1100);
    await vi.waitFor(() => expect(m.manifest.liveFailures).toBe(1), { timeout: 5000 });
    asr.fail = false;
    env.speak(src, OKELLO.userId, 2000, 1500);
    await env.pause(1100);
    await vi.waitFor(() => expect(m.lines).toHaveLength(1));
    await leave(env, m);
    expect(asr.finalStarts).toBe(1);
    expect(asr.finalTracks.map((t) => [t.speaker, t.utterances.length])).toEqual([[TAMSIN.userId, 1]]);
    expect(m.manifest.final).toMatchObject({ source: "gaps", retranscribed: 1, lines: 2 });
  });

  it("without LIVE_CLIP every utterance is its own request, as before", async () => {
    const asr = new FakeAsr();
    const env = setup({ asr, config: { finalAsr: "gaps" } });
    const m = await env.talkAndLeave((await start(env)).id);
    expect(asr.clips).toHaveLength(0);
    expect(asr.utterances).toBe(2);
    expect(m.lines.every((l) => l.audioRefs === undefined)).toBe(true);
  });
});
