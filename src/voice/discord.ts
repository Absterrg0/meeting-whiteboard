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
 *  - on a dropped connection, waits 5 s for the library to reconnect, then rejoins up to 3 times;
 *  - after the sandbox wakes from a pause, confirms the gateway (wake.ts) before it reads voice
 *    states, joins or rejoins.
 */
import { createRequire } from "node:module";
import { EndBehaviorType, entersState, joinVoiceChannel, VoiceConnectionStatus, type VoiceConnection } from "@discordjs/voice";
import { ChannelType, Client, Events, GatewayIntentBits, type Guild, type GuildMember, type VoiceBasedChannel, type VoiceState } from "discord.js";
import { Downsampler48to16 } from "./audio.js";
import { findVoiceChannel, type ChannelFacts, type GuildVoiceLookup, type UserChannel } from "./policy.js";
import type { VoiceSource, VoiceSourceHandlers } from "./source.js";
import { GatewayLiveness } from "./wake.js";

const require = createRequire(import.meta.url);
const { OpusEncoder } = require("@discordjs/opus") as { OpusEncoder: new (rate: number, channels: number) => { decode(b: Buffer): Buffer } };

export interface DiscordOptions {
  token: string;
  ignoreUserIds: Set<string>;
  log: (level: "info" | "warn" | "error", msg: string) => void;
}

/** The @discordjs/ws shard internals the wake recovery uses (not public API; checked at runtime). */
interface WsShard {
  heartbeat?: (requested?: boolean) => Promise<void>;
  connection?: { terminate?: () => void } | null;
}

/** One gateway connection shared by every meeting. */
export class DiscordGateway {
  readonly client: Client;
  /** Wake detection and gateway confirmation (src/voice/wake.ts). */
  readonly liveness: GatewayLiveness;
  private readyPromise: Promise<void> | null = null;
  lastError: string | null = null;

  constructor(readonly opts: DiscordOptions) {
    // Guilds + GuildVoiceStates are all voice needs; no privileged intents.
    this.client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
    this.client.on(Events.Error, (e) => {
      this.lastError = e.message;
      opts.log("error", `discord: ${e.message}`);
    });
    this.liveness = new GatewayLiveness({
      isReady: () => this.client.isReady(),
      probe: () => this.probe(),
      reconnect: () => this.reconnect(),
      log: opts.log,
    });
    this.client.on(Events.Raw, () => this.liveness.signal("dispatch"));
    // discord.js reports heartbeat acks only through its debug log.
    this.client.on(Events.Debug, (m) => {
      if (m.includes("Heartbeat acknowledged")) this.liveness.signal("ack");
    });
    this.client.on(Events.ShardReady, () => this.liveness.signal("ready"));
    this.client.on(Events.ShardResume, () => this.liveness.signal("ready"));
  }

  private wsShards(): WsShard[] {
    const ws = (this.client.ws as unknown as { _ws?: { strategy?: { shards?: Map<number, WsShard> } } })._ws;
    const shards = ws?.strategy?.shards;
    return shards && typeof shards.values === "function" ? [...shards.values()] : [];
  }

  /** Ask Discord for a heartbeat ack on every shard. */
  private probe(): void {
    const shards = this.wsShards().filter((s) => typeof s.heartbeat === "function");
    if (shards.length) for (const s of shards) void s.heartbeat!(true).catch(() => {});
    else (this.client.ws as unknown as { broadcast(p: unknown): void }).broadcast({ op: 1, d: null });
  }

  /** Drop the gateway sockets; @discordjs/ws then resumes the session or identifies again. */
  private reconnect(): void {
    const shards = this.wsShards().filter((s) => typeof s.connection?.terminate === "function");
    if (!shards.length) {
      this.opts.log("warn", "discord: can't reach the gateway socket; waiting for discord.js to reconnect by itself");
      return;
    }
    for (const s of shards) s.connection!.terminate!();
  }

  /**
   * Resolves once the gateway is confirmed live: logged in, and after a wake from a pause, a
   * heartbeat ack or a fresh READY/RESUMED. Throws after timeoutMs.
   */
  async ensureLive(timeoutMs = 30_000): Promise<void> {
    this.login().catch(() => {});
    if (await this.liveness.ensureLive(timeoutMs)) return;
    throw new Error(`Discord gateway is not live${this.lastError ? `: ${this.lastError}` : ""} (waited ${Math.round(timeoutMs / 1000)} s)`);
  }

  /** The voice channel the user is in now, or null. */
  async userVoiceChannel(guildId: string, userId: string): Promise<UserChannel | null> {
    await this.ensureLive();
    const guild = await this.client.guilds.fetch(guildId).catch(() => null);
    if (!guild) throw new Error(`Kakashi is not in guild ${guildId}`);
    return findVoiceChannel(guild as unknown as GuildVoiceLookup, userId);
  }

  /** A channel's name from the cache, or null. */
  channelName(guildId: string, channelId: string): string | null {
    const c = this.client.guilds.cache.get(guildId)?.channels.cache.get(channelId);
    return c && "name" in c ? c.name : null;
  }

  login(): Promise<void> {
    this.liveness.start();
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
    await this.ensureLive();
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
    this.liveness.stop();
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
    // After a wake from a pause the gateway must be confirmed live before the join is sent.
    await this.gw.ensureLive();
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
          // The rejoin goes over the gateway, which may itself be recovering from a pause.
          await this.gw.ensureLive().catch(() => {});
          if (!this.stopped) conn.rejoin();
        } else {
          this.h?.onDisconnect("voice connection lost and rejoining failed");
        }
      }
    });
  }
}
