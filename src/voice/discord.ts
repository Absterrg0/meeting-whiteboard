/**
 * Kakashi, the note-taking bot: joins a voice channel and receives each speaker's audio separately.
 * Kakashi only listens; it cannot send messages (Kurama posts the consent notice and the links).
 *
 * Library: @discordjs/voice 0.19.2, which decrypts DAVE (Discord's end-to-end encryption, now
 * required) per user on receive through @snazzah/davey; see docs/discord-voice-plan.md for the
 * sources. Transport decryption uses Node's aes-256-gcm. Opus is decoded with @discordjs/opus.
 *
 *  - joins muted but NOT deafened (a deafened bot receives nothing);
 *  - subscribes to a user when they start speaking, with a manual end, so one stream per user
 *    stays open; if the library destroys it (a DAVE decrypt failure does that in 0.19.2), the
 *    next "speaking" event subscribes again (counted in stats().resubscribes);
 *  - ignores bots, itself and IGNORE_USER_IDS before decoding anything;
 *  - presence = humans in the channel, from voice state updates;
 *  - on a dropped connection, waits 5 s for the library to reconnect, then rejoins up to 3 times.
 */
import { createRequire } from "node:module";
import { EndBehaviorType, entersState, joinVoiceChannel, VoiceConnectionStatus, type VoiceConnection } from "@discordjs/voice";
import { ChannelType, Client, Events, GatewayIntentBits, type Guild, type GuildMember, type VoiceBasedChannel, type VoiceState } from "discord.js";
import { Downsampler48to16 } from "./audio.js";
import type { ChannelFacts } from "./policy.js";
import type { VoiceSource, VoiceSourceHandlers } from "./source.js";

const require = createRequire(import.meta.url);
const { OpusEncoder } = require("@discordjs/opus") as { OpusEncoder: new (rate: number, channels: number) => { decode(b: Buffer): Buffer } };

export interface DiscordOptions {
  token: string;
  ignoreUserIds: Set<string>;
  log: (level: "info" | "warn" | "error", msg: string) => void;
}

/** One gateway connection shared by every meeting. */
export class DiscordGateway {
  readonly client: Client;
  private readyPromise: Promise<void> | null = null;
  lastError: string | null = null;

  constructor(readonly opts: DiscordOptions) {
    // Guilds + GuildVoiceStates are all voice needs; no privileged intents.
    this.client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
    this.client.on(Events.Error, (e) => {
      this.lastError = e.message;
      opts.log("error", `discord: ${e.message}`);
    });
  }

  login(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = new Promise<void>((resolve, reject) => {
        this.client.once(Events.ClientReady, (c) => {
          this.opts.log("info", `discord: logged in as ${c.user.tag}`);
          resolve();
        });
        this.client.login(this.opts.token).catch((e: Error) => {
          this.lastError = e.message;
          this.readyPromise = null;
          reject(e);
        });
      });
    }
    return this.readyPromise;
  }

  get ready(): boolean {
    return this.client.isReady();
  }

  get userTag(): string | null {
    return this.client.user?.tag ?? null;
  }

  /** What the channel policy needs to know about a channel (src/voice/policy.ts). */
  async channelFacts(guildId: string, channelId: string): Promise<ChannelFacts> {
    await this.login();
    const guild = await this.client.guilds.fetch(guildId).catch(() => null);
    if (!guild) return { exists: false, voice: false, stage: false, afkChannelId: null };
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    return {
      exists: !!channel,
      voice: !!channel?.isVoiceBased(),
      stage: channel?.type === ChannelType.GuildStageVoice,
      afkChannelId: guild.afkChannelId,
    };
  }

  source(guildId: string, channelId: string): VoiceSource {
    return new DiscordVoiceSource(this, guildId, channelId);
  }

  async destroy(): Promise<void> {
    await this.client.destroy();
  }
}

class DiscordVoiceSource implements VoiceSource {
  private connection: VoiceConnection | null = null;
  private guild: Guild | null = null;
  private h: VoiceSourceHandlers | null = null;
  private subscribed = new Set<string>();
  private stopped = false;
  private counters = { packets: 0, decodeErrors: 0, streamErrors: 0, resubscribes: 0, reconnects: 0, ignoredPackets: 0 };
  private onVoiceState = (oldS: VoiceState, newS: VoiceState) => this.voiceStateChanged(oldS, newS);

  constructor(
    private gw: DiscordGateway,
    readonly guildId: string,
    readonly channelId: string,
  ) {}

  async start(h: VoiceSourceHandlers): Promise<void> {
    this.h = h;
    this.stopped = false;
    await this.gw.login();
    const client = this.gw.client;
    this.guild = await client.guilds.fetch(this.guildId);
    const channel = await this.guild.channels.fetch(this.channelId);
    if (!channel || !channel.isVoiceBased()) throw new Error(`channel ${this.channelId} is not a voice channel in guild ${this.guildId}`);
    if (channel.type === ChannelType.GuildStageVoice) throw new Error("stage channels are not supported");
    this.connection = joinVoiceChannel({
      guildId: this.guildId,
      channelId: this.channelId,
      adapterCreator: this.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: true,
    });
    await entersState(this.connection, VoiceConnectionStatus.Ready, 30_000);
    this.watchConnection(this.connection);
    this.connection.receiver.speaking.on("start", (userId) => void this.subscribe(userId));
    client.on(Events.VoiceStateUpdate, this.onVoiceState);
    for (const m of this.members(channel)) h.onSpeaker(m.id, m.displayName);
    h.onPresence(this.humans());
    h.onLog("info", `joined voice channel "${channel.name}" (${this.humans()} people)`);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.gw.client.off(Events.VoiceStateUpdate, this.onVoiceState);
    if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
    this.connection = null;
    this.subscribed.clear();
  }

  private channel(): VoiceBasedChannel | null {
    const c = this.guild?.channels.cache.get(this.channelId);
    return c && c.isVoiceBased() ? c : null;
  }

  private members(channel = this.channel()): GuildMember[] {
    if (!channel) return [];
    return [...channel.members.values()].filter((m) => this.counts(m));
  }

  private counts(m: GuildMember): boolean {
    return !m.user.bot && m.id !== this.gw.client.user?.id && !this.gw.opts.ignoreUserIds.has(m.id);
  }

  humans(): number {
    return this.members().length;
  }

  stats(): Record<string, number> {
    return { ...this.counters, subscribed: this.subscribed.size };
  }

  private voiceStateChanged(oldS: VoiceState, newS: VoiceState) {
    if (newS.guild.id !== this.guildId || this.stopped) return;
    const me = this.gw.client.user?.id;
    if (newS.id === me && oldS.channelId === this.channelId && newS.channelId !== this.channelId) {
      // A moderator moved or disconnected the bot.
      this.h?.onDisconnect(newS.channelId ? "the bot was moved to another channel" : "the bot was disconnected from the channel");
      return;
    }
    if (oldS.channelId !== this.channelId && newS.channelId !== this.channelId) return;
    if (newS.member && newS.channelId === this.channelId && newS.id !== me) this.h?.onSpeaker(newS.id, newS.member.displayName);
    this.h?.onPresence(this.humans());
  }

  private async subscribe(userId: string) {
    if (this.stopped || !this.connection || this.subscribed.has(userId)) return;
    if (userId === this.gw.client.user?.id || this.gw.opts.ignoreUserIds.has(userId)) return;
    let member: GuildMember | undefined = this.guild?.members.cache.get(userId);
    if (!member) member = await this.guild?.members.fetch(userId).catch(() => undefined);
    if (member?.user.bot) return;
    if (member) this.h?.onSpeaker(userId, member.displayName);
    if (this.subscribed.has(userId) || !this.connection) return;
    this.subscribed.add(userId);
    const stream = this.connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
    const decoder = new OpusEncoder(48000, 2);
    const down = new Downsampler48to16();
    stream.on("data", (packet: Buffer) => {
      this.counters.packets++;
      let pcm: Buffer;
      try {
        pcm = decoder.decode(packet);
      } catch {
        this.counters.decodeErrors++;
        return;
      }
      this.h?.onAudio(userId, down.process(pcm));
    });
    const drop = (why: string) => {
      if (!this.subscribed.delete(userId) || this.stopped) return;
      this.counters.resubscribes++;
      this.h?.onLog("warn", `audio stream for ${userId} ended (${why}); will resubscribe when they speak`);
    };
    stream.on("error", (e: Error) => {
      this.counters.streamErrors++;
      drop(e.message);
    });
    stream.on("close", () => drop("closed"));
  }

  private watchConnection(conn: VoiceConnection) {
    let rejoins = 0;
    conn.on("stateChange", async (_old, next) => {
      if (this.stopped) return;
      if (next.status === VoiceConnectionStatus.Ready) {
        rejoins = 0;
        return;
      }
      if (next.status === VoiceConnectionStatus.Destroyed) {
        this.h?.onDisconnect("voice connection destroyed");
        return;
      }
      if (next.status !== VoiceConnectionStatus.Disconnected) return;
      try {
        // Moving channels or a short network blip: the library reconnects by itself.
        await Promise.race([entersState(conn, VoiceConnectionStatus.Signalling, 5000), entersState(conn, VoiceConnectionStatus.Connecting, 5000)]);
        this.counters.reconnects++;
      } catch {
        if (rejoins < 3 && conn.state.status !== VoiceConnectionStatus.Destroyed) {
          rejoins++;
          this.counters.reconnects++;
          this.h?.onLog("warn", `voice connection lost; rejoining (${rejoins}/3)`);
          await new Promise((r) => setTimeout(r, 2000 * rejoins));
          if (!this.stopped) conn.rejoin();
        } else {
          this.h?.onDisconnect("voice connection lost and rejoining failed");
        }
      }
    });
  }
}
