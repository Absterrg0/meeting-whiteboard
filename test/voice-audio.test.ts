import { describe, expect, it } from "vitest";
import { Downsampler48to16, durationMs, rms, tone48 } from "../src/voice/audio.js";
import { DEFAULT_SEGMENTER, SpeakerSegmenter, type SpeechSegment } from "../src/voice/segmenter.js";

/** 48 kHz stereo frames of 20 ms through the downsampler, like Discord delivers them. */
function downsample(stereo: Buffer): Buffer {
  const d = new Downsampler48to16();
  const out: Buffer[] = [];
  for (let i = 0; i < stereo.length; i += 3840) out.push(d.process(stereo.subarray(i, i + 3840)));
  return Buffer.concat(out);
}

describe("48 kHz stereo to 16 kHz mono", () => {
  it("keeps speech-band tones and their level, frame by frame", () => {
    const out = downsample(tone48(1000, 440, 0.3));
    expect(out.length).toBe(16000 * 2); // 1 s of 16 kHz s16le
    expect(rms(out.subarray(2000))).toBeCloseTo(0.3 / Math.SQRT2, 2);
  });

  it("filters what would alias (12 kHz cannot exist at 16 kHz)", () => {
    const out = downsample(tone48(1000, 12000, 0.3));
    expect(rms(out.subarray(2000))).toBeLessThan(0.01);
  });

  it("averages the two channels", () => {
    const stereo = Buffer.alloc(3840);
    for (let i = 0; i < 960; i++) {
      stereo.writeInt16LE(2000, i * 4);
      stereo.writeInt16LE(0, i * 4 + 2);
    }
    const out = new Downsampler48to16().process(Buffer.concat([stereo, stereo, stereo]).subarray(0, 3840));
    expect(out.length).toBe(640);
    expect(out.readInt16LE(400)).toBe(1000);
  });
});

describe("per-speaker segmentation", () => {
  const frame = Buffer.alloc(640, 1); // 20 ms at 16 kHz
  function run(times: number[], opts = DEFAULT_SEGMENTER) {
    const segs: SpeechSegment[] = [];
    const s = new SpeakerSegmenter("u1", (x) => segs.push(x), opts);
    for (const t of times) s.push(frame, t);
    s.flush();
    return segs;
  }
  const span = (from: number, ms: number) => Array.from({ length: ms / 20 }, (_, i) => from + (i + 1) * 20);

  it("splits at a pause of 0.8 s and fills shorter gaps with silence", () => {
    const segs = run([...span(1000, 2000), ...span(3300, 1000), ...span(5000, 500)]);
    // 1000-3000 and 3300-4300 are 300 ms apart: one utterance with the gap filled.
    // 5000 is 700 ms after 4300 (< 800 ms): still the same utterance.
    expect(segs).toHaveLength(1);
    expect(segs[0]!.startMs).toBe(1000);
    expect(durationMs(segs[0]!.pcm)).toBeCloseTo(4500, -1);
    const split = run([...span(1000, 2000), ...span(4000, 1000)]);
    expect(split.map((s) => [s.startMs, Math.round(durationMs(s.pcm))])).toEqual([
      [1000, 2000],
      [4000, 1000],
    ]);
  });

  it("ends an utterance on a timer tick once the speaker is quiet", () => {
    const segs: SpeechSegment[] = [];
    const s = new SpeakerSegmenter("u1", (x) => segs.push(x));
    for (const t of span(0, 1000)) s.push(frame, t);
    s.tick(1500);
    expect(segs).toHaveLength(0);
    s.tick(1800);
    expect(segs).toHaveLength(1);
  });

  it("cuts long monologues at a short pause after the soft limit, and always at the hard limit", () => {
    const opts = { ...DEFAULT_SEGMENTER, softMaxSec: 2, hardMaxSec: 4 };
    // 3 s of speech, a 400 ms pause, 1 s more: cut at the pause (past 2 s).
    expect(run([...span(0, 3000), ...span(3400, 1000)], opts)).toHaveLength(2);
    // 10 s without a pause: cut every 4 s.
    expect(run(span(0, 10000), opts).map((s) => Math.round(durationMs(s.pcm)))).toEqual([4000, 4000, 2000]);
  });

  it("drops clicks shorter than 250 ms", () => {
    expect(run(span(0, 100))).toHaveLength(0);
  });
});
