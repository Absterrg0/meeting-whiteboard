/**
 * FINAL_ASR=gaps: after the call the notes are written from the live transcript, and only an
 * utterance the live pass has no line for is transcribed again. FINAL_ASR=full (the default)
 * transcribes the whole call again, as before.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { finalAsrMode } from "../src/voice/meeting.js";
import { FakeAsr } from "./voice-helpers.js";
import { CHANNEL, GUILD, OKELLO, setup, TAMSIN } from "./voice-notes-helpers.js";

type Env = ReturnType<typeof setup>;

async function start(env: Env) {
  const res = await env.call("/meetings/start", { method: "POST", body: { guildId: GUILD, channelId: CHANNEL, requestedBy: "Tamsin" } });
  return env.manager.get(((await res.json()) as { id: string }).id)!;
}

async function leave(env: Env, m: Awaited<ReturnType<typeof start>>) {
  env.sources.at(-1)!.setHumans(0);
  await vi.waitFor(() => expect(m.status).not.toBe("recording"));
  await m.whenFinished();
  await m.publishing;
}

const finalLines = (m: { manifest: { outputs: { transcript: string | null } } }) =>
  readFileSync(m.manifest.outputs.transcript!, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { speaker: string; text: string });

describe("final transcription: only the gaps", () => {
  it("FINAL_ASR picks the mode; the full pass is the default", () => {
    expect([undefined, "", "full", "FULL", "nonsense"].map(finalAsrMode)).toEqual(["full", "full", "full", "full", "full"]);
    expect(["gaps", " Gaps "].map(finalAsrMode)).toEqual(["gaps", "gaps"]);
  });

  it("a complete live transcript is not transcribed again", async () => {
    const env = setup({ config: { finalAsr: "gaps" } });
    const m = await env.talkAndLeave((await start(env)).id);
    expect(m.status).toBe("done");
    // No job after the call: the notes do not wait for one.
    expect(env.asr.finalStarts).toBe(0);
    expect(m.manifest.final).toMatchObject({ source: "gaps", retranscribed: 0, lines: 2 });
    // The lines are the live ones, word for word.
    expect(finalLines(m)).toEqual([
      { speaker: "Tamsin", text: "level 1000 for 1.5 s" },
      { speaker: "Okello", text: "level 2000 for 1.0 s" },
    ].map((l) => expect.objectContaining(l)));
    expect(env.summaries).toHaveLength(1);
    expect(env.summaries[0]!.transcript.map((u) => u.text)).toEqual(["level 1000 for 1.5 s", "level 2000 for 1.0 s"]);
    expect(env.summaries[0]!.coverage).toEqual({ lines: 2, failedUtterances: 0, transcript: "live" });
    expect(env.published().has("summary.json")).toBe(true);
  });

  it("an utterance that failed live is the only one transcribed after the call", async () => {
    const asr = new FakeAsr();
    const env = setup({ config: { finalAsr: "gaps" }, asr });
    const m = await start(env);
    const src = env.sources.at(-1)!;
    // The worker is down while Tamsin speaks: no live line for her, the audio is kept.
    asr.fail = true;
    env.speak(src, TAMSIN.userId, 1000, 1500);
    await env.pause(1000);
    await vi.waitFor(() => expect(m.manifest.liveFailures).toBe(1), { timeout: 5000 });
    asr.fail = false;
    env.speak(src, OKELLO.userId, 2000, 1000);
    await env.pause(1000);
    await vi.waitFor(() => expect(m.lines).toHaveLength(1));
    await leave(env, m);

    expect(m.status).toBe("done");
    expect(asr.finalStarts).toBe(1);
    expect(asr.finalTracks.map((t) => [t.speaker, t.utterances.length])).toEqual([[TAMSIN.userId, 1]]);
    expect(m.manifest.final).toMatchObject({ source: "gaps", retranscribed: 1, lines: 2 });
    // Her line comes from the pass after the call, his is the live one. In order.
    expect(finalLines(m).map((l) => `${l.speaker}: ${l.text}`)).toEqual(["Tamsin: final level 1000", "Okello: level 2000 for 1.0 s"]);
    // Nothing is missing from the notes, so they say nothing about gaps.
    expect(env.summaries[0]!.coverage).toEqual({ lines: 2, failedUtterances: 0, transcript: "live" });
  });

  it("when the gap cannot be transcribed either, the notes are still written and say what is missing", async () => {
    const asr = new FakeAsr();
    const env = setup({ config: { finalAsr: "gaps" }, asr });
    const m = await start(env);
    const src = env.sources.at(-1)!;
    asr.fail = true;
    env.speak(src, TAMSIN.userId, 1000, 1500);
    await env.pause(1000);
    await vi.waitFor(() => expect(m.manifest.liveFailures).toBe(1), { timeout: 5000 });
    asr.fail = false;
    asr.failFinal = true;
    env.speak(src, OKELLO.userId, 2000, 1000);
    await env.pause(1000);
    await vi.waitFor(() => expect(m.lines).toHaveLength(1));
    await leave(env, m);

    expect(m.status).toBe("done");
    expect(m.manifest.final).toMatchObject({ source: "live", retranscribed: 0, lines: 1 });
    expect(env.summaries[0]!.coverage).toEqual({ lines: 1, failedUtterances: 1, transcript: "live" });
    expect(env.published().get("summary.md")).toContain("1 stretch of speech could not be transcribed");
  });

  it("the default still transcribes the whole call again", async () => {
    const env = setup();
    const m = await env.talkAndLeave((await start(env)).id);
    expect(env.asr.finalStarts).toBe(1);
    expect(env.asr.finalTracks.reduce((n, t) => n + t.utterances.length, 0)).toBe(2);
    expect(m.manifest.final).toMatchObject({ source: "final", retranscribed: 2 });
    expect(finalLines(m).map((l) => l.text)).toEqual(["final level 1000", "final level 2000"]);
  });
});
