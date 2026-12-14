/**
 * Per-speaker utterance segmentation.
 *
 * Discord sends a speaker's packets only while they talk (the client gates on its own voice
 * activity), so a pause shows up as a gap in packet arrival. This joins one speaker's 16 kHz
 * frames into utterances:
 *  - a gap of `silenceMs` or more ends the utterance;
 *  - a shorter gap is filled with silence of the same length, so the audio keeps its rhythm;
 *  - past `softMaxSec`, the next gap of `softPauseMs` ends it; at `hardMaxSec` it is cut.
 * Times are meeting milliseconds from the clock the caller passes in (arrival time of a frame).
 * Silero VAD in the ASR worker then drops breaths and noise inside the utterance.
 */
import { BYTES_PER_SEC, FRAME_MS, silence } from "./audio.js";

export interface SegmenterOptions {
  silenceMs: number;
  softMaxSec: number;
  softPauseMs: number;
  hardMaxSec: number;
  /** Utterances shorter than this are dropped (clicks, a single packet). */
  minMs: number;
}

export const DEFAULT_SEGMENTER: SegmenterOptions = {
  silenceMs: 800,
  softMaxSec: 20,
  softPauseMs: 300,
  hardMaxSec: 28,
  minMs: 250,
};

export interface SpeechSegment {
  userId: string;
  /** Meeting time of the first frame, ms. */
  startMs: number;
  endMs: number;
  /** 16 kHz mono s16le. */
  pcm: Buffer;
}

export class SpeakerSegmenter {
  private parts: Buffer[] = [];
  private bytes = 0;
  private startMs = 0;
  private lastMs = -Infinity;

  constructor(
    readonly userId: string,
    private emit: (s: SpeechSegment) => void,
    private opts: SegmenterOptions = DEFAULT_SEGMENTER,
  ) {}

  get open(): boolean {
    return this.bytes > 0;
  }

  /** Length of the open utterance, seconds. */
  lengthSec(): number {
    return this.bytes / BYTES_PER_SEC;
  }

  /** One decoded frame that arrived at meeting time `atMs` (its end). */
  push(pcm16: Buffer, atMs: number): void {
    const gap = atMs - this.lastMs - FRAME_MS;
    if (this.open) {
      if (gap >= this.opts.silenceMs) this.close();
      else if (this.lengthSec() >= this.opts.softMaxSec && gap >= this.opts.softPauseMs) this.close();
      else if (gap > FRAME_MS * 2) this.append(silence(gap));
    }
    if (!this.open) this.startMs = atMs - (pcm16.length / BYTES_PER_SEC) * 1000;
    this.append(pcm16);
    this.lastMs = atMs;
    if (this.lengthSec() >= this.opts.hardMaxSec) this.close();
  }

  /** Called on a timer: ends the utterance once the speaker has been quiet long enough. */
  tick(nowMs: number): void {
    if (this.open && nowMs - this.lastMs >= this.opts.silenceMs) this.close();
  }

  /** End the open utterance now (meeting stop). */
  flush(): void {
    if (this.open) this.close();
  }

  private append(b: Buffer) {
    if (!b.length) return;
    this.parts.push(b);
    this.bytes += b.length;
  }

  private close() {
    const pcm = Buffer.concat(this.parts, this.bytes);
    const seg: SpeechSegment = { userId: this.userId, startMs: this.startMs, endMs: this.startMs + (pcm.length / BYTES_PER_SEC) * 1000, pcm };
    this.parts = [];
    this.bytes = 0;
    if ((pcm.length / BYTES_PER_SEC) * 1000 >= this.opts.minMs) this.emit(seg);
  }
}
