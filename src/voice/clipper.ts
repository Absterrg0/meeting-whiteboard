/**
 * Live clips: utterances batched into fewer, longer transcription requests.
 *
 * Groq's free tier bills every request as at least 10 s of audio and allows only so many requests
 * a day per model: 2,000 when the clip rules were measured (bench/asr/bakeoff/groq_policy.py),
 * 100 on 15 December 2026, when 10 s clips (about 350 requests a call-hour) ran out 33 minutes
 * into a call. A clip holds several utterances, and in "pack" mode several speakers: the worker
 * puts each speaker's speech in one request and splits the words back by their timestamps
 * (asr/meeting_asr/backend.py). The default clip is now about a minute and a half of the call
 * (40 to 60 requests a call-hour). The live notes are written every LIVE_BATCH_SECONDS (100 s),
 * so they are no later; the live transcript arrives in bigger steps.
 *
 * A clip is sent when the first of these happens:
 *  - it holds `maxSec` of audio;
 *  - `waitSec` has passed since its first word (`tinyWaitSec` while it holds less than `minSec`
 *    of speech, so a lone "yeah" waits for more instead of costing a request of its own);
 *  - nobody in it has spoken for `pauseSec`, and it holds at least `minSec` of speech;
 *  - the next utterance would take it past `hardSec` (it goes into the next clip).
 * `stretch` multiplies both waits and minSec; the worker raises it as the day's free budget runs
 * low.
 */
import { BYTES_PER_SEC } from "./audio.js";
import type { SpeechSegment } from "./segmenter.js";

export interface ClipPolicy {
  /** "speaker": one clip per speaker at a time. "pack": one clip for everyone. */
  mode: "speaker" | "pack";
  maxSec: number;
  waitSec: number;
  /** null: no early close at a pause. */
  pauseSec: number | null;
  minSec: number;
  tinyWaitSec: number;
  hardSec: number;
  /** Silence the worker puts between two speakers in one request (counted towards maxSec). */
  speakerGapSec: number;
}

/**
 * The default: a clip closes 90 s after its first word, at 150 s of audio (the worker's
 * ASR_GROQ_MAX_REQUEST_SEC), or at a 1 s pause once it holds 60 s of speech.
 */
export const DEFAULT_CLIP_POLICY: ClipPolicy = {
  mode: "pack",
  maxSec: 150,
  waitSec: 90,
  pauseSec: 1,
  minSec: 60,
  tinyWaitSec: 90,
  hardSec: 150,
  speakerGapSec: 1,
};

/** The most audio one live request may hold (Groq's 25 MB file limit is about 13 minutes). */
export const MAX_CLIP_SEC = 600;

export interface ClipItem<R = unknown> {
  seg: SpeechSegment;
  /** Where the utterance's audio is stored. */
  ref: R;
}

function segSec(s: SpeechSegment): number {
  return s.pcm.length / BYTES_PER_SEC;
}

/** Audio length of a clip as the worker builds it: each speaker's utterances together, 0.3 s between utterances, speakerGapSec between speakers. */
export function clipAudioSec<R>(items: ClipItem<R>[], speakerGapSec: number): number {
  const by = new Map<string, number[]>();
  for (const it of items) {
    const l = by.get(it.seg.userId) ?? [];
    l.push(segSec(it.seg));
    by.set(it.seg.userId, l);
  }
  let total = 0;
  for (const l of by.values()) total += l.reduce((a, b) => a + b, 0) + 0.3 * (l.length - 1);
  return total + speakerGapSec * Math.max(0, by.size - 1);
}

export class ClipBatcher<R = unknown> {
  private open = new Map<string, ClipItem<R>[]>();
  /** Multiplies waitSec and tinyWaitSec (1 = as configured). */
  stretch = 1;

  constructor(
    readonly policy: ClipPolicy,
    private emit: (items: ClipItem<R>[]) => void,
    /** Is this speaker talking right now (an utterance in progress)? Used for the pause rule. */
    private speaking: (userId: string) => boolean = () => false,
  ) {}

  private key(userId: string): string {
    return this.policy.mode === "pack" ? "*" : userId;
  }

  /** Utterances waiting to be sent. */
  get pending(): number {
    let n = 0;
    for (const l of this.open.values()) n += l.length;
    return n;
  }

  /** An utterance has ended (the segmenter emitted it) at meeting time nowMs. */
  add(item: ClipItem<R>, nowMs: number): void {
    const k = this.key(item.seg.userId);
    this.tickKey(k, nowMs, item.seg.startMs);
    const cur = this.open.get(k) ?? [];
    if (cur.length && clipAudioSec([...cur, item], this.policy.speakerGapSec) > this.policy.hardSec) this.close(k);
    const list = this.open.get(k) ?? [];
    list.push(item);
    this.open.set(k, list);
    if (clipAudioSec(list, this.policy.speakerGapSec) >= Math.min(this.policy.maxSec, this.policy.hardSec)) this.close(k);
  }

  /** Called on a timer: sends the clips that are due at meeting time nowMs. */
  tick(nowMs: number): void {
    for (const k of [...this.open.keys()]) this.tickKey(k, nowMs);
  }

  /** Send everything now (the meeting is stopping). */
  flush(): void {
    for (const k of [...this.open.keys()]) this.close(k);
  }

  private tickKey(k: string, nowMs: number, nextStartMs?: number): void {
    const cur = this.open.get(k);
    if (!cur?.length) return;
    const p = this.policy;
    const first = Math.min(...cur.map((i) => i.seg.startMs));
    const lastEnd = Math.max(...cur.map((i) => i.seg.endMs));
    const speech = cur.reduce((a, i) => a + segSec(i.seg), 0);
    // A stretched clip also needs more speech before a pause may close it, or the pauses would
    // keep the requests as frequent as before.
    const tiny = speech < Math.min(p.minSec * this.stretch, p.maxSec * 0.75);
    // Pause: nobody in the clip (in pack mode: nobody at all) has spoken since lastEnd + pauseSec.
    if (p.pauseSec !== null && !tiny && nowMs >= lastEnd + p.pauseSec * 1000) {
      const resumed = nextStartMs !== undefined ? nextStartMs < lastEnd + p.pauseSec * 1000 : this.talking(k, cur);
      if (!resumed) return this.close(k);
    }
    const wait = (tiny ? Math.max(p.tinyWaitSec, p.waitSec) : p.waitSec) * this.stretch;
    if (nowMs >= first + wait * 1000) this.close(k);
  }

  private talking(k: string, cur: ClipItem<R>[]): boolean {
    if (k !== "*") return this.speaking(k);
    // pack: anyone in the call; the caller's `speaking` answers for every user it knows
    return this.speaking("*") || cur.some((i) => this.speaking(i.seg.userId));
  }

  private close(k: string): void {
    const cur = this.open.get(k);
    this.open.delete(k);
    if (cur?.length) this.emit(cur);
  }
}

/** LIVE_CLIP* settings. Clips are off (one request per utterance, as before) unless LIVE_CLIP is "pack" or "speaker". */
export function clipPolicyFromEnv(env: Record<string, string | undefined>): ClipPolicy | null {
  const mode = env.LIVE_CLIP?.trim().toLowerCase();
  if (mode !== "pack" && mode !== "speaker") return null;
  const n = (k: string, d: number) => {
    const v = env[k]?.trim();
    if (!v) return d;
    const x = Number(v);
    return Number.isFinite(x) && x >= 0 ? x : d;
  };
  const pause = env.LIVE_CLIP_PAUSE_SECONDS?.trim();
  const d = DEFAULT_CLIP_POLICY;
  const hard = Math.min(MAX_CLIP_SEC, n("LIVE_CLIP_MAX_SECONDS", d.maxSec));
  return {
    mode,
    maxSec: hard,
    waitSec: n("LIVE_CLIP_WAIT_SECONDS", d.waitSec),
    pauseSec: pause === "off" || pause === "0" ? null : n("LIVE_CLIP_PAUSE_SECONDS", d.pauseSec!),
    minSec: n("LIVE_CLIP_MIN_SECONDS", d.minSec),
    tinyWaitSec: n("LIVE_CLIP_TINY_WAIT_SECONDS", d.tinyWaitSec),
    hardSec: hard,
    speakerGapSec: d.speakerGapSec,
  };
}
