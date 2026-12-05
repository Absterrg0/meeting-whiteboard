/**
 * Where a meeting's audio comes from. The Discord bot (discord.ts) is one implementation;
 * tests and the offline demo feed recorded or synthetic per-speaker PCM through a fake.
 */

export interface VoiceSourceHandlers {
  /** One decoded frame of one speaker: 16 kHz mono s16le. Time-stamped by the receiver on arrival. */
  onAudio(userId: string, pcm16k: Buffer): void;
  /** A speaker's display name became known or changed. */
  onSpeaker(userId: string, name: string): void;
  /** Humans in the channel (bots and the scribe itself excluded). */
  onPresence(humans: number): void;
  /** Lost the channel for good (after retries): the meeting should stop. */
  onDisconnect(reason: string): void;
  onLog(level: "info" | "warn" | "error", message: string): void;
}

export interface VoiceSource {
  /** Join the channel and start delivering audio. Rejects if the channel can't be joined. */
  start(handlers: VoiceSourceHandlers): Promise<void>;
  /** Leave the channel. */
  stop(): Promise<void>;
  /** Humans in the channel now. */
  humans(): number;
  /** Counters for the status (packets, decode errors, stream resubscribes...). */
  stats(): Record<string, number>;
}

export type VoiceSourceFactory = (guildId: string, channelId: string) => VoiceSource;
