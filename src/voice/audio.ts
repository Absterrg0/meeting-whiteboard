/**
 * Audio helpers for Discord voice: Discord decodes to 48 kHz stereo s16le; Whisper wants
 * 16 kHz mono. Speech has little energy above 7 kHz, so a short low-pass FIR then keeping every
 * third sample is enough (no resampling library needed).
 */

export const SAMPLE_RATE = 16000;
export const BYTES_PER_SEC = SAMPLE_RATE * 2;
/** Discord sends one Opus packet per 20 ms. */
export const FRAME_MS = 20;

/** Windowed-sinc low-pass taps (Hamming), normalised to unity gain at DC. */
function lowPassTaps(n: number, cutoffHz: number, rate: number): Float64Array {
  const taps = new Float64Array(n);
  const fc = cutoffHz / rate;
  const mid = (n - 1) / 2;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = i - mid;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
    taps[i] = sinc * w;
    sum += taps[i]!;
  }
  for (let i = 0; i < n; i++) taps[i]! /= sum;
  return taps;
}

const TAPS = lowPassTaps(31, 7000, 48000);

/**
 * 48 kHz interleaved stereo s16le -> 16 kHz mono s16le. Stateful: keeps the filter history and
 * the decimation phase across calls, so 20 ms frames in give a continuous signal out.
 */
export class Downsampler48to16 {
  private hist = new Float64Array(TAPS.length);
  private pos = 0;
  private phase = 0;

  process(stereo48: Buffer): Buffer {
    const frames = Math.floor(stereo48.length / 4);
    const out = Buffer.alloc(Math.ceil((frames + 2) / 3) * 2);
    let o = 0;
    const n = TAPS.length;
    for (let i = 0; i < frames; i++) {
      const mono = (stereo48.readInt16LE(i * 4) + stereo48.readInt16LE(i * 4 + 2)) / 2;
      this.hist[this.pos] = mono;
      this.pos = (this.pos + 1) % n;
      if (this.phase === 0) {
        let acc = 0;
        for (let k = 0; k < n; k++) acc += TAPS[k]! * this.hist[(this.pos + k) % n]!;
        out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(acc))), o);
        o += 2;
      }
      this.phase = (this.phase + 1) % 3;
    }
    return out.subarray(0, o);
  }
}

/** Mono 16 kHz silence of `ms` milliseconds. */
export function silence(ms: number): Buffer {
  return Buffer.alloc(Math.max(0, Math.round((ms / 1000) * SAMPLE_RATE)) * 2);
}

export function durationMs(pcm16: Buffer): number {
  return (pcm16.length / BYTES_PER_SEC) * 1000;
}

/** Root-mean-square level of 16-bit PCM, 0..1. */
export function rms(pcm16: Buffer): number {
  const n = Math.floor(pcm16.length / 2);
  if (!n) return 0;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm16.readInt16LE(i * 2) / 32768;
    acc += v * v;
  }
  return Math.sqrt(acc / n);
}

/** A tone as 48 kHz stereo s16le, `ms` long (tests and the offline demo). */
export function tone48(ms: number, hz = 220, amp = 0.3): Buffer {
  const n = Math.round((ms / 1000) * 48000);
  const buf = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * hz * i) / 48000) * amp * 32767);
    buf.writeInt16LE(v, i * 4);
    buf.writeInt16LE(v, i * 4 + 2);
  }
  return buf;
}
