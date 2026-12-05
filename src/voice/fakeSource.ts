/**
 * A voice source driven by code instead of Discord: tests and the offline demo push per-speaker
 * 16 kHz PCM frames into it, and set how many people are in the "channel".
 */
import type { VoiceSource, VoiceSourceHandlers } from "./source.js";

export class ScriptedVoiceSource implements VoiceSource {
  private h: VoiceSourceHandlers | null = null;
  private count: number;
  started = 0;
  stopped = 0;
  frames = 0;
  /** Make start() fail (a channel that can't be joined). */
  failWith: string | null = null;

  constructor(
    readonly people: { userId: string; name: string }[],
    humans = people.length,
  ) {
    this.count = humans;
  }

  async start(h: VoiceSourceHandlers): Promise<void> {
    if (this.failWith) throw new Error(this.failWith);
    this.h = h;
    this.started++;
    for (const p of this.people) h.onSpeaker(p.userId, p.name);
    h.onPresence(this.count);
  }

  async stop(): Promise<void> {
    this.stopped++;
    this.h = null;
  }

  get live(): boolean {
    return this.h !== null;
  }

  /** One frame of one speaker (16 kHz mono s16le). */
  frame(userId: string, pcm16k: Buffer): void {
    this.frames++;
    this.h?.onAudio(userId, pcm16k);
  }

  setHumans(n: number): void {
    this.count = n;
    this.h?.onPresence(n);
  }

  disconnect(reason: string): void {
    this.h?.onDisconnect(reason);
  }

  humans(): number {
    return this.count;
  }

  stats(): Record<string, number> {
    return { frames: this.frames };
  }
}
