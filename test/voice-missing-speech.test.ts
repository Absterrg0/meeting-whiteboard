/**
 * When the free speech-to-text budget runs out and the pass after the call fails too, the page
 * says how much speech is missing instead of looking complete (the 2026-12-15 call published
 * 210 lines and lost about 130 minutes of speech without a word on the page).
 */
import { describe, expect, it, vi } from "vitest";
import type { PublicMeta } from "../src/voice/publicTypes.js";
import { missingSpeech } from "../src/voice/meeting.js";
import { missingText } from "../web/src/share/missing.js";
import { FakeAsr } from "./voice-helpers.js";
import { CHANNEL, GUILD, OKELLO, TAMSIN, setup } from "./voice-notes-helpers.js";

describe("missing speech", () => {
  it("speech that was never transcribed is counted and shown on the page", async () => {
    const asr = new FakeAsr();
    asr.failFinal = true;
    const env = setup({ asr });
    const r = await env.manager.start(GUILD, CHANNEL, "Tamsin");
    if (r.kind !== "created") throw new Error(r.kind);
    const m = env.manager.get(r.meeting.id)!;
    const src = env.sources.at(-1)!;
    env.speak(src, TAMSIN.userId, 1000, 1500);
    await env.pause(1000);
    await vi.waitFor(() => expect(m.lines).toHaveLength(1));
    // The live pass loses Okello's speech, and the pass after the call fails as well.
    asr.fail = true;
    env.speak(src, OKELLO.userId, 2000, 2000);
    await env.pause(1000);
    src.setHumans(0);
    await vi.waitFor(() => expect(m.status).not.toBe("recording"));
    await m.whenFinished();
    await m.publishing;

    expect(m.manifest.final).toMatchObject({ source: "live", lines: 1, missing: { utterances: 1, speechSec: 2 } });
    const meta = JSON.parse(env.published().get("meta.json")!) as PublicMeta;
    expect(meta.missing).toMatchObject({ speechSec: 2 });
    expect(meta.missing!.toSec).toBeGreaterThan(meta.missing!.fromSec);
  });

  it("a complete transcript has nothing missing", async () => {
    const env = setup();
    const r = await env.manager.start(GUILD, CHANNEL, "Tamsin");
    if (r.kind !== "created") throw new Error(r.kind);
    const m = await env.talkAndLeave(r.meeting.id);
    expect(m.manifest.final!.missing ?? null).toBeNull();
    expect((JSON.parse(env.published().get("meta.json")!) as PublicMeta).missing).toBeNull();
  });

  it("counts utterances and seconds, and the page reads in call time", () => {
    expect(missingSpeech([])).toBeNull();
    const u = (start: number, sec: number) => ({ start, path: "x", offset: 0, bytes: sec * 32000 });
    expect(missingSpeech([{ speaker: "a", utterances: [u(1980, 30), u(8000, 60)] }, { speaker: "b", utterances: [u(2100, 30)] }])).toEqual({
      utterances: 3, speechSec: 120, fromSec: 1980, toSec: 8060,
    });
    expect(missingText({ speechSec: 7800, fromSec: 1980, toSec: 8317 })).toBe("Transcript incomplete: about 130 min of speech between 0:33 and 2:18 was not transcribed");
  });
});
